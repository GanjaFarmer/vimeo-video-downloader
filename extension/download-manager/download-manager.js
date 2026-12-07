/**
 * Download Manager (Vimeo)
 */

import { DownloadManagerState } from './download-manager-state.js';
import { DownloadManagerUI } from './download-manager-ui.js';
import { createConfig } from './download-manager-config.js';

export class DownloadManager {
  constructor(customConfig = {}, preset = null) {
    this.config = createConfig(customConfig, preset);
    this.state = new DownloadManagerState(this.config);
    this.ui = new DownloadManagerUI(this.config);
    this._suppressedIds = new Set();
    this._suppressTimers = new Map();
    this._autoRemoveTimers = new Map();
    this.bindStateToUI();
    this.bindUIEvents();
  }

  suppressDownloadId(id, ms = 4000) {
    try {
      const key = id != null ? String(id) : null;
      if (!key) return;
      this._suppressedIds.add(key);
      const prev = this._suppressTimers.get(key);
      if (prev) clearTimeout(prev);
      const t = setTimeout(() => {
        this._suppressedIds.delete(key);
        this._suppressTimers.delete(key);
      }, Math.max(500, ms));
      this._suppressTimers.set(key, t);
    } catch (_) {}
  }

  notifyRemoval(ids) {
    try {
      const list = Array.isArray(ids) ? ids : (ids != null ? [ids] : []);
      const payload = list.filter((id) => id != null).map((id) => String(id));
      if (payload.length === 0) return;
      chrome?.runtime?.sendMessage?.({ action: 'downloadManagerRemoveEntries', downloadIds: payload });
    } catch (_) {}
  }

  clearAutoRemoveTimer(downloadId) {
    const key = String(downloadId);
    const timer = this._autoRemoveTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this._autoRemoveTimers.delete(key);
    }
  }

  scheduleAutoRemoval(downloadId, reason = 'completed', delayOverride = null) {
    const key = String(downloadId);
    const delay = Number(delayOverride ?? this.config.behavior.autoRemoveDelayMs ?? 1500);
    if (!Number.isFinite(delay) || delay <= 0) return;
    this.clearAutoRemoveTimer(key);
    const timer = setTimeout(async () => {
      this._autoRemoveTimers.delete(key);
      try {
        const info = this.state.getDownload(key);
        if (!info) return;
        const status = (info.status || '').toLowerCase();
        const stillCompleted = reason === 'completed' && info.isCompleted;
        const stillCancelled = reason === 'cancelled' && info.isCancelled;
        const stillFailed = reason === 'failed' && (status.includes('failed') || status.includes('error') || status.includes('interrupted'));
        if (!(stillCompleted || stillCancelled || stillFailed)) return;
        await this.hideDownloadProgress(key);
      } catch (error) {
        console.warn('DownloadManager auto-remove failed:', error);
      }
    }, Math.max(0, delay));
    this._autoRemoveTimers.set(key, timer);
  }

  isFailureStatus(info) {
    const status = (info?.status || '').toLowerCase();
    return status.includes('failed') || status.includes('error') || status.includes('interrupted');
  }

  initialize() {
    this.ui.createPanel();
    this.ui.setHidden(this.state.isHidden);
    if (!this.state.isHidden) {
      if (this.state.isCollapsed) {
        this.ui.hidePanel();
      } else {
        this.ui.showPanel();
      }
    }
    this.updateUI();
    const stats = this.state.getStats();
    if (this.config.behavior.autoShowOnDownload && stats.total > 0) this.show();
  }

  show() {
    this.state.clearAutoCollapseTimer();
    this.state.setHidden(false).catch(() => {});
    this.state.setCollapsed(false);
    this.ui.setHidden(false);
    this.ui.showPanel();
    this.config.callbacks?.onPanelShow?.();
  }
  hide() {
    this.state.setCollapsed(true);
    this.state.setHidden(true).catch(() => {});
    this.ui.setHidden(true);
    this.config.callbacks?.onPanelHide?.();
  }
  toggle() {
    if (this.state.isHidden) {
      this.show();
      return true;
    }
    const wasCollapsed = this.state.isCollapsed;
    if (wasCollapsed) {
      this.state.setCollapsed(false);
      this.ui.showPanel();
      return true;
    }
    this.state.setCollapsed(true);
    this.ui.hidePanel();
    return false;
  }

  async showDownloadProgress(downloadId, filename, downloaded = 0, total = 0, progress = 0, status = 'Downloading...', options = {}) {
    this.state.setHidden(false).catch(() => {});
    this.ui.setHidden(false);
    this.clearAutoRemoveTimer(downloadId);
    const existing = this.state.getDownload(downloadId);
    const existingProgress = existing?.progress ?? 0;
    const statusStr = (status || '').toLowerCase();
    const incomingProgress = typeof progress === 'number' && Number.isFinite(progress) ? progress : existingProgress;
    const effectiveProgress = Math.max(existingProgress || 0, incomingProgress || 0);

    const awaitingUserInteraction = options.awaitingUserInteraction !== undefined
      ? !!options.awaitingUserInteraction
      : !!(existing?.awaitingUserInteraction);

    const isCancelledStatus = statusStr.includes('cancelled') || statusStr.includes('canceled');
    const isFailureStatus = statusStr.includes('failed') || statusStr.includes('error') || statusStr.includes('interrupted');
    const isTerminalStatus = !awaitingUserInteraction && (
      existing?.isCompleted === true ||
      existing?.isCancelled === true ||
      effectiveProgress >= 100 ||
      statusStr.includes('completed') ||
      isCancelledStatus ||
      isFailureStatus
    );

    if (!isTerminalStatus && (this.state.isCollapsed || !this.ui.panel || this.ui.panel.style.opacity === '0')) {
      this.show();
    }

    // If this id was just cancelled/removed locally, ignore non-terminal updates to prevent flicker
    if (this._suppressedIds.has(String(downloadId))) {
      const isTerminal = isCancelledStatus || statusStr.includes('failed') || statusStr.includes('error') || statusStr.includes('interrupted') || statusStr.includes('completed') || (Number(effectiveProgress) >= 100);
      if (isTerminal) {
        try { await this.hideDownloadProgress(downloadId, { silent: true }); } catch {}
      }
      return;
    }

    if (isCancelledStatus) {
      if (existing) await this.state.updateDownload(downloadId, { isCancelled: true, status: this.config.labels?.cancelled || 'Cancelled', awaitingUserInteraction: false });
      this.updateUI();
      return;
    }
    if (existing) {
      await this.state.updateDownload(downloadId, { filename, downloaded, total, progress, status, awaitingUserInteraction });
    } else {
      try { await this.clearCompletedDownloads(); } catch {}
      await this.state.addDownload(downloadId, { filename, downloaded, total, progress, status, awaitingUserInteraction });
      this.config.callbacks?.onDownloadStart?.(downloadId, filename);
    }
    this.updateUI();
  }

  async hideDownloadProgress(downloadId, options = {}) {
    const info = this.state.getDownload(downloadId);
    if (info) {
      this.clearAutoRemoveTimer(downloadId);
      await this.state.removeDownload(downloadId);
      this.ui.removeDownloadItem(downloadId);
      if (!options?.silent) this.notifyRemoval([downloadId]);
      this.updateUI();
    }
  }
  async removeDownloadItem(downloadId, options = {}) {
    this.clearAutoRemoveTimer(downloadId);
    const removed = await this.state.removeDownload(downloadId);
    this.ui.removeDownloadItem(downloadId);
    if (removed && !options?.silent) this.notifyRemoval([downloadId]);
    this.updateUI();
  }
  async cancelDownload(downloadId) { const info = this.state.getDownload(downloadId); if (!info || info.isCompleted || info.isCancelled) return false; this.suppressDownloadId(downloadId); this.state.updateDownload(downloadId, { isCancelled: true, status: this.config.labels?.cancelled || 'Cancelled' }); try { if (typeof chrome !== 'undefined' && chrome.runtime) { await chrome.runtime.sendMessage({ action: 'cancelDownload', downloadId }); } } catch {} this.updateUI(); return true; }
  cancelAllDownloads() {
    try { if (typeof chrome !== 'undefined' && chrome.runtime) { chrome.runtime.sendMessage({ action: 'cancelAllDownloads' }); } } catch {}
    return this.state.cancelAllDownloads();
  }
  async clearCompletedDownloads() {
    const removed = await this.state.clearCompletedDownloads();
    if (removed && removed.length) this.notifyRemoval(removed);
    return removed;
  }

  bindStateToUI() {
    const update = () => this.updateUI();
    this.state.on('downloadAdded', update);
    this.state.on('downloadUpdated', update);
    this.state.on('downloadRemoved', update);
    this.state.on('stateChanged', update);
    // Auto-remove completed/failed/cancelled after state is updated
    this.state.on('downloadUpdated', (id, info) => {
      try {
        const awaiting = !!info?.awaitingUserInteraction;
        if (awaiting) {
          this.clearAutoRemoveTimer(id);
          return;
        }
        const completed = !!info?.isCompleted;
        const cancelled = !!info?.isCancelled;
        const failed = this.isFailureStatus(info);
        if (completed) {
          if (this.config?.behavior?.autoRemoveOnComplete) {
            this.scheduleAutoRemoval(id, 'completed');
          } else {
            this.clearAutoRemoveTimer(id);
          }
        } else if (cancelled && this.config?.behavior?.autoRemoveCancelled !== false) {
          this.scheduleAutoRemoval(id, 'cancelled');
        } else if (failed && this.config?.behavior?.autoRemoveFailed !== false) {
          this.scheduleAutoRemoval(id, 'failed');
        } else {
          this.clearAutoRemoveTimer(id);
        }
      } catch (_) {}
    });
    // Hide/show the panel when collapsed/expanded state changes
    this.state.on('collapseChanged', (collapsed) => {
      if (this.state.isHidden) return;
      if (collapsed) this.ui.hidePanel(); else this.ui.showPanel();
    });
    this.state.on('hiddenChanged', (hidden) => {
      this.ui.setHidden(hidden);
      if (!hidden) {
        if (this.state.isCollapsed) this.ui.hidePanel();
        else this.ui.showPanel();
      }
    });
    // In case consumers listen for auto-collapsed specifically
    this.state.on('autoCollapsed', () => {
      this.ui.hidePanel();
    });
  }

  bindUIEvents() {
    this.ui.onCancelAll = () => this.cancelAllDownloads();
    this.ui.onClearCompleted = () => this.clearCompletedDownloads();
    this.ui.onCancelItem = (id) => this.cancelDownload(id);
    this.ui.onRemoveItem = (id) => this.removeDownloadItem(id);
    this.ui.onToggleVisibility = () => this.toggle();
  }

  updateUI() {
    const stats = this.state.getStats();
    const hasAwaiting = typeof this.state.hasAwaitingDownloads === 'function'
      ? this.state.hasAwaitingDownloads()
      : (stats.awaiting ?? 0) > 0;
    // Immediately hide when empty if configured
    if (this.config?.behavior?.autoHideWhenEmpty && stats.isEmpty) {
      this.hide();
      return;
    }
    this.ui.updateUI(stats, this.state.getAllDownloads());
    if (!stats.hasActive && !hasAwaiting && this.config.ui?.autoHideAfterComplete > 0) {
      this.state.startAutoCollapseTimer(this.config.ui.autoHideAfterComplete);
    } else {
      this.state.clearAutoCollapseTimer();
    }
  }

  syncDownloads(downloads) {
    // Optional: not used initially; manager can be extended to sync a batch state
  }
}

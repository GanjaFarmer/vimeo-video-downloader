/**
 * Download Manager State Management (Vimeo)
 */

export class DownloadManagerState {
  constructor(config = {}) {
    this.config = config;
    this.activeDownloads = new Map();
    this.autoCollapseTimer = null;
    this.isCollapsed = false;
    this.isHidden = true;
    this.listeners = new Map();
    this.storageKey = 'downloadManagerGlobalState';
    this.syncInProgress = false;
    this.isStorageLeader = !!(this.config?.behavior?.storageLeader);
    this.completedHistory = [];
    this.historyLimit = Math.max(0, Number(this.config?.behavior?.maxCompletedToKeep ?? 5));
    this.initStorageSync();
  }

  async initStorageSync() {
    await this.loadFromStorage();
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName === 'local' && changes[this.storageKey] && !this.syncInProgress) {
          this.loadFromStorage(true);
        }
      });
    }
  }

  async loadFromStorage(emitEvents = true) {
    try {
      if (typeof chrome === 'undefined' || !chrome.storage) return;
      const result = await chrome.storage.local.get([this.storageKey]);
      const storedState = result[this.storageKey];
      if (storedState && storedState.downloads) {
        const prevMap = new Map(this.activeDownloads);
        const filteredDownloads = {};
        Object.entries(storedState.downloads).forEach(([id, info]) => {
          const awaitingUserInteraction = !!info.awaitingUserInteraction;
          const statusStr = (info.status || '').toLowerCase();
          const isCancelled = info.isCancelled || statusStr.includes('cancelled') || statusStr.includes('canceled');
          const isFailed = statusStr.includes('failed') || statusStr.includes('error') || statusStr.includes('interrupted');
          const isCompleted = !awaitingUserInteraction && (info.isCompleted === true || (info.progress >= 100));
          if (isCancelled || isFailed || isCompleted) return;
          const prev = prevMap.get(id);
          const isFresher = !prev ||
            (typeof info.lastUpdate === 'number' && typeof prev.lastUpdate === 'number' && info.lastUpdate >= prev.lastUpdate) ||
            ((info.progress || 0) >= (prev.progress || 0));
          if (!prev) {
            const merged = { ...info, awaitingUserInteraction };
            this.activeDownloads.set(id, merged);
            filteredDownloads[id] = merged;
            if (emitEvents) this.emit('downloadAdded', id, merged);
          } else if (isFresher) {
            const merged = { ...prev, ...info, awaitingUserInteraction };
            this.activeDownloads.set(id, merged);
            filteredDownloads[id] = merged;
            if (emitEvents) this.emit('downloadUpdated', id, this.activeDownloads.get(id), prev);
          } else {
            filteredDownloads[id] = { ...prev, awaitingUserInteraction: prev.awaitingUserInteraction };
          }
        });
        const newIds = new Set(Object.keys(filteredDownloads));
        for (const [prevId, prevInfo] of prevMap.entries()) {
          if (!newIds.has(prevId)) {
            this.activeDownloads.delete(prevId);
            if (emitEvents) this.emit('downloadRemoved', prevId, prevInfo);
          }
        }
        this.isCollapsed = storedState.isCollapsed || false;
        if (storedState.isHidden !== undefined) {
          this.isHidden = !!storedState.isHidden;
        }
        if (Array.isArray(storedState.completedHistory)) {
          this.completedHistory = storedState.completedHistory
            .filter((entry) => entry && typeof entry === 'object')
            .slice(0, this.historyLimit);
        }
        if (emitEvents) this.emit('stateChanged');
        if (emitEvents) this.emit('hiddenChanged', this.isHidden);
      }
    } catch (error) {
      console.error('Failed to load state from storage:', error);
    }
  }

  async saveToStorage() {
    try {
      if (typeof chrome === 'undefined' || !chrome.storage) return;
      if (!this.isStorageLeader) return;
      this.syncInProgress = true;
      const downloadsObj = {};
      this.activeDownloads.forEach((info, id) => { downloadsObj[id] = info; });
      const stateToStore = {
        downloads: downloadsObj,
        isCollapsed: this.isCollapsed,
        isHidden: this.isHidden,
        completedHistory: this.completedHistory.slice(0, this.historyLimit),
        lastUpdate: Date.now()
      };
      await chrome.storage.local.set({ [this.storageKey]: stateToStore });
      setTimeout(() => { this.syncInProgress = false; }, 100);
    } catch (error) {
      console.error('Failed to save state to storage:', error);
      this.syncInProgress = false;
    }
  }

  async persistCollapsedOnly() {
    try {
      if (typeof chrome === 'undefined' || !chrome.storage) return;
      this.syncInProgress = true;
      const result = await chrome.storage.local.get([this.storageKey]);
      const current = result[this.storageKey] || { downloads: {} };
      await chrome.storage.local.set({
        [this.storageKey]: {
          downloads: current.downloads || {},
          isCollapsed: this.isCollapsed,
          isHidden: this.isHidden,
          completedHistory: this.completedHistory.slice(0, this.historyLimit),
          lastUpdate: Date.now()
        }
      });
      setTimeout(() => { this.syncInProgress = false; }, 100);
    } catch (e) {
      console.error('Failed to persist collapsed state:', e);
      this.syncInProgress = false;
    }
  }

  async addDownload(downloadId, downloadInfo) {
    const info = {
      id: downloadId,
      filename: downloadInfo.filename || 'Unknown',
      progress: downloadInfo.progress || 0,
      status: downloadInfo.status || 'Downloading...',
      startTime: Date.now(),
      isCompleted: false,
      isCancelled: false,
      downloaded: downloadInfo.downloaded || 0,
      total: downloadInfo.total || 0,
      speed: downloadInfo.speed || '',
      awaitingUserInteraction: !!downloadInfo.awaitingUserInteraction,
      ...downloadInfo
    };
    if (info.awaitingUserInteraction) {
      info.isCompleted = false;
    }
    this.activeDownloads.set(downloadId, info);
    if (this.isStorageLeader) await this.saveToStorage();
    this.emit('downloadAdded', downloadId, info);
    this.emit('stateChanged');
    return info;
  }

  async updateDownload(downloadId, updates) {
    const existing = this.activeDownloads.get(downloadId);
    if (!existing) return null;
    const safeProgress = (typeof updates.progress === 'number') ? Math.max(existing.progress || 0, updates.progress) : existing.progress;
    const awaitingUserInteraction = (typeof updates.awaitingUserInteraction === 'boolean') ? updates.awaitingUserInteraction : !!existing.awaitingUserInteraction;
    const updated = { ...existing, ...updates, ...(typeof updates.progress === 'number' ? { progress: safeProgress } : {}), awaitingUserInteraction, lastUpdate: Date.now() };
    if (awaitingUserInteraction) {
      updated.isCompleted = false;
      updated.completedTime = undefined;
    } else if (updates.progress >= 100 && !existing.isCompleted) {
      updated.isCompleted = true;
      updated.completedTime = Date.now();
      updated.status = this.config.labels?.completed || 'Completed';
      this.emit('downloadCompleted', downloadId, updated);
      this.addCompletedHistoryEntry(downloadId, updated, 'completed');
    }
    if (updates.isCancelled && !existing.isCancelled) {
      updated.isCancelled = true;
      updated.status = this.config.labels?.cancelled || 'Cancelled';
      updated.awaitingUserInteraction = false;
      this.emit('downloadCancelled', downloadId, updated);
      this.addCompletedHistoryEntry(downloadId, updated, 'cancelled');
    }
    const statusString = (updated.status || '').toLowerCase();
    if (!updated.isCompleted && !updated.isCancelled) {
      const failed = statusString.includes('failed') || statusString.includes('error') || statusString.includes('interrupted');
      if (failed && !existing.isFailedRecorded) {
        updated.isFailedRecorded = true;
        this.addCompletedHistoryEntry(downloadId, updated, 'failed');
      }
    }
    this.activeDownloads.set(downloadId, updated);
    if (this.isStorageLeader) await this.saveToStorage();
    this.emit('downloadUpdated', downloadId, updated, existing);
    this.emit('stateChanged');
    return updated;
  }

  async removeDownload(downloadId) {
    const downloadInfo = this.activeDownloads.get(downloadId);
    if (!downloadInfo) return false;
    this.activeDownloads.delete(downloadId);
    if (this.isStorageLeader) await this.saveToStorage();
    this.emit('downloadRemoved', downloadId, downloadInfo);
    this.emit('stateChanged');
    return true;
  }

  getDownload(downloadId) { return this.activeDownloads.get(downloadId) || null; }
  getAllDownloads() { return new Map(this.activeDownloads); }
  getDownloadsByFilter(filter) {
    const filterFn = typeof filter === 'string' ? ([, info]) => info.status === filter : filter;
    return Array.from(this.activeDownloads.entries()).filter(filterFn);
  }
  getActiveDownloads() {
    return this.getDownloadsByFilter(([, info]) => {
      const s = (info.status || '').toLowerCase();
      const isFailed = s.includes('failed') || s.includes('error') || s.includes('interrupted');
      return !info.isCompleted && !info.isCancelled && !isFailed;
    });
  }
  async clearCompletedDownloads() {
    const completed = this.getDownloadsByFilter(([, info]) => info.isCompleted);
    const cancelled = this.getDownloadsByFilter(([, info]) => info.isCancelled);
    const failed = this.getDownloadsByFilter(([, info]) => {
      const s = (info.status || '').toLowerCase();
      return s.includes('failed') || s.includes('error') || s.includes('interrupted');
    });
    const removedIds = [];
    for (const [id] of [...completed, ...cancelled, ...failed]) {
      const ok = await this.removeDownload(id);
      if (ok) removedIds.push(id);
    }
    return removedIds;
  }
  cancelAllDownloads() {
    const active = this.getActiveDownloads();
    const cancelledIds = [];
    active.forEach(([id]) => { if (this.updateDownload(id, { isCancelled: true })) cancelledIds.push(id); });
    return cancelledIds;
  }
  getStats() {
    const all = Array.from(this.activeDownloads.values());
    const active = all.filter(info => !info.isCompleted && !info.isCancelled);
    const completed = all.filter(info => info.isCompleted);
    const cancelled = all.filter(info => info.isCancelled);
    const failed = all.filter(info => {
      const s = (info.status || '').toLowerCase();
      return s.includes('failed') || s.includes('error') || s.includes('interrupted');
    });
    const awaiting = all.filter(info => info.awaitingUserInteraction).length;
    return {
      total: all.length,
      active: active.length,
      awaiting,
      completed: completed.length,
      cancelled: cancelled.length,
      failed: failed.length,
      isEmpty: all.length === 0,
      hasActive: active.length > 0,
      historyCount: this.completedHistory.length,
    };
  }
  hasAwaitingDownloads() {
    for (const info of this.activeDownloads.values()) {
      if (info.awaitingUserInteraction) return true;
    }
    return false;
  }
  async setCollapsed(collapsed) { if (this.isCollapsed !== collapsed) { this.isCollapsed = collapsed; await this.persistCollapsedOnly(); this.emit('collapseChanged', collapsed); } }
  toggleCollapsed() { const s = !this.isCollapsed; this.setCollapsed(s); return s; }
  async setHidden(hidden) {
    const normalized = !!hidden;
    if (this.isHidden === normalized) return this.isHidden;
    this.isHidden = normalized;
    await this.persistCollapsedOnly();
    this.emit('hiddenChanged', this.isHidden);
    return this.isHidden;
  }
  toggleHidden() { return this.setHidden(!this.isHidden); }
  startAutoCollapseTimer(delay = null) {
    this.clearAutoCollapseTimer();
    const timeout = delay || this.config.ui?.autoHideAfterComplete || 8000;
    if (timeout <= 0) return; const stats = this.getStats();
    this.autoCollapseTimer = setTimeout(async () => {
      const currentStats = this.getStats();
      if (!currentStats.hasActive && this.config.behavior?.autoHideWhenEmpty) {
        // Proactively clear completed/cancelled/failed items so the list is empty when collapsing
        try { await this.clearCompletedDownloads(); } catch {}
        await this.setCollapsed(true);
        this.emit('autoCollapsed');
      }
    }, timeout);
  }
  clearAutoCollapseTimer() {
    if (this.autoCollapseTimer) {
      clearTimeout(this.autoCollapseTimer);
      this.autoCollapseTimer = null;
    }
  }
  on(event, callback) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(callback);
  }
  off(event, callback) {
    const ls = this.listeners.get(event);
    if (ls) ls.delete(callback);
  }
  emit(event, ...args) {
    const ls = this.listeners.get(event);
    if (ls) {
      ls.forEach((cb) => {
        try { cb(...args); } catch (error) { console.error('DownloadManagerState listener error:', error); }
      });
    }
  }

  addCompletedHistoryEntry(downloadId, info, lifecycle = 'completed') {
    if (this.historyLimit <= 0) return;
    const entry = {
      id: downloadId,
      filename: info?.filename || 'Video',
      status: info?.status || lifecycle,
      lifecycle,
      completedAt: info?.completedTime || info?.completedAt || Date.now(),
    };
    this.completedHistory = [entry, ...this.completedHistory.filter((item) => item.id !== downloadId)]
      .slice(0, this.historyLimit);
    if (this.isStorageLeader) {
      this.saveToStorage().catch(() => {});
    }
    this.emit('historyChanged', this.getCompletedHistory());
  }

  getCompletedHistory() {
    return this.completedHistory.slice(0);
  }
}

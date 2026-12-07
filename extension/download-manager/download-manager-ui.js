/**
 * Download Manager UI (Vimeo)
 */

const CONTROL_EVENT_NAME = 'vimeoDownloader:control';

export class DownloadManagerUI {
  constructor(config = {}) {
    this.config = config;
    this.panel = null;
    this.elements = {};
    this.isCollapsed = true;
    this.isHidden = true;
  }

  createPanel() {
    if (this.panel) return this.panel;

    const existingPanel = document.getElementById('vimeo-download-manager');
    if (existingPanel) {
      this.panel = existingPanel;
      this.cacheElements();
      this.bindEvents();
      return this.panel;
    }

    this.panel = document.createElement('div');
    this.panel.id = 'vimeo-download-manager';
    this.panel.style.cssText = this.generatePanelStyles();
    this.panel.innerHTML = this.generatePanelHTML();

    const parent = document.querySelector(this.config.integration?.parentSelector || 'body');
    parent.appendChild(this.panel);

    this.cacheElements();
    this.bindEvents();
    this.setHidden(true);
    return this.panel;
  }

  generatePanelStyles() {
    const isSmallScreen = typeof window !== 'undefined' && window.innerWidth < 500;
    const panelWidth = isSmallScreen ? Math.min(window.innerWidth - 40, 340) : 380;
    const maxHeight = typeof window !== 'undefined' ? Math.min(window.innerHeight - 80, 500) : 500;
    const styles = this.config.styles || {};
    const border = styles.border || `2px solid ${styles.primaryColor || '#15d5ff'}`;
    const boxShadow = styles.boxShadow || '0 4px 16px rgba(0,0,0,0.5)';
    const textColor = styles.textColor || '#fff';
    const fontFamily = styles.fontFamily || "-apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif";
    const fontSize = styles.fontSize || '13px';
    const backgroundColor = styles.backgroundColor || '#1b1b1b';

    return `
      position: fixed;
      top: 20px;
      right: 20px;
      width: ${panelWidth}px;
      max-height: ${maxHeight}px;
      background: ${backgroundColor};
      border: ${border};
      border-radius: 8px;
      box-shadow: ${boxShadow};
      z-index: ${this.config.integration?.zIndexBase || 2147483647};
      isolation: isolate;
      pointer-events: auto;
      font-family: ${fontFamily};
      font-size: ${fontSize};
      color: ${textColor};
      overflow: hidden;
      transform: translateX(100%);
      opacity: 0;
      transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
    `;
  }

  generatePanelHTML() {
    const cssPrefix = this.config.integration?.cssPrefix || 'vimeo';
    const labels = this.config.labels || {};
    const styles = this.config.styles || {};
    const headerBg = styles.headerBackground || 'linear-gradient(135deg, #333, #222)';
    const headerBorder = styles.headerBorder || '1px solid #444';
    const accent = styles.primaryColor || '#15d5ff';
    const accentHover = '#13b1d5';
    const maxHeight = typeof window !== 'undefined' ? Math.min(window.innerHeight - 80, 500) : 500;

    return `
      <div id="${cssPrefix}-download-manager-header" style="
        background: ${headerBg};
        color: white;
        padding: 8px 12px;
        display: flex;
        justify-content: space-between;
        align-items: center;
        font-weight: bold;
        cursor: pointer;
        user-select: none;
        border-bottom: ${headerBorder};
      ">
        <div id="${cssPrefix}-download-manager-title">${labels.title || '📥 Downloads'} (0 active)</div>
        <div style="display: flex; gap: 8px; align-items: center;">
          <button id="${cssPrefix}-download-manager-cancel-all" title="${labels.cancelAll || 'Cancel all active downloads'}" style="
            background: #d32f2f;
            border: none;
            color: white;
            padding: 4px 8px;
            border-radius: 4px;
            cursor: pointer;
            font-size: 11px;
            transition: background 0.2s ease;
            display: none;
          " onmouseover="this.style.background='#b71c1c'" onmouseout="this.style.background='#d32f2f'">${labels.cancelAll || 'Cancel All'}</button>
          <button id="${cssPrefix}-download-manager-clear" title="${labels.clearCompleted || 'Clear completed'}" style="
            background: ${accent};
            border: none;
            color: white;
            padding: 4px 8px;
            border-radius: 4px;
            cursor: pointer;
            font-size: 11px;
            transition: background 0.2s ease;
          " onmouseover="this.style.background='${accentHover}'" onmouseout="this.style.background='${accent}'">${labels.clearCompleted || 'Clear'}</button>
          <button id="${cssPrefix}-download-manager-collapse" title="${labels.collapse || 'Collapse'}" style="
            background: rgba(255,255,255,0.1);
            border: none;
            color: white;
            font-size: 16px;
            cursor: pointer;
            padding: 0;
            width: 20px;
            height: 20px;
            border-radius: 3px;
            transition: background 0.2s ease;
          " onmouseover="this.style.background='rgba(255,255,255,0.2)'" onmouseout="this.style.background='rgba(255,255,255,0.1)'">−</button>
        </div>
      </div>
      <div id="${cssPrefix}-download-manager-content" style="
        max-height: ${maxHeight - 50}px;
        overflow-y: auto;
        scrollbar-width: thin;
        scrollbar-color: #666 transparent;
        background: #1b1b1b;
      "></div>
      <style>
        #${cssPrefix}-download-manager-content::-webkit-scrollbar { width: 6px; }
        #${cssPrefix}-download-manager-content::-webkit-scrollbar-track { background: #1b1b1b; }
        #${cssPrefix}-download-manager-content::-webkit-scrollbar-thumb { background: #666; border-radius: 3px; }
        #${cssPrefix}-download-manager-content::-webkit-scrollbar-thumb:hover { background: #888; }
      </style>
    `;
  }

  cacheElements() {
    const cssPrefix = this.config.integration?.cssPrefix || 'vimeo';
    this.elements.header = document.getElementById(`${cssPrefix}-download-manager-header`);
    this.elements.title = document.getElementById(`${cssPrefix}-download-manager-title`);
    this.elements.content = document.getElementById(`${cssPrefix}-download-manager-content`);
    this.elements.clearBtn = document.getElementById(`${cssPrefix}-download-manager-clear`);
    this.elements.cancelAllBtn = document.getElementById(`${cssPrefix}-download-manager-cancel-all`);
    this.elements.collapseBtn = document.getElementById(`${cssPrefix}-download-manager-collapse`);
  }

  bindEvents() {
    if (this.elements.collapseBtn) {
      this.elements.collapseBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.dispatchControlEvent('toggle', {}, () => {
          if (typeof this.onToggleVisibility === 'function') {
            this.onToggleVisibility();
          } else {
            this.hidePanel();
          }
        });
      });
    }
    if (this.elements.header) {
      this.elements.header.addEventListener('click', () => {
        this.dispatchControlEvent('toggle', {}, () => {
          if (typeof this.onToggleVisibility === 'function') {
            this.onToggleVisibility();
          } else if (this.isCollapsed) {
            this.showPanel();
          } else {
            this.hidePanel();
          }
        });
      });
    }
    if (this.elements.clearBtn) {
      this.elements.clearBtn.addEventListener('click', () => {
        this.dispatchControlEvent('clearCompleted', {}, () => {
          if (typeof this.onClearCompleted === 'function') this.onClearCompleted();
        });
      });
    }
    if (this.elements.cancelAllBtn) {
      this.elements.cancelAllBtn.addEventListener('click', () => {
        this.dispatchControlEvent('cancelAll', {}, () => {
          if (typeof this.onCancelAll === 'function') this.onCancelAll();
        });
      });
    }
  }

  showPanel() {
    if (!this.panel) return;
    this.panel.style.display = 'block';
    this.panel.style.transform = 'translateX(0%)';
    this.panel.style.opacity = '1';
    this.panel.style.pointerEvents = 'auto';
    this.isCollapsed = false;
    this.isHidden = false;
  }
  hidePanel() {
    if (!this.panel) return;
    this.panel.style.display = 'block';
    this.panel.style.transform = 'translateX(100%)';
    this.panel.style.opacity = '0';
    this.panel.style.pointerEvents = 'none';
    this.isCollapsed = true;
  }

  setHidden(hidden) {
    if (!this.panel) return;
    const normalized = !!hidden;
    if (normalized) {
      this.panel.style.display = 'none';
      this.panel.style.pointerEvents = 'none';
      this.isHidden = true;
    } else {
      this.panel.style.display = 'block';
      this.isHidden = false;
      if (this.isCollapsed) {
        this.hidePanel();
      } else {
        this.showPanel();
      }
    }
  }

  updateHeader(stats) {
    const labels = this.config.labels || {};
    const activeText = stats.active > 0 ? (labels.activeDownloads || '({count} active)').replace('{count}', stats.active) : (labels.noActiveDownloads || '(none)');
    if (this.elements.title) {
      this.elements.title.textContent = `${labels.title || '📥 Downloads'} ${activeText}`;
    }
    if (this.elements.cancelAllBtn) {
      this.elements.cancelAllBtn.style.display = stats.active > 1 ? 'inline-block' : 'none';
    }
  }

  addOrUpdateItem(id, info) {
    const cssPrefix = this.config.integration?.cssPrefix || 'vimeo';
    const existing = this.elements.content.querySelector(`[data-id="${id}"]`);
    const accent = (this.config.styles && this.config.styles.primaryColor) || '#15d5ff';
    const accentHover = '#13b1d5';
    const createItemHTML = (inf) => {
      return `
        <div class="dm-item" data-id="${id}" style="
          display: grid;
          grid-template-columns: 1fr auto;
          gap: 8px;
          border-bottom: 1px solid #333;
          padding: 10px 12px;
        ">
          <div>
            <div class="dm-fn" style="color:#fff; font-weight:600; font-size:13px;">${(inf.filename || 'Video').toString().replace(/</g,'&lt;')}</div>
            <div class="dm-st" style="color:#aaa; font-size:12px; margin-top:3px;">${inf.status || 'Downloading...'}</div>
            <div class="dm-pb" style="height:6px; background:#2a2a2a; border-radius:3px; overflow:hidden; margin-top:8px;">
              <div class="dm-pf" style="height:100%; width:${Math.max(0, Math.min(100, inf.progress || 0))}%; background:${accent};"></div>
            </div>
          </div>
          <div style="display:flex; gap:6px; align-items:center;">
            <button class="dm-cancel" title="Cancel" style="
              background:#d32f2f; color:#fff; border:none; border-radius:4px; padding:4px 8px; font-size:11px; cursor:pointer;"
              onmouseover="this.style.background='#b71c1c'" onmouseout="this.style.background='#d32f2f'">✕</button>
            <button class="dm-remove" title="Remove" style="
              background:${accent}; color:#fff; border:none; border-radius:4px; padding:4px 8px; font-size:11px; cursor:pointer;"
              onmouseover="this.style.background='${accentHover}'" onmouseout="this.style.background='${accent}'">✔</button>
          </div>
        </div>
      `;
    };

    if (existing) {
      this.applyItemState(existing, info);
    } else {
      const wrapper = document.createElement('div');
      wrapper.innerHTML = createItemHTML(info);
      const node = wrapper.firstElementChild;
      this.elements.content.prepend(node);
      this.applyItemState(node, info);

      // Bind per-item actions
      node.querySelector('.dm-cancel').addEventListener('click', (e) => {
        e.stopPropagation();
        this.dispatchControlEvent('cancelDownload', { downloadId: id }, () => {
          if (typeof this.onCancelItem === 'function') this.onCancelItem(id);
        });
      });
      node.querySelector('.dm-remove').addEventListener('click', (e) => {
        e.stopPropagation();
        this.dispatchControlEvent('removeDownload', { downloadId: id }, () => {
          if (typeof this.onRemoveItem === 'function') this.onRemoveItem(id);
        });
      });
    }
  }

  removeDownloadItem(id) {
    const el = this.elements.content?.querySelector(`[data-id="${id}"]`);
    if (el) el.remove();
  }

  renderDownloads(downloadsMap) {
    // Ensure items exist and are updated
    downloadsMap.forEach((info, id) => this.addOrUpdateItem(id, info));
    // Remove stale DOM nodes
    const currentIds = new Set(Array.from(downloadsMap.keys()));
    this.elements.content.querySelectorAll('[data-id]')?.forEach((node) => {
      const id = node.getAttribute('data-id');
      if (!currentIds.has(id)) node.remove();
    });
  }

  updateUI(stats, downloadsMap) {
    this.updateHeader(stats);
    this.renderDownloads(downloadsMap);
  }

  applyItemState(node, info) {
    if (!node) return;
    const accent = (this.config.styles && this.config.styles.primaryColor) || '#15d5ff';
    const awaiting = !!info.awaitingUserInteraction;
    const statusStr = String(info.status || '').toLowerCase();
    const failed = statusStr.includes('failed') || statusStr.includes('error') || statusStr.includes('interrupted');
    const cancelled = info.isCancelled || statusStr.includes('cancelled') || statusStr.includes('canceled');
    const completed = info.isCompleted || (!awaiting && (info.progress || 0) >= 100);

    const titleEl = node.querySelector('.dm-fn');
    const statusEl = node.querySelector('.dm-st');
    const progressFill = node.querySelector('.dm-pf');
    const cancelBtn = node.querySelector('.dm-cancel');
    const removeBtn = node.querySelector('.dm-remove');

    if (titleEl) titleEl.textContent = info.filename || 'Video';
    if (statusEl) statusEl.textContent = info.status || (awaiting ? 'Waiting for Save As...' : '');
    if (progressFill) {
      const pct = Math.max(0, Math.min(100, info.progress || 0));
      progressFill.style.width = `${pct}%`;
      let color = accent;
      if (failed) color = '#f44336';
      else if (cancelled) color = '#ff9800';
      else if (completed) color = '#4caf50';
      else if (awaiting) color = '#ffa000';
      progressFill.style.background = color;
    }

    if (cancelBtn) {
      if (completed || cancelled || failed) {
        cancelBtn.style.display = 'none';
      } else {
        cancelBtn.style.display = 'inline-flex';
        cancelBtn.disabled = awaiting;
        cancelBtn.textContent = awaiting ? 'WAIT' : 'STOP';
        cancelBtn.title = awaiting ? 'Waiting for Save As... (choose a location to finish)' : (this.config.labels?.cancel || 'Cancel');
        cancelBtn.style.background = awaiting ? '#ffa000' : '#d32f2f';
        cancelBtn.style.cursor = awaiting ? 'default' : 'pointer';
      }
    }

    if (removeBtn) {
      if (completed || cancelled || failed) {
        removeBtn.style.display = 'inline-flex';
      } else {
        removeBtn.style.display = 'none';
      }
    }
  }

  dispatchControlEvent(action, detail = {}, fallback = null) {
    if (!action || typeof document === 'undefined') {
      if (typeof fallback === 'function') fallback();
      return;
    }
    const payload = { action, ...detail };
    try {
      document.dispatchEvent(new CustomEvent(CONTROL_EVENT_NAME, { detail: payload }));
    } catch (_) {}
    if (!payload.__handled && typeof fallback === 'function') {
      fallback();
    }
  }
}

// Inline Download Manager for Vimeo (no ESM import required)
// Provides window.globalDownloadManager and a minimal compatibility layer

(function(){
  const ACCENT = '#15d5ff';

  class DownloadManagerState {
    constructor(config={}){ this.config=config; this.active=new Map(); this.isCollapsed=false; this.listeners=new Map(); }
    on(ev,cb){ if(!this.listeners.has(ev)) this.listeners.set(ev,new Set()); this.listeners.get(ev).add(cb); }
    emit(ev,...a){ const s=this.listeners.get(ev); if(s) s.forEach(cb=>{try{cb(...a)}catch{}}); }
    get(id){ return this.active.get(id)||null; }
    getAll(){ return new Map(this.active); }
    stats(){ const all=[...this.active.values()]; const active=all.filter(i=>!i.isCompleted&&!i.isCancelled); const awaiting=all.filter(i=>i.awaitingUserInteraction).length; return { total:all.length, active:active.length, awaiting, hasActive:active.length>0 }; }
    async add(id,info){ const awaiting = !!info.awaitingUserInteraction; const d={ id, filename:info.filename||'Video', progress:Math.max(0,Math.min(100,info.progress||0)), status:info.status||'Downloading...', isCompleted:awaiting?false:!!info.isCompleted, isCancelled:!!info.isCancelled, downloaded:info.downloaded||0, total:info.total||0, speed:info.speed||'', startTime:Date.now(), awaitingUserInteraction:awaiting };
      if (typeof info.unit === 'string' && info.unit.trim().length > 0) d.unit = info.unit.trim();
      this.active.set(id,d); this.emit('downloadAdded',id,d); this.emit('stateChanged'); return d; }
    async update(id,updates){ const e=this.active.get(id); if(!e) return null; const awaitingFlag = (typeof updates.awaitingUserInteraction === 'boolean') ? updates.awaitingUserInteraction : e.awaitingUserInteraction || false; const p=(typeof updates.progress==='number')?Math.max(e.progress||0, Math.min(100, updates.progress)):e.progress; const u={...e,...updates, awaitingUserInteraction:awaitingFlag, ...(typeof updates.progress==='number'?{progress:p}:{})}; if(awaitingFlag){ u.isCompleted=false; u.completedTime=undefined; }
      if(!awaitingFlag && u.progress>=100 && !e.isCompleted){u.isCompleted=true;u.status='Completed';this.emit('downloadCompleted',id,u);} if(updates.isCancelled&&!e.isCancelled){u.isCancelled=true;u.status='Cancelled';this.emit('downloadCancelled',id,u);} this.active.set(id,u); this.emit('downloadUpdated',id,u,e); this.emit('stateChanged'); return u; }
    async remove(id){ const e=this.active.get(id); if(!e) return false; this.active.delete(id); this.emit('downloadRemoved',id,e); this.emit('stateChanged'); return true; }
    cancelAll(){ const ids=[]; this.active.forEach((v,id)=>{ if(!v.isCompleted&&!v.isCancelled){ this.update(id,{isCancelled:true}); ids.push(id);} }); return ids; }
    setCollapsed(c){ if(this.isCollapsed!==c){ this.isCollapsed=c; this.emit('collapseChanged',c);} }
  }

  class DownloadManagerUI {
    constructor(config={}){ this.config=config; this.panel=null; this.elements={}; }
    create(){ if(this.panel) return this.panel; const panel=document.createElement('div'); panel.id='vimeo-download-manager'; panel.style.cssText=this.panelStyles(); panel.innerHTML=this.panelHTML(); document.body.appendChild(panel); this.panel=panel; this.cache(); this.bind(); return panel; }
    panelStyles(){ const isSmall=innerWidth<500; const w=isSmall?Math.min(innerWidth-40,340):380; const maxH=Math.min(innerHeight-80,500); return `position:fixed;top:20px;right:20px;width:${w}px;max-height:${maxH}px;background:#1b1b1b;border:2px solid ${ACCENT};border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,0.5);z-index:2147483647;color:#fff;overflow:hidden;overflow-x:hidden;transform:translateX(100%);opacity:0;transition:all .3s cubic-bezier(.4,0,.2,1);font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;font-size:13px;box-sizing:border-box;` }
    panelHTML(){ const maxH=Math.min(innerHeight-80,500)-50; return `
      <div id="vimeo-dm-header" style="background:linear-gradient(135deg,#333,#222);color:#fff;padding:8px 12px;display:flex;justify-content:space-between;align-items:center;flex-wrap:nowrap;gap:8px;font-weight:700;border-bottom:1px solid #444;user-select:none">
        <div id="vimeo-dm-title" style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">📥 Downloads (0 active)</div>
        <div style="display:flex;gap:8px;align-items:center;flex-shrink:0;white-space:nowrap">
          <button id="vimeo-dm-cancel-all" title="Cancel all active downloads" style="background:#d32f2f;border:none;color:#fff;padding:4px 8px;border-radius:4px;cursor:pointer;font-size:11px;display:none;white-space:nowrap">Cancel All</button>
          <button id="vimeo-dm-clear" title="Clear completed" style="background:${ACCENT};border:none;color:#fff;padding:4px 8px;border-radius:4px;cursor:pointer;font-size:11px;white-space:nowrap">Clear</button>
          <button id="vimeo-dm-collapse" title="Collapse" style="background:rgba(255,255,255,.1);border:none;color:#fff;width:20px;height:20px;border-radius:3px;cursor:pointer">−</button>
        </div>
      </div>
      <div id="vimeo-dm-content" style="max-height:${maxH}px;overflow-y:auto;overflow-x:hidden;scrollbar-width:thin;scrollbar-color:#666 transparent;background:#1b1b1b"></div>
      <style>
        #vimeo-dm-content::-webkit-scrollbar{width:6px}
        #vimeo-dm-content::-webkit-scrollbar-track{background:#1b1b1b}
        #vimeo-dm-content::-webkit-scrollbar-thumb{background:#666;border-radius:3px}
        #vimeo-dm-content::-webkit-scrollbar-thumb:hover{background:#888}
      </style>`; }
    cache(){ this.elements.header=this.panel.querySelector('#vimeo-dm-header'); this.elements.title=this.panel.querySelector('#vimeo-dm-title'); this.elements.content=this.panel.querySelector('#vimeo-dm-content'); this.elements.clearBtn=this.panel.querySelector('#vimeo-dm-clear'); this.elements.collapseBtn=this.panel.querySelector('#vimeo-dm-collapse'); this.elements.cancelAllBtn=this.panel.querySelector('#vimeo-dm-cancel-all'); }
    bind(){ if(this.elements.header){ this.elements.header.addEventListener('click',(e)=>{ if(e.target.tagName!=='BUTTON'){ this.toggleCollapsed(); }}); }
      if(this.elements.collapseBtn){ this.elements.collapseBtn.addEventListener('click',(e)=>{ e.stopPropagation(); this.toggleCollapsed(); }); }
      if(this.elements.clearBtn){ this.elements.clearBtn.addEventListener('click',(e)=>{ e.stopPropagation(); this.onClear && this.onClear(); }); }
      if(this.elements.cancelAllBtn){ this.elements.cancelAllBtn.addEventListener('click',(e)=>{ e.stopPropagation(); this.onCancelAll && this.onCancelAll(); }); }
      if(this.elements.content){ this.elements.content.addEventListener('click',(e)=>{ const t=e.target; if(t.classList.contains('cancel-download-btn')){ const id=t.getAttribute('data-download-id'); e.stopPropagation(); this.onCancel && this.onCancel(id); } if(t.classList.contains('remove-download-btn')){ const id=t.getAttribute('data-download-id'); e.stopPropagation(); this.onRemove && this.onRemove(id); } }); }
    }
    toggleCollapsed(){ const content=this.elements.content; if(!content) return; const collapsed=content.style.display==='none'; content.style.display=collapsed?'block':'none'; this.elements.collapseBtn.textContent=collapsed?'−':'+'; }
    showPanel(){ this.panel.style.transform='translateX(0)'; this.panel.style.opacity='1'; }
    hidePanel(){ this.panel.style.transform='translateX(100%)'; this.panel.style.opacity='0'; }
    updateHeader(stats){ this.elements.title.textContent=`📥 Downloads ${stats.active>0?`(${stats.active} active)`:'(none)'}`; this.elements.cancelAllBtn.style.display=stats.active>1?'inline-block':'none'; }
    buildSkeleton(item,downloadId){ // header row
      const header=document.createElement('div'); header.style.cssText='display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:6px;';
      const left=document.createElement('div'); left.style.cssText='flex:1;min-width:0;';
      const title=document.createElement('div'); title.dataset.role='title'; title.style.cssText='font-weight:500;color:#fff;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;'; left.appendChild(title);
      const action=document.createElement('button'); action.dataset.role='action'; action.setAttribute('data-download-id',downloadId); action.className='cancel-download-btn'; action.textContent='STOP'; action.style.cssText='background:#d32f2f;border:none;color:#fff;font-size:10px;cursor:pointer;padding:2px 6px;border-radius:3px;margin-left:8px;flex-shrink:0;transition:all .2s ease;font-weight:500;'; action.onmouseover=function(){this.style.background='#b71c1c'}; action.onmouseout=function(){this.style.background='#d32f2f'}; header.appendChild(left); header.appendChild(action);
      // progress
      const pw=document.createElement('div'); pw.style.cssText='margin-bottom:6px;'; const track=document.createElement('div'); track.style.cssText='background:#333;border-radius:10px;height:4px;overflow:hidden;'; const fill=document.createElement('div'); fill.dataset.role='progress-fill'; fill.style.cssText=`background:${ACCENT};height:100%;width:0%;transition:all .3s ease;`; track.appendChild(fill); pw.appendChild(track);
      // info row
      const info=document.createElement('div'); info.style.cssText='display:flex;justify-content:space-between;align-items:center;font-size:11px;color:#ccc;'; const percent=document.createElement('span'); percent.dataset.role='percent'; percent.textContent='0%'; const details=document.createElement('span'); details.dataset.role='details'; details.style.cssText='text-align:right;flex:1;margin-left:8px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;'; details.textContent='Starting...'; info.appendChild(percent); info.appendChild(details);
      item.appendChild(header); item.appendChild(pw); item.appendChild(info);
    }
    ensureItem(id,info){ let item=this.elements.content.querySelector(`#download-item-${id}`); const isNew=!item; if(!item){ item=document.createElement('div'); item.id=`download-item-${id}`; item.style.cssText='padding:8px 12px;border-bottom:1px solid #333;background:#1b1b1b;transition:all .3s ease;opacity:0;transform:translateY(-10px);'; this.elements.content.appendChild(item); this.buildSkeleton(item,id); requestAnimationFrame(()=>{ item.style.opacity='1'; item.style.transform='translateY(0)'; }); }
      this.updateItem(item,info);
    }
    updateItem(item,info){ const pct=Math.round(info.progress||0); const statusRaw=String(info.status||'Downloading...'); const statusLower=statusRaw.toLowerCase(); const awaiting=!!info.awaitingUserInteraction; const completed=!awaiting && (pct>=100||info.isCompleted); const cancelled=info.isCancelled||statusLower.includes('cancel'); const failed=statusLower.includes('failed')||statusLower.includes('error')||statusLower.includes('interrupted'); const queued=statusLower.includes('queue'); const showRemove=completed||cancelled||failed; const filename=info.filename||'Unknown'; const downloaded=info.downloaded||0; const total=info.total||0; const unit=(info.unit||'').toLowerCase(); const format=(b)=>{ if(!b) return '0 B'; const k=1024; const s=['B','KB','MB','GB']; const i=Math.min(s.length-1, Math.floor(Math.log(b)/Math.log(k))); return parseFloat((b/Math.pow(k,i)).toFixed(2))+' '+s[i]; }; const dl=format(downloaded); const tt= total>0?format(total):'Unknown'; const isSeg=unit==='segments';
      const titleEl=item.querySelector('[data-role="title"]'); const action=item.querySelector('[data-role="action"]'); const fill=item.querySelector('[data-role="progress-fill"]'); const percent=item.querySelector('[data-role="percent"]'); const details=item.querySelector('[data-role="details"]');
      if(titleEl){ const pre=failed?'❌':cancelled?'🚫':completed?'✅':awaiting?'⏳':queued?'⏱️':'🎬'; titleEl.style.color=failed?'#f44336':cancelled?'#ff9800':completed?'#4caf50':awaiting?'#ffb300':queued?'#81d4fa':'#fff'; titleEl.textContent=`${pre} ${filename}`; }
      if(action){ action.setAttribute('data-download-id', item.id.replace('download-item-','')); if(showRemove){ action.className='remove-download-btn'; action.textContent='×'; action.title='Remove from list'; action.style.background='none'; action.style.color='#ccc'; action.style.fontSize='14px'; action.onmouseover=function(){this.style.background='#333'; this.style.color='#fff'}; action.onmouseout=function(){this.style.background='none'; this.style.color='#ccc'}; action.disabled=false; action.style.cursor='pointer'; } else { action.className='cancel-download-btn'; action.textContent=awaiting?'WAIT':queued?'QUEUE':'STOP'; action.title=awaiting?'Waiting for Save As... (close dialog to continue)':queued?'Queued download (click to cancel)':'Cancel active download'; action.style.background=awaiting?'#ffa000':queued?'#0277bd':'#d32f2f'; action.style.color='#fff'; action.style.fontSize='10px'; action.onmouseover=function(){this.style.background=awaiting?'#ff8f00':queued?'#01579b':'#b71c1c'}; action.onmouseout=function(){this.style.background=awaiting?'#ffa000':queued?'#0277bd':'#d32f2f'}; if(awaiting){ action.disabled=true; action.style.cursor='default'; } else { action.disabled=false; action.style.cursor='pointer'; } } }
      if(fill){ const fillColor = failed ? '#f44336' : cancelled ? '#ff9800' : completed ? '#4caf50' : awaiting ? '#ffa000' : queued ? '#0277bd' : ACCENT; fill.style.width=`${pct}%`; fill.style.background = fillColor; }
      if(percent) percent.textContent = queued && pct <= 0 ? 'Queued' : `${pct}%`;
      if(details){ let detailText;
        if (awaiting) {
          detailText = statusRaw || 'Waiting for Save As...';
        } else if (queued) {
          detailText = statusRaw || 'Queued';
        } else if (isSeg) {
          detailText = statusRaw;
        } else {
          const sizeText = total > 0 ? `${dl} / ${tt}` : dl;
          detailText = statusRaw ? `${statusRaw} • ${sizeText}` : sizeText;
        }
        details.textContent = detailText.trim();
      }
    }
    render(stats,map){ this.updateHeader(stats); map.forEach((info,id)=>this.ensureItem(id,info)); const ids=new Set([...map.keys()].map(String)); this.elements.content.querySelectorAll('[id^="download-item-"]')?.forEach(n=>{ const id=n.id.replace('download-item-',''); if(!ids.has(id)) n.remove(); }); }
  }

  class DownloadManager { 
    constructor(config={}){
      this.config=config;
      this.state=new DownloadManagerState(config);
      this.ui=new DownloadManagerUI(config);
      this.autoTimer=null;
      this._suppressedIds=new Set();
      this._suppressTimers=new Map();
      this._autoRemoveTimers=new Map();
      const autoHide = config?.autoHideAfterComplete;
      const uiAutoHide = config?.ui?.autoHideAfterComplete;
      const resolved = autoHide ?? uiAutoHide;
      this.autoHideMs = typeof resolved === 'number' ? resolved : 0;
      const delayOption = config?.behavior?.autoRemoveDelayMs ?? config?.autoRemoveDelayMs;
      this.autoRemoveDelayMs = Number.isFinite(delayOption) ? Number(delayOption) : 2500;
      this.bind();
    }
    initialize(){ this.ui.create(); this.updateUI(); }
    bind(){
      const u=()=>this.updateUI();
      ['downloadAdded','downloadRemoved','stateChanged','downloadCancelled'].forEach(ev=>this.state.on(ev,u));
      // Auto-remove after state has the completed flag
      this.state.on('downloadUpdated', (id, info) => {
        try {
          const s = (info?.status||'').toLowerCase();
          const awaiting = !!info?.awaitingUserInteraction;
          const failed = s.includes('failed') || s.includes('error') || s.includes('interrupted');
          const done = !awaiting && (info?.isCompleted || info?.isCancelled || failed || ((info?.progress ?? 0) >= 100));
          if (!done) { this.clearAutoRemove(id); u(); return; }
          if (awaiting) { this.clearAutoRemove(id); u(); return; }
          this.scheduleAutoRemove(id);
        } catch { u(); }
      });
      this.ui.onClear=()=>this.clearCompleted();
      this.ui.onCancelAll=()=>this.cancelAll();
      this.ui.onCancel=(id)=>this.cancel(id);
      this.ui.onRemove=(id)=>this.remove(id);
    }
    show(){ if(!this.ui.panel) this.initialize(); this.ui.showPanel(); this.state.setCollapsed(false); }
    hide(){ if(!this.ui.panel) return; this.ui.hidePanel(); this.state.setCollapsed(true); }
    _suppress(id,ms=4000){ try{ const key=String(id); this._suppressedIds.add(key); const prev=this._suppressTimers.get(key); if(prev) clearTimeout(prev); const t=setTimeout(()=>{ this._suppressedIds.delete(key); this._suppressTimers.delete(key); }, Math.max(500,ms)); this._suppressTimers.set(key,t);}catch{} }
    async showDownloadProgress(id,filename,downloaded=0,total=0,progress=0,status='Downloading...',options={}){ const awaiting=!!options.awaitingUserInteraction; if(!this.ui.panel) this.initialize(); if(!awaiting && this.ui.panel.style.opacity==='0') this.show(); const statusStr=String(status||'').toLowerCase(); const terminal=statusStr.includes('cancelled')||statusStr.includes('canceled')||statusStr.includes('failed')||statusStr.includes('error')||statusStr.includes('interrupted')||statusStr.includes('completed')||(Number(progress)>=100 && !awaiting); if(this._suppressedIds.has(String(id))){ if(terminal){ try{ await this.remove(id,{silent:true}); }catch{} } return; } const ex=this.state.get(id); const unitOption=typeof options.unit==='string'&&options.unit.trim().length>0?options.unit.trim():(ex&&ex.unit?ex.unit:undefined); const payload={ filename, downloaded,total,progress,status, awaitingUserInteraction:awaiting }; if(unitOption) payload.unit=unitOption; if(ex){ await this.state.update(id,payload); } else { if(statusStr.includes('cancelled')||statusStr.includes('canceled')) { this.updateUI(); return; } await this.state.add(id,payload); } this.updateUI(); }
    clearAutoRemove(id){
      const key=String(id);
      const timer=this._autoRemoveTimers.get(key);
      if(timer){ clearTimeout(timer); this._autoRemoveTimers.delete(key); }
    }
    scheduleAutoRemove(id){
      const key=String(id);
      this.clearAutoRemove(key);
      const delay = Number.isFinite(this.autoRemoveDelayMs) ? Math.max(0, this.autoRemoveDelayMs) : 0;
      if (delay <= 0) {
        setTimeout(() => { this.remove(id).catch(()=>{}); }, 0);
        return;
      }
      const timer=setTimeout(async () => {
        this._autoRemoveTimers.delete(key);
        try { await this.remove(id); } catch {}
        try { const st=this.state.stats(); if(st.total===0) this.hide(); } catch {}
        this.updateUI();
      }, delay);
      this._autoRemoveTimers.set(key,timer);
    }
    async remove(id,options={}){ this.clearAutoRemove(id); await this.state.remove(id); if(!options?.silent){ try{ chrome.runtime.sendMessage({ action:'downloadManagerRemoveEntries', downloadIds:[String(id)] }); }catch{} } this.updateUI(); }
    async cancel(id){ this._suppress(id); await this.state.update(id,{ isCancelled:true }); this.updateUI(); try{ chrome.runtime.sendMessage({ action:'cancelDownload', downloadId:id }); }catch{} }
    async cancelAll(){
      try{ chrome.runtime.sendMessage({ action:'cancelAllDownloads' }); }catch{}
      const ids=this.state.cancelAll();
      this.updateUI();
    }
    async clearCompleted(){ const ids=[]; this.state.getAll().forEach((info,id)=>{ const s=(info.status||'').toLowerCase(); if(info.isCompleted||info.isCancelled||s.includes('failed')||s.includes('error')||s.includes('interrupted')) ids.push(id); }); for(const id of ids){ await this.state.remove(id); } if(ids.length>0){ try{ chrome.runtime.sendMessage({ action:'downloadManagerRemoveEntries', downloadIds: ids.map(String) }); }catch{} } this.updateUI(); }
    scheduleAutoHide(stats){
      try {
        if (!this.ui || !this.ui.panel) return;
        const hasActive = !!(stats && stats.active>0);
        const hasAwaiting = !!(stats && (stats.awaiting||0)>0);
        if (hasActive) {
          if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer=null; }
          return;
        }
        if (hasAwaiting) {
          if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer=null; }
          return;
        }
        // Only schedule if there are items in the list
        const total = stats?.total || 0;
        if (total === 0) {
          if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer=null; }
          this.hide();
          return;
        }
        if (this.autoHideMs <= 0) {
          if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
          return;
        }
        if (this.autoTimer) return; // already scheduled
        this.autoTimer = setTimeout(async () => {
          this.autoTimer=null;
          try {
            const st = this.state.stats();
            if (!st.hasActive && st.total === 0) this.hide();
          } catch {}
        }, this.autoHideMs);
      } catch {}
    }
    updateUI(){ const st=this.state.stats(); this.ui.render(st, this.state.getAll()); this.scheduleAutoHide(st); }
  }

  function createModularDownloadManager(){ if(window.globalDownloadManager) return window.globalDownloadManager; const mgr=new DownloadManager(); mgr.initialize(); window.globalDownloadManager=mgr; return mgr; }
  function createCompatibilityLayer(manager){ const activeDownloads=new Map(); manager.state.on('downloadAdded',(id,info)=>activeDownloads.set(id,info)); manager.state.on('downloadUpdated',(id,info)=>activeDownloads.set(id,info)); manager.state.on('downloadRemoved',(id)=>activeDownloads.delete(id)); return { activeDownloads, showDownloadManager:()=>manager.show(), hideDownloadManager:()=>manager.hide(), toggleDownloadManager:()=>{ manager.state.setCollapsed(!manager.state.isCollapsed); manager.state.isCollapsed?manager.hide():manager.show(); }, showDownloadProgress:(...a)=>manager.showDownloadProgress(...a), hideDownloadProgress:(id)=>manager.remove(id), cancelActiveDownload:(id)=>manager.cancel(id), clearCompletedDownloads:()=>manager.clearCompleted() } }

  try{ window.createModularDownloadManager=createModularDownloadManager; window.createCompatibilityLayer=createCompatibilityLayer; }catch{}

  // Ensure a manager exists for top-level pages
  try { if (!window.globalDownloadManager) window.globalDownloadManager = createModularDownloadManager(); } catch {}

  // Accept messages from background in top frame to drive the UI
  try {
    if (chrome && chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener((message) => {
        try {
          if (!window.globalDownloadManager) window.globalDownloadManager = createModularDownloadManager();
          if (message && message.action === 'openDownloadManager') {
            window.globalDownloadManager && window.globalDownloadManager.show();
          } else if (message && message.action === 'showDownloadProgress') {
            const { downloadId, filename, downloaded = 0, total = 0, progress = 0, status = 'Downloading...', awaitingUserInteraction = false } = message;
            window.globalDownloadManager && window.globalDownloadManager.showDownloadProgress(
              String(downloadId),
              filename || 'Video',
              downloaded,
              total,
              progress,
              status,
              { awaitingUserInteraction: !!awaitingUserInteraction, ...(typeof message.unit === 'string' && message.unit.trim().length>0 ? { unit: message.unit.trim() } : {}) }
            );
          } else if (message && message.action === 'hideDownloadProgress') {
            const { downloadId } = message;
            if (downloadId && window.globalDownloadManager) {
              window.globalDownloadManager.remove(String(downloadId), { silent: true });
            }
          }
        } catch {}
      });
    }
  } catch {}

  // Cross-tab synchronization via chrome.storage (background is the single writer)
  try {
    const STORAGE_KEY = 'downloadManagerGlobalState';

    async function hydrateFromStorage() {
      if (!window.globalDownloadManager) window.globalDownloadManager = createModularDownloadManager();
      const dm = window.globalDownloadManager;
      if (!dm) return;
      try {
        const result = await chrome.storage.local.get([STORAGE_KEY]);
        const state = result && result[STORAGE_KEY];
        const downloads = (state && state.downloads) || {};

        // Build a set of current ids from storage
        const idsFromStorage = new Set(Object.keys(downloads));

        // Remove any local entries not present in storage anymore
        try {
          const current = dm.state && dm.state.getAll ? dm.state.getAll() : new Map();
          current.forEach((info, id) => {
            if (!idsFromStorage.has(String(id))) {
              try {
                if (dm.removeDownloadItem) {
                  dm.removeDownloadItem(String(id), { silent: true });
                } else {
                  dm.remove(String(id), { silent: true });
                }
              } catch {}
            }
          });
        } catch {}

        // Upsert storage entries
        for (const [id, info] of Object.entries(downloads)) {
          dm.showDownloadProgress(
            String(id),
            info.filename || 'Video',
            Number(info.downloaded||0),
            Number(info.total||0),
            Number(info.progress||0),
            String(info.status||'Downloading...'),
            {
              awaitingUserInteraction: !!info.awaitingUserInteraction,
              ...(typeof info.unit === 'string' && info.unit.trim().length>0 ? { unit: info.unit.trim() } : {}),
            }
          );
        }
      } catch {}
    }

    // Initial hydrate and subscribe for changes
    try { hydrateFromStorage(); } catch {}
    if (chrome && chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        try {
          if (area === 'local' && changes && changes[STORAGE_KEY]) {
            hydrateFromStorage();
          }
        } catch {}
      });
    }
  } catch {}
})();

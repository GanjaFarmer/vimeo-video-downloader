// Content script for Vimeo video downloader (refactored, backwards-compatible)
console.log("Vimeo downloader content script loaded");

/* -------------------------------------------
 * Tiny utils (pure + defensive)
 * ----------------------------------------- */
const U = (() => {
  const toStr = (v) => (v == null ? "" : String(v));
  const isNum = (v) => typeof v === "number" && Number.isFinite(v);
  const isObj = (v) => v && typeof v === "object";
  const first = (arr) => (Array.isArray(arr) && arr.length ? arr[0] : null);
  const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
  const safeJson = (s) => { try { return JSON.parse(s); } catch { return null; } };
  const pick = (obj, keys) => keys.reduce((o, k) => ((o[k] = obj?.[k] ?? null), o), {});
  const qs = (sel, root = document) => root.querySelector(sel);
  const qsa = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o || {}, k);
  const once = (fn) => { let ran = false; let val; return (...a) => (ran ? val : ((ran = true), (val = fn(...a)))); };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const parseUrl = (u, base) => { try { return new URL(u, base || document.location.origin); } catch { return null; } };
  const cleanAmp = (u) => toStr(u).replace(/&amp;/g, "&");
  const chooseFromCdns = (cdnsObj = {}, preferred) => {
    if (!isObj(cdnsObj)) return null;
    const pref = preferred && cdnsObj[preferred];
    const items = pref ? [pref] : Object.values(cdnsObj || {});
    for (const c of items) {
      if (c?.url) return c.url;
      if (c?.avc_url) return c.avc_url;
    }
    return null;
  };
  const mapProgressive = (arr) =>
    (Array.isArray(arr) ? arr : []).map((s) => ({
      url: s?.url || null,
      quality: s?.quality || null,
      width: s?.width || null,
      height: s?.height || null,
      mime: s?.mime || null,
      fps: s?.fps || null,
      profile: s?.profile || null,
    })).filter((x) => x.url);

  return {
    toStr, isNum, isObj, first, clamp, safeJson, pick, qs, qsa, has, once, sleep,
    parseUrl, cleanAmp, chooseFromCdns, mapProgressive
  };
})();

/* -------------------------------------------
 * Debug helpers (names preserved)
 * ----------------------------------------- */
function debugDOMContents() {
  console.log("🔍 DEBUG: Analyzing DOM contents...");
  // NOTE: querySelectorAll("[data-*]") doesn't match anything in CSS.
  // We keep behavior but make a best-effort scan for data-* attributes.
  const allEls = U.qsa("*");
  const elementsWithData = allEls.filter((el) => [...el.attributes].some((a) => a.name.startsWith("data-")));
  console.log("📊 Elements with data attributes:", elementsWithData.length);

  elementsWithData.slice(0, 10).forEach((el, idx) => {
    const dataAttrs = {};
    for (const attr of el.attributes) if (attr.name.startsWith("data-")) dataAttrs[attr.name] = attr.value;
    console.log(`📊 Element ${idx + 1}:`, el.tagName, el.className, dataAttrs);
  });

  const scripts = U.qsa("script");
  console.log("📊 Script tags found:", scripts.length);
  scripts.forEach((s, idx) => {
    const t = s.textContent || "";
    if (t.includes("video") && idx < 5) console.log(`📊 Script ${idx + 1} (video-related):`, t.substring(0, 200));
  });

  console.log("📊 window.vimeo:", window.vimeo);
  console.log("📊 window.playerConfig:", window.playerConfig);
  console.log("📊 window.bootstrap_data:", window.bootstrap_data);
  console.log("📊 Page URL:", window.location.href);
  console.log("📊 Page Title:", document.title);
}

/* -------------------------------------------
 * Duration parsing (name preserved)
 * ----------------------------------------- */
function parseDuration(duration) {
  if (!duration) return null;
  if (typeof duration === "number") return duration;
  if (typeof duration === "string" && duration.startsWith("PT")) {
    const m = duration.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?/);
    if (m) {
      const h = parseInt(m[1]) || 0;
      const mi = parseInt(m[2]) || 0;
      const s = parseFloat(m[3]) || 0;
      return Math.floor(h * 3600 + mi * 60 + s);
    }
  }
  return null;
}

/* -------------------------------------------
 * Core extraction pieces
 * ----------------------------------------- */
function extractFromFiles(files = {}) {
  const out = {};
  if (files.hls && files.hls.cdns) {
    const hlsUrl = U.chooseFromCdns(files.hls.cdns, files.hls.default_cdn);
    if (hlsUrl) {
      out.hlsUrl = hlsUrl;
      out.hlsConfig = {
        defaultCdn: files.hls.default_cdn || null,
        separateAV: !!files.hls.separate_av,
        cdns: files.hls.cdns,
      };
      console.log("✅ Found HLS URL:", out.hlsUrl);
    } else {
      console.log("❌ No HLS URL found in CDNs:", files.hls.cdns);
    }
  } else {
    console.log("❌ No HLS data found in files.hls");
  }

  if (Array.isArray(files.progressive)) {
    out.progressiveUrls = U.mapProgressive(files.progressive);
    console.log("✅ Found progressive URLs:", out.progressiveUrls.length);
    console.log("📋 Progressive URLs:", out.progressiveUrls);
  } else {
    console.log("❌ No progressive URLs found");
  }

  if (files.dash && files.dash.cdns) {
    const dashUrl = U.chooseFromCdns(files.dash.cdns, files.dash.default_cdn);
    if (dashUrl) {
      out.dashUrl = dashUrl;
      console.log("✅ Found DASH URL:", out.dashUrl);
    } else {
      console.log("❌ No DASH URL found in CDNs:", files.dash.cdns);
    }
  } else {
    console.log("❌ No DASH data found in files.dash");
  }
  return out;
}

function extractFromPlayerConfigLike(playerConfig, base = {}) {
  if (!playerConfig?.video) return null;

  const v = playerConfig.video;
  const info = {
    ...base,
    id: v.id ? String(v.id) : null,
    title: v.title || null,
    duration: v.duration || null,
    thumbnail:
      v.thumbnail_url ||
      playerConfig.request?.thumb_preview?.url ||
      null,
    owner: v.owner ? v.owner.name : null,
    method: base.method || "player_config_extraction",
  };

  if (playerConfig.request?.thumb_preview) {
    const tp = playerConfig.request.thumb_preview;
    info.thumbPreview = {
      url: tp.url, height: tp.height, width: tp.width,
      frameHeight: tp.frame_height, frameWidth: tp.frame_width,
      columns: tp.columns, frames: tp.frames
    };
  }

  if (playerConfig.request?.files) {
    const add = extractFromFiles(playerConfig.request.files);
    Object.assign(info, add);
  } else {
    console.log("❌ CRITICAL: No files object found in playerConfig.request!");
    console.log("📋 playerConfig.request structure:", playerConfig.request);
    // Deep scan for 'files'
    (function deepScan(obj, path = "") {
      for (const [k, val] of Object.entries(obj || {})) {
        const p = path ? `${path}.${k}` : k;
        if (k === "files" && U.isObj(val)) console.log(`🔍 Found 'files' at path: ${p}`, val);
        if (U.isObj(val)) deepScan(val, p);
      }
    })(playerConfig);
  }

  if (info.id) {
    console.log("✅ Successfully extracted from playerConfig:", {
      id: info.id, title: info.title,
      hasHls: !!info.hlsUrl,
      hasProgressive: !!info.progressiveUrls?.length,
      hasDash: !!info.dashUrl,
    });
    return info;
  }
  return null;
}

function extractFromVimeoConfig(vimeoConfig, base = {}) {
  if (!vimeoConfig?.video) return null;
  const v = vimeoConfig.video;
  const info = {
    ...base,
    id: v.id ? String(v.id) : null,
    title: v.title || null,
    duration: v.duration || null,
    thumbnail: v.thumbnail_url || null,
    owner: v.owner ? v.owner.name : null,
    method: "vimeo_config_extraction",
  };
  return info.id ? info : null;
}

function parseInlinePlayerConfigFromScripts() {
  const scripts = U.qsa("script");
  for (const script of scripts) {
    const t = script.textContent || "";
    // Try window.playerConfig assignment
    const m = t.match(/window\.playerConfig\s*=\s*({.+?});/s);
    if (m) {
      const parsed = U.safeJson(m[1]);
      if (parsed?.video?.id) return parsed;
    }
  }
  return null;
}

function parseOtherEmbeddedDataFromScripts() {
  const patterns = [
    /window\.vimeo\s*=\s*({.+?});/s,
    /vimeo\.config\s*=\s*({.+?});/s,
    /bootstrap_data\s*=\s*({.+?});/s,
    /"video":\s*({[^}]+})/s,
    /"clip":\s*({[^}]+})/s,
  ];
  const scripts = U.qsa("script");
  for (const script of scripts) {
    const t = script.textContent || "";
    for (const p of patterns) {
      const m = t.match(p);
      if (m) {
        const data = U.safeJson(m[1]);
        if (!data) continue;
        const videoData = data.video || data.clip || data;
        if (videoData?.id) {
          return {
            id: String(videoData.id),
            title: videoData.title || videoData.name || null,
            duration: videoData.duration || null,
            thumbnail: videoData.thumbnail_url || videoData.thumbnail || null,
            owner: videoData.owner ? videoData.owner.name : null,
            method: "bootstrap_data_extraction",
          };
        }
      }
    }
  }
  return null;
}

function extractFromJsonLd() {
  const tags = U.qsa('script[type="application/ld+json"]');
  const coerceVideo = (obj) => {
    if (!obj || typeof obj !== 'object') return null;
    // Allow @type to be string or array
    const type = obj['@type'];
    const isVideo = (Array.isArray(type) ? type : [type]).some((t) => String(t || '').toLowerCase() === 'videoobject');
    const v = isVideo ? obj : (obj.video && typeof obj.video === 'object' ? obj.video : null);
    if (!v) return null;
    const url = v.url || v.embedUrl || null;
    const idMatch = (url || '').match(/(\d{5,})/);
    const id = idMatch ? String(idMatch[1]) : null;
    if (!id) return null;
    const thumb = v.thumbnailUrl || (v.thumbnail && v.thumbnail.url) || null;
    const duration = v.duration ? parseDuration(v.duration) : null;
    return {
      id,
      title: v.name || v.title || null,
      duration,
      thumbnail: thumb,
      description: v.description || null,
      embedUrl: v.embedUrl || null,
      url: v.url || null,
      method: 'json_ld_extraction',
    };
  };
  for (const script of tags) {
    const raw = script.textContent || '';
    const data = U.safeJson(raw);
    if (!data) continue;
    // Handle array payloads or @graph
    const candidates = [];
    if (Array.isArray(data)) candidates.push(...data);
    else candidates.push(data);
    const graph = candidates.find((o) => o && Array.isArray(o['@graph']));
    if (graph) candidates.push(...graph['@graph']);
    for (const obj of candidates) {
      const info = coerceVideo(obj);
      if (info && info.id) return info;
    }
    // Fallback: if the root data maps to video via .video
    const fallback = coerceVideo(data);
    if (fallback && fallback.id) return fallback;
  }
  return null;
}

function extractFromDom(url, base = {}) {
  const info = {
    ...base,
    method: base.method || "page_extraction",
  };

  const videoId = (url.match(/(?:video\/)?(\d+)/) || [])[1];
  if (videoId) {
    info.id = videoId;
    console.log("✅ Extracted video ID from URL:", videoId);
  }

  // Data-* driven selectors
  const dataSelectors = [
    "[data-video-id]",
    "[data-clip-id]",
    "[data-vimeo-id]",
    info.id ? `[data-id*="${info.id}"]` : null,
  ].filter(Boolean);

  for (const sel of dataSelectors) {
    const el = U.qs(sel);
    if (!el) continue;
    console.log("✅ Found element with data attributes:", el);
    info.id ||= el.dataset.videoId || el.dataset.clipId || el.dataset.vimeoId || el.dataset.id || null;
    if (el.dataset.title) info.title = el.dataset.title;
    if (el.dataset.duration) info.duration = parseInt(el.dataset.duration) || info.duration || null;
    info.thumbnail ||= el.dataset.thumb || el.dataset.thumbnail || null;
    info.owner ||= el.dataset.owner || el.dataset.uploader || null;
  }

  // Title
  if (!info.title) {
    const titleSelectors = [
      'h1[class*="title"]', ".video-title", ".clip-title", '[data-testid="title"]', "h1", ".title",
    ];
    for (const sel of titleSelectors) {
      const el = U.qs(sel);
      if (el?.textContent?.trim()) { info.title = el.textContent.trim(); break; }
    }
  }

  // Owner
  if (!info.owner) {
    const ownerSelectors = [
      '[data-testid="owner"]', ".video-owner", ".uploader", 'a[href^="/"][class*="owner"]', 'a[href^="/"][class*="user"]',
    ];
    for (const sel of ownerSelectors) {
      const el = U.qs(sel);
      if (el?.textContent?.trim()) { info.owner = el.textContent.trim(); break; }
    }
  }

  // Description
  if (!info.description) {
    const descSelectors = [
      '[data-testid="description"]', ".video-description", ".clip-description", ".description",
    ];
    for (const sel of descSelectors) {
      const el = U.qs(sel);
      if (el?.textContent?.trim()) { info.description = el.textContent.trim(); break; }
    }
  }

  // OG/meta fallbacks
  if (!info.title) {
    const ogT = U.qs('meta[property="og:title"]');
    if (ogT?.content) info.title = ogT.content;
  }
  if (!info.description) {
    const ogD = U.qs('meta[property="og:description"]');
    if (ogD?.content) info.description = ogD.content;
  }
  if (!info.title) {
    info.title = (document.title || "").replace(" on Vimeo", "").trim() || (info.id ? `Vimeo Video ${info.id}` : "Vimeo Video");
  }

  // Thumbnail discovery (consolidated)
  const thumbSelectors = [
    'meta[property="og:image"]', 'meta[name="twitter:image"]',
    ".ContentAreaBackground_module_img__5e37c38e", ".ContentAreaBackground_module_img",
    "[data-thumb]", "[data-thumbnail]", "[data-preview]", "[data-background-image]",
    ".vp-preview[data-thumb]", ".VideoThumbnail_module_videoThumbnail__d1b35579[data-thumb]",
    ".video-thumbnail[data-thumb]", 'img[alt*="thumbnail"]', 'img[alt*="video"]',
    ".video-thumbnail img", ".thumbnail img", "video[poster]",
  ];
  const extractThumb = () => {
    for (const sel of thumbSelectors) {
      const el = U.qs(sel);
      if (!el) continue;
      let u = el.content || el.poster || el.src || el.getAttribute?.("src");
      u ||= el.dataset?.thumb || el.dataset?.thumbnail || el.dataset?.preview || el.dataset?.backgroundImage;
      if (!u && el.attributes) {
        for (const a of el.attributes) {
          if (!a.name.startsWith("data-")) continue;
          if (/thumb|image|preview/i.test(a.name)) { u = a.value; break; }
        }
      }
      if (!u && el.style?.backgroundImage) {
        const m = el.style.backgroundImage.match(/url\(["']?([^"')]+)["']?\)/);
        if (m) u = m[1];
      }
      if (u) { info.thumbnail = U.cleanAmp(u); return true; }
    }
    return false;
  };
  if (!extractThumb()) {
    setTimeout(() => { if (!info.thumbnail) extractThumb(); }, 1000);
  }

  // Duration from <video>
  const ve = U.qs("video");
  if (ve?.duration) info.duration = Math.floor(ve.duration);

  // Owner fallback
  if (!info.owner) {
    const a = U.qs('a[href^="/"]');
    if (a?.textContent) info.owner = a.textContent.trim();
  }

  return info.id ? info : null;
}

/* -------------------------------------------
 * Public: extractVideoInfo (name preserved)
 * ----------------------------------------- */
function extractVideoInfo(url = window.location.href) {
  if (!url.includes("vimeo.com")) return null;

  debugDOMContents();
  console.log("🔍 Starting video info extraction with enhanced methods...");

  console.log("🔍 DEBUG CHECK:");
  console.log("- window.playerConfig exists:", !!window.playerConfig);
  console.log("- window.playerConfig.video exists:", !!(window.playerConfig && window.playerConfig.video));
  console.log("- window.playerConfig.request exists:", !!(window.playerConfig && window.playerConfig.request));
  if (window.playerConfig) console.log("- window.playerConfig keys:", Object.keys(window.playerConfig));

  let base = {
    id: null, title: null, url, isVimeoVideo: true, duration: null,
    thumbnail: null, description: null, owner: null, method: "page_extraction",
  };

  // 1) playerConfig on window
  if (window.playerConfig?.video) {
    const info = extractFromPlayerConfigLike(window.playerConfig, base);
    if (info?.id) return info;
  } else {
    console.log("❌ window.playerConfig not available or missing video data");
  }

  // 2) window.vimeo?.config
  if (window.vimeo?.config) {
    const info = extractFromVimeoConfig(window.vimeo.config, base);
    if (info?.id) return info;
  }

  // 3) Inline script: window.playerConfig = {...}
  const inlinePC = parseInlinePlayerConfigFromScripts();
  if (inlinePC?.video?.id) {
    const info = extractFromPlayerConfigLike(inlinePC, { ...base, method: "script_player_config_extraction" });
    if (info?.id) return info;
  }

  // 4) Other bootstrap-like embeds
  const other = parseOtherEmbeddedDataFromScripts();
  if (other?.id) {
    console.log("✅ Found video data from bootstrap script:", { id: other.id, title: other.title, method: other.method });
    return { ...base, ...other };
  }

  // 5) JSON-LD
  const jsonLd = extractFromJsonLd();
  if (jsonLd?.id) return { ...base, ...jsonLd };

  // 6) DOM heuristics
  console.log("🔍 Starting comprehensive DOM extraction...");
  const domInfo = extractFromDom(url, base);
  if (domInfo) return domInfo;

  // No usable info → null
  return null;
}

/* -------------------------------------------
 * Content-script messages (original actions preserved)
 * ----------------------------------------- */
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === "getVideoInfo") {
    console.log("🔔 Content script received getVideoInfo request for:", request.url || window.location.href);

    const attemptExtraction = (retryCount = 0) => {
      try {
        console.log(`🔄 Content script extraction attempt ${retryCount + 1}/5`);
        const videoInfo = extractVideoInfo(request.url || window.location.href);
        console.log("✅ Content script extraction result:", videoInfo);

        const hasDownloadData =
          videoInfo && videoInfo.id && (videoInfo.hlsUrl ||
            (videoInfo.progressiveUrls && videoInfo.progressiveUrls.length > 0) ||
            videoInfo.dashUrl);

        if (hasDownloadData) {
          console.log("✅ Found video with download data:", {
            id: videoInfo.id,
            hasHls: !!videoInfo.hlsUrl,
            hasProgressive: !!videoInfo.progressiveUrls?.length,
            hasDash: !!videoInfo.dashUrl,
          });
          sendResponse({ success: true, data: videoInfo });
        } else if (videoInfo && videoInfo.id && retryCount < 4) {
          const ms = (retryCount + 1) * 500;
          console.log(`⚠️ Found video ID but no download URLs, retrying in ${ms}ms...`);
          setTimeout(() => attemptExtraction(retryCount + 1), ms);
        } else if (retryCount < 4) {
          const ms = (retryCount + 1) * 500;
          console.log(`⚠️ No video info found, retrying in ${ms}ms...`);
          setTimeout(() => attemptExtraction(retryCount + 1), ms);
        } else {
          console.warn("⚠️ Content script exhausted all retries, could not extract video info");
          sendResponse({
            success: false,
            error: {
              name: "ExtractionError",
              message: "Could not extract video information from page after 5 attempts",
              data: videoInfo,
            },
          });
        }
      } catch (error) {
        if (retryCount < 4) {
          const ms = (retryCount + 1) * 500;
          console.warn(`⚠️ Error in extraction attempt ${retryCount + 1}, retrying:`, error);
          setTimeout(() => attemptExtraction(retryCount + 1), ms);
        } else {
          console.error("❌ Error in content script getVideoInfo after all retries:", error);
          sendResponse({
            success: false,
            error: {
              name: error.name || "Error",
              message: error.message || "Unknown error in content script after retries",
              stack: error.stack,
            },
          });
        }
      }
    };

    setTimeout(() => attemptExtraction(0), 100);
    return true; // async
  }

  // === Everything below is kept behaviorally the same; minor micro-tidies only ===

  // Ensure a hidden player.vimeo.com iframe exists (so background can fetch with correct Referer/cookies)
  if (request && request.action === 'ensurePlayerIframe' && request.url) {
    (async () => {
      try {
        const ensure = (src) => new Promise((resolve) => {
          try {
            const raw = U.toStr(src).trim();
            const toPlayerUrl = (u) => {
              const x = U.parseUrl(u);
              if (!x) return u;
              const host = U.toStr(x.host).toLowerCase();
              if (host.includes('player.vimeo.com')) return x.toString();
              if (host.includes('vimeo.com')) {
                let id = null; let hash = x.searchParams.get('h') || null;
                const segs = x.pathname.split('/').filter(Boolean);
                if (segs.length > 0 && /^\d+$/.test(segs[0])) {
                  id = String(segs[0]);
                  if (!hash && segs.length >= 2 && /^[0-9a-zA-Z]{6,}$/.test(segs[1]) && !/^\d+$/.test(segs[1])) hash = segs[1];
                }
                if (id) return `https://player.vimeo.com/video/${id}${hash ? `?h=${hash}` : ''}`;
              }
              return u;
            };
            const url = toPlayerUrl(raw);
            if (!url) return resolve({ ok: false, error: 'empty_url' });
            const bySrc = U.qsa('iframe').find((f) => {
              const s = f.getAttribute('src') || '';
              return s === url || s.startsWith(url);
            });
            if (bySrc) return resolve({ ok: true, created: false });

            const iframe = document.createElement('iframe');
            const buildAutoplayUrl = (u) => {
              const x = U.parseUrl(u); if (!x) return u;
              if (!x.searchParams.has('autoplay')) x.searchParams.set('autoplay', '1');
              if (!x.searchParams.has('muted')) x.searchParams.set('muted', '1');
              if (!x.searchParams.has('playsinline')) x.searchParams.set('playsinline', '1');
              return x.toString();
            };
            const srcUrl = buildAutoplayUrl(url);
            iframe.setAttribute('src', srcUrl);
            iframe.setAttribute('title', 'vimeo-downloader-helper');
            iframe.setAttribute('aria-hidden', 'true');
            iframe.setAttribute('allow', 'autoplay; fullscreen; picture-in-picture; web-share');
            iframe.style.position = 'fixed';
            iframe.style.bottom = '6px';
            iframe.style.right = '6px';
            iframe.style.width = '2px';
            iframe.style.height = '2px';
            iframe.style.opacity = '0.01';
            iframe.style.pointerEvents = 'none';
            iframe.style.zIndex = '2147483647';
            let settled = false;
            const done = () => resolve({ ok: true, created: true });
            const cleanup = () => {
              try { iframe.removeEventListener('load', onLoad); } catch {}
              try { iframe.removeEventListener('error', onError); } catch {}
            };
            const onLoad = () => {
              try {
                const targetOrigin = '*';
                const cw = iframe.contentWindow;
                cw?.postMessage?.({ method: 'setVolume', value: 0 }, targetOrigin);
                cw?.postMessage?.({ method: 'play' }, targetOrigin);
                setTimeout(() => { try { cw?.postMessage?.({ method: 'play' }, targetOrigin); } catch {} }, 500);
                setTimeout(() => { try { cw?.postMessage?.({ method: 'play' }, targetOrigin); } catch {} }, 1500);
                setTimeout(() => { try { cw?.postMessage?.({ method: 'setCurrentTime', value: 1 }, targetOrigin); } catch {} }, 2500);
              } catch {}
              if (!settled) { settled = true; cleanup(); done(); }
            };
            const onError = () => { if (!settled) { settled = true; cleanup(); done(); } };
            iframe.addEventListener('load', onLoad);
            iframe.addEventListener('error', onError);
            (document.body || document.documentElement || document.head).appendChild(iframe);
            setTimeout(() => { if (!settled) { settled = true; cleanup(); done(); } }, 8000);
          } catch (e) {
            resolve({ ok: false, error: String(e && e.message || e) });
          }
        });
        const result = await ensure(request.url);
        return sendResponse && sendResponse({ success: !!result?.ok, created: !!result?.created, error: result?.error || null });
      } catch (e) {
        return sendResponse && sendResponse({ success: false, error: String(e) });
      }
    })();
    return true;
  }

  if (request && request.action === 'scanPerformanceResources') {
    try {
      const entries = performance?.getEntriesByType?.('resource') || [];
      const names = Array.isArray(entries) ? entries.map((e) => String(e?.name || e?.initiatorType || '')).filter(Boolean) : [];
      let seen = []; try { seen = Array.from(window.__VD_PERF_URLS || []); } catch {}
      const union = Array.from(new Set([...names, ...seen]));
      return sendResponse && sendResponse({ success: true, resources: union });
    } catch (e) {
      return sendResponse && sendResponse({ success: false, error: String(e) });
    }
  }

  if (request && request.action === 'startPerfObserver') {
    try {
      if (!window.__VD_PERF_OBS_INSTALLED__) {
        window.__VD_PERF_OBS_INSTALLED__ = true;
        window.__VD_PERF_URLS = window.__VD_PERF_URLS || [];
        const bucket = window.__VD_PERF_URLS;
        const record = (u) => { const s = U.toStr(u); if (s && !bucket.includes(s)) bucket.push(s); };
        try {
          const po = new PerformanceObserver((list) => {
            const ents = list.getEntries() || [];
            for (const e of ents) { record(e?.name || e?.initiatorType || ''); }
          });
          po.observe({ entryTypes: ['resource'] });
          window.__VD_PERF_OBS = po;
        } catch {}
      }
      return sendResponse && sendResponse({ success: true });
    } catch (e) {
      return sendResponse && sendResponse({ success: false, error: String(e) });
    }
  }
});

/* -------------------------------------------
 * Player Overlay Download Button (behavior preserved)
 * ----------------------------------------- */
(function vimeoPlayerOverlayButtons() {
  try {
    const ACCENT = (globalThis.SiteConfig && SiteConfig.COLORS?.brandAccent) || '#15d5ff';
    const BTN_ID = 'vimeo-inline-download-btn';
    let __vimeoIsActivated = false;
    let __vimeoEnforceTimer = null;

    function removeOverlayButtons(root = document) {
      try { root.querySelectorAll(`[id^='${BTN_ID}']`).forEach((el) => { try { el.remove(); } catch {} }); } catch {}
    }
    function readActivationState(triggerScan = false) {
      try {
        chrome.storage?.local?.get?.(['isActivated'], (data) => {
          __vimeoIsActivated = !!(data && data.isActivated);
          if (__vimeoIsActivated && triggerScan) { try { scanAndAttach(document); } catch {} }
          else if (!__vimeoIsActivated) removeOverlayButtons(document);
        });
      } catch {}
    }

    const CONTAINER_SELECTORS = [
      '.player', '.player.js-player', '.player-container', '.player_container', '.vh-player-area',
      "[class*='js-player_container_']", '.js-player', '.vp-video-wrapper', '.vp-player-ui-container', '.vp-video', 'video',
    ];
    const hasInjected = new WeakSet();

    function findCandidateContainers(root = document) {
      const results = new Set();
      for (const sel of CONTAINER_SELECTORS) {
        const nodes = root.querySelectorAll(sel);
        for (const node of nodes) {
          let container = node;
          if (node.matches('video, iframe')) {
            const wrapper = node.closest('#player, .player, .player.js-player, .player-container, .player_container, .vh-player-area, [class*="js-player_container_"], .vp-video-wrapper, .vp-player-ui-container, .vp-video, .sppb-video-block');
            container = wrapper || node.parentElement || node;
          }
          if (container && (container.querySelector('video') ||
              container.querySelector("iframe[src*='player.vimeo.com']") ||
              container.querySelector("iframe[src*='embed.vhx.tv']") ||
              container.matches('video'))) {
            results.add(container);
          }
        }
      }
      return Array.from(results);
    }

    function createButton() {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = BTN_ID + '-' + Math.random().toString(36).slice(2, 7);
      btn.textContent = 'Download';
      btn.title = 'Download this video';
      btn.style.cssText = [
        'position:absolute','top:10px','right:10px','z-index:2147483647','padding:6px 10px','font-size:12px','font-weight:600','line-height:1',
        `background:${ACCENT}`,'color:#fff','border:none','border-radius:6px','box-shadow:0 2px 8px rgba(0,0,0,.35)','cursor:pointer','opacity:0.92',
        'transition:opacity .2s ease, transform .1s ease','user-select:none','pointer-events:auto',
      ].join(';');
      btn.onmouseenter = () => (btn.style.opacity = '1');
      btn.onmouseleave = () => (btn.style.opacity = '0.92');
      btn.onmousedown = () => (btn.style.transform = 'scale(0.98)');
      btn.onmouseup = () => (btn.style.transform = 'scale(1)');
      return btn;
    }

    function findLocalEmbedForContainer(container) {
      try {
        // Support both direct player and event/showcase embeds
        const iframe = container.querySelector(
          "iframe[src*='player.vimeo.com'], iframe[data-large*='player.vimeo.com'], iframe[src*='vimeo.com/event/'], iframe[src*='vimeo.com/showcase/']"
        );
        let src = null; if (iframe) src = iframe.getAttribute('src') || iframe.getAttribute('data-large') || null;
        if (src && /^\/\//.test(src)) src = 'https:' + src;
        let vid = null;
        try { if (src) { const m = src.match(/\/video\/(\d+)/); if (m?.[1]) vid = String(m[1]); } } catch {}
        if (src || vid) {
          return { iframeSrc: src || (vid ? `https://player.vimeo.com/video/${vid}` : null), videoId: vid || null, pageUrl: window.location.href, embedType: 'iframe-local', title: document.title || null };
        }
      } catch {}
      return null;
    }

    // Try to ask any visible Vimeo player for its current video id
    async function probeActiveVideoId(container) {
      try {
        const askFrames = () => {
          const framesInContainer = Array.from(container.querySelectorAll('iframe[src*="player.vimeo.com"]'));
          const framesInDoc = Array.from(document.querySelectorAll('iframe[src*="player.vimeo.com"]'));
          const frames = framesInContainer.length ? framesInContainer : framesInDoc;
          return frames;
        };
        return await new Promise((resolve) => {
          const frames = askFrames();
          if (!frames.length) return resolve(null);
          let settled = false;
          const done = (id) => { if (settled) return; settled = true; try { window.removeEventListener('message', onMsg, true); } catch {} resolve(id ? String(id) : null); };
          const onMsg = (ev) => {
            try {
              if (!ev || !ev.data || typeof ev.data !== 'object') return;
              const tag = (ev.data.event || ev.data.method || '').toString().toLowerCase();
              const val = ev.data.value || ev.data.id || ev.data.videoId || null;
              if (val && tag.includes('getvideoid')) { done(val); }
            } catch {}
          };
          window.addEventListener('message', onMsg, true);
          for (const f of frames) { try { f.contentWindow?.postMessage?.({ method: 'getVideoId' }, '*'); } catch {} }
          setTimeout(() => done(null), 900);
        });
      } catch { return null; }
    }

    function attachButton(container) {
      if (!__vimeoIsActivated) return;
      if (!container || hasInjected.has(container)) return;
      if (container instanceof HTMLVideoElement || container instanceof HTMLIFrameElement) container = container.parentElement || document.body;
      if (container.querySelector(`[id^='${BTN_ID}']`)) { hasInjected.add(container); return; }

      const btn = createButton();
      const localEmbed = findLocalEmbedForContainer(container);

      btn.addEventListener('click', async (ev) => {
        try {
          ev.stopPropagation(); ev.preventDefault();
          btn.disabled = true; const prev = btn.textContent; btn.textContent = 'Starting...';
          try { if (globalThis.globalDownloadManager) globalThis.globalDownloadManager.show(); else chrome.runtime.sendMessage({ action: 'openDownloadManager' }); } catch {}

          const readOttConfig = () => {
            try {
              if (globalThis.OTTData && (globalThis.OTTData.config_url || globalThis.OTTData.player?.config_url)) {
                return globalThis.OTTData.config_url || globalThis.OTTData.player?.config_url || null;
              }
            } catch {}
            try {
              const scripts = Array.from(document.scripts || []);
              for (const scriptEl of scripts) {
                const text = scriptEl?.textContent || scriptEl?.innerText || '';
                if (!text || text.indexOf('window.OTTData') === -1) continue;
                const idx = text.indexOf('window.OTTData');
                const brace = text.indexOf('{', idx);
                if (brace === -1) continue;
                let d = 0, end = -1;
                for (let i = brace; i < text.length; i++) {
                  const ch = text[i]; if (ch === '{') d++; else if (ch === '}') { d--; if (d === 0) { end = i; break; } }
                }
                if (end !== -1) {
                  try { const parsed = JSON.parse(text.slice(brace, end + 1)); return parsed?.config_url || parsed?.player?.config_url || null; } catch {}
                }
              }
            } catch {}
            return null;
          };

          let targetUrl = window.location.href;
          let embedInfo = localEmbed || null;
          // Try to capture the active playlist item from within the Vimeo frame (DOM-based)
          let activeDomSelection = null;
          try {
            activeDomSelection = await new Promise((resolve) => {
              try { chrome.runtime.sendMessage({ action: 'getActiveVimeoSelection' }, resolve); } catch { resolve(null); }
            });
          } catch {}

          if (!embedInfo) {
            try {
              const isPlayerFrame = /(^|\.)player\.vimeo\.com$/i.test(window.location.hostname || '');
              if (isPlayerFrame) {
                let vid = null;
                try { if (window.playerConfig?.video?.id) vid = String(window.playerConfig.video.id); } catch {}
                if (!vid) { const m = (window.location.pathname || '').match(/\/video\/(\d+)/); if (m?.[1]) vid = String(m[1]); }
                const src = window.location.href;
                const referer = document.referrer || window.location.href;
                if (vid || src) {
                  embedInfo = {
                    iframeSrc: src || (vid ? `https://player.vimeo.com/video/${vid}` : null),
                    videoId: vid || null,
                    pageUrl: referer,
                    embedType: 'playerFrame-overlay',
                    title: (window.playerConfig?.video?.title) || document.title || null,
                  };
                  targetUrl = src || targetUrl;
                }
              }
            } catch {}
          }

          let configUrl = readOttConfig();
          if (typeof configUrl === 'string') {
            try {
              configUrl = configUrl.replace(/\\u0026/g, '&');
              const u = new URL(configUrl);
              const m = u.pathname.match(/\/video\/(\d+)/);
              const vid = m?.[1] ? String(m[1]) : null;
              if (vid) {
                targetUrl = `https://player.vimeo.com/video/${vid}`;
                embedInfo = {
                  ...(localEmbed || {}),
                  iframeSrc: (localEmbed && localEmbed.iframeSrc) || targetUrl,
                  videoId: vid,
                  pageUrl: window.location.href,
                  embedType: (localEmbed?.embedType) ? `${localEmbed.embedType}+ottdata-inline` : 'ottdata-inline',
                  title: (globalThis.OTTData?.video?.title) || document.title || null,
                  configUrl,
                };
              }
            } catch {}
          }

          const ensureEmbed = async () => {
            if (embedInfo) return embedInfo;
            try {
              const result = await new Promise((resolve) => {
                try { chrome.runtime.sendMessage({ action: 'findVimeoEmbed' }, resolve); } catch { resolve(null); }
              });
              if (result && result.multipleEmbeds && Array.isArray(result.embeds)) {
                const byIdEq = (a, b) => String(a || '') === String(b || '');
                let preferred = null;
                // 0) DOM-based active selection inside the Vimeo playlist (title/id)
                const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
                if (activeDomSelection) {
                  if (activeDomSelection.videoId) {
                    preferred = result.embeds.find(e => byIdEq(e?.videoId, activeDomSelection.videoId)) || null;
                  }
                  if (!preferred && activeDomSelection.title) {
                    const t = norm(activeDomSelection.title);
                    preferred = result.embeds.find(e => norm(e?.title) === t) ||
                                result.embeds.find(e => norm(e?.title).includes(t) || t.includes(norm(e?.title))) || null;
                  }
                }
                // 1) If we can read the active player id, prefer it
                try {
                  const activeId = await probeActiveVideoId(container);
                  if (activeId) {
                    preferred = result.embeds.find(e => byIdEq(e?.videoId, activeId))
                      || result.embeds.find(e => {
                        try { const m = new URL(e?.configUrl || '', 'https://example.com').pathname.match(/\/video\/(\d+)/); return m && byIdEq(m[1], activeId); } catch { return false; }
                      }) || null;
                  }
                } catch {}
                // 2) If we have a local iframe/embed, try to match it
                if (!preferred && localEmbed && (localEmbed.videoId || localEmbed.iframeSrc)) {
                  preferred = result.embeds.find(e =>
                    (localEmbed.videoId && byIdEq(e.videoId, localEmbed.videoId)) ||
                    (localEmbed.iframeSrc && byIdEq(e.iframeSrc, localEmbed.iframeSrc))
                  ) || null;
                }
                // 3) Fall back to a good candidate with config or id
                preferred = preferred || result.embeds.find(e => e && (e.configUrl || e.videoId)) || result.embeds[0];
                return preferred || null;
              } else if (result && (result.videoId || result.configUrl || result.iframeSrc)) {
                return result;
              }
            } catch {}
            return null;
          };

          const resolvedEmbed = await ensureEmbed();

          // If ensureEmbed could not resolve to the active clip and we can still probe, set URL by active id
          try {
            if (!resolvedEmbed || !resolvedEmbed.videoId) {
              const activeIdFallback = await probeActiveVideoId(container);
              if (activeIdFallback) {
                embedInfo = { ...(embedInfo || {}), ...(resolvedEmbed || {}), videoId: String(activeIdFallback), iframeSrc: `https://player.vimeo.com/video/${activeIdFallback}`, embedType: (resolvedEmbed?.embedType ? resolvedEmbed.embedType + '+active-probe' : 'active-probe') };
                targetUrl = embedInfo.iframeSrc;
              }
            }
          } catch {}
          if (resolvedEmbed) {
            try {
              if (!configUrl && resolvedEmbed.configUrl) configUrl = resolvedEmbed.configUrl;
              if ((!embedInfo || !embedInfo.videoId) && resolvedEmbed.videoId) {
                embedInfo = { ...(embedInfo || {}), ...resolvedEmbed };
              }
              if (!targetUrl || /vhx\.tv\//i.test(targetUrl)) {
                if (resolvedEmbed.iframeSrc) targetUrl = resolvedEmbed.iframeSrc;
                else if (resolvedEmbed.videoId) targetUrl = `https://player.vimeo.com/video/${resolvedEmbed.videoId}`;
              }
            } catch {}
          }

          let videoInfo = null;
          try { if (typeof extractVideoInfo === 'function') videoInfo = extractVideoInfo(targetUrl); } catch {}

          try {
            const viResp = await new Promise((resolve) => {
              try {
                chrome.runtime.sendMessage(
                  { action: 'getVideoInfo', url: targetUrl, embedInfo: (embedInfo || resolvedEmbed || undefined), source: 'overlay' },
                  resolve
                );
              } catch { resolve(null); }
            });
            if (viResp?.success && viResp.videoInfo) videoInfo = viResp.videoInfo || videoInfo;
          } catch {}

          chrome.runtime.sendMessage(
            {
              action: 'downloadVideo',
              url: targetUrl,
              configUrl: configUrl || undefined,
              embedInfo: (embedInfo || resolvedEmbed || undefined),
              videoInfo: videoInfo || undefined,
              selectedQualityIndex: null,
              source: 'overlay',
            },
            () => { try { btn.disabled = false; btn.textContent = prev; } catch {} }
          );
        } catch {
          try { btn.disabled = false; btn.textContent = 'Download'; } catch {}
        }
      }, { capture: true });

      container.appendChild(btn);
      hasInjected.add(container);
    }

    function scanAndAttach(root = document) {
      if (!__vimeoIsActivated) return;
      const containers = findCandidateContainers(root);
      for (const c of containers) attachButton(c);
    }

    removeOverlayButtons(document);
    readActivationState(true);
    if (!__vimeoEnforceTimer) {
      __vimeoEnforceTimer = setInterval(() => {
        if (__vimeoIsActivated) { clearInterval(__vimeoEnforceTimer); __vimeoEnforceTimer = null; return; }
        removeOverlayButtons(document);
      }, 800);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => scanAndAttach(document), { once: true });
    else scanAndAttach(document);

    const mo = new MutationObserver((mutations) => {
      let needsScan = false;
      for (const m of mutations) {
        for (const node of m.addedNodes || []) {
          if (!(node instanceof Element)) continue;
          if (
            node.matches?.('.player, .player-container, .player_container, .js-player, [class*="js-player_container_"], #player, .vh-player-area, .vp-video-wrapper, .vp-player-ui-container, .vp-video, video, iframe[src*="player.vimeo.com"], iframe[src*="embed.vhx.tv"]') ||
            node.querySelector?.('video, iframe[src*="player.vimeo.com"], iframe[src*="embed.vhx.tv"]')
          ) {
            scanAndAttach(node);
          } else {
            needsScan = true;
          }
        }
      }
      if (needsScan) {
        clearTimeout(mo._t);
        mo._t = setTimeout(() => scanAndAttach(document), 300);
      }
    });
    try { mo.observe(document.documentElement || document.body, { childList: true, subtree: true }); } catch {}

    try {
      chrome?.storage?.onChanged?.addListener?.((changes, area) => {
        if (area === 'local' && U.has(changes, 'isActivated')) {
          __vimeoIsActivated = !!changes.isActivated.newValue;
          if (__vimeoIsActivated) { try { scanAndAttach(document); } catch {} }
          else removeOverlayButtons(document);
        }
      });
    } catch {}
  } catch {}
})();

/* -------------------------------------------
 * Download Manager bootstrap (kept compatible)
 * ----------------------------------------- */
function cleanupDuplicateDownloadPanels() {
  try {
    const panels = document.querySelectorAll('#vimeo-download-manager');
    if (panels.length <= 1) return;
    panels.forEach((panel, index) => { if (index > 0) try { panel.remove(); } catch {} });
  } catch {}
}

function installDownloadManagerControlBridge() {
  if (window.__VIMEO_DM_BRIDGE_INSTALLED__) return;
  window.__VIMEO_DM_BRIDGE_INSTALLED__ = true;
  const EVENT_NAME = 'vimeoDownloader:control';
  const fwd = (payload) => { try { chrome.runtime?.sendMessage?.(payload); } catch {} };

  const handleAction = (action, detail = {}) => {
    const manager = window.globalDownloadManager;
    const id = detail?.downloadId != null ? String(detail.downloadId) : null;
    if (detail && typeof detail === 'object') detail.__handled = true;

    switch (action) {
      case 'cancelDownload': (manager && id) ? manager.cancelDownload(id) : fwd({ action: 'cancelDownload', downloadId: id }); break;
      case 'removeDownload': (manager && id) ? manager.removeDownloadItem(id) : fwd({ action: 'downloadManagerRemoveEntries', downloadIds: [id] }); break;
      case 'clearCompleted': manager ? manager.clearCompletedDownloads() : fwd({ action: 'downloadManagerRemoveEntries', downloadIds: [] }); break;
      case 'cancelAll': manager ? manager.cancelAllDownloads() : fwd({ action: 'cancelAllDownloads' }); break;
      case 'show': manager ? manager.show() : fwd({ action: 'openDownloadManager' }); break;
      case 'hide': manager?.hide(); break;
      case 'toggle': manager?.toggle(); break;
      case 'cleanupPanels': cleanupDuplicateDownloadPanels(); break;
    }
  };

  document.addEventListener(EVENT_NAME, (event) => {
    try {
      const detail = event?.detail || {};
      const action = detail.action || detail.type;
      if (action) handleAction(action, detail);
    } catch (err) {
      console.warn('⚠️ Download manager control bridge error:', err);
    }
  });
}

const __pendingDownloadManagerProgress = new Map();
let __downloadManagerEnsureInterval = null;
let __downloadManagerCreationWarningShown = false;
const __dmMissingSince = new Map();
let __lastQueueStatusErrorLog = 0;
let __extensionContextInvalidated = false;
const DOWNLOAD_MANAGER_ENSURE_INTERVAL_MS = 250;
let __pendingDownloadManagerSnapshot = null;

function applySnapshotToDownloadManager(snapshot) {
  try {
    const manager = ensureDownloadManager();
    if (!manager) { __pendingDownloadManagerSnapshot = snapshot; scheduleDownloadManagerEnsure(); return false; }

    const downloads = Array.isArray(snapshot?.activeDownloads)
      ? snapshot.activeDownloads
      : Array.isArray(snapshot?.downloads) ? snapshot.downloads : [];
    const currentMap = manager?.state?.getAllDownloads?.() || new Map();
    const activeIds = new Set();
    const COMPLETION_GRACE_MS = 2500;

    const removeItem = (removeId) => {
      if (!removeId) return;
      const key = String(removeId);
      if (typeof manager.remove === 'function') Promise.resolve(manager.remove(key, { silent: true })).catch(() => {});
      else if (typeof manager.hideDownloadProgress === 'function') { try { manager.hideDownloadProgress(key); } catch {} }
    };

    downloads.forEach((info) => {
      if (!info || info.id == null) return;
      const id = String(info.id);
      activeIds.add(id);
      try { __dmMissingSince.delete(id); } catch {}
      try {
        manager.showDownloadProgress(
          id,
          info.filename || 'Video',
          Number(info.downloaded) || 0,
          Number(info.total) || 0,
          Number(info.progress) || 0,
          info.status || 'Downloading...',
          { awaitingUserInteraction: !!info.awaitingUserInteraction }
        );
      } catch (error) {
        console.warn('⚠️ Failed to apply download snapshot entry:', error);
      }
    });

    const MISSING_GRACE_MS = 3000;
    currentMap.forEach((info, id) => {
      const key = String(id);
      if (!activeIds.has(key)) {
        try {
          const status = (info?.status || '').toLowerCase();
          const isCompleted = !!info?.isCompleted || status.includes('completed');
          if (isCompleted) {
            const ts = Number(info?.completedTime || info?.completedAt || info?.lastUpdate || Date.now());
            if (Date.now() - ts < COMPLETION_GRACE_MS) return;
          }
        } catch {}
        const now = Date.now();
        const firstMissing = __dmMissingSince.get(key) || now;
        if (!__dmMissingSince.has(key)) __dmMissingSince.set(key, firstMissing);
        if ((now - firstMissing) < MISSING_GRACE_MS) return;
        __dmMissingSince.delete(key);
        removeItem(key);
      }
    });

    try { manager.updateUI?.(); } catch {}
    __pendingDownloadManagerSnapshot = null;
    return true;
  } catch (error) {
    console.warn('⚠️ Failed to apply download manager snapshot:', error);
    return false;
  }
}

function requestDownloadManagerSnapshot(reason = 'manual') {
  if (__extensionContextInvalidated) return;
  try {
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.id) {
      __extensionContextInvalidated = true; return;
    }
  } catch { __extensionContextInvalidated = true; return; }

  try {
    chrome.runtime.sendMessage({ action: 'getQueueStatus', reason }, (response) => {
      if (chrome.runtime.lastError) {
        const msg = chrome.runtime.lastError.message || '';
        const now = Date.now();
        if (/message port closed/i.test(msg)) {
          if (now - __lastQueueStatusErrorLog > 2000) {
            console.debug('🔁 getQueueStatus retry – background not ready yet.');
            __lastQueueStatusErrorLog = now;
          }
          scheduleDownloadManagerEnsure();
        } else {
          if (/extension context invalidated/i.test(msg)) {
            __extensionContextInvalidated = true;
            console.debug('ℹ️ Download manager snapshot halted: extension context invalidated.');
          } else {
            console.warn('⚠️ getQueueStatus error:', msg);
          }
        }
        return;
      }
      if (!response || response.success === false) {
        if (response?.error) console.warn('⚠️ getQueueStatus failed:', response.error);
        return;
      }
      const snapshot = {
        activeDownloads: Array.isArray(response.activeDownloads)
          ? response.activeDownloads
          : Array.isArray(response.downloads) ? response.downloads : [],
        queueItems: Array.isArray(response.queueItems) ? response.queueItems : [],
        queue: response.queue || response.queueSnapshot || null,
      };
      if (!applySnapshotToDownloadManager(snapshot)) {
        __pendingDownloadManagerSnapshot = snapshot;
      }
    });
  } catch (error) {
    const msg = error?.message || String(error || 'Error');
    if (/extension context invalidated/i.test(msg)) {
      __extensionContextInvalidated = true;
      console.debug('ℹ️ Download manager snapshot halted: extension context invalidated.');
      return;
    }
    console.warn('⚠️ Failed to request download manager snapshot:', error);
  }
}

function getExistingDownloadManager() {
  const m = window.globalDownloadManager;
  return m && typeof m.showDownloadProgress === 'function' ? m : null;
}
function tryCreateDownloadManager() {
  if (typeof window.createModularDownloadManager !== 'function') return null;
  try { cleanupDuplicateDownloadPanels(); } catch {}
  try { return window.createModularDownloadManager(); }
  catch (e) {
    if (!__downloadManagerCreationWarningShown) {
      __downloadManagerCreationWarningShown = true;
      console.warn('⚠️ Failed to create download manager instance:', e);
    }
    return null;
  }
}
function ensureDownloadManager() { return getExistingDownloadManager() || tryCreateDownloadManager() || getExistingDownloadManager(); }

function showProgressWithManager(manager, message) {
  if (!manager || typeof manager.showDownloadProgress !== 'function' || !message) return;
  const id = message.downloadId != null ? String(message.downloadId) : '__unknown__';
  const filename = message.filename || 'Video';
  const dn = Number(message.downloaded);
  const tn = Number(message.total);
  const pn = Number(message.progress);
  const downloaded = Number.isFinite(dn) && dn >= 0 ? dn : 0;
  const total = Number.isFinite(tn) && tn >= 0 ? tn : 0;
  const progress = Number.isFinite(pn) ? U.clamp(pn, 0, 100) : 0;
  const status = (typeof message.status === 'string' && message.status.trim()) ? message.status : 'Downloading...';
  const awaiting = !!message.awaitingUserInteraction;
  const unit = (typeof message.unit === 'string' && message.unit.trim()) ? message.unit.trim() : undefined;
  try { manager.showDownloadProgress(id, filename, downloaded, total, progress, status, { awaitingUserInteraction: awaiting, unit }); }
  catch (e) { console.warn('⚠️ Failed to forward progress to download manager:', e); }
}

function queueDownloadProgress(message) {
  const key = message && message.downloadId != null ? String(message.downloadId) : '__global__';
  __pendingDownloadManagerProgress.set(key, { ...message, downloadId: key });
  scheduleDownloadManagerEnsure();
}

function flushQueuedProgress(manager = null) {
  if (__pendingDownloadManagerProgress.size === 0) return !!(manager || getExistingDownloadManager());
  const activeManager = manager || ensureDownloadManager();
  if (!activeManager) return false;
  __pendingDownloadManagerProgress.forEach((msg) => showProgressWithManager(activeManager, msg));
  __pendingDownloadManagerProgress.clear();
  return true;
}

function scheduleDownloadManagerEnsure() {
  if (__downloadManagerEnsureInterval) return;
  __downloadManagerEnsureInterval = setInterval(() => {
    const manager = ensureDownloadManager();
    if (manager) {
      flushQueuedProgress(manager);
      if (__pendingDownloadManagerSnapshot) applySnapshotToDownloadManager(__pendingDownloadManagerSnapshot);
      clearInterval(__downloadManagerEnsureInterval);
      __downloadManagerEnsureInterval = null;
      return;
    }
  }, DOWNLOAD_MANAGER_ENSURE_INTERVAL_MS);
}

function handleDownloadProgressMessage(message) {
  if (!message || message.action !== 'showDownloadProgress') return false;
  const manager = ensureDownloadManager();
  if (manager) { showProgressWithManager(manager, message); flushQueuedProgress(manager); }
  else queueDownloadProgress(message);
  return true;
}

(function bootstrapVimeoDownloadManager() {
  try {
    cleanupDuplicateDownloadPanels();
    installDownloadManagerControlBridge();
    const manager = ensureDownloadManager();
    if (!manager) scheduleDownloadManagerEnsure();
    else {
      flushQueuedProgress(manager);
      if (__pendingDownloadManagerSnapshot) applySnapshotToDownloadManager(__pendingDownloadManagerSnapshot);
    }
    requestDownloadManagerSnapshot('bootstrap');
  } catch (e) {
    console.warn('⚠️ Failed to initialize Vimeo download manager:', e);
  }
})();

try {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') requestDownloadManagerSnapshot('visibility');
  });
  window.addEventListener('focus', () => requestDownloadManagerSnapshot('focus'));
} catch {}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  try {
    if (message && message.action === 'showDownloadProgress') { handleDownloadProgressMessage(message); return; }
    if (message && message.action === 'cancelDownload') {
      try {
        const id = message.downloadId != null ? String(message.downloadId) : null;
        if (id) {
          const m = ensureDownloadManager();
          if (m && typeof m.showDownloadProgress === 'function') {
            const existing = m.state?.get?.(id);
            const name = existing?.filename || message.filename || 'Video';
            const downloaded = existing?.downloaded || 0;
            const total = existing?.total || 0;
            const progress = existing?.progress || 0;
            m.showDownloadProgress(id, name, downloaded, total, progress, 'Cancelled', { awaitingUserInteraction: false });
          }
        }
      } catch (e) { console.warn('⚠️ Failed to apply immediate cancel update:', e); }
      requestDownloadManagerSnapshot('cancel-notify');
      return;
    }
    if (message && message.action === 'openDownloadManager') {
      cleanupDuplicateDownloadPanels();
      const m = ensureDownloadManager();
      if (!m) scheduleDownloadManagerEnsure();
      else {
        flushQueuedProgress(m);
        if (__pendingDownloadManagerSnapshot) applySnapshotToDownloadManager(__pendingDownloadManagerSnapshot);
      }
      try { window.globalDownloadManager && window.globalDownloadManager.show(); } catch {}
      requestDownloadManagerSnapshot('open');
    }

    if (message && message.action === 'fetchJSON' && message.url) {
      (async () => {
        try {
          const res = await fetch(message.url, { credentials: 'include', headers: { 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest' } });
          if (!res.ok) return sendResponse && sendResponse({ success: false, status: res.status });
          const data = await res.json();
          return sendResponse && sendResponse({ success: true, data });
        } catch (e) {
          return sendResponse && sendResponse({ success: false, error: String(e) });
        }
      })();
      return true;
    }

    if (message && message.action === 'fetchBinary' && message.url) {
      (async () => {
        try {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort('timeout'), 60000);
          try {
            const res = await fetch(message.url, { credentials: 'include', signal: controller.signal });
            if (!res.ok) return sendResponse && sendResponse({ success: false, status: res.status });
            const buf = await res.arrayBuffer();
            return sendResponse && sendResponse({ success: true, data: buf });
          } finally { clearTimeout(timeout); }
        } catch (e) {
          return sendResponse && sendResponse({ success: false, error: String(e) });
        }
      })();
      return true;
    }

    if (message && message.action === 'fetchSegmentBatch' && Array.isArray(message.urls)) {
      (async () => {
        try {
          const urls = message.urls.slice(0, 8);
          const timeoutMs = Math.min(Math.max(Number(message.timeoutMs) || 60000, 1000), 120000);
          const results = [];
          for (const u of urls) {
            let ok = false, data = null, status = 0;
            try {
              const controller = new AbortController();
              const timer = setTimeout(() => controller.abort('timeout'), timeoutMs);
              try {
                const res = await fetch(u, { credentials: 'include', signal: controller.signal });
                status = res.status; ok = res.ok;
                if (ok) data = await res.arrayBuffer();
              } finally { clearTimeout(timer); }
            } catch {
              ok = false; status = 0; data = null;
            }
            results.push({ ok, status, data });
          }
          return sendResponse && sendResponse({ success: true, results });
        } catch (e) {
          return sendResponse && sendResponse({ success: false, error: String(e) });
        }
      })();
      return true;
    }

    if (message && message.action === 'getPlayerConfig') {
      try {
        const pc = window?.playerConfig || null;
        if (pc) return sendResponse && sendResponse({ success: true, data: pc });
        return sendResponse && sendResponse({ success: false, error: 'no_player_config' });
      } catch (e) {
        return sendResponse && sendResponse({ success: false, error: String(e) });
      }
    }
  } catch {}
});

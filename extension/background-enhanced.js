import "./site-config.js";

function stableTrialIntentValue(value) {
  if (value == null) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value).trim();
  }
  return '';
}

function hashTrialIntentKey(input) {
  const text = String(input || 'download');
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function collectTrialIntentParts(value, parts = []) {
  if (!value || parts.length >= 8) return parts;
  if (typeof value === 'string') {
    parts.push(value);
    return parts;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 4)) collectTrialIntentParts(item, parts);
    return parts;
  }
  if (typeof value !== 'object') return parts;
  const keys = [
    'assetKey', 'downloadIntentId', 'videoId', 'id', 'postId', 'mediaId', 'itemId',
    'url', 'downloadUrl', 'videoUrl', 'src', 'permalink', 'pageUrl', 'title', 'filename', 'fileName',
  ];
  for (const key of keys) {
    const part = stableTrialIntentValue(value[key]);
    if (part) parts.push(part);
    if (parts.length >= 8) return parts;
  }
  for (const key of ['asset', 'videoInfo', 'embedInfo', 'selectedFormat', 'format', 'playlistVideo']) {
    if (value[key]) collectTrialIntentParts(value[key], parts);
    if (parts.length >= 8) return parts;
  }
  return parts;
}

// Authorization is never cached or shared between executions: every execution builds a fresh
// context (with its own downloadIntentId) and calls the auth boundary. assetKey only describes
// the asset; it must never be used as a client-side authorization grant.
function buildTrialDownloadAccessContext(...sources) {
  const parts = [];
  for (const source of sources) collectTrialIntentParts(source, parts);
  const rawKey = parts.filter(Boolean).join('|').slice(0, 1000) || ('download|' + Date.now());
  const assetKey = 'asset:' + hashTrialIntentKey(rawKey);
  return {
    downloadIntentId: 'intent:' + assetKey + ':' + Date.now().toString(36) + ':' + Math.random().toString(36).slice(2, 8),
    assetKey,
    operationType: 'download',
    metadata: { source: 'extension-background' },
    // The detector's provider name (videoInfo / embedInfo .platform) for the download funnel's source
    // field; Auth maps it to a slug and the site's own player to "native". Never sent to /trial/*.
    downloadSource:
      sources
        .map((s) => (s && typeof s === 'object' ? s.platform || s.videoInfo?.platform || s.video?.platform || s.embedInfo?.platform : null))
        .find((value) => typeof value === 'string' && value.trim()) || null,
  };
}

async function ensureTrialDownloadAccess(...sources) {
  const context = buildTrialDownloadAccessContext(...sources);
  if (globalThis.Auth?.ensureDownloadAccess) {
    return trialReservationTracker.holdAccess(await globalThis.Auth.ensureDownloadAccess(withTrialReservation(context)));
  }
  if (globalThis.Auth?.checkActivationStatus) {
    const status = await globalThis.Auth.checkActivationStatus();
    if (!status?.isActivated) throw new Error('Please sign in to continue.');
    return { ok: true, mode: status?.mode || null, remaining: status?.remaining ?? null, ...context };
  }
  throw new Error('Auth is not available.');
}
import "./logger.js";
import "./auth.js";
import { createTrialReservationTracker, withTrialReservation } from './trial-reservation.js';
// Settles serp-auth trial reservations on Chrome's own download outcome (trial-reservation.js).
const trialReservationTracker = createTrialReservationTracker();
// trial:early-release:start
// Early-failure release (owner decision 2026-10-27). ensureTrialDownloadAccess() opens an
// access-scoped trial hold that the next Chrome file this extension creates settles. A download that
// failed or was cancelled before Chrome created any file used to keep that hold until the 3 h sweep.
// The access is remembered per queue id; when the registry marks the download failed or cancelled,
// the hold is linked to that id and settled through settleApp(), which releases at once only while
// the hold has no Chrome file. A hold that has a file is still decided by Chrome (success-only
// charging, one charge per file). The link is made only at that moment, so the worker-restart
// recovery of open holds is unchanged.
const TRIAL_EARLY_RELEASE_MAX = 200;
const trialAccessByDownloadId = new Map();
function rememberTrialAccess(downloadId, access) {
  if (downloadId == null || downloadId === '' || !access || typeof access !== 'object') return;
  const key = String(downloadId);
  trialAccessByDownloadId.delete(key);
  trialAccessByDownloadId.set(key, access);
  while (trialAccessByDownloadId.size > TRIAL_EARLY_RELEASE_MAX) trialAccessByDownloadId.delete(trialAccessByDownloadId.keys().next().value);
}
// A failure that names its own telemetry code (error.trialErrorCode, e.g. drm_protected) reports
// it with the release; the server release reason stays download_failed.
function trialFailureCode(error) {
  const code = error && typeof error === 'object' ? error.trialErrorCode : null;
  return typeof code === 'string' && /^[a-z0-9_]{1,40}$/.test(code) ? code : undefined;
}
function releaseTrialAccessWithoutFile(access, appId, outcome, errorCode) {
  try {
    if (access && typeof access === 'object' && trialReservationTracker.linkAccess(access, appId)) {
      void trialReservationTracker.settleApp(appId, outcome === 'cancelled' ? 'cancelled' : 'failed', undefined, errorCode);
    }
  } catch (_) {}
}
function releaseTrialHoldWithoutFile(downloadId, outcome, errorCode) {
  if (downloadId == null || downloadId === '') return;
  const key = String(downloadId);
  const access = trialAccessByDownloadId.get(key);
  if (!access) return;
  trialAccessByDownloadId.delete(key);
  releaseTrialAccessWithoutFile(access, 'trial-release:' + key, outcome, errorCode);
}
// Whether a trial reservation is still held for this queue id (no file has settled it yet).
function hasHeldTrialAccess(downloadId) {
  const access = downloadId == null ? null : trialAccessByDownloadId.get(String(downloadId));
  return Boolean(access && access.reservationId);
}
// An access that never reached the queue (registration or routing failed after Auth answered).
function releaseUnqueuedTrialAccess(access) {
  if (!access || typeof access !== 'object') return;
  releaseTrialAccessWithoutFile(access, 'trial-release:unqueued:' + (access.downloadIntentId || access.reservationId || Date.now().toString(36)), 'failed');
}
function observeTrialEarlyRelease(registry) {
  if (!registry || registry.__trialEarlyReleaseObserved) return registry;
  for (const [method, outcome] of [['markFailed', 'failed'], ['markCancelled', 'cancelled']]) {
    const original = registry[method];
    if (typeof original !== 'function') continue;
    registry[method] = function markWithTrialEarlyRelease(downloadId, ...rest) {
      const result = original.call(this, downloadId, ...rest);
      releaseTrialHoldWithoutFile(downloadId, outcome, outcome === 'failed' ? trialFailureCode(rest[0]) : undefined);
      return result;
    };
  }
  registry.__trialEarlyReleaseObserved = true;
  return registry;
}
// trial:early-release:end
import { set, get, remove } from "./indexed-db.js";
import { DownloadTaskRegistry, ACTIVE_DOWNLOAD_ERROR, MISSING_ASSET_KEY_ERROR } from "./download-manager/download-task-registry.js";
import { createServiceWorkerKeepAlive } from "./sw-keepalive.js";

// Ensure auth messages (auth/check, etc) are handled even if popup opens before any download starts.
try {
  if (!globalThis.__serpAuthListenerInstalled) {
    globalThis.__serpAuthListenerInstalled = true;
    globalThis.Auth?.registerAuthMessageListener?.();
  }
} catch (_) {}


// Lightweight timing utilities shared across the background script. They run once
// per session and avoid double-wrapping console methods when re-imported.
const timingUtils = (() => {
  const getNow = () => {
    if (typeof performance !== "undefined" && typeof performance.now === "function") {
      return performance.now();
    }
    return Date.now();
  };

  const formatMs = (value) => {
    if (!Number.isFinite(value)) return "0ms";
    const ms = Math.max(0, value);
    if (ms >= 1000) {
      const seconds = ms / 1000;
      return `${seconds >= 10 ? seconds.toFixed(1) : seconds.toFixed(2)}s`;
    }
    if (ms >= 100) return `${ms.toFixed(0)}ms`;
    if (ms >= 10) return `${ms.toFixed(1)}ms`;
    return `${ms.toFixed(2)}ms`;
  };

  const globalState = typeof globalThis !== "undefined"
    ? (globalThis.__VD_TIMING_STATE__ = globalThis.__VD_TIMING_STATE__ || {})
    : {};

  if (!globalState.consolePatched && typeof console !== "undefined") {
    const start = getNow();
    let last = start;
    const wrap = (method) => {
      const original = console[method];
      if (typeof original !== "function") return;
      console[method] = (...args) => {
        const now = getNow();
        const delta = now - last;
        const total = now - start;
        last = now;
        original.call(console, `[+${formatMs(delta)} | ${formatMs(total)}]`, ...args);
      };
    };
    ["log", "info", "warn", "error", "debug"].forEach(wrap);
    globalState.consolePatched = { start };
  }

  const startTimer = (label) => {
    const timerStart = getNow();
    let closed = false;
    return {
      end: (finalLabel) => {
        if (closed) return 0;
        closed = true;
        const elapsed = getNow() - timerStart;
        console.info(` ${finalLabel || label} took ${formatMs(elapsed)}`);
        return elapsed;
      },
    };
  };

  const mark = (label) => {
    const start = globalState.consolePatched?.start ?? getNow();
    const elapsed = getNow() - start;
    console.info(` Mark "${label}" at ${formatMs(elapsed)} since load`);
  };

  const timeAsync = async (label, fn) => {
    const timer = startTimer(label);
    try {
      return await fn();
    } finally {
      timer.end();
    }
  };

  return { startTimer, mark, formatMs, now: getNow, timeAsync };
})();

// Browser-compatible Vimeo downloader following the original strategy
console.log(" Background script starting...");
// Track last merge's downloadId to update UI at 100% when Save As is shown
let __lastActiveMergeId = null;

// Global debug log that should always show when file is loaded
console.log("VIMEO HANDLER FILE LOADED WITH FMP4 TESTING CODE");
const BUILD_TAG = "adaptive-quality-fix-2026-02-12-c";
console.log(` BUILD TAG: ${BUILD_TAG}`);

// Testing configuration for format forcing - SINGLE SOURCE OF TRUTH
let TESTING_CONFIG = {
  FORCE_TS_FORMAT: true, // Set to true to force sf=ts for testing (original format)
  FORCE_FMP4_FORMAT: false, // Set to true to force sf=fmp4 for testing
};

// Optimisation: skip the very expensive DOM snapshot fallback unless explicitly re-enabled
const SKIP_SLOW_DOM_EXTRACTION = true;
// Feature flag: disable all Vimeo API fallbacks (prefer HTML/config/perf-scan only)
const DISABLE_VIMEO_API = true;

// Debug: Always log when handler is created
console.log(
  `VIMEO HANDLER CREATED - FORCE_TS_FORMAT: ${TESTING_CONFIG.FORCE_TS_FORMAT}, FORCE_FMP4_FORMAT: ${TESTING_CONFIG.FORCE_FMP4_FORMAT}`
);

// Offscreen document management for FastStream
let offscreenCreated = false;
// Prevent the offscreen document from closing while user is interacting with Save As
let offscreenPreventCloseUntil = 0; // epoch ms; 0 means no hold
// Track per-download cancellation requests (string ids: chrome ids or hls_*/blob_*)
const __dmCancelledIds = new Set();

const offscreenProcessingQueue = [];
let offscreenBusy = false;
let offscreenIdleTimer = null;
const OFFSCREEN_IDLE_TIMEOUT_MS = 60000;

// Per-download cancellation/context tracking
const downloadContexts = new Map();

const chromeDownloadIdMap = new Map();
const offscreenRequestsByDownloadId = new Map();
const offscreenRequestsByRequestId = new Map();
const pendingChromeDownloads = new Map();
// Ignore accidental early cancels for overlay-launched jobs
const overlayCancelLockouts = new Map(); // id -> expiry epoch ms

const maxConcurrentDownloads = 3;
const downloadTaskRegistry = new DownloadTaskRegistry({ maxConcurrent: maxConcurrentDownloads });
observeTrialEarlyRelease(downloadTaskRegistry);
// Stops Chrome from shutting the worker down mid-download (see sw-keepalive.js).
const swKeepAlive = createServiceWorkerKeepAlive({
  isBusy: () => downloadTaskRegistry.getActiveCount() > 0 || downloadTaskRegistry.getQueuedEntries().length > 0,
});

// Linger completed entries in UI before cleanup (ms)  align with Loom behavior
const COMPLETE_LINGER_MS = 2500;

const UPDATE_LAST_RESULT_KEY = "update:lastResult";
const UPDATE_LAST_CHECKED_AT_KEY = "update:lastCheckedAt";
const DEFAULT_UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_UPDATE_TIMEOUT_MS = 8000;

function readLocalStorage(keys) {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(keys, (data) => {
        if (chrome.runtime.lastError) {
          resolve({});
          return;
        }
        resolve(data || {});
      });
    } catch (_) {
      resolve({});
    }
  });
}

function writeLocalStorage(data) {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.set(data || {}, () => resolve());
    } catch (_) {
      resolve();
    }
  });
}

function normalizeVersionText(version) {
  return String(version || "")
    .trim()
    .replace(/^v/i, "")
    .split("+")[0]
    .trim();
}

function parseSemverLike(version) {
  const normalized = normalizeVersionText(version);
  if (!normalized) return null;

  const [corePart, prePart = ""] = normalized.split("-", 2);
  const core = corePart.split(".").map((segment) => {
    const parsed = Number.parseInt(segment, 10);
    return Number.isFinite(parsed) ? parsed : 0;
  });

  if (core.length === 0 || core.every((part) => part === 0 && !/\d/.test(corePart))) {
    return null;
  }

  const pre = prePart
    ? prePart.split(".").map((token) => {
        const parsed = Number.parseInt(token, 10);
        return Number.isFinite(parsed) && String(parsed) === token
          ? parsed
          : String(token || "").toLowerCase();
      })
    : [];

  return { core, pre, normalized };
}

function comparePreReleaseTokens(aPre = [], bPre = []) {
  const aHasPre = Array.isArray(aPre) && aPre.length > 0;
  const bHasPre = Array.isArray(bPre) && bPre.length > 0;

  if (!aHasPre && !bHasPre) return 0;
  if (!aHasPre) return 1;
  if (!bHasPre) return -1;

  const max = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < max; i += 1) {
    const aToken = aPre[i];
    const bToken = bPre[i];

    if (aToken === undefined) return -1;
    if (bToken === undefined) return 1;
    if (aToken === bToken) continue;

    const aNumeric = typeof aToken === "number";
    const bNumeric = typeof bToken === "number";

    if (aNumeric && bNumeric) return aToken > bToken ? 1 : -1;
    if (aNumeric && !bNumeric) return -1;
    if (!aNumeric && bNumeric) return 1;

    const compare = String(aToken).localeCompare(String(bToken));
    if (compare !== 0) return compare > 0 ? 1 : -1;
  }

  return 0;
}

function compareSemverLike(aVersion, bVersion) {
  const a = parseSemverLike(aVersion);
  const b = parseSemverLike(bVersion);

  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;

  const maxCore = Math.max(a.core.length, b.core.length);
  for (let i = 0; i < maxCore; i += 1) {
    const aPart = Number.isFinite(a.core[i]) ? a.core[i] : 0;
    const bPart = Number.isFinite(b.core[i]) ? b.core[i] : 0;
    if (aPart !== bPart) return aPart > bPart ? 1 : -1;
  }

  return comparePreReleaseTokens(a.pre, b.pre);
}

function resolveUpdateCheckConfig() {
  const cfg = globalThis.SiteConfig?.UPDATE_CHECK || {};
  const owner = String(cfg.repoOwner || "serpapps").trim();
  const repo = String(cfg.repoName || "").trim();
  const fallbackRepo = owner && repo ? `${owner}/${repo}` : "";

  return {
    enabled: cfg.enabled !== false,
    owner,
    repo,
    repoSlug: fallbackRepo,
    apiUrl:
      String(cfg.releaseApiUrl || "").trim() ||
      (fallbackRepo ? `https://api.github.com/repos/${fallbackRepo}/releases/latest` : ""),
    releasePageUrl:
      String(cfg.releasePageUrl || "").trim() ||
      (fallbackRepo ? `https://github.com/${fallbackRepo}/releases/latest` : ""),
    checkIntervalMs:
      Number.isFinite(Number(cfg.checkIntervalMs)) && Number(cfg.checkIntervalMs) > 0
        ? Number(cfg.checkIntervalMs)
        : DEFAULT_UPDATE_CHECK_INTERVAL_MS,
    requestTimeoutMs:
      Number.isFinite(Number(cfg.requestTimeoutMs)) && Number(cfg.requestTimeoutMs) > 0
        ? Number(cfg.requestTimeoutMs)
        : DEFAULT_UPDATE_TIMEOUT_MS
  };
}

function extractReleaseVersion(release) {
  const candidates = [
    release?.tag_name,
    release?.name
  ]
    .map((value) => normalizeVersionText(value))
    .filter(Boolean);

  for (const candidate of candidates) {
    if (/\d/.test(candidate)) return candidate;
  }

  return null;
}

async function fetchLatestReleaseInfo(config) {
  if (!config.apiUrl) throw new Error("Update API URL is not configured.");

  let controller = null;
  let timeoutId = null;

  try {
    if (typeof AbortController !== "undefined") {
      controller = new AbortController();
      timeoutId = setTimeout(() => controller.abort(), config.requestTimeoutMs);
    }

    const response = await fetch(config.apiUrl, {
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28"
      },
      signal: controller ? controller.signal : undefined,
      cache: "no-store"
    });

    if (!response.ok) {
      throw new Error(`GitHub release lookup failed (${response.status}).`);
    }

    const payload = await response.json();
    const latestVersion = extractReleaseVersion(payload);

    if (!latestVersion) {
      throw new Error("Could not determine latest version from GitHub release payload.");
    }

    return {
      latestVersion,
      releaseUrl: String(payload?.html_url || "").trim() || config.releasePageUrl || null,
      tagName: String(payload?.tag_name || "").trim() || null,
      publishedAt: String(payload?.published_at || "").trim() || null
    };
  } finally {
    try { if (timeoutId) clearTimeout(timeoutId); } catch (_) {}
  }
}

function buildUpdateResponse(currentVersion, checkedAt, source, releaseInfo = {}, error = null) {
  const latestVersion = normalizeVersionText(releaseInfo.latestVersion);
  const hasUpdate =
    latestVersion && currentVersion
      ? compareSemverLike(latestVersion, currentVersion) > 0
      : false;

  return {
    hasUpdate: !!hasUpdate,
    currentVersion: String(currentVersion || "").trim() || null,
    latestVersion: latestVersion || null,
    releaseUrl: releaseInfo.releaseUrl || null,
    checkedAt: Number.isFinite(Number(checkedAt)) ? Number(checkedAt) : Date.now(),
    source: source || "unknown",
    error: error ? String(error) : null
  };
}

async function checkForExtensionUpdate(options = {}) {
  const force = !!options.force;
  const currentVersion = String(chrome.runtime?.getManifest?.().version || "").trim();
  const config = resolveUpdateCheckConfig();

  if (!config.enabled) {
    return buildUpdateResponse(currentVersion, Date.now(), "disabled", {
      latestVersion: currentVersion,
      releaseUrl: config.releasePageUrl || null
    });
  }

  const cache = await readLocalStorage([UPDATE_LAST_RESULT_KEY, UPDATE_LAST_CHECKED_AT_KEY]);
  const cachedReleaseInfo =
    cache && typeof cache[UPDATE_LAST_RESULT_KEY] === "object" && cache[UPDATE_LAST_RESULT_KEY]
      ? cache[UPDATE_LAST_RESULT_KEY]
      : null;
  const cachedCheckedAt = Number(cache?.[UPDATE_LAST_CHECKED_AT_KEY]) || 0;

  if (
    !force &&
    cachedReleaseInfo &&
    cachedCheckedAt > 0 &&
    Date.now() - cachedCheckedAt < config.checkIntervalMs
  ) {
    return buildUpdateResponse(currentVersion, cachedCheckedAt, "cache", cachedReleaseInfo);
  }

  try {
    const releaseInfo = await fetchLatestReleaseInfo(config);
    const checkedAt = Date.now();

    await writeLocalStorage({
      [UPDATE_LAST_RESULT_KEY]: releaseInfo,
      [UPDATE_LAST_CHECKED_AT_KEY]: checkedAt
    });

    return buildUpdateResponse(currentVersion, checkedAt, "network", releaseInfo);
  } catch (error) {
    const message = error?.message || "Update check failed.";
    if (cachedReleaseInfo) {
      return buildUpdateResponse(currentVersion, cachedCheckedAt || Date.now(), "cache-stale", cachedReleaseInfo, message);
    }
    return buildUpdateResponse(currentVersion, Date.now(), "error", {
      latestVersion: currentVersion,
      releaseUrl: config.releasePageUrl || null
    }, message);
  }
}

// ---------------------------------------------------------------------------
// Shared helpers used across the background script to keep logic DRY
// ---------------------------------------------------------------------------
const clamp = (value, min = 0, max = 1) => Math.max(min, Math.min(max, value));
const clampPct = (value) => clamp(Number.isFinite(+value) ? +value : 0, 0, 100);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms | 0)));

const isUserCancelledError = (error) => {
  if (!error) return false;
  const message = (error.message || String(error)).toLowerCase();
  return (
    error.name === 'AbortError' ||
    message.includes('cancel') ||
    message.includes('user_canceled') ||
    message.includes('user cancelled') ||
    message.includes('user canceled') ||
    message.includes('download cancelled') ||
    message.includes('download canceled')
  );
};

const pick = (obj = {}, keys = []) => {
  const result = {};
  keys.forEach((key) => {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      result[key] = obj[key];
    }
  });
  return result;
};

const normalizeQualityIndex = (value) => {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number.parseInt(trimmed, 10);
    if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  }
  return null;
};

const parseTrackMetric = (value) => {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
};

const sortTracksByQuality = (tracks = []) => {
  if (!Array.isArray(tracks)) return [];
  return [...tracks].sort((a, b) => {
    const resA = parseTrackMetric(a?.width) * parseTrackMetric(a?.height);
    const resB = parseTrackMetric(b?.width) * parseTrackMetric(b?.height);
    if (resB !== resA) return resB - resA;
    const bwA = parseTrackMetric(a?.bitrate || a?.avg_bitrate);
    const bwB = parseTrackMetric(b?.bitrate || b?.avg_bitrate);
    if (bwB !== bwA) return bwB - bwA;
    const fpsA = parseTrackMetric(a?.fps || a?.frame_rate);
    const fpsB = parseTrackMetric(b?.fps || b?.frame_rate);
    return fpsB - fpsA;
  });
};

const getPlaylistTrackLabel = (track = {}) => {
  const width = parseTrackMetric(track?.width);
  const height = parseTrackMetric(track?.height);
  if (height > 0) return `${height}p`;
  if (width > 0 && height > 0) return `${width}x${height}`;
  const bitrate = parseTrackMetric(track?.bitrate || track?.avg_bitrate);
  if (bitrate > 0) return `${Math.round(bitrate / 1000)}kbps`;
  return "Unknown";
};

const normalizePlaylistTrackArray = (value) => (
  Array.isArray(value)
    ? value
    : (value && typeof value === "object" ? Object.values(value) : [])
);

const collectPlaylistTrackArrays = (obj) => {
  const out = [];
  const seen = new Set();
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      if (
        node.length &&
        typeof node[0] === "object" &&
        node[0] &&
        (node[0].segments || node[0].index_segment)
      ) {
        const sig = JSON.stringify(Object.keys(node[0]).sort());
        if (!seen.has(sig)) {
          out.push(node);
          seen.add(sig);
        }
      }
      node.forEach(walk);
      return;
    }
    for (const k in node) {
      if (Object.prototype.hasOwnProperty.call(node, k)) walk(node[k]);
    }
  };
  walk(obj);
  return out;
};

const extractTracksFromPlaylistPayload = (data) => {
  let videoTracks = normalizePlaylistTrackArray(data && data.video);
  let audioTracks = normalizePlaylistTrackArray(data && data.audio);

  if (!videoTracks.length) {
    const candidates = collectPlaylistTrackArrays(data);
    if (candidates.length) videoTracks = candidates[0];
  }
  if (!audioTracks.length) {
    const candidates = collectPlaylistTrackArrays(data);
    if (candidates.length) audioTracks = candidates[candidates.length - 1];
  }

  return {
    videoTracks: Array.isArray(videoTracks) ? videoTracks : [],
    audioTracks: Array.isArray(audioTracks) ? audioTracks : [],
  };
};

const findTrackByResolutionHint = (tracks = [], hint = null) => {
  if (!Array.isArray(tracks) || !tracks.length || !hint) return null;
  const targetWidth = parseTrackMetric(hint.width);
  const targetHeight = parseTrackMetric(hint.height);
  if (!targetWidth && !targetHeight) return null;

  const exact = tracks.find(
    (track) =>
      parseTrackMetric(track?.width) === targetWidth &&
      parseTrackMetric(track?.height) === targetHeight
  );
  if (exact) return exact;

  const byHeight = tracks.find((track) => parseTrackMetric(track?.height) === targetHeight);
  if (byHeight) return byHeight;

  const nearest = [...tracks].sort((a, b) => {
    const diffA = Math.abs(parseTrackMetric(a?.height) - targetHeight);
    const diffB = Math.abs(parseTrackMetric(b?.height) - targetHeight);
    return diffA - diffB;
  });
  return nearest[0] || null;
};

const buildPlaylistQualityEntries = (videoTracks = []) => {
  const sorted = sortTracksByQuality(videoTracks);
  return sorted.map((track, index) => {
    const width = parseTrackMetric(track?.width);
    const height = parseTrackMetric(track?.height);
    const bitrate = parseTrackMetric(track?.bitrate || track?.avg_bitrate);
    const label = getPlaylistTrackLabel(track);
    return {
      index,
      rendition: label,
      quality: label,
      width,
      height,
      bitrate,
      avg_bitrate: parseTrackMetric(track?.avg_bitrate),
      fps: parseTrackMetric(track?.fps || track?.frame_rate) || null,
      size_short: bitrate > 0 ? `${Math.round(bitrate / 1000)} kbps` : "Adaptive stream",
      source: "playlist_json",
    };
  });
};

const sortManifestVariantsByQuality = (variants = []) => {
  if (!Array.isArray(variants)) return [];
  return [...variants].sort((a, b) => {
    const resA = parseTrackMetric(a?.width) * parseTrackMetric(a?.height);
    const resB = parseTrackMetric(b?.width) * parseTrackMetric(b?.height);
    if (resB !== resA) return resB - resA;
    const bwA = parseTrackMetric(a?.bandwidth || a?.avgBandwidth);
    const bwB = parseTrackMetric(b?.bandwidth || b?.avgBandwidth);
    if (bwB !== bwA) return bwB - bwA;
    const fpsA = parseTrackMetric(a?.frameRate);
    const fpsB = parseTrackMetric(b?.frameRate);
    return fpsB - fpsA;
  });
};

const getManifestVariantLabel = (variant = {}) => {
  const width = parseTrackMetric(variant?.width);
  const height = parseTrackMetric(variant?.height);
  if (height > 0) return `${height}p`;
  if (width > 0 && height > 0) return `${width}x${height}`;
  const bitrate = parseTrackMetric(variant?.bandwidth || variant?.avgBandwidth);
  if (bitrate > 0) return `${Math.round(bitrate / 1000)}kbps`;
  return "unknown";
};

const derivePlaylistJsonUrlFromVideoInfo = (videoInfo = {}) => {
  if (!videoInfo || typeof videoInfo !== "object") return null;

  const cleanUrl = (input) => {
    if (!input) return null;
    try {
      let value = String(input);
      if (value.startsWith("//")) value = `https:${value}`;
      const url = new URL(value);
      url.hash = "";
      // playlist.json does not need the stream format selector.
      url.searchParams.delete("sf");
      return url.toString();
    } catch (_) {
      return String(input || "") || null;
    }
  };

  const isPlaylistLikeUrl = (input) => {
    const value = String(input || "");
    return /playlist\.json|\.mpd|dash|playlist\.m3u8/i.test(value) && !/\/config(?:[?#/]|$)/i.test(value);
  };

  const explicitPlaylistJsonUrl = isPlaylistLikeUrl(videoInfo.playlistJsonUrl)
    ? videoInfo.playlistJsonUrl
    : null;

  const direct =
    explicitPlaylistJsonUrl ||
    videoInfo.dashUrl ||
    videoInfo.config?.request?.files?.dash?.cdns?.[
      videoInfo.config?.request?.files?.dash?.default_cdn
    ]?.url ||
    videoInfo.config?.request?.files?.dash?.cdns?.[
      videoInfo.config?.request?.files?.dash?.default_cdn
    ]?.avc_url ||
    Object.values(videoInfo.config?.request?.files?.dash?.cdns || {})[0]?.url ||
    Object.values(videoInfo.config?.request?.files?.dash?.cdns || {})[0]?.avc_url;

  if (direct) return cleanUrl(direct);

  const hlsUrl =
    videoInfo.hlsUrl ||
    videoInfo.config?.request?.files?.hls?.cdns?.[
      videoInfo.config?.request?.files?.hls?.default_cdn
    ]?.url ||
    videoInfo.config?.request?.files?.hls?.cdns?.[
      videoInfo.config?.request?.files?.hls?.default_cdn
    ]?.avc_url ||
    Object.values(videoInfo.config?.request?.files?.hls?.cdns || {})[0]?.url ||
    Object.values(videoInfo.config?.request?.files?.hls?.cdns || {})[0]?.avc_url;

  if (!hlsUrl) return null;

  try {
    let value = String(hlsUrl);
    if (!/playlist\.m3u8/i.test(value)) return null;
    value = value.replace(/playlist\.m3u8/gi, "playlist.json");
    return cleanUrl(value);
  } catch (_) {
    return null;
  }
};

async function enrichVideoInfoWithAdaptiveQualities(videoInfo, hints = {}) {
  if (!videoInfo || typeof videoInfo !== "object") return videoInfo;
  if (Array.isArray(videoInfo.playlistQualities) && videoInfo.playlistQualities.length > 0) {
    if (!videoInfo.playlistJsonUrl) {
      const existing = derivePlaylistJsonUrlFromVideoInfo(videoInfo);
      if (existing) videoInfo.playlistJsonUrl = existing;
    }
    return videoInfo;
  }

  const playlistJsonUrl = derivePlaylistJsonUrlFromVideoInfo(videoInfo);
  if (!playlistJsonUrl) return videoInfo;
  if (!videoInfo.playlistJsonUrl) videoInfo.playlistJsonUrl = playlistJsonUrl;

  try {
    const playlistQualities = await extractPlaylistQualities(playlistJsonUrl, hints);
    if (Array.isArray(playlistQualities) && playlistQualities.length > 0) {
      videoInfo.playlistQualities = playlistQualities;
      if (!videoInfo.width && playlistQualities[0]?.width) {
        videoInfo.width = playlistQualities[0].width;
      }
      if (!videoInfo.height && playlistQualities[0]?.height) {
        videoInfo.height = playlistQualities[0].height;
      }
      console.log(
        ` Added ${playlistQualities.length} adaptive quality options from playlist JSON`
      );
    }
  } catch (error) {
    console.warn(
      " Failed to enrich adaptive playlist qualities:",
      error?.message || error
    );
  }

  // Fallback: derive quality options directly from HLS master variants.
  if (
    (!Array.isArray(videoInfo.playlistQualities) || videoInfo.playlistQualities.length === 0) &&
    videoInfo.hlsUrl
  ) {
    try {
      const response = await fetch(String(videoInfo.hlsUrl), { credentials: "omit" });
      if (response && response.ok) {
        const manifestContent = await response.text();
        const manifest = parseM3U8(manifestContent);
        if (manifest?.isMasterPlaylist && Array.isArray(manifest.variants) && manifest.variants.length > 0) {
          const sortedVariants = sortManifestVariantsByQuality(manifest.variants);
          const variantEntries = sortedVariants.map((variant, index) => {
            const width = parseTrackMetric(variant?.width);
            const height = parseTrackMetric(variant?.height);
            const bitrate = parseTrackMetric(variant?.bandwidth || variant?.avgBandwidth);
            const label = getManifestVariantLabel(variant);
            return {
              index,
              rendition: label,
              quality: label,
              width,
              height,
              bitrate,
              avg_bitrate: parseTrackMetric(variant?.avgBandwidth),
              fps: parseTrackMetric(variant?.frameRate) || null,
              size_short: bitrate > 0 ? `${Math.round(bitrate / 1000)} kbps` : "Adaptive stream",
              source: "hls_master",
            };
          });
          if (variantEntries.length > 0) {
            videoInfo.playlistQualities = variantEntries;
            if (!videoInfo.width && variantEntries[0]?.width) {
              videoInfo.width = variantEntries[0].width;
            }
            if (!videoInfo.height && variantEntries[0]?.height) {
              videoInfo.height = variantEntries[0].height;
            }
            console.log(
              ` Added ${variantEntries.length} adaptive quality options from HLS master fallback`
            );
          }
        }
      }
    } catch (error) {
      console.warn(" Failed to enrich adaptive qualities from HLS master:", error?.message || error);
    }
  }

  return videoInfo;
}

const normalizeHostPath = (input) => {
  try {
    if (!input) return '';
    let value = String(input);
    if (value.startsWith('//')) value = `https:${value}`;
    const url = new URL(value);
    let hostPath = `${url.host}${url.pathname}`;
    if (hostPath.endsWith('/')) hostPath = hostPath.slice(0, -1);
    return hostPath;
  } catch (_) {
    try {
      const value = String(input || '').replace(/^https?:\/\//i, '');
      const noHash = value.split('#')[0];
      const noQuery = noHash.split('?')[0];
      return noQuery.replace(/\/$/, '');
    } catch (_) {
      return String(input || '');
    }
  }
};

const hasChrome = () => typeof chrome !== 'undefined';

const safeGetActiveTab = async (preferredTabId = null) => {
  if (!hasChrome()) return null;
  if (preferredTabId != null) {
    try {
      const tab = await chrome.tabs.get(Number(preferredTabId));
      if (tab && tab.id != null) return tab;
    } catch (_) {}
  }
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs?.[0] || null;
  } catch (_) {
    return null;
  }
};

const sendMessageSafeToTab = async (tabId, message, frameId) => {
  if (!hasChrome() || tabId == null) return undefined;
  try {
    return await new Promise((resolve) => {
      const options = frameId != null ? { frameId } : undefined;
      chrome.tabs.sendMessage(tabId, message, options, (response) => resolve(response));
    });
  } catch (_) {
    return undefined;
  }
};

const runInMainWorld = async (tabId, frameId, func, args = []) => {
  if (!hasChrome() || tabId == null || frameId == null) return undefined;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      world: 'MAIN',
      func,
      args,
    });
    return Array.isArray(results) ? results[0]?.result : undefined;
  } catch (_) {
    return undefined;
  }
};

const scoreVimeoFrame = (frame = {}, wanted = {}) => {
  const frameUrl = String(frame.url || '');
  const normalizedFrameUrl = normalizeHostPath(frameUrl);
  const normalizedWantedUrl = normalizeHostPath(wanted.frameUrl || null);

  const wantedFrameId = Number.isInteger(wanted.frameId) ? wanted.frameId : null;
  const wantedId = wanted.videoId != null ? String(wanted.videoId) : null;

  let score = 0;
  if (wantedFrameId != null && frame.frameId === wantedFrameId) score += 50;
  if (wanted.frameUrl && (frameUrl === wanted.frameUrl || (normalizedFrameUrl && normalizedFrameUrl === normalizedWantedUrl))) score += 6;
  if (wanted.frameUrl && (frameUrl.startsWith(wanted.frameUrl) || (normalizedFrameUrl && normalizedFrameUrl.startsWith(normalizedWantedUrl)))) score += 4;
  if (wantedId && /\/video\/(\d+)/.test(frameUrl)) {
    const match = frameUrl.match(/\/video\/(\d+)/);
    if (match && String(match[1]) === wantedId) score += 2;
  }
  if (frameUrl.includes('player.vimeo.com')) score += 3;
  if (frameUrl.includes('vimeo.com')) score += 2;
  return score;
};

const listPlayerFrames = async (tabId, wanted = {}, { ensureIframeUrl = null, strictFrameMatch = false } = {}) => {
  if (!hasChrome() || tabId == null) return [];

  if (ensureIframeUrl && wanted.frameId == null) {
    await sendMessageSafeToTab(tabId, { action: 'ensurePlayerIframe', url: ensureIframeUrl });
  }

  const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => []);
  let candidates = (frames || []).filter((frame) => {
    const url = frame?.url || '';
    return url.includes('player.vimeo.com') || url.includes('vimeo.com');
  });

  candidates = candidates.sort(
    (a, b) => scoreVimeoFrame(b, wanted) - scoreVimeoFrame(a, wanted)
  );

  if (wanted.frameId != null) {
    const exact = candidates.find((frame) => frame.frameId === wanted.frameId);
    if (exact) {
      candidates = strictFrameMatch
        ? [exact]
        : [exact, ...candidates.filter((frame) => frame.frameId !== wanted.frameId)];
    }
  }

  return candidates;
};

const baseDownloadUtils = {
  sendProgressUpdate: (percentage, status, speed = '', extra = {}) =>
    sendProgressUpdate(percentage, status, speed, extra),
  sendDownloadComplete: (message) => sendDownloadComplete(message),
  sendDownloadError: (message) => sendDownloadError(message),
  sendDownloadCancelled: (message) => sendDownloadCancelled(message),
  sendProgressToContentScript: (downloadId, filename, downloaded, total, progress, status, extra = {}) =>
    sendProgressToContentScript(downloadId, filename, downloaded, total, progress, status, extra),
  updateGlobalDownloadState: (downloadId, payload = {}) => updateGlobalDownloadState(downloadId, payload),
  removeDownloadManagerStorageEntry: (downloadId) => removeDownloadManagerStorageEntry(downloadId),
};

// Helper: normalize URLs for matching across frames (ignore scheme, query, hash)
function __normalizeUrlForMatch(u) {
  return normalizeHostPath(u);
}

function createIsolatedUtils(downloadId) {
  const id = downloadId != null ? String(downloadId) : null;
  const isolatedState = {
    downloadCancelled: false,
    currentDownloadProgress: { percentage: 0, status: '', speed: '' },
  };

  return {
    ...baseDownloadUtils,
    currentDownloadId: id,
    sendProgressUpdate: (percentage, status, speed = '', extra = {}) => {
      const context = { ...extra };
      if (id && context.downloadId == null) context.downloadId = id;
      baseDownloadUtils.sendProgressUpdate(percentage, status, speed, context);
    },
    sendProgressToContentScript: (downloadIdOverride, filename, downloaded = 0, total = 0, progress = 0, status = 'Downloading...', extra = {}) => {
      const targetId = id || (downloadIdOverride != null ? String(downloadIdOverride) : null);
      if (!targetId) return;
      baseDownloadUtils.sendProgressToContentScript(targetId, filename, downloaded, total, progress, status, extra);
    },
    updateGlobalDownloadState: (downloadIdOverride, payload = {}) => {
      const targetId = id || (downloadIdOverride != null ? String(downloadIdOverride) : null);
      if (!targetId) return;
      baseDownloadUtils.updateGlobalDownloadState(targetId, payload);
    },
    removeFromGlobalDownloadState: (downloadIdOverride) => {
      const targetId = id || (downloadIdOverride != null ? String(downloadIdOverride) : null);
      if (!targetId) return;
      baseDownloadUtils.removeDownloadManagerStorageEntry(targetId);
    },
    getGlobalState: () => ({
      downloadCancelled: isolatedState.downloadCancelled,
      currentDownloadProgress: { ...isolatedState.currentDownloadProgress },
      activeDownloadIds: downloadTaskRegistry.getTrackedChromeDownloadIds(),
      activeDownloadCount: downloadTaskRegistry.getActiveCount(),
      offscreenBusy,
      offscreenQueueLength: offscreenProcessingQueue.length,
    }),
    setGlobalState: (updates = {}) => {
      if (Object.prototype.hasOwnProperty.call(updates, 'downloadCancelled')) {
        isolatedState.downloadCancelled = !!updates.downloadCancelled;
      }
      if (Object.prototype.hasOwnProperty.call(updates, 'currentDownloadProgress') && updates.currentDownloadProgress) {
        isolatedState.currentDownloadProgress = { ...updates.currentDownloadProgress };
      }
    },
    attachAbortSignal: (signal) => {
      if (!signal) return;
      isolatedState.downloadCancelled = signal.aborted || isolatedState.downloadCancelled;
      try {
        signal.addEventListener('abort', () => {
          isolatedState.downloadCancelled = true;
        }, { once: true });
      } catch (_) {}
    },
  };
}

function createBoundUtils(options = {}, overrides = {}) {
  const utils = options?.utils || baseDownloadUtils;
  const explicitId = overrides.downloadId != null ? String(overrides.downloadId) : null;
  const optionId = options?.queueDownloadId != null ? String(options.queueDownloadId) : null;
  const targetId = explicitId || optionId || null;
  const defaultFilename = overrides.filename || options?.filename || null;

  return {
    sendProgressUpdate: (percentage, status, speed = '', extra = {}) => {
      const context = { ...extra };
      if (targetId && context.downloadId == null) context.downloadId = targetId;
      if (!context.filename && defaultFilename) context.filename = defaultFilename;
      utils.sendProgressUpdate(percentage, status, speed, context);
    },
    sendProgressToContentScript: (filename, downloaded = 0, total = 0, progress = 0, status = 'Downloading...', extra = {}) => {
      const ctx = { ...extra };
      if (!targetId) return;
      utils.sendProgressToContentScript(targetId, filename, downloaded, total, progress, status, ctx);
    },
    sendDownloadComplete: (message) => utils.sendDownloadComplete(message),
    sendDownloadError: (message) => utils.sendDownloadError(message),
    sendDownloadCancelled: (message) => utils.sendDownloadCancelled(message),
    updateGlobalDownloadState: (payload = {}) => {
      if (!targetId) return;
      utils.updateGlobalDownloadState(targetId, payload);
    },
    removeFromGlobalDownloadState: () => {
      if (!targetId) return;
      utils.removeDownloadManagerStorageEntry(targetId);
    },
  };
}

function generateDownloadId() {
  return downloadTaskRegistry.generateId();
}

function queueDownload(taskPayload = {}, reservation = null) {
  const entry = downloadTaskRegistry.registerDownload({ videoInfo: taskPayload, reservation });
  try {
    if (String(taskPayload.source || '').toLowerCase() === 'overlay') {
      overlayCancelLockouts.set(String(entry.id), Date.now() + 8000); // 8s lockout
    }
  } catch (_) {}
  processDownloadQueue();
  return entry.id;
}

async function cancelDownload(downloadId) {
  if (downloadId == null) return false;

  const originalId = String(downloadId);
  let effectiveId = originalId;
  let entry = downloadTaskRegistry.get(effectiveId);
  const numericOriginal = Number(originalId);

  if (!entry && Number.isFinite(numericOriginal)) {
    const mappedFromChrome = downloadTaskRegistry.getDownloadIdForChromeId?.(numericOriginal);
    if (mappedFromChrome) {
      effectiveId = String(mappedFromChrome);
      entry = downloadTaskRegistry.get(effectiveId);
    }
  }

  // Guard: ignore spurious very-early cancels for overlay-triggered jobs (time-based lockout)
  try {
    const idsToCheck = new Set([effectiveId, originalId]);
    for (const id of idsToMark) idsToCheck.add(id);
    const nowTs = Date.now();
    for (const cid of idsToCheck) {
      const exp = overlayCancelLockouts.get(String(cid));
      if (typeof exp === 'number' && nowTs < exp) {
        console.log(` Ignoring early cancel within overlay lockout for ${cid}`);
        return false;
      }
    }
  } catch (_) {}

  if (!entry) {
    const mapped = chromeDownloadIdMap.get(originalId);
    if (mapped) {
      effectiveId = String(mapped);
      entry = downloadTaskRegistry.get(effectiveId);
    }
  }

  const offscreenInfo =
    getOffscreenRequestByDownloadId(effectiveId) ||
    getOffscreenRequestByDownloadId(originalId);

  const idsToMark = new Set([originalId, effectiveId]);
  if (entry?.chromeDownloadIds && entry.chromeDownloadIds.size > 0) {
    for (const chromeId of entry.chromeDownloadIds) {
      idsToMark.add(String(chromeId));
    }
  }
  if (chromeDownloadIdMap.has(effectiveId)) {
    idsToMark.add(String(chromeDownloadIdMap.get(effectiveId)));
  }
  if (offscreenInfo) {
    for (const alias of offscreenInfo.aliases) {
      idsToMark.add(alias);
    }
  }

  for (const id of idsToMark) {
    if (id === null || id === undefined) continue;
    const key = String(id);
    try { __downloadsAwaitingUserInteraction.delete(key); } catch (_) {}
    try { __dmCancelledIds.add(key); } catch (_) {}
    cancelContextById(key);
  }

  if (offscreenInfo) {
    requestOffscreenCancellation(offscreenInfo);
  }

  let success = false;

  if (!entry) {
    if (Number.isFinite(numericOriginal)) {
      try {
        chrome.downloads.cancel(numericOriginal, () => {
          if (chrome.runtime.lastError) {
            console.warn(` Failed to cancel Chrome download ${numericOriginal}: ${chrome.runtime.lastError.message}`);
          } else {
            console.log(` Cancelled Chrome download: ${numericOriginal}`);
          }
        });
        rejectPendingChromeDownload(numericOriginal, new Error('Download cancelled by user'));
        success = true;
      } catch (error) {
        console.warn(` Error cancelling Chrome download ${numericOriginal}:`, error?.message || error);
      }
      try { downloadTaskRegistry.detachChromeDownload(numericOriginal); } catch (_) {}
    }

    try { await sendCancelToContentScript(effectiveId); } catch (_) {}
    try { await propagateDownloadManagerRemoval(effectiveId); } catch (_) {}
    try { await removeDownloadManagerStorageEntry(effectiveId); } catch (_) {}
    cleanupContextById(effectiveId);
    processDownloadQueue();
    return success;
  }

  console.log(` Cancelling download: ${effectiveId} (status: ${entry.status})`);
  success = true;
  const wasQueued = entry.status === 'queued';

  downloadTaskRegistry.markCancelled(effectiveId, 'user');

  if (entry.status === 'downloading' && entry.abortController) {
    try {
      entry.abortController.abort('Download cancelled by user');
    } catch (error) {
      console.warn(` Failed to abort controller for ${effectiveId}:`, error?.message || error);
    }
  }

  if (wasQueued) {
    try { downloadTaskRegistry.updateProgress(effectiveId, { percentage: 0, status: 'Cancelled' }); } catch (_) {}
    try { downloadTaskRegistry.remove(effectiveId); } catch (_) {}
    cleanupContextById(effectiveId);
  }

  if (entry.chromeDownloadIds && entry.chromeDownloadIds.size > 0) {
    for (const chromeId of Array.from(entry.chromeDownloadIds)) {
      try {
        chrome.downloads.cancel(chromeId, () => {
          if (chrome.runtime.lastError) {
            console.warn(` Failed to cancel Chrome download ${chromeId}: ${chrome.runtime.lastError.message}`);
          } else {
            console.log(` Cancelled Chrome download ${chromeId} for ${effectiveId}`);
          }
        });
        rejectPendingChromeDownload(chromeId, new Error('Download cancelled by user'));
      } catch (error) {
        console.warn(` Error cancelling Chrome download ${chromeId}:`, error?.message || error);
      }
      try { downloadTaskRegistry.detachChromeDownload(chromeId); } catch (_) {}
    }
  }

  const mappedChromeId = chromeDownloadIdMap.get(effectiveId);
  if (mappedChromeId != null) {
    try {
      chrome.downloads.cancel(mappedChromeId, () => {
        if (chrome.runtime.lastError) {
          console.warn(` Failed to cancel Chrome download ${mappedChromeId}: ${chrome.runtime.lastError.message}`);
        } else {
          console.log(` Cancelled Chrome download ${mappedChromeId} for ${effectiveId}`);
        }
      });
      rejectPendingChromeDownload(mappedChromeId, new Error('Download cancelled by user'));
    } catch (error) {
      console.warn(` Error cancelling Chrome download ${mappedChromeId}:`, error?.message || error);
    }
    try { downloadTaskRegistry.detachChromeDownload(mappedChromeId); } catch (_) {}
    chromeDownloadIdMap.delete(effectiveId);
  }

  const displayName = entry.videoInfo?.title || __downloadIdToName.get(effectiveId) || 'Video';
  const cancelUtils = createBoundUtils({ queueDownloadId: effectiveId }, { filename: displayName, downloadId: effectiveId });
  try {
    cancelUtils.sendProgressToContentScript(
      displayName,
      0,
      0,
      0,
      'Cancelled',
      { awaitingUserInteraction: false }
    );
    cancelUtils.sendDownloadCancelled(`Cancelled: ${displayName}`);
  } catch (error) {
    console.warn(' Failed to propagate cancellation progress update:', error?.message || error);
  }
  try { await sendCancelToContentScript(effectiveId); } catch (_) {}
  try { await propagateDownloadManagerRemoval(effectiveId); } catch (_) {}
  try { await removeDownloadManagerStorageEntry(effectiveId); } catch (_) {}

  processDownloadQueue();
  return success;
}

async function processDownloadQueue() {
  try {
    const activeCount = downloadTaskRegistry.getActiveCount();
    const queuedItems = downloadTaskRegistry.getQueuedEntries();
    if (activeCount >= maxConcurrentDownloads) return;
    const slotsAvailable = Math.max(0, maxConcurrentDownloads - activeCount);
    const itemsToStart = queuedItems.slice(0, slotsAvailable);
    for (const item of itemsToStart) {
      await startQueuedDownload(item);
    }
  } catch (error) {
    console.warn(' Failed to process download queue:', error?.message || error);
  }
}

async function buildDownloadManagerSnapshot() {
  const state = await getPersistedDownloadState(true);
  const normalized = new Map();

  Object.entries(state.downloads || {}).forEach(([id, info]) => {
    normalized.set(String(id), {
      id: String(id),
      filename: info.filename || 'Video',
      downloaded: info.downloaded || 0,
      total: info.total || 0,
      progress: info.progress || 0,
      status: info.status || 'Downloading...',
      awaitingUserInteraction: !!info.awaitingUserInteraction,
      isCompleted: !!info.isCompleted,
      isCancelled: !!info.isCancelled,
      lastUpdate: info.lastUpdate || state.lastUpdate || Date.now(),
    });
  });

  const activeEntries = typeof downloadTaskRegistry.getActiveEntries === 'function'
    ? downloadTaskRegistry.getActiveEntries()
    : [];

  activeEntries.forEach((entry) => {
    if (!entry) return;
    const id = String(entry.id);
    const stored = normalized.get(id) || {};
    const progressInfo = entry.progress || {};
    normalized.set(id, {
      id,
      filename: stored.filename || entry.videoInfo?.title || entry.videoInfo?.filename || 'Video',
      downloaded: stored.downloaded || progressInfo.downloaded || 0,
      total: stored.total || progressInfo.total || 0,
      progress: Math.max(stored.progress || 0, progressInfo.percentage || 0),
      status: progressInfo.status || stored.status || entry.status || 'Downloading...',
      awaitingUserInteraction: stored.awaitingUserInteraction || false,
      isCompleted: stored.isCompleted || entry.status === 'completed',
      isCancelled: stored.isCancelled || entry.status === 'cancelled',
      lastUpdate: entry.lastUpdate || stored.lastUpdate || Date.now(),
    });
  });

  const queuedEntries = typeof downloadTaskRegistry.getQueuedEntries === 'function'
    ? downloadTaskRegistry.getQueuedEntries()
    : [];

  queuedEntries.forEach((entry) => {
    if (!entry) return;
    const id = String(entry.id);
    if (normalized.has(id)) return;
    normalized.set(id, {
      id,
      filename: entry.videoInfo?.title || entry.videoInfo?.filename || 'Video',
      downloaded: 0,
      total: 0,
      progress: 0,
      status: 'Queued',
      awaitingUserInteraction: false,
      isCompleted: false,
      isCancelled: false,
      lastUpdate: entry.queueTimestamp || entry.lastUpdate || Date.now(),
    });
  });

  const activeDownloads = Array.from(normalized.values());
  const queueItems = queuedEntries.map((entry) => ({
    id: String(entry.id),
    filename: entry.videoInfo?.title || entry.videoInfo?.filename || 'Video',
    status: entry.status || 'Queued',
    queuedAt: entry.queueTimestamp || entry.lastUpdate || Date.now(),
  }));

  const queueSnapshot = typeof downloadTaskRegistry.getQueueSnapshot === 'function'
    ? downloadTaskRegistry.getQueueSnapshot()
    : {
        queued: queuedEntries.length,
        downloading: activeEntries.length,
        cancelled: typeof downloadTaskRegistry.getCancelledEntries === 'function'
          ? downloadTaskRegistry.getCancelledEntries().length
          : 0,
        total: normalized.size,
        maxConcurrent: maxConcurrentDownloads,
      };

  return {
    activeDownloads,
    queueItems,
    queue: queueSnapshot,
    downloads: activeDownloads,
  };
}

async function startQueuedDownload(entry) {
  if (!entry) return;
  const abortController = new AbortController();
  const utils = createIsolatedUtils(entry.id);
  entry.utils = utils;
  const marked = downloadTaskRegistry.markActive(entry.id, { abortController });
  if (!marked) return;
  swKeepAlive.start();

  const context = getContextById(entry.id) || createDownloadContext(entry.id);
  registerAbortController(context, abortController);

  const downloadPromise = (async () => {
    const payload = entry.videoInfo || {};
    const url = payload.url;
    const videoInfo = payload.videoInfo ?? null;
    const selectedQualityIndex = normalizeQualityIndex(
      Object.prototype.hasOwnProperty.call(payload, 'selectedQualityIndex')
        ? payload.selectedQualityIndex
        : null
    );
    const embedInfo = payload.embedInfo ?? null;
    const senderFrameId = payload.senderFrameId != null ? payload.senderFrameId : null;
    const sourceTag = typeof payload.source === 'string' ? payload.source : null;
    const targetTabId = payload.targetTabId || embedInfo?.tabId || null;
    try {
      // Prefer the highest-value URL for extraction:
      // - If the page is a review/ondemand/event URL, use that (unlocks review data/API path)
      // - Else fall back to the player iframe
      let effectiveUrl = url;
      try {
        if (embedInfo) {
          const pageUrl = embedInfo.pageUrl || null;
          if (pageUrl && /\/(review|ondemand|event)\//i.test(String(pageUrl))) {
            effectiveUrl = pageUrl;
          } else if (embedInfo.iframeSrc) {
            effectiveUrl = embedInfo.iframeSrc;
          } else if (embedInfo.videoId) {
            effectiveUrl = `https://player.vimeo.com/video/${String(embedInfo.videoId)}`;
          }
        }
      } catch {}

      await downloadVimeoVideo(effectiveUrl, videoInfo, selectedQualityIndex, {
        abortSignal: abortController.signal,
        queueDownloadId: entry.id,
        downloadContext: context,
        utils,
        embedInfo,
        targetTabId,
        preferredFrameId: senderFrameId || (embedInfo && embedInfo.preferredFrameId) || null,
        strictFrameMatch: sourceTag === 'overlay',
      });
      return { success: true, id: entry.id, title: videoInfo?.title || payload?.videoInfo?.title || 'Vimeo download' };
    } catch (error) {
      const msg = (error?.message || '').toLowerCase();
      const isAbort = (
        abortController.signal.aborted ||
        error?.name === 'AbortError' ||
        msg.includes('cancel') ||
        msg.includes('user_canceled') ||
        msg.includes('user cancelled') ||
        msg.includes('user canceled') ||
        msg.includes('download cancelled') ||
        msg.includes('download canceled') ||
        msg.includes('download cancelled by user')
      );
      return { success: false, id: entry.id, title: videoInfo?.title || payload?.videoInfo?.title || 'Vimeo download', error, cancelled: isAbort };
    }
  })();

  marked.promise = downloadPromise;

  downloadPromise
    .then((result) => {
      handleDownloadCompletion(entry.id, result).catch((e) => {
        console.warn(' Failed to finalize download:', e?.message || e);
      });
    })
    .catch((error) => {
      handleDownloadCompletion(entry.id, { success: false, id: entry.id, error, cancelled: abortController.signal.aborted }).catch((e) => {
        console.warn(' Failed to finalize download:', e?.message || e);
      });
    })
    .finally(() => {
      unregisterAbortController(context, abortController);
    });
}

async function handleDownloadCompletion(downloadId, result) {
  const entrySnapshot = downloadTaskRegistry.get(downloadId);
  // Prefer previously-shown name so we don't regress to generic labels at 100%
  const displayName = __downloadIdToName.get(downloadId) || entrySnapshot?.videoInfo?.title || result?.title || 'Video';
  const boundUtils = createBoundUtils({ queueDownloadId: downloadId }, { filename: displayName, downloadId });

  try {
    if (!result?.success) {
      if (result?.cancelled) {
        downloadTaskRegistry.markCancelled(downloadId, result?.error || 'cancelled');
        try {
          boundUtils.sendProgressToContentScript(
            displayName,
            entrySnapshot?.progress?.downloaded || 0,
            entrySnapshot?.progress?.total || 0,
            entrySnapshot?.progress?.percentage || 0,
            'Cancelled',
            { awaitingUserInteraction: false }
          );
          boundUtils.sendDownloadCancelled(`Cancelled: ${displayName}`);
        } catch (_) {}
      } else {
        // Read before markFailed: the early release forgets the held access.
        // A merge that stalled or was cut off: trial holds report the code with their release
        // (error.trialErrorCode); everyone else reports it here.
        const mergeCode = mergeErrorCode(result?.error);
        if (mergeCode && !hasHeldTrialAccess(downloadId)) {
          try { void globalThis.Auth?.trackEvent?.("download_failed", { errorCode: mergeCode }); } catch (_) {}
        }
        const drmMessage = isVimeoDrmError(result?.error) ? vimeoDrmUserMessage(hasHeldTrialAccess(downloadId)) : null;
        downloadTaskRegistry.markFailed(downloadId, result?.error || 'Unknown error');
        try {
          boundUtils.sendProgressToContentScript(
            displayName,
            entrySnapshot?.progress?.downloaded || 0,
            entrySnapshot?.progress?.total || 0,
            entrySnapshot?.progress?.percentage || 0,
            drmMessage || `Failed: ${result?.error?.message || result?.error || 'Unknown error'}`,
            { awaitingUserInteraction: false }
          );
          boundUtils.sendDownloadError(drmMessage || `Download failed: ${displayName}`);
        } catch (_) {}
      }
    } else {
      downloadTaskRegistry.markCompleted(downloadId);
      try {
        boundUtils.sendProgressUpdate(100, 'Completed', '', {
          downloadId,
          filename: displayName,
          downloaded: entrySnapshot?.progress?.total || 0,
          total: entrySnapshot?.progress?.total || 0,
        });
        boundUtils.sendProgressToContentScript(
          displayName,
          entrySnapshot?.progress?.total || 0,
          entrySnapshot?.progress?.total || 0,
          100,
          'Completed',
          { awaitingUserInteraction: false }
        );
        boundUtils.sendDownloadComplete(`Download completed: ${displayName}`);
        // Persist a completed snapshot so content script snapshots keep
        // the item visible briefly before cleanup
        try {
          boundUtils.updateGlobalDownloadState({
            filename: displayName,
            status: 'Completed',
            progress: 100,
            isCompleted: true,
            downloaded: entrySnapshot?.progress?.total || 0,
            total: entrySnapshot?.progress?.total || 0,
          });
        } catch (_) {}
      } catch (_) {}
    }
  } catch (error) {
    console.warn(' Failed to update download task registry:', error?.message || error);
  }

  // For successful completions, keep the entry visible for a short while
  // so the Download Manager can show 100% before it disappears, mirroring Loom.
  if (result?.success) {
    setTimeout(async () => {
      try { await removeDownloadManagerStorageEntry(downloadId); } catch (_) {}
    }, Math.max(0, Number(COMPLETE_LINGER_MS) || 0));
  } else {
    // For cancellations/errors, remove immediately and propagate hide to the content
    try { await propagateDownloadManagerRemoval(downloadId); } catch (error) {
      console.warn(' Failed to propagate download removal:', error?.message || error);
    }
    try { await removeDownloadManagerStorageEntry(downloadId); } catch (_) {}
  }
  chromeDownloadIdMap.delete(String(downloadId));
  cleanupContextById(downloadId);
  try { downloadTaskRegistry.remove(downloadId); } catch (_) {}
  processDownloadQueue();
  try { overlayCancelLockouts.delete(String(downloadId)); } catch (_) {}
}

function createDownloadContext(initialId = null) {
  const context = {
    ids: new Set(),
    controllers: new Set(),
    cancelled: false,
  };
  if (initialId !== null && initialId !== undefined) {
    linkContextId(context, initialId);
  }
  return context;
}

function linkContextId(context, id) {
  if (!context || id === null || id === undefined) return;
  const key = String(id);
  context.ids.add(key);
  downloadContexts.set(key, context);
}

function getContextById(id) {
  if (id === null || id === undefined) return null;
  return downloadContexts.get(String(id)) || null;
}

function registerAbortController(context, controller) {
  if (!context || !controller) return controller;
  context.controllers.add(controller);
  return controller;
}

function unregisterAbortController(context, controller) {
  if (!context || !controller) return;
  context.controllers.delete(controller);
}

function cancelContext(context, reason = 'Download cancelled by user') {
  if (!context || context.cancelled) return false;
  context.cancelled = true;
  for (const controller of Array.from(context.controllers)) {
    try { controller.abort(reason); } catch (_) {}
  }
  return true;
}

function cancelContextById(id, reason = 'Download cancelled by user') {
  const context = getContextById(id);
  if (!context) return false;
  return cancelContext(context, reason);
}

function isContextCancelled(context) {
  return !!(context && context.cancelled);
}

function cleanupContext(context) {
  if (!context) return;
  for (const id of context.ids) {
    downloadContexts.delete(id);
  }
  context.ids.clear();
  context.controllers.clear();
}

function cleanupContextById(id) {
  if (id == null) return;
  const context = getContextById(id);
  if (context) {
    cleanupContext(context);
  }
}

function registerChromeDownloadPromise(chromeDownloadId, downloadId = null, abortSignal = null) {
  return new Promise((resolve, reject) => {
    if (chromeDownloadId == null) {
      reject(new Error('Invalid chrome download id'));
      return;
    }

    const idKey = String(chromeDownloadId);

    const existing = pendingChromeDownloads.get(idKey);
    if (existing) {
      pendingChromeDownloads.delete(idKey);
      try { existing.reject(new Error('Replaced download registration')); } catch (_) {}
    }

    const entry = {
      chromeDownloadId,
      downloadId: downloadId != null ? String(downloadId) : null,
      abortSignal: null,
      abortListener: null,
      resolve: (value) => {
        cleanup();
        resolve(value);
      },
      reject: (error) => {
        cleanup();
        reject(error instanceof Error ? error : new Error(error || 'Download failed'));
      },
    };

    const cleanup = () => {
      if (entry.abortSignal && entry.abortListener) {
        try { entry.abortSignal.removeEventListener('abort', entry.abortListener); } catch (_) {}
      }
      pendingChromeDownloads.delete(idKey);
    };

    if (abortSignal && typeof abortSignal.addEventListener === 'function') {
      entry.abortSignal = abortSignal;
      entry.abortListener = () => {
        try { chrome.downloads.cancel(chromeDownloadId, () => {}); } catch (_) {}
        entry.reject(new Error('Download cancelled by user'));
      };
      try { abortSignal.addEventListener('abort', entry.abortListener, { once: true }); } catch (_) {}
      if (abortSignal.aborted) {
        entry.abortListener();
        return;
      }
    }

    pendingChromeDownloads.set(idKey, entry);
  });
}

function resolvePendingChromeDownload(chromeDownloadId, value = null) {
  const entry = pendingChromeDownloads.get(String(chromeDownloadId));
  if (entry) {
    entry.resolve(value);
  }
}

function rejectPendingChromeDownload(chromeDownloadId, error = null) {
  const entry = pendingChromeDownloads.get(String(chromeDownloadId));
  if (entry) {
    entry.reject(error || new Error('Download failed'));
  }
}

function registerOffscreenRequest({ requestId, downloadId = null, aliases = [], metadata = {} }) {
  if (!requestId) {
    return null;
  }
  const info = {
    requestId,
    aliases: new Set(),
    metadata: metadata || {},
    cancelRequested: false,
  };
  if (downloadId !== null && downloadId !== undefined) {
    info.aliases.add(String(downloadId));
  }
  for (const alias of aliases) {
    if (alias !== null && alias !== undefined) {
      info.aliases.add(String(alias));
    }
  }
  offscreenRequestsByRequestId.set(requestId, info);
  for (const alias of info.aliases) {
    offscreenRequestsByDownloadId.set(alias, info);
  }
  return info;
}

function unregisterOffscreenRequest(info) {
  if (!info) return;
  for (const alias of info.aliases || []) {
    const existing = offscreenRequestsByDownloadId.get(alias);
    if (existing === info) {
      offscreenRequestsByDownloadId.delete(alias);
    }
  }
  offscreenRequestsByRequestId.delete(info.requestId);
}

function getOffscreenRequestByDownloadId(id) {
  if (id === null || id === undefined) return null;
  return offscreenRequestsByDownloadId.get(String(id)) || null;
}

function requestOffscreenCancellation(info, reason = 'Download cancelled by user') {
  if (!info || info.cancelRequested || !info.requestId) {
    return;
  }
  info.cancelRequested = true;
  try {
    chrome.runtime
      ?.sendMessage({ type: 'FASTSTREAM_CANCEL', requestId: info.requestId, reason })
      ?.catch(() => {});
  } catch (error) {
    console.warn(' Failed to request offscreen cancellation:', error?.message || error);
  }
}

// Global download progress tracking
let currentDownloadProgress = {
  percentage: 0,
  status: "",
  speed: "",
};

// Map Chrome download IDs to filenames for the in-page Download Manager
const __downloadIdToName = new Map();
let __dmCurrentId = null;
let __dmCurrentName = null;
const DM_STORAGE_KEY = 'downloadManagerGlobalState';
const DM_STORAGE_THROTTLE_MS = 400;
const DM_MAX_COMPLETED_TO_KEEP = 10;
const __dmLastStorageSync = new Map();
const __downloadsAwaitingUserInteraction = new Set();

const DOWNLOAD_STATE_KEY = DM_STORAGE_KEY;
let downloadStateCache = null;
let downloadStateCachePromise = null;

function deepClone(value) {
  if (value === null || value === undefined) return value;
  try {
    if (typeof structuredClone === 'function') {
      return structuredClone(value);
    }
  } catch (_) {}
  try {
    return JSON.parse(JSON.stringify(value));
  } catch (_) {
    return value;
  }
}

function sanitizeDownloadState(rawState) {
  const fallback = { downloads: {}, isCollapsed: false, lastUpdate: Date.now() };
  if (!rawState || typeof rawState !== 'object') {
    return fallback;
  }
  const downloads = {};
  try {
    const entries = rawState.downloads && typeof rawState.downloads === 'object' ? rawState.downloads : {};
    for (const [rawId, info] of Object.entries(entries)) {
      if (!info || typeof info !== 'object') continue;
      const id = String(rawId);
      const statusText = typeof info.status === 'string' ? info.status : 'Downloading...';
      const normalized = {
        id,
        filename: info.filename || 'Video',
        progress: Number.isFinite(info.progress) ? Math.max(0, Math.min(100, info.progress)) : 0,
        status: statusText,
        downloaded: Number.isFinite(info.downloaded) ? Math.max(0, info.downloaded) : 0,
        total: Number.isFinite(info.total) ? Math.max(0, info.total) : 0,
        speed: typeof info.speed === 'string' ? info.speed : '',
        isCompleted: !!info.isCompleted,
        isCancelled: !!info.isCancelled,
        awaitingUserInteraction: !!info.awaitingUserInteraction,
        ...(typeof info.unit === 'string' && info.unit ? { unit: info.unit } : {}),
        completedAt: info.completedAt || null,
        lastUpdate: info.lastUpdate || rawState.lastUpdate || Date.now(),
        startTime: info.startTime || Date.now(),
      };
      if (normalized.isCompleted || normalized.isCancelled) {
        normalized.awaitingUserInteraction = false;
      }
      downloads[id] = normalized;
    }
  } catch (_) {}
  return {
    downloads,
    isCollapsed: !!rawState.isCollapsed,
    lastUpdate: rawState.lastUpdate || Date.now(),
  };
}

async function getPersistedDownloadState(forceRefresh = false) {
  if (!canSyncDownloadState()) {
    downloadStateCache = downloadStateCache || sanitizeDownloadState(null);
    return deepClone(downloadStateCache);
  }
  if (!forceRefresh && downloadStateCache) {
    return deepClone(downloadStateCache);
  }
  if (!forceRefresh && downloadStateCachePromise) {
    return downloadStateCachePromise;
  }
  downloadStateCachePromise = (async () => {
    try {
      const result = await chrome.storage.local.get([DOWNLOAD_STATE_KEY]);
      const sanitized = sanitizeDownloadState(result?.[DOWNLOAD_STATE_KEY]);
      downloadStateCache = sanitized;
      return deepClone(sanitized);
    } catch (error) {
      // Some environments briefly report errors like "No SW" or context invalidation
      // during worker startup/suspend cycles. Treat these as benign and downgrade noise.
      const msg = (error && (error.message || String(error))) || '';
      const isBenign = /no sw|extension context invalid/i.test(msg);
      (isBenign ? console.debug : console.warn)(
        isBenign ? ' Download state read deferred (worker waking)...' : ' Failed to read download state:',
        error
      );
      const sanitized = sanitizeDownloadState(null);
      downloadStateCache = sanitized;
      return deepClone(sanitized);
    } finally {
      downloadStateCachePromise = null;
    }
  })();
  return downloadStateCachePromise;
}

async function persistDownloadState(nextState) {
  const sanitized = sanitizeDownloadState(nextState);
  downloadStateCache = sanitized;
  if (!canSyncDownloadState()) {
    return deepClone(sanitized);
  }
  try {
    await chrome.storage.local.set({ [DOWNLOAD_STATE_KEY]: sanitized });
  } catch (error) {
    console.warn(' Failed to persist download state:', error);
  }
  return deepClone(sanitized);
}

function isStaleDownloadEntry(info, now = Date.now()) {
  if (!info || typeof info !== 'object') {
    return true;
  }
  if (info.awaitingUserInteraction) {
    return false;
  }
  const status = (info.status || '').toLowerCase();
  const lastUpdate = info.lastUpdate || now;
  const completedAt = info.completedAt || lastUpdate;
  const ageMs = now - Math.min(lastUpdate, completedAt);
  const gracePeriod = 5 * 60 * 1000; // 5 minutes
  if (info.isCompleted || status.includes('completed')) {
    return ageMs > gracePeriod;
  }
  if (info.isCancelled || status.includes('cancelled') || status.includes('canceled') || status.includes('failed') || status.includes('error') || status.includes('interrupted')) {
    return ageMs > gracePeriod;
  }
  return false;
}

function pruneDownloadEntries(downloads, now = Date.now()) {
  if (!downloads || typeof downloads !== 'object') {
    return {};
  }
  const pruned = {};
  for (const [id, info] of Object.entries(downloads)) {
    if (isStaleDownloadEntry(info, now)) {
      __dmLastStorageSync.delete(id);
      continue;
    }
    pruned[id] = info;
  }
  return pruned;
}

async function pruneGlobalDownloadStateNow() {
  if (!canSyncDownloadState()) return;
  try {
    const state = await getPersistedDownloadState(true);
    const now = Date.now();
    let downloads = { ...state.downloads };
    const beforeKeys = Object.keys(downloads);
    downloads = pruneDownloadEntries(downloads, now);
    if (DM_MAX_COMPLETED_TO_KEEP > 0) {
      const completedEntries = Object.entries(downloads)
        .filter(([, info]) => info && info.isCompleted && !info.awaitingUserInteraction)
        .sort((a, b) => (b[1].completedAt || 0) - (a[1].completedAt || 0));
      for (let i = DM_MAX_COMPLETED_TO_KEEP; i < completedEntries.length; i++) {
        const [removeId] = completedEntries[i];
        delete downloads[removeId];
        __dmLastStorageSync.delete(removeId);
      }
    }
    const afterKeys = Object.keys(downloads);
    if (beforeKeys.length !== afterKeys.length) {
      await persistDownloadState({
        ...state,
        downloads,
        lastUpdate: now,
      });
    }
  } catch (error) {
    console.warn(' Failed to prune download state:', error);
  }
}

setTimeout(() => {
  try { pruneGlobalDownloadStateNow(); } catch (_) {}
}, 500);

try {
  if (chrome?.downloads?.onChanged) {
    chrome.downloads.onChanged.addListener((delta) => {
      try {
        if (!delta || typeof delta.id === 'undefined' || delta.id === null) return;
        const key = String(delta.id);
        if (!__downloadsAwaitingUserInteraction.has(key)) return;

        const state = delta.state?.current || delta.state || null;
        const bytes = delta.bytesReceived?.current ?? delta.bytesReceived ?? null;

        if (typeof bytes === 'number' && bytes > 0) {
          __downloadsAwaitingUserInteraction.delete(key);
        }

        if (state === 'complete' || state === 'interrupted') {
          __downloadsAwaitingUserInteraction.delete(key);
        }
      } catch (_) {}
    });
  }
} catch (_) {}

function canSyncDownloadState() {
  try {
    return typeof chrome !== 'undefined' && chrome?.storage?.local;
  } catch (_) {
    return false;
  }
}

async function updateGlobalDownloadState(downloadId, payload = {}) {
  if (!downloadId || !canSyncDownloadState()) return;
  const id = String(downloadId);
  try {
    const now = Date.now();
    const state = await getPersistedDownloadState();
    let downloads = { ...state.downloads };
    const previous = downloads[id] || {};

    const awaitingUserInteraction = payload.awaitingUserInteraction !== undefined
      ? !!payload.awaitingUserInteraction
      : !!previous.awaitingUserInteraction;

    const nextProgress = typeof payload.progress === 'number' && Number.isFinite(payload.progress)
      ? Math.max(previous.progress || 0, payload.progress)
      : previous.progress || 0;

    const statusText = payload.status || previous.status || 'Downloading...';
    const statusLower = statusText.toLowerCase();

    const computedDownloaded = typeof payload.downloaded === 'number' && Number.isFinite(payload.downloaded)
      ? payload.downloaded
      : previous.downloaded || 0;

    const computedTotal = typeof payload.total === 'number' && Number.isFinite(payload.total)
      ? payload.total
      : previous.total || 0;

    const speed = typeof payload.speed === 'string'
      ? payload.speed
      : (previous.speed || '');

    const isCancelled = payload.isCancelled !== undefined
      ? !!payload.isCancelled
      : !!previous.isCancelled || statusLower.includes('cancelled') || statusLower.includes('canceled');

    const requestedCompleted = payload.isCompleted !== undefined ? !!payload.isCompleted : null;
    const derivedCompleted = (!awaitingUserInteraction) && (
      requestedCompleted !== null
        ? requestedCompleted
        : (nextProgress >= 100 || statusLower.includes('completed'))
    );

    const isCompleted = derivedCompleted && !isCancelled;
    const completedAt = isCompleted
      ? (payload.completedAt || previous.completedAt || now)
      : (previous.completedAt || null);

    const unit = typeof payload.unit === 'string' && payload.unit.trim().length > 0
      ? payload.unit.trim()
      : (previous.unit || undefined);

    downloads[id] = {
      ...previous,
      id,
      filename: payload.filename || previous.filename || 'Video',
      progress: nextProgress,
      status: statusText,
      downloaded: computedDownloaded,
      total: computedTotal,
      speed,
      ...(unit ? { unit } : {}),
      isCompleted,
      isCancelled,
      awaitingUserInteraction: awaitingUserInteraction && !isCompleted && !isCancelled,
      completedAt: completedAt || undefined,
      lastUpdate: now,
      startTime: previous.startTime || payload.startTime || now,
    };

    if (isCompleted || isCancelled) {
      downloads[id].awaitingUserInteraction = false;
    }

    downloads = pruneDownloadEntries(downloads, now);

    if (DM_MAX_COMPLETED_TO_KEEP > 0) {
      const completedEntries = Object.entries(downloads)
        .filter(([, info]) => info && info.isCompleted && !info.awaitingUserInteraction)
        .sort((a, b) => (b[1].completedAt || 0) - (a[1].completedAt || 0));
      for (let idx = DM_MAX_COMPLETED_TO_KEEP; idx < completedEntries.length; idx++) {
        const [removeId] = completedEntries[idx];
        delete downloads[removeId];
        __dmLastStorageSync.delete(removeId);
      }
    }

    await persistDownloadState({
      ...state,
      downloads,
      lastUpdate: now,
    });
  } catch (error) {
    console.warn(' Failed to update download state:', error?.message || error);
  }
}

async function removeGlobalDownloadStateEntry(downloadId) {
  if (!downloadId || !canSyncDownloadState()) return;
  const id = String(downloadId);
  try {
    const state = await getPersistedDownloadState();
    if (!state.downloads[id]) return;
    const downloads = { ...state.downloads };
    delete downloads[id];
    __dmLastStorageSync.delete(id);
    await persistDownloadState({
      ...state,
      downloads,
      lastUpdate: Date.now(),
    });
  } catch (error) {
    console.warn(' Failed to remove download state entry:', error?.message || error);
  }
}

async function updateDownloadManagerStorage(downloadId, payload = {}) {
  return updateGlobalDownloadState(downloadId, payload);
}

async function removeDownloadManagerStorageEntry(downloadId) {
  return removeGlobalDownloadStateEntry(downloadId);
}

async function sendCancelToContentScript(downloadId) {
  if (downloadId == null) return;
  const message = { action: 'cancelDownload', downloadId: String(downloadId) };
  try {
    await sendDownloadManagerMessage(message);
  } catch (error) {
    console.warn(' Failed to broadcast cancellation message:', error?.message || error);
  }
}

async function broadcastToVimeoFrames(message) {
  try {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      try {
        const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
        for (const frame of frames || []) {
          const u = frame.url || '';
          if (u.includes('vimeo.com')) {
            try { await chrome.tabs.sendMessage(tab.id, message, { frameId: frame.frameId }); } catch {}
          }
        }
      } catch {}
    }
  } catch {}
}

async function sendDownloadManagerMessage(message) {
  if (!message || typeof message !== 'object') return;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab && tab.id) {
      try { await chrome.tabs.sendMessage(tab.id, message); } catch {}
    }
  } catch {}
  await broadcastToVimeoFrames(message);
}

async function propagateDownloadManagerRemoval(downloadId) {
  if (downloadId == null) return;
  const id = String(downloadId);
  try { __downloadIdToName.delete(id); } catch {}
  try { __downloadsAwaitingUserInteraction.delete(id); } catch {}
  try { __dmCancelledIds.delete(id); } catch {}
  try { __dmLastStorageSync.delete(id); } catch {}
  try { await removeDownloadManagerStorageEntry(id); } catch {}
  try { await sendDownloadManagerMessage({ action: 'hideDownloadProgress', downloadId: id, source: 'user' }); } catch {}
}

// Try to fetch JSON from any player.vimeo.com frame, preserving Referer/cookies.
// First attempts via content-script fetch (fast path). If it returns non-OK (e.g., 403 due to CORS),
// fall back to executing fetch in the MAIN world within the player frame so the request originates
// from the frame's origin (player.vimeo.com), which tends to satisfy Referer/CORS requirements.
async function fetchJSONFromAnyVimeoFrame(targetUrl, opts = {}) {
  try {
    const tab = await safeGetActiveTab(opts?.tabId || opts?.targetTabId || null);
    if (!tab) return null;

    const wanted = pick(opts, ['frameUrl', 'frameId', 'videoId']);
    const strict = !!opts?.strictFrameMatch;
    const frames = await listPlayerFrames(
      tab.id,
      wanted,
      { ensureIframeUrl: opts?.frameUrl || null, strictFrameMatch: strict }
    );

    for (const frame of frames) {
      const score = scoreVimeoFrame(frame, wanted);

      const resp = await sendMessageSafeToTab(
        tab.id,
        { action: 'fetchJSON', url: targetUrl },
        frame.frameId
      );
      if (resp?.success && resp?.data) {
        try { console.log(` Frame fetch (JSON) via content-script: ${frame.url} (score=${score}) for ${targetUrl}`); } catch (_) {}
        return resp.data;
      }

      const mainResult = await runInMainWorld(tab.id, frame.frameId, (url) => (async () => {
        try {
          const res = await fetch(url, {
            credentials: 'include',
            headers: {
              Accept: 'application/json',
              'X-Requested-With': 'XMLHttpRequest',
            },
          });
          if (!res.ok) {
            let text = null;
            try { text = await res.text(); } catch (_) {}
            return { ok: false, status: res.status, text };
          }
          const data = await res.json();
          return { ok: true, data };
        } catch (error) {
          return { ok: false, error: String(error) };
        }
      })(), [targetUrl]);

      if (mainResult?.ok && mainResult?.data) {
        try { console.log(` Frame fetch (JSON) via MAIN world: ${frame.url} (score=${score}) for ${targetUrl}`); } catch (_) {}
        return mainResult.data;
      }
      if (mainResult && mainResult.status) {
        try { console.warn(` MAIN-world fetch non-OK (status ${mainResult.status}) for ${targetUrl} in frame ${frame.url}`); } catch (_) {}
      }
    }
  } catch (_) {}
  return null;
}

async function extractPlaylistQualities(playlistUrl, hints = {}) {
  if (!playlistUrl) return [];

  let data = null;
  const preferBackgroundFetch = /vimeocdn\.com|playlist\.json|\/v2\/playlist\//i.test(String(playlistUrl || ""));

  if (preferBackgroundFetch) {
    try {
      const resp = await fetch(playlistUrl, { credentials: "omit" });
      if (resp && resp.ok) {
        try {
          data = await resp.json();
        } catch (_) {}
      }
    } catch (_) {}
  }

  try {
    if (!data) data = await fetchJSONFromAnyVimeoFrame(playlistUrl, hints);
  } catch (_) {}

  if (!data) {
    try {
      const buf = await fetchBinaryFromAnyVimeoFrame(playlistUrl, hints);
      if (buf && buf.byteLength) {
        const text = new TextDecoder("utf-8").decode(buf);
        data = JSON.parse(text);
      }
    } catch (_) {}
  }

  if (!data) {
    try {
      const resp = await fetch(playlistUrl, { credentials: "omit" });
      if (resp && resp.ok) {
        try {
          data = await resp.json();
        } catch (_) {}
      }
    } catch (_) {}
  }

  try {
    if (typeof data === "string") data = JSON.parse(data);
  } catch (_) {}

  if (!data || typeof data !== "object") return [];

  const { videoTracks } = extractTracksFromPlaylistPayload(data);
  if (!videoTracks.length) return [];

  return buildPlaylistQualityEntries(videoTracks);
}

// Download by scanning performance entries in the player frame (playlist.json / m3u8)
async function downloadFromPerformanceScan(videoInfo, selectedQualityIndex = null, options = {}) {
  const label = videoInfo?.id ? `downloadFromPerformanceScan#${videoInfo.id}` : 'downloadFromPerformanceScan';
  return timingUtils.timeAsync(label, async () => {
    console.log(" Attempting download via performance scan");
    const normalizedSelectedQualityIndex = normalizeQualityIndex(selectedQualityIndex);

    // Helper to force sf=ts on HLS-style URLs and place it first in the query string
    const forceTsParam = (input) => {
      try {
        const u = new URL(String(input));
        // Capture current params (excluding any existing sf)
        const entries = [];
        u.searchParams.forEach((v, k) => { if (k.toLowerCase() !== 'sf') entries.push([k, v]); });
        // Rebuild search with sf first
        u.search = '';
        u.searchParams.set('sf', 'ts');
        for (const [k, v] of entries) u.searchParams.append(k, v);
        return u.toString();
      } catch (_) {
        try {
          const s = String(input || '');
          const qIndex = s.indexOf('?');
          if (qIndex === -1) {
            return s + '?sf=ts';
          }
          const base = s.slice(0, qIndex);
          const query = s.slice(qIndex + 1);
          // Remove existing sf param(s)
          const filtered = query
            .split('&')
            .filter((kv) => kv && kv.split('=')[0].toLowerCase() !== 'sf')
            .join('&');
          return base + '?sf=ts' + (filtered ? '&' + filtered : '');
        } catch (_) { return String(input || ''); }
      }
    };

    // Try to derive an HLS m3u8 URL from a playlist.json URL and force ts format
    const playlistJsonToM3u8Ts = (input) => {
      try {
        const u = new URL(String(input));
        if (/playlist\.json$/i.test(u.pathname)) {
          u.pathname = u.pathname.replace(/playlist\.json$/i, 'playlist.m3u8');
        }
        return forceTsParam(u.toString());
      } catch (_) {
        const s = String(input || '');
        const base = s.replace(/playlist\.json(?![^?])/i, 'playlist.m3u8');
        return forceTsParam(base);
      }
    };

    // Build a player frame URL hint
    let frameUrl = null;
    let videoId = videoInfo?.id ? String(videoInfo.id) : null;
    let unlistedHash = null;
    try {
      if (videoInfo.embedUrl) {
        const u = new URL(String(videoInfo.embedUrl));
        frameUrl = u.origin + u.pathname + (u.search || '');
        unlistedHash = u.searchParams.get('h');
        if (!videoId) {
          const m = u.pathname.match(/\/video\/(\d+)/);
          if (m && m[1]) videoId = String(m[1]);
        }
      }
    } catch (_) {}
    if (!frameUrl && videoId) {
      frameUrl = `https://player.vimeo.com/video/${videoId}${unlistedHash ? `?h=${unlistedHash}` : ''}`;
    }

    // Ensure DNR rules and helper iframe exist
    try { await ensureVimeoDnrRules(); } catch (_) {}
    try {
      const targetTab = await safeGetActiveTab(options?.targetTabId || options?.tabId || options?.embedInfo?.tabId || null);
      if (targetTab && targetTab.id && frameUrl) {
        // If caller asked for strict frame match, avoid creating extra helper iframes
        if (options && options.strictFrameMatch && options.preferredFrameId != null) {
          // skip ensure to prevent picking the wrong frame
        } else {
          await new Promise((resolve) => {
            chrome.tabs.sendMessage(
              targetTab.id,
              { action: 'ensurePlayerIframe', url: frameUrl },
              () => resolve()
            );
          });
        }
      }
    } catch (_) {}

    const maxAttempts = 120; // ~60s total  give the player more time to start requesting media
    let playlistInfo = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const found = await scanForStreamsInAnyVimeoFrame({
        frameUrl,
        videoId,
        frameId: options?.preferredFrameId,
        strictFrameMatch: !!options?.strictFrameMatch,
        targetTabId: options?.targetTabId || options?.tabId || options?.embedInfo?.tabId || null,
      });
      if (!found || !found.url) {
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }

      console.log(` Performance scan found stream: ${found.type}  ${found.url}`);
      // The player only requests encrypted manifests for DRM videos: retrying them cannot help.
      assertVimeoUrlNotDrm(found.url, 'performance-scan');

      if (found.type === 'playlist.json' || found.type === 'playlist') {
        const preferPlaylistJsonParser = (
          videoInfo?.method === "html_meta_player_extraction" ||
          (Array.isArray(videoInfo?.playlistQualities) && videoInfo.playlistQualities.length > 0)
        );
        if (preferPlaylistJsonParser) {
          console.log(' Perf-scan: using playlist.json parser directly for extracted adaptive qualities');
          playlistInfo = { url: found.url, frameUrl, videoId };
          break;
        }

        // First try to convert playlist.json into an HLS m3u8 with sf=ts for TS segments
        if (normalizedSelectedQualityIndex === null) {
          try {
            const tsM3u8 = playlistJsonToM3u8Ts(found.url);
            try {
              console.log(' Perf-scan: playlist.json  m3u8 (ts):', { from: found.url, to: tsM3u8 });
            } catch (_) {}
            if (tsM3u8 && typeof tsM3u8 === 'string') {
              const fileName = sanitizeFileName(videoInfo.title || 'Video') + '.mp4';
              try {
                console.log(' Trying HLS (ts) from converted playlist:', tsM3u8);
                const hasAudio = await hlsStreamContainsAudio(tsM3u8, options).catch(() => true);
                if (hasAudio) {
                  console.log(' HLS (ts) has audio  using combined stream');
                  await downloadHLSVideo(tsM3u8, fileName, options);
                } else {
                  console.log(' HLS (ts) without audio  using separate A/V');
                  await downloadHLSVideoWithSeparateAudio(tsM3u8, fileName, {}, options);
                }
                return;
              } catch (e) {
                console.warn(' HLS (ts) from playlist.json failed, falling back to parsing playlist.json:', e?.message || e);
              }
            }
          } catch (_) {}
        } else {
          console.log(` Perf-scan: skipping m3u8 conversion because user selected quality index ${normalizedSelectedQualityIndex}`);
        }
        // Fall back to playlist.json parsing (fmp4 segment path)
        try { console.log(' Falling back to playlist.json parsing path (fmp4 segments)'); } catch (_) {}
        playlistInfo = { url: found.url, frameUrl, videoId };
        break;
      }

      if (found.type === 'm3u8') {
        const fileName = sanitizeFileName(videoInfo.title || 'Video') + '.mp4';
        try {
          const tsUrl = forceTsParam(found.url);
          try {
            console.log(' Perf-scan: forcing sf=ts for HLS', { from: found.url, to: tsUrl, changed: String(found.url) !== String(tsUrl) });
          } catch (_) {}
          const hasAudio = await hlsStreamContainsAudio(tsUrl, options).catch(() => true);
          if (hasAudio) {
            console.log(' HLS (ts) has audio  using combined stream');
            await downloadHLSVideo(tsUrl, fileName, options);
          } else {
            console.log(' HLS (ts) without audio  using separate A/V');
            await downloadHLSVideoWithSeparateAudio(tsUrl, fileName, {}, options);
          }
          return;
        } catch (error) {
          console.warn(' Direct HLS download failed, continuing to look for playlist JSON', error?.message || error);
        }
      }

      if (found.type === 'mp4') {
        const fileName = sanitizeFileName(videoInfo.title || 'Video') + '.mp4';
        await downloadFile(found.url, fileName, options);
        return;
      }

      if (found.type === 'config') {
        try {
          const info = await extractVideoInfoFromConfig(found.url, { frameUrl, videoId, frameId: options?.preferredFrameId, strictFrameMatch: !!options?.strictFrameMatch });
          if (info) {
            const merged = { ...videoInfo, ...info };
            await downloadFromConfig(merged, normalizedSelectedQualityIndex, options);
            return;
          }
        } catch (error) {
          console.warn(' Config download failed from performance scan, continuing...', error?.message || error);
        }
      }
    }

    if (playlistInfo) {
      await downloadFromPlaylistJson(playlistInfo, videoInfo, normalizedSelectedQualityIndex, options);
      return;
    }

    throw new Error('Performance scan did not yield a usable stream');
  });
}


async function downloadFromPlaylistJson(playlistInfo, videoInfo, selectedQualityIndex = null, options = {}) {
  const label = videoInfo?.id ? `downloadFromPlaylistJson#${videoInfo.id}` : 'downloadFromPlaylistJson';
  return timingUtils.timeAsync(label, async () => {
    const { url, frameUrl, videoId } = playlistInfo || {};
    if (!url) throw new Error('playlist JSON info missing URL');
    console.log(' Parsing playlist JSON manifest:', url);
    assertVimeoUrlNotDrm(url, 'playlist-json');

    let data = null;
    const preferBackgroundFetch = /vimeocdn\.com|playlist\.json|\/v2\/playlist\//i.test(String(url || ""));

    if (preferBackgroundFetch) {
      try {
        const resp = await fetch(url, { credentials: 'omit' });
        if (resp && resp.ok) {
          try { data = await resp.json(); } catch (_) {}
        } else {
          console.warn(' Background fetch non-OK for playlist.json:', resp && resp.status);
        }
      } catch (e) {
        console.warn(' Background fetch for playlist.json failed:', e?.message || e);
      }
    }

    try {
      if (!data) {
        data = await fetchJSONFromAnyVimeoFrame(url, {
          frameUrl,
          videoId,
          frameId: options?.preferredFrameId,
          strictFrameMatch: !!options?.strictFrameMatch,
          targetTabId: options?.targetTabId || options?.tabId || options?.embedInfo?.tabId || null,
        });
      }
    } catch (e) {
      console.warn(' Failed fetchJSONFromAnyVimeoFrame for playlist.json, falling back to direct fetch', e?.message || e);
    }

    if (!data) {
      try {
        const buf = await fetchBinaryFromAnyVimeoFrame(url, {
          frameUrl,
          videoId,
          frameId: options?.preferredFrameId,
          strictFrameMatch: !!options?.strictFrameMatch,
          targetTabId: options?.targetTabId || options?.tabId || options?.embedInfo?.tabId || null,
        });
        if (buf && buf.byteLength) {
          const text = new TextDecoder('utf-8').decode(buf);
          data = JSON.parse(text);
        }
      } catch (e) {
        console.warn(' Direct playlist.json fetch failed:', e?.message || e);
      }
    }

    // Final fallback: background fetch with host permissions (bypasses page CORS)
    if (!data) {
      try {
        const resp = await fetch(url, { credentials: 'omit' });
        if (resp && resp.ok) {
          try { data = await resp.json(); } catch (_) {}
        } else {
          console.warn(' Background fetch non-OK for playlist.json:', resp && resp.status);
        }
      } catch (e) {
        console.warn(' Background fetch for playlist.json failed:', e?.message || e);
      }
    }

    // Tolerant decoding: some payloads may arrive as string or wrapped
    try {
      if (typeof data === 'string') {
        try { data = JSON.parse(data); } catch (_) {}
      }
    } catch (_) {}

    // Deep visibility into payload shape (truncated for safety)
    try {
      const preview = (() => {
        try {
          const s = JSON.stringify(data);
          return s && s.length > 4000 ? s.slice(0, 4000) + '' : s;
        } catch (_) {
          const s = String(data || '');
          return s && s.length > 4000 ? s.slice(0, 4000) + '' : s;
        }
      })();
      const keys = data && typeof data === 'object' ? Object.keys(data) : null;
      console.log(' playlist.json typeof:', typeof data, 'keys:', keys);
      if (preview) console.log(' playlist.json preview:', preview);
    } catch (_) {}

    // Robust track discovery
    let { videoTracks, audioTracks } = extractTracksFromPlaylistPayload(data);
    const normalizedSelectedQualityIndex = normalizeQualityIndex(selectedQualityIndex);

    try {
      console.log(' playlist.json direct arrays  video:', Array.isArray(data?.video) ? data.video.length : null, 'audio:', Array.isArray(data?.audio) ? data.audio.length : null);
    } catch (_) {}

  if (!videoTracks || !videoTracks.length) {
    try { console.warn(' Playlist JSON keys:', data ? Object.keys(data) : null); } catch (_) {}
    try {
      const sample = (() => {
        try { return videoTracks && videoTracks[0] ? Object.keys(videoTracks[0]) : null; } catch (_) { return null; }
      })();
      console.warn(' videoTracks sample keys:', sample);
    } catch (_) {}
    throw new Error('Playlist JSON did not provide video tracks');
  }

  const playlistBase = new URL(data.base_url || '', url);
  const sortedVideoTracks = sortTracksByQuality(videoTracks);
  const selectedQualityHint = (() => {
    if (normalizedSelectedQualityIndex === null) return null;
    if (Array.isArray(videoInfo?.files) && videoInfo.files[normalizedSelectedQualityIndex]) {
      return videoInfo.files[normalizedSelectedQualityIndex];
    }
    if (Array.isArray(videoInfo?.progressiveUrls) && videoInfo.progressiveUrls[normalizedSelectedQualityIndex]) {
      return videoInfo.progressiveUrls[normalizedSelectedQualityIndex];
    }
    if (Array.isArray(videoInfo?.playlistQualities) && videoInfo.playlistQualities[normalizedSelectedQualityIndex]) {
      return videoInfo.playlistQualities[normalizedSelectedQualityIndex];
    }
    return null;
  })();

  const buildSegments = (track, type) => {
    const segments = [];
    const base = new URL(track?.base_url || '', playlistBase);
    const mimeType = track?.mime_type || (type === 'audio' ? 'audio/mp4' : 'video/mp4');
    const pushUrl = (u, opts = {}) => {
      if (!u) return;
      const absolute = new URL(u, base).toString();
      segments.push({ uri: absolute, type, mimeType, ...opts });
    };

    // Prefer embedded init_segment (base64) when present; otherwise use init_segment_url
    if (track?.init_segment && typeof track.init_segment === 'string' && track.init_segment.length > 0) {
      const dataUri = `data:application/octet-stream;base64,${track.init_segment}`;
      segments.push({ uri: dataUri, type, mimeType, isInitializationSegment: true, inline: true });
    } else if (track?.init_segment_url) {
      pushUrl(track.init_segment_url, { isInitializationSegment: true });
    }

    // Do NOT push index_segment  MP4Demuxer doesn't require sidx and it can disrupt probing

    if (Array.isArray(track?.segments)) {
      for (const seg of track.segments) {
        if (seg && seg.url) {
          pushUrl(seg.url, {});
        }
      }
    }

    return segments;
  };

  let videoTrack = null;
  if (
    normalizedSelectedQualityIndex !== null &&
    sortedVideoTracks[normalizedSelectedQualityIndex]
  ) {
    videoTrack = sortedVideoTracks[normalizedSelectedQualityIndex];
  }
  if (!videoTrack && selectedQualityHint) {
    videoTrack = findTrackByResolutionHint(sortedVideoTracks, selectedQualityHint);
  }
  if (!videoTrack) {
    videoTrack = sortedVideoTracks[0] || null;
  }
  if (!videoTrack) throw new Error('No usable video track in playlist.json');
  const resolvedQualityIndex = sortedVideoTracks.findIndex((track) => track === videoTrack);
  const selectedLabel = getPlaylistTrackLabel(videoTrack);
  const videoSegmentCount = Array.isArray(videoTrack?.segments) ? videoTrack.segments.length : 0;
  const estimatedVideoBytes = Array.isArray(videoTrack?.segments)
    ? videoTrack.segments.reduce((sum, segment) => sum + (Number(segment?.size) || 0), 0)
    : 0;
  console.log(
    ` Selected playlist quality: ${selectedLabel} (${parseTrackMetric(videoTrack?.width)}x${parseTrackMetric(videoTrack?.height)})` +
      (resolvedQualityIndex >= 0 ? ` [index ${resolvedQualityIndex}]` : '') +
      ` [track ${String(videoTrack?.id || 'unknown')}]` +
      (videoSegmentCount > 0 ? ` [segments ${videoSegmentCount}]` : '') +
      (estimatedVideoBytes > 0 ? ` [~${(estimatedVideoBytes / 1024 / 1024).toFixed(2)} MB video]` : '')
  );

  const videoSegments = buildSegments(videoTrack, 'video');
  const totalDuration =
    Number(videoTrack.duration || videoTrack.max_segment_duration || videoInfo?.duration || 0) || null;

  let audioSegments = [];
  let estimatedAudioBytes = 0;
  if (Array.isArray(audioTracks) && audioTracks.length > 0) {
    const audioTrack = sortTracksByQuality(audioTracks)[0] || null;
    if (audioTrack) {
      audioSegments = buildSegments(audioTrack, 'audio');
      if (Array.isArray(audioTrack?.segments)) {
        estimatedAudioBytes = audioTrack.segments.reduce(
          (sum, segment) => sum + (Number(segment?.size) || 0),
          0
        );
      }
      console.log(
        ` Selected playlist audio: [track ${String(audioTrack?.id || 'unknown')}]` +
          (audioSegments.length > 0 ? ` [segments ${audioSegments.length}]` : '') +
          (estimatedAudioBytes > 0 ? ` [~${(estimatedAudioBytes / 1024 / 1024).toFixed(2)} MB audio]` : '')
      );
    }
  }

  const fileName = sanitizeFileName(videoInfo.title || 'Video') + '.mp4';

  if (audioSegments.length > 0) {
    const allSegments = [...videoSegments, ...audioSegments];
    console.log(` Playlist JSON contains separate audio (${audioSegments.length}) and video (${videoSegments.length}) segments`);
    await downloadHLSSeparateAVSegments(
      allSegments,
      fileName,
      videoSegments.length,
      audioSegments.length,
      totalDuration,
      { ...(options || {}), streamFormat: 'fmp4', sourceUrl: url, manifestContent: (() => { try { return JSON.stringify(data); } catch (_) { return null; } })() }
    );
  } else {
    console.log(' Playlist JSON contains video-only segments');
    await downloadHLSSegments(videoSegments, fileName, totalDuration, { ...(options || {}), streamFormat: 'fmp4', sourceUrl: url, manifestContent: (() => { try { return JSON.stringify(data); } catch (_) { return null; } })() });
  }

  console.log(' Playlist JSON download complete');
  });
}

// Scan a player.vimeo.com frame for recent resource URLs. Prefer m3u8 then playlist.json.
async function scanForStreamsInAnyVimeoFrame(opts = {}) {
  try {
    const tab = await safeGetActiveTab(opts?.tabId || opts?.targetTabId || null);
    if (!tab) return null;

    const wanted = pick(opts, ['frameUrl', 'frameId', 'videoId']);
    const frames = await listPlayerFrames(
      tab.id,
      wanted,
      { ensureIframeUrl: opts?.frameUrl || null, strictFrameMatch: !!opts?.strictFrameMatch }
    );
    try {
      if (/vimeo\.com/i.test(String(tab.url || ""))) {
        const hasTopFrame = frames.some((frame) => frame && frame.frameId === 0);
        if (!hasTopFrame) {
          frames.unshift({ frameId: 0, url: tab.url });
        }
      }
    } catch (_) {}

    for (let attempt = 0; attempt < 3; attempt++) {
      for (const frame of frames) {
        try {
          await runInMainWorld(tab.id, frame.frameId, () => {
            try {
              if (window.__VD_URL_TAP_INSTALLED__) return true;
              window.__VD_URL_TAP_INSTALLED__ = true;
              const bucket = (window.__VIMEO_DL_SEEN_URLS = window.__VIMEO_DL_SEEN_URLS || []);
              const record = (url) => {
                try {
                  const value = String(url || '');
                  if (value && !bucket.includes(value)) bucket.push(value);
                } catch (_) {}
              };
              try {
                const originalFetch = window.fetch;
                if (typeof originalFetch === 'function' && !originalFetch.__vd_patched) {
                  const wrapped = function(input, init) {
                    try {
                      const url = typeof input === 'string' ? input : input?.url;
                      record(url);
                    } catch (_) {}
                    return originalFetch.apply(this, arguments);
                  };
                  Object.defineProperty(wrapped, '__vd_patched', { value: true });
                  window.fetch = wrapped;
                }
              } catch (_) {}
              try {
                const XHR = window.XMLHttpRequest;
                if (XHR && XHR.prototype && !XHR.prototype.__vd_patched) {
                  const originalOpen = XHR.prototype.open;
                  XHR.prototype.open = function(method, url) {
                    try { record(url); } catch (_) {}
                    return originalOpen.apply(this, arguments);
                  };
                  Object.defineProperty(XHR.prototype, '__vd_patched', { value: true });
                }
              } catch (_) {}
            } catch (_) {}
            return true;
          });

          await sendMessageSafeToTab(tab.id, { action: 'startPerfObserver' }, frame.frameId);

          await runInMainWorld(tab.id, frame.frameId, () => {
            try {
              const target = '*';
              window.postMessage({ method: 'setVolume', value: 0 }, target);
              window.postMessage({ method: 'play' }, target);
              setTimeout(() => {
                try { window.postMessage({ method: 'setCurrentTime', value: 1 }, target); } catch (_) {}
              }, 250);
            } catch (_) {}
          });

          const resp = await sendMessageSafeToTab(tab.id, { action: 'scanPerformanceResources' }, frame.frameId);
          if (resp?.success && Array.isArray(resp.resources)) {
            const urls = resp.resources.map((value) => String(value || ''));
            try { console.log(` Perf scan attempt: frame=${frame.url}, resources=${urls.length}`); } catch (_) {}
            const cdnList = urls.filter((url) => /vimeocdn\.com|player\.vimeo\.com|vimeo\.com/i.test(url));
            const m3u8 = cdnList.find((url) => url.includes('.m3u8'));
            if (m3u8) return { type: 'm3u8', url: m3u8 };
            const playlist = cdnList.find((url) => /playlist\.json|\/v2\/playlist\//i.test(url));
            if (playlist) return { type: 'playlist.json', url: playlist };
            const config = cdnList.find((url) => /player\.vimeo\.com\/video\/\d+\/config/i.test(url));
            if (config) return { type: 'config', url: config };
          }

          const performanceEntries = await runInMainWorld(tab.id, frame.frameId, () => {
            const out = [];
            try {
              const entries = performance?.getEntriesByType?.('resource') || [];
              for (const entry of entries) {
                try {
                  const name = entry?.name;
                  if (name) out.push(String(name));
                } catch (_) {}
              }
            } catch (_) {}
            try {
              const taps = Array.from(window.__VIMEO_DL_SEEN_URLS || []);
              for (const value of taps) {
                try { out.push(String(value)); } catch (_) {}
              }
            } catch (_) {}
            return out;
          });

          const perfList = Array.isArray(performanceEntries) ? performanceEntries : [];
          const cdnPerfList = perfList
            .map((value) => String(value || ''))
            .filter((url) => /vimeocdn\.com|player\.vimeo\.com|vimeo\.com/i.test(url));
          const m3u8Perf = cdnPerfList.find((url) => url.includes('.m3u8'));
          if (m3u8Perf) return { type: 'm3u8', url: m3u8Perf };
          const playlistPerf = cdnPerfList.find((url) => /playlist\.json|\/v2\/playlist\//i.test(url));
          if (playlistPerf) return { type: 'playlist.json', url: playlistPerf };
          const configPerf = cdnPerfList.find((url) => /player\.vimeo\.com\/video\/\d+\/config/i.test(url));
          if (configPerf) return { type: 'config', url: configPerf };

          const tapped = await runInMainWorld(tab.id, frame.frameId, () => {
            try { return Array.from(window.__VIMEO_DL_SEEN_URLS || []); } catch (_) { return []; }
          });
          const tappedList = Array.isArray(tapped) ? tapped.map((value) => String(value || '')) : [];
          if (tappedList.length) {
            try { console.log(` URL tap scan: frame=${frame.url}, urls=${tappedList.length}`); } catch (_) {}
            const cdnTappedList = tappedList.filter((url) => /vimeocdn\.com|player\.vimeo\.com|vimeo\.com/i.test(url));
            const m3u8Tapped = cdnTappedList.find((url) => url.includes('.m3u8'));
            if (m3u8Tapped) return { type: 'm3u8', url: m3u8Tapped };
            const playlistTapped = cdnTappedList.find((url) => /playlist\.json|\/v2\/playlist\//i.test(url));
            if (playlistTapped) return { type: 'playlist.json', url: playlistTapped };
            const configTapped = cdnTappedList.find((url) => /player\.vimeo\.com\/video\/\d+\/config/i.test(url));
            if (configTapped) return { type: 'config', url: configTapped };
          }
        } catch (_) {}
      }
      await sleep(250);
    }
  } catch (_) {}
  return null;
}

// Resolve a player.vimeo.com frameId for a given embed (by URL or videoId)
async function resolveVimeoPlayerFrameIdByEmbed(embedInfo) {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tabs || !tabs[0]) return null;
    const tabId = tabs[0].id;
    const frames = await chrome.webNavigation.getAllFrames({ tabId });
    // If caller supplied a specific frame, prefer it when present
    try {
      const preferred = (embedInfo && typeof embedInfo.preferredFrameId === 'number') ? embedInfo.preferredFrameId : null;
      if (preferred != null && Array.isArray(frames) && frames.some(f => f.frameId === preferred)) {
        return preferred;
      }
    } catch (_) {}
    const wantedUrl = embedInfo?.iframeSrc || null;
    const wantedId = embedInfo?.videoId ? String(embedInfo.videoId) : null;
    const score = (f) => {
      const u = String(f.url || '');
      const nu = __normalizeUrlForMatch(u);
      const nw = __normalizeUrlForMatch(wantedUrl);
      let s = 0;
      if (wantedUrl && (u === wantedUrl || (nw && nu === nw))) s += 8;
      if (wantedUrl && (u.startsWith(wantedUrl) || (nw && nu.startsWith(nw)))) s += 6;
      if (wantedId && /\/video\/(\d+)/.test(u)) {
        const m = u.match(/\/video\/(\d+)/);
        if (m && String(m[1]) === wantedId) s += 4;
      }
      if (u.includes('player.vimeo.com')) s += 1;
      return s;
    };
    const candidates = (frames || []).filter((f) => (f.url || '').includes('player.vimeo.com')).sort((a, b) => score(b) - score(a));

    // If we have a wantedId, try to confirm by reading playerConfig.id from each candidate in order
    if (wantedId && candidates.length > 0) {
      for (const f of candidates) {
        try {
          const results = await chrome.scripting.executeScript({
            target: { tabId, frameIds: [f.frameId] },
            world: 'MAIN',
            func: () => { try { return (window && window.playerConfig && window.playerConfig.video && window.playerConfig.video.id) || null; } catch (_) { return null; } },
          });
          const got = Array.isArray(results) ? results[0]?.result : null;
          if (got != null && String(got) === wantedId) {
            return f.frameId;
          }
        } catch (_) {}
      }
    }

    const best = candidates[0] || null;
    return best ? best.frameId : null;
  } catch (_) {
    // Final fallback: on Vimeo event pages, fetch the /embed HTML and parse playlist
    try {
      const pageUrl = new URL(tab.url);
      const isVimeoHost = /(^|\.)vimeo\.com$/i.test(pageUrl.hostname || '');
      const eventMatch = isVimeoHost ? parseVimeoEventUrl(pageUrl.href) : null;
      if (isVimeoHost && eventMatch) {
        // The embed page takes the unlisted hash after /embed (/event/<id>/embed/<hash>);
        // /event/<id>/<hash>/embed has no dataForPlayer.
        const embedUrl = `${pageUrl.origin}/event/${eventMatch.eventId}/embed${eventMatch.unlistedHash ? `/${eventMatch.unlistedHash}` : ''}`;
        console.log(' Fallback: fetching event embed page for playlist:', embedUrl);
        const resp = await fetch(embedUrl, { credentials: 'include', headers: { Accept: 'text/html' } });
        if (resp.ok) {
          const html = await resp.text();
          // Parse dataForPlayer JSON block via brace counting
          const start = html.match(/dataForPlayer\s*=\s*({)/);
          if (start && start.index != null) {
            const idx = start.index + start[0].indexOf('{');
            let depth = 0; let end = -1;
            for (let i = idx; i < html.length; i++) {
              const ch = html[i];
              if (ch === '{') depth++; else if (ch === '}') { depth--; if (depth === 0) { end = i; break; } }
            }
            if (end !== -1) {
              try {
                const dpf = JSON.parse(html.substring(idx, end + 1));
                if (dpf && Array.isArray(dpf.clips) && dpf.clips.length > 0) {
                  console.log(` Fallback: parsed dataForPlayer with ${dpf.clips.length} clip(s)`);
                  const playlistId = dpf?.playlist_data?.id != null ? String(dpf.playlist_data.id) : null;
                  const playlistTitle = dpf?.playlist_data?.title || null;
                  const embeds = dpf.clips.filter((c) => c && c.is_pending !== true).map((clip, i) => {
                    const cfg = clip.config_no_autoplay || clip.config || null;
                    const vid = clip.id != null ? String(clip.id) : null;
                    const title = (clip.title && String(clip.title).trim()) || playlistTitle || `Video ${i + 1}`;
                    const thumb = clip.thumbnail || clip.thumbnail_url || null;
                    return {
                      iframeSrc: vid ? `https://player.vimeo.com/video/${vid}` : null,
                      videoId: vid,
                      pageUrl: tab.url,
                      pageTitle: playlistTitle,
                      embedType: 'dataForPlayer-embed',
                      title,
                      index: i,
                      configUrl: cfg,
                      playlistTitle,
                      playlistId,
                      thumbnail: thumb,
                    };
                  }).filter((e) => !!(e.videoId || e.configUrl));
                  if (embeds.length === 1) return embeds[0];
                  if (embeds.length > 1) return { multipleEmbeds: true, embeds };
                }
              } catch (_) {}
            }
          }
        }
      }
    } catch (_) {}

    return null;
  }
}

// Try to read window.playerConfig from any player.vimeo.com frame (MAIN world)
async function fetchPlayerConfigFromAnyVimeoFrame(opts = {}) {
  try {
    const tab = await safeGetActiveTab(opts?.tabId || opts?.targetTabId || null);
    if (!tab) return null;
    const tabId = tab.id;
    for (let attempt = 0; attempt < 1; attempt++) {
      try {
        const frames = await chrome.webNavigation.getAllFrames({ tabId });
        let playerFrames = (frames || []).filter(f => (f.url || '').includes('player.vimeo.com'));
        const wantedId = opts?.videoId ? String(opts.videoId) : null;
        const wantedUrl = opts?.frameUrl || null;
        const wantedFrameId = (opts && typeof opts.frameId === 'number') ? opts.frameId : null;
        const strict = !!opts?.strictFrameMatch;
        const score = (f) => {
          const u = String(f.url || '');
          const nu = __normalizeUrlForMatch(u);
          const nw = __normalizeUrlForMatch(wantedUrl);
          let s = 0;
          if (wantedFrameId != null && f.frameId === wantedFrameId) s += 50;
          if (wantedUrl && (u === wantedUrl || (nw && nu === nw))) s += 5;
          if (wantedUrl && (u.startsWith(wantedUrl) || (nw && nu.startsWith(nw)))) s += 3;
          if (wantedId && /\/video\/(\d+)/.test(u)) {
            const m = u.match(/\/video\/(\d+)/);
            if (m && String(m[1]) === wantedId) s += 2;
          }
          if (u.includes('player.vimeo.com')) s += 1;
          return s;
        };
        playerFrames = playerFrames.sort((a,b) => score(b) - score(a));
        if (wantedFrameId != null) {
          const exact = playerFrames.find(f => f.frameId === wantedFrameId);
          if (exact) playerFrames = strict ? [exact] : [exact, ...playerFrames.filter(f => f.frameId !== wantedFrameId)];
        }
        for (const f of playerFrames) {
          try {
            const results = await chrome.scripting.executeScript({
              target: { tabId, frameIds: [f.frameId] },
              world: 'MAIN',
              func: () => {
                try { return (window && window.playerConfig) || null; } catch (e) { return null; }
              }
            });
            const val = Array.isArray(results) ? results[0]?.result : null;
            if (val && typeof val === 'object') {
              try {
                console.log(` Inline playerConfig from frame: ${f.url} (score=${score(f)})`);
              } catch (_) {}
              // If a specific videoId was requested, ensure it matches before returning
              try {
                const wantedId = opts?.videoId ? String(opts.videoId) : null;
                const gotId = val?.video?.id != null ? String(val.video.id) : null;
                if (wantedId && gotId && wantedId !== gotId) {
                  console.warn(` playerConfig id mismatch in frame (wanted=${wantedId}, got=${gotId}); checking next frame...`);
                } else {
                  return val;
                }
              } catch (_) { return val; }
            }
          } catch {}
        }
      } catch {}
      // Wait for player frames to initialize
      await new Promise(r => setTimeout(r, 0));
    }
  } catch {}
  return null;
}

// Try to fetch binary (ArrayBuffer) from any player.vimeo.com frame, preserving Referer/cookies
async function fetchBinaryFromAnyVimeoFrame(targetUrl, opts = {}) {
  try {
    const tab = await safeGetActiveTab(opts?.tabId || opts?.targetTabId || null);
    if (!tab) return null;

    const wanted = pick(opts, ['frameUrl', 'frameId', 'videoId']);
    const frames = await listPlayerFrames(
      tab.id,
      wanted,
      { ensureIframeUrl: opts?.frameUrl || null, strictFrameMatch: !!opts?.strictFrameMatch }
    );

    for (const frame of frames) {
      const score = scoreVimeoFrame(frame, wanted);
      const resp = await sendMessageSafeToTab(
        tab.id,
        { action: 'fetchBinary', url: targetUrl },
        frame.frameId
      );
      if (resp?.success && resp?.data) {
        try { console.log(` Frame fetch (binary) using frame: ${frame.url} (score=${score}) for ${targetUrl}`); } catch (_) {}
        return resp.data;
      }
    }
  } catch (_) {}
  return null;
}

async function fetchSegmentBatchFromAnyVimeoFrame(
  urls,
  { timeoutMs = 60000, frameUrl = null, videoId = null, tabId = null, targetTabId = null } = {}
) {
  try {
    const tab = await safeGetActiveTab(tabId || targetTabId || null);
    if (!tab) return null;

    for (let attempt = 0; attempt < 10; attempt++) {
      const frames = await listPlayerFrames(
        tab.id,
        { frameUrl, videoId },
        { ensureIframeUrl: frameUrl || null }
      );

      for (const frame of frames) {
        const score = scoreVimeoFrame(frame, { frameUrl, videoId });
        const resp = await sendMessageSafeToTab(
          tab.id,
          { action: 'fetchSegmentBatch', urls, timeoutMs },
          frame.frameId
        );
        if (resp?.success && Array.isArray(resp.results)) {
          try { console.log(` Frame fetch (segments) using frame: ${frame.url} (score=${score}) for first URL ${urls?.[0]}`); } catch (_) {}
          return resp.results;
        }
      }

      await sleep(400);
    }
  } catch (_) {}
  return null;
}

async function sendProgressToContentScript(downloadId, filename, downloaded, total, progress, status, extra = {}) {
  const id = downloadId == null ? null : String(downloadId);
  const fallbackName = id ? (__downloadIdToName.get(id) || __dmCurrentName) : null;
  const safeFilename = filename || fallbackName || 'Video';

  const downloadedNumber = Number(downloaded);
  const totalNumber = Number(total);
  const rawProgress = Number(progress);

  const safeDownloaded = Number.isFinite(downloadedNumber) && downloadedNumber >= 0 ? downloadedNumber : 0;
  const safeTotal = Number.isFinite(totalNumber) && totalNumber >= 0 ? totalNumber : 0;
  const safeProgress = Number.isFinite(rawProgress) ? Math.max(0, Math.min(100, rawProgress)) : 0;

  const statusString = typeof status === 'string' ? status : 'Downloading...';
  const statusLower = statusString.toLowerCase();
  const awaitingUserInteraction = !!extra.awaitingUserInteraction;
  const unit = extra.unit || null;

  if (id) {
    const isCancelled = statusLower.includes('cancelled') || statusLower.includes('canceled');
    const isFailed = statusLower.includes('failed') || statusLower.includes('error') || statusLower.includes('interrupted');
    const isCompleted = safeProgress >= 100 || statusLower.includes('completed');
    const isTerminal = !awaitingUserInteraction && (isCompleted || isCancelled || isFailed);

    if (isTerminal) {
      updateDownloadManagerStorage(id, {
        filename: safeFilename,
        downloaded: safeDownloaded,
        total: safeTotal,
        progress: isCompleted ? 100 : safeProgress,
        status: statusString,
        isCancelled,
        isCompleted,
        awaitingUserInteraction: false,
        ...(unit ? { unit } : {}),
        unit,
      }).catch(() => {});
      __dmLastStorageSync.delete(id);
    } else {
      const now = Date.now();
      const last = __dmLastStorageSync.get(id);
      const shouldSync = !last ||
        (now - last.time) >= DM_STORAGE_THROTTLE_MS ||
        Math.abs(safeProgress - (last.progress ?? 0)) >= 1 ||
        safeDownloaded !== (last.downloaded ?? -1) ||
        safeTotal !== (last.total ?? -1) ||
        statusString !== (last.status || '');
      if (shouldSync) {
        __dmLastStorageSync.set(id, {
          time: now,
          progress: safeProgress,
          downloaded: safeDownloaded,
          total: safeTotal,
          status: statusString,
        });
        updateDownloadManagerStorage(id, {
          filename: safeFilename,
          downloaded: safeDownloaded,
          total: safeTotal,
          progress: safeProgress,
          status: statusString,
          isCancelled: false,
          isCompleted: false,
          awaitingUserInteraction,
          ...(unit ? { unit } : {}),
          unit,
        }).catch(() => {});
      }
    }
  }

  const message = {
    action: "showDownloadProgress",
    downloadId: id ?? downloadId,
    filename: safeFilename,
    downloaded: safeDownloaded,
    total: safeTotal,
    progress: safeProgress,
    status: statusString,
    awaitingUserInteraction,
    unit,
  };
  await sendDownloadManagerMessage(message);
}

function resetOffscreenIdleTimer() {
  if (offscreenIdleTimer) {
    clearTimeout(offscreenIdleTimer);
    offscreenIdleTimer = null;
  }
}

function scheduleOffscreenIdleClose() {
  resetOffscreenIdleTimer();
  const now = Date.now();
  // If a hold is active (e.g., Save As dialog), extend the idle-close delay
  const holdRemaining = Math.max(0, (offscreenPreventCloseUntil || 0) - now);
  const delay = Math.max(OFFSCREEN_IDLE_TIMEOUT_MS, holdRemaining);
  if (delay === Infinity || delay <= 0) {
    // If somehow computed invalid, bail out
    return;
  }
  offscreenIdleTimer = setTimeout(() => {
    closeOffscreenDocument().catch(() => {});
  }, delay);
}

async function closeOffscreenDocument(options = {}) {
  resetOffscreenIdleTimer();
  // Never close the document under a running or queued merge (the idle timer can fire when another
  // download finishes). The queue schedules the idle close again when it empties.
  if (!options.force && (offscreenBusy || offscreenProcessingQueue.length > 0)) {
    return;
  }
  // Do not close if we are within an active Save As hold period
  if (offscreenPreventCloseUntil && Date.now() < offscreenPreventCloseUntil) {
    // Re-schedule to check again when the hold would expire
    scheduleOffscreenIdleClose();
    return;
  }
  try {
    if (chrome?.runtime?.getContexts) {
      const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
      if (!contexts || contexts.length === 0) {
        offscreenCreated = false;
        return;
      }
    }
  } catch (_) {}

  try {
    if (chrome?.offscreen?.closeDocument) {
      await chrome.offscreen.closeDocument();
    }
  } catch (error) {
    console.warn(' Failed to close offscreen document:', error);
  }
  offscreenCreated = false;
}

// vimeo:merge-watchdog:start
// Bounds the wait for an offscreen merge (support 2026-11-23, row 7: Vimeo 4.0.19 stuck at 88%
// "Merging audio and video segments..." with no error). The wait used to be a fixed 5 minutes
// whatever the merge was doing, and the offscreen document could be closed by the idle timer while
// it merged. Now the offscreen document sends MERGE_HEARTBEAT every few seconds with a progress
// counter (segments read, output bytes written), and the merge fails with a clear message when:
// - the offscreen document is gone (two checks in a row): merge_offscreen_closed;
// - the counter has not moved for MERGE_STALL_MS: merge_stalled;
// - it has run for MERGE_MAX_MS in total: merge_timeout.
// The code rides on error.trialErrorCode (download_failed telemetry). A long merge that keeps
// writing is no longer cut off at 5 minutes.
const MERGE_STALL_MS = 5 * 60 * 1000;
const MERGE_MAX_MS = 60 * 60 * 1000;
// A long video gets as long to merge as it plays (a 1:57:52 4K video, 19 GB, merged in about
// 6 minutes on 8 cores; slow disks and CPUs need far longer), up to MERGE_MAX_CAP_MS.
const MERGE_MAX_CAP_MS = 4 * 60 * 60 * 1000;
function mergeMaxMsFor(totalDurationS) {
  const playMs = Number(totalDurationS) > 0 ? Math.ceil(Number(totalDurationS)) * 1000 : 0;
  return Math.min(MERGE_MAX_CAP_MS, Math.max(MERGE_MAX_MS, playMs));
}
const MERGE_WATCH_INTERVAL_MS = 10 * 1000;
const MERGE_ERROR_MESSAGES = {
  merge_offscreen_closed: "Merging stopped because the browser closed the merge process. Please try the download again.",
  merge_stalled: "Merging stopped making progress for 5 minutes and was stopped. Please try the download again.",
  merge_timeout: "Merging was still running after 60 minutes and was stopped. Please try the download again.",
};
function createMergeError(code, { maxMs = MERGE_MAX_MS } = {}) {
  let message = MERGE_ERROR_MESSAGES[code] || "Merging failed. Please try the download again.";
  if (code === "merge_timeout") message = message.replace("60 minutes", `${Math.round(maxMs / 60000)} minutes`);
  const error = new Error(message);
  error.trialErrorCode = code;
  error.mergeErrorCode = code;
  return error;
}
function mergeErrorCode(error) {
  const code = error && typeof error === "object" ? error.mergeErrorCode : null;
  return typeof code === "string" && Object.prototype.hasOwnProperty.call(MERGE_ERROR_MESSAGES, code) ? code : null;
}
const mergeHeartbeats = new Map(); // requestId -> { progress, at }
function noteMergeHeartbeat(message, at = Date.now()) {
  const requestId = message && message.requestId;
  if (requestId == null || requestId === "") return;
  mergeHeartbeats.set(String(requestId), { progress: Number(message.progress) || 0, at });
}
async function offscreenDocumentAlive() {
  if (!chrome?.runtime?.getContexts) return true;
  const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  return Array.isArray(contexts) && contexts.length > 0;
}
// Watches one merge and calls fail(error) at most once. stop() ends the watch.
function watchOffscreenMerge(requestId, fail, deps = {}) {
  const now = deps.now || (() => Date.now());
  const alive = deps.offscreenAlive || offscreenDocumentAlive;
  const setIntervalFn = deps.setInterval || setInterval;
  const clearIntervalFn = deps.clearInterval || clearInterval;
  const maxMs = Number(deps.maxMs) > 0 ? Number(deps.maxMs) : MERGE_MAX_MS;
  const key = String(requestId);
  const startedAt = now();
  let lastProgress = null;
  let lastChangeAt = startedAt;
  let missingChecks = 0;
  let done = false;
  const stop = () => {
    if (done) return;
    done = true;
    clearIntervalFn(timer);
    mergeHeartbeats.delete(key);
  };
  const tick = async () => {
    if (done) return;
    const beat = mergeHeartbeats.get(key);
    if (beat && beat.progress !== lastProgress) {
      lastProgress = beat.progress;
      lastChangeAt = Math.max(lastChangeAt, beat.at);
    }
    const t = now();
    let code = null;
    if (t - startedAt >= maxMs) code = "merge_timeout";
    else if (t - lastChangeAt >= MERGE_STALL_MS) code = "merge_stalled";
    else {
      let present = true;
      try { present = await alive(); } catch (_) { present = true; }
      missingChecks = present ? 0 : missingChecks + 1;
      if (missingChecks >= 2) code = "merge_offscreen_closed";
    }
    if (code && !done) {
      stop();
      fail(createMergeError(code, { maxMs }));
    }
  };
  const timer = setIntervalFn(() => { void tick(); }, MERGE_WATCH_INTERVAL_MS);
  return { stop, tick };
}
// Ends a watched merge that failed: closes the offscreen document (so a stalled merge cannot save a
// file later or keep its memory) before the queue moves on, then rejects.
function failWatchedMerge(error, reject) {
  console.warn(` Merge failed (${error.mergeErrorCode || "error"}): ${error.message}`);
  Promise.resolve()
    .then(() => closeOffscreenDocument({ force: true }))
    .catch(() => {})
    .then(() => reject(error));
}
// vimeo:merge-watchdog:end

async function processOffscreenQueue() {
  if (offscreenBusy) {
    return;
  }
  const next = offscreenProcessingQueue.shift();
  if (!next) {
    scheduleOffscreenIdleClose();
    return;
  }

  offscreenBusy = true;
  resetOffscreenIdleTimer();

  try {
    await createFastStreamOffscreenDocument();
    resetOffscreenIdleTimer();
    const result = await next.task();
    next.resolve(result);
  } catch (error) {
    next.reject(error);
  } finally {
    offscreenBusy = false;
    processOffscreenQueue();
  }
}

async function queueOffscreenProcessing(task) {
  return new Promise((resolve, reject) => {
    offscreenProcessingQueue.push({ task, resolve, reject });
    processOffscreenQueue();
  });
}

// Create FastStream offscreen document
async function createFastStreamOffscreenDocument() {
  // Check the live document even when we created one before: a merge document that crashed (for
  // example out of memory on a long video) leaves offscreenCreated set, and the next merge request
  // would go nowhere.
  if (offscreenCreated && !chrome?.runtime?.getContexts) {
    return;
  }

  try {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
    if (Array.isArray(contexts) && contexts.length > 0) {
      offscreenCreated = true;
      return;
    }
    offscreenCreated = false;
  } catch (error) {
    console.warn(' Failed to inspect offscreen contexts:', error);
    if (offscreenCreated) return;
  }

  console.log("Creating new FastStream offscreen document...");
  await new Promise(async (resolve, reject) => {
    let settled = false;
    const settle = (ok, err) => {
      if (settled) return;
      settled = true;
      try { chrome.runtime.onMessage.removeListener(listener); } catch (_) {}
      try { clearTimeout(timeout); } catch (_) {}
      try { clearInterval(ctxInterval); } catch (_) {}
      if (ok) {
        offscreenCreated = true;
        console.log(" FastStream offscreen document is ready (handshake).");
        resolve();
      } else {
        offscreenCreated = false;
        reject(err || new Error("FastStream offscreen document failed to initialize"));
      }
    };

    const timeout = setTimeout(() => {
      settle(false, new Error(
        "FastStream offscreen document creation timed out after 30 seconds."
      ));
    }, 30000);

    const listener = (message) => {
      try {
        if (message && (message.type === "FASTSTREAM_OFFSCREEN_READY" || message.type === "OFFSCREEN_DOCUMENT_READY")) {
          settle(true);
          return;
        }
        if (message && message.type === "OFFSCREEN_ERROR") {
          console.error(" FastStream offscreen document failed to load:", message.error);
          settle(false, new Error(`FastStream offscreen document error: ${message.error?.message || 'unknown'}`));
          return;
        }
      } catch (_) {}
    };
    chrome.runtime.onMessage.addListener(listener);

    try {
      await chrome.offscreen.createDocument({
        url: "offscreen-faststream.html",
        reasons: ["WORKERS"],
        justification:
          "FastStream HLS2MP4 needs to run in a separate worker process.",
      });
      console.log(
        "FastStream offscreen document created, waiting for ready signal..."
      );
    } catch (error) {
      console.error(" Failed to create FastStream offscreen document:", error);
      settle(false, error);
      return;
    }

    // Safety net 1: ping the offscreen context (offscreen responds with PONG)
    try {
      const testId = uuidv4();
      chrome.runtime.sendMessage({ type: "PING", testId }, (resp) => {
        if (settled) return;
        if (chrome.runtime.lastError) return; // Will keep waiting for READY
        if (resp && resp.type === "PONG" && resp.testId === testId) {
          settle(true);
        }
      });
    } catch (_) {}

    // Safety net 2: poll contexts so we don't depend solely on READY message timing
    const ctxInterval = setInterval(async () => {
      if (settled) return;
      try {
        const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
        if (Array.isArray(contexts) && contexts.length > 0) {
          settle(true);
        }
      } catch (_) {}
    }, 1000);
  });
}

// Browser-compatible UUID generator
const uuidv4 = () => {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
    var r = (Math.random() * 16) | 0,
      v = c == "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
};

// Send progress update to popup
function sendProgressUpdate(percentage, status, speed = "", context = null) {
  // Update global progress tracking
  currentDownloadProgress = {
    percentage: percentage,
    status: status,
    speed: speed,
  };

  const normalizedContext = typeof context === 'string'
    ? { downloadId: context }
    : (context && typeof context === 'object' ? context : {});

  const targetDownloadId = normalizedContext.downloadId != null
    ? String(normalizedContext.downloadId)
    : (typeof __dmCurrentId === 'string' && __dmCurrentId.length > 0 ? __dmCurrentId : null);

  const unit = normalizedContext.unit || null;
  const safeSpeed = typeof speed === 'string' ? speed : '';
  const safeStatus = typeof status === 'string' ? status : 'Downloading...';
  const safePercentage = clampPct(percentage);

  // Also mirror to Download Manager if a context is set
  try {
    if (targetDownloadId) {
      const name = normalizedContext.filename
        || __downloadIdToName.get(targetDownloadId)
        || __dmCurrentName
        || 'Video';
      const awaitingUserInteraction = normalizedContext.awaitingUserInteraction !== undefined
        ? !!normalizedContext.awaitingUserInteraction
        : __downloadsAwaitingUserInteraction.has(targetDownloadId);
      sendProgressToContentScript(
        targetDownloadId,
        name,
        normalizedContext.downloaded || 0,
        normalizedContext.total || 0,
        safePercentage,
        safeStatus,
        {
          awaitingUserInteraction,
          unit,
        }
      );
    }
  } catch (e) {}

  if (targetDownloadId) {
    try {
      downloadTaskRegistry.updateProgress(targetDownloadId, {
        percentage: safePercentage,
        status: safeStatus,
        speed: safeSpeed,
      });
    } catch (_) {}
  }

  try {
    // Use promise form to avoid Uncaught (in promise) noise
    chrome.runtime
      .sendMessage({
        type: "DOWNLOAD_PROGRESS",
        downloadId: targetDownloadId || undefined,
        percentage: safePercentage,
        status: safeStatus,
        speed: safeSpeed,
      })
      .catch(() => {});
  } catch (error) {
    // Ignore background send errors silently
  }
}

// Send download complete message to popup
function sendDownloadComplete(status = "Download completed!") {
  // Clear global progress tracking
  currentDownloadProgress = {
    percentage: 0,
    status: "",
    speed: "",
  };

  try {
    chrome.runtime
      .sendMessage({
        type: "DOWNLOAD_COMPLETE",
        status: status,
      })
      .catch(() => {});
  } catch (error) {
    // Ignore background send errors
  }
}

// Send download error message to popup
function sendDownloadError(error) {
  // Clear global progress tracking
  currentDownloadProgress = {
    percentage: 0,
    status: "",
    speed: "",
  };

  try {
    chrome.runtime
      .sendMessage({
        type: "DOWNLOAD_ERROR",
        error: error,
      })
      .catch(() => {});
  } catch (e) {
    // Ignore
  }
}

// Send download cancelled message to popup
function sendDownloadCancelled(message = "Download cancelled by user") {
  // Clear global progress tracking
  currentDownloadProgress = {
    percentage: 0,
    status: "",
    speed: "",
  };

  try {
    chrome.runtime
      .sendMessage({
        type: "DOWNLOAD_CANCELLED",
        message: message,
      })
      .catch(() => {});
  } catch (e) {
    // Ignore
  }
}

// Simple HLS parser implementation for browser
const parseM3U8 = (content) => {
  console.log(" Parsing M3U8 content:", content.substring(0, 200) + "...");

  // DETAILED DEBUG: Log lines that might contain audio info
  const audioLines = content
    .split("\n")
    .filter(
      (line) =>
        line.includes("AUDIO") ||
        line.includes("TYPE=AUDIO") ||
        line.includes("audio") ||
        line.includes("CODECS") ||
        line.includes("GROUP-ID")
    );
  if (audioLines.length > 0) {
    console.log(" DEBUG: Found audio-related lines in manifest:", audioLines);
  } else {
    console.log(" DEBUG: NO audio-related lines found in manifest");
  }

  const lines = content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line);
  const parseAttributeList = (attributeLine) => {
    const attributes = {};
    const raw = String(attributeLine || "");
    const chunks = raw.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/);
    for (const chunk of chunks) {
      const idx = chunk.indexOf("=");
      if (idx <= 0) continue;
      const key = chunk.slice(0, idx).trim();
      let value = chunk.slice(idx + 1).trim();
      if (value.startsWith('"') && value.endsWith('"')) {
        value = value.slice(1, -1);
      }
      if (key) attributes[key] = value;
    }
    return attributes;
  };
  const result = {
    isMasterPlaylist: false,
    variants: [],
    segments: [],
    initializationSegment: null, // EXT-X-MAP URI
  };

  // Check if it's a master playlist
  if (content.includes("#EXT-X-STREAM-INF")) {
    result.isMasterPlaylist = true;
    console.log(" Detected master playlist");

    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith("#EXT-X-STREAM-INF")) {
        const attributes = parseAttributeList(
          lines[i].replace(/^#EXT-X-STREAM-INF:/, "")
        );
        const resolution = String(attributes.RESOLUTION || "");
        const [resWidth, resHeight] = resolution
          .split("x")
          .map((value) => parseTrackMetric(value));
        const nextLine = lines[i + 1];
        if (nextLine && !nextLine.startsWith("#")) {
          result.variants.push({
            uri: nextLine,
            bandwidth: parseTrackMetric(attributes.BANDWIDTH),
            avgBandwidth: parseTrackMetric(attributes["AVERAGE-BANDWIDTH"]),
            frameRate: parseTrackMetric(attributes["FRAME-RATE"]),
            width: resWidth || 0,
            height: resHeight || 0,
            resolution: resolution || null,
            codecs: attributes.CODECS || null,
            audioGroup: attributes.AUDIO || null,
            videoGroup: attributes.VIDEO || null,
          });
        }
      }
    }
  } else {
    console.log(" Detected media playlist");
    // Media playlist - parse both segments and initialization segment
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith("#EXT-X-MAP:URI=")) {
        // Parse initialization segment from EXT-X-MAP:URI="..."
        const mapMatch = lines[i].match(/URI="([^"]+)"/);
        if (mapMatch) {
          result.initializationSegment = mapMatch[1];
          console.log(
            " Found initialization segment:",
            result.initializationSegment
          );
        }
      } else if (lines[i].startsWith("#EXTINF")) {
        const nextLine = lines[i + 1];
        if (nextLine && !nextLine.startsWith("#")) {
          // Extract duration from #EXTINF:10.0, or #EXTINF:10.0,title
          const durationMatch = lines[i].match(/#EXTINF:([\d.]+)/);
          const duration = durationMatch ? parseFloat(durationMatch[1]) : 2.0;

          result.segments.push({
            uri: nextLine,
            duration: duration,
          });
        }
      }
    }
  }

  // Calculate total duration from actual segment durations
  const totalDuration = result.segments.reduce(
    (sum, segment) => sum + (segment.duration || 2.0),
    0
  );
  result.totalDuration = totalDuration;

  console.log(" Parsed M3U8:", {
    isMasterPlaylist: result.isMasterPlaylist,
    variantCount: result.variants.length,
    segmentCount: result.segments.length,
    hasInitializationSegment: !!result.initializationSegment,
    totalDuration: result.totalDuration,
  });

  // DETAILED DEBUG: Log first few segments to see what we're actually getting
  if (result.segments.length > 0) {
    console.log(" DEBUG: First few segments:", result.segments.slice(0, 3));
  }
  if (result.variants.length > 0) {
    console.log(" DEBUG: Variants:", result.variants);
  }

  return result;
};

// Browser-compatible download function
async function downloadFile(url, fileName, options = {}) {
  console.log(` Starting direct download from: ${url}`);
  // Do not set a DM context yet  wait until we know the final id
  const fileTimingLabel = `downloadFile#${fileName || 'unknown'}`;
  const fileTimingStartedAt = timingUtils.now();

  try {
    const forcedDownloadId = options?.downloadId != null ? String(options.downloadId) : null;
    const abortSignal = options?.abortSignal || null;
    const queueDownloadId = options?.queueDownloadId != null
      ? String(options.queueDownloadId)
      : forcedDownloadId;
    const boundUtils = createBoundUtils({ ...options, queueDownloadId }, { filename: fileName, downloadId: queueDownloadId });
    // First, try to download directly from the URL using Chrome's download API
    // This is the most memory-efficient approach
    const ALWAYS_USE_BLOB_FOR_DIRECT = false;
    if (!ALWAYS_USE_BLOB_FOR_DIRECT) try {
      const downloadId = await new Promise((resolve, reject) => {
        chrome.downloads.download(
          {
            url: url,
            filename: fileName,
            saveAs: true,
          },
          (downloadId) => {
            if (chrome.runtime.lastError) {
              reject(new Error(chrome.runtime.lastError.message));
            } else {
              resolve(downloadId);
            }
          }
        );
      });

      console.log(
        ` Direct download initiated for: ${fileName} (ID: ${downloadId})`
      );

      const dmKey = forcedDownloadId || String(downloadId);
      try {
        __downloadIdToName.set(dmKey, fileName || 'Video');
        __dmCurrentId = dmKey;
        __dmCurrentName = fileName || 'Video';
        __downloadsAwaitingUserInteraction.add(dmKey);
      } catch {}
      if (forcedDownloadId) {
        chromeDownloadIdMap.set(dmKey, downloadId);
        try { downloadTaskRegistry.attachChromeDownload(dmKey, downloadId); } catch (_) {}
      }

      boundUtils.sendProgressUpdate(0, "Awaiting Save As confirmation...", "", {
        downloadId: dmKey,
        downloaded: 0,
        total: 0,
        awaitingUserInteraction: true,
      });

      // Track download progress using Chrome downloads API
      const key = dmKey;
      const progressInterval = setInterval(() => {
        // Check for cancellation (global or targeted)
        if (__dmCancelledIds.has(key) || abortSignal?.aborted) {
          console.log(" Download cancelled, stopping progress tracking");
          clearInterval(progressInterval);
          console.log(' Download cancelled');
          // Cancel the Chrome download (if not already)
          chrome.downloads.cancel(downloadId, () => {
            if (chrome.runtime.lastError) {
              console.log(` Could not cancel download ${downloadId}: ${chrome.runtime.lastError.message}`);
            } else {
              console.log(` Chrome download ${downloadId} cancelled`);
            }
          });
          rejectPendingChromeDownload(downloadId, new Error('Download cancelled by user'));
          try {
            const name = __downloadIdToName.get(key) || fileName;
            __downloadsAwaitingUserInteraction.delete(key);
            boundUtils.sendProgressToContentScript(name || 'Video', 0, 0, 0, 'Cancelled', { awaitingUserInteraction: false });
          } catch {}
          if (forcedDownloadId) {
            chromeDownloadIdMap.delete(key);
            try { downloadTaskRegistry.detachChromeDownload(downloadId); } catch (_) {}
          }
          return;
        }

        chrome.downloads.search({ id: downloadId }, (downloads) => {
          if (downloads.length > 0) {
            const download = downloads[0];
            // key already defined above

            if (__downloadsAwaitingUserInteraction.has(key)) {
              try {
                if ((download.bytesReceived || 0) > 0 || download.state === 'complete' || download.state === 'interrupted') {
                  __downloadsAwaitingUserInteraction.delete(key);
                }
              } catch (_) {}
            }

            const awaitingUserInteraction = __downloadsAwaitingUserInteraction.has(key);
            const percentage =
              download.totalBytes > 0
                ? (download.bytesReceived / download.totalBytes) * 100
                : awaitingUserInteraction ? 100 : 0;

            let status = "Downloading...";
            let speed = "";

            if (awaitingUserInteraction) {
              status = 'Waiting for Save As...';
            } else if (download.totalBytes > 0) {
              const mbReceived = (download.bytesReceived / 1024 / 1024).toFixed(1);
              const mbTotal = (download.totalBytes / 1024 / 1024).toFixed(1);
              status = `Downloading... ${mbReceived}/${mbTotal} MB`;
            }

            boundUtils.sendProgressUpdate(
              percentage,
              status,
              speed,
              {
                downloadId: key,
                filename: __downloadIdToName.get(key) || fileName,
                downloaded: download.bytesReceived || 0,
                total: download.totalBytes || 0,
                awaitingUserInteraction,
              }
            );
            try {
              boundUtils.sendProgressToContentScript(
                __downloadIdToName.get(key) || fileName,
                download.bytesReceived || 0,
                download.totalBytes || 0,
                Math.max(0, Math.min(100, percentage)),
                status,
                { awaitingUserInteraction }
              );
            } catch {}

            if (!awaitingUserInteraction) {
              if (download.state === "complete") {
                clearInterval(progressInterval);
                console.log(' Download completed.');
                boundUtils.sendDownloadComplete(`Download completed: ${fileName}`);
                try {
                  boundUtils.sendProgressToContentScript(
                    __downloadIdToName.get(key) || fileName,
                    download.totalBytes || 0,
                    download.totalBytes || 0,
                    100,
                    'Completed',
                    { awaitingUserInteraction: false }
                  );
                } catch {}
                if (forcedDownloadId) {
                  chromeDownloadIdMap.delete(key);
                  try { downloadTaskRegistry.detachChromeDownload(downloadId); } catch (_) {}
                }
              } else if (download.state === "interrupted") {
                clearInterval(progressInterval);
                const err = (download.error || '').toString();
                const isUserCancel = /USER_?CANCE(?:L|LL)ED/i.test(err) || /cancell?ed by user/i.test(err);
                console.log(` Download interrupted. Error=${err || 'unknown'}`);
                try {
                  const name = __downloadIdToName.get(key) || fileName;
                  if (isUserCancel) {
                    boundUtils.sendProgressToContentScript(
                      name,
                      download.bytesReceived || 0,
                      download.totalBytes || 0,
                      Math.max(0, Math.min(100, percentage)),
                      'Cancelled',
                      { awaitingUserInteraction: false }
                    );
                    boundUtils.sendDownloadCancelled('Cancelled by user');
                  } else {
                    boundUtils.sendDownloadError(`Download interrupted: ${err || 'Unknown error'}`);
                    boundUtils.sendProgressToContentScript(
                      name,
                      download.bytesReceived || 0,
                      download.totalBytes || 0,
                      Math.max(0, Math.min(100, percentage)),
                      `Interrupted: ${err || 'Error'}`,
                      { awaitingUserInteraction: false }
                    );
                  }
                } catch {}
                if (forcedDownloadId) {
                  chromeDownloadIdMap.delete(key);
                  try { downloadTaskRegistry.detachChromeDownload(downloadId); } catch (_) {}
                }
              }
            }
          }
      });
      }, 500); // Check every 500ms

      try {
        await registerChromeDownloadPromise(downloadId, dmKey, abortSignal);
      } finally {
        clearInterval(progressInterval);
      }
      return;
    } catch (directDownloadError) {
      if (isUserCancelledError(directDownloadError)) {
        throw new Error('Download cancelled by user');
      }
      console.warn(
        " Direct download failed, trying blob approach:",
        directDownloadError
      );
    }

    // Fallback: If direct download fails (e.g., CORS issues), use blob approach
    // Use a generated id for the DM context in this path
    const fallbackDmKey = forcedDownloadId || `blob_${Date.now()}_${Math.random().toString(36).slice(2,8)}`;
    try { __dmCurrentId = fallbackDmKey; __dmCurrentName = fileName || 'Video'; } catch {}
    const fallbackUtils = createBoundUtils({ ...options, queueDownloadId: fallbackDmKey }, { filename: fileName, downloadId: fallbackDmKey });
    fallbackUtils.sendProgressUpdate(0, "Fetching video file...", "", {
      downloadId: fallbackDmKey,
      downloaded: 0,
      total: 0,
    });

    const response = await fetch(url, abortSignal ? { signal: abortSignal } : {});
    if (!response.ok) {
      throw new Error(
        `Download failed: ${response.status} ${response.statusText}`
      );
    }

    fallbackUtils.sendProgressUpdate(25, "Reading video data...", "", {
      downloadId: fallbackDmKey,
      downloaded: 0,
      total: 0,
    });
    // Stream the body so cancellation works immediately
    let blob;
    let blobSize = 0;
    try {
      if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        const chunks = [];
        const contentLengthHeader = response.headers?.get?.('Content-Length');
        const totalBytesHint = contentLengthHeader ? Number(contentLengthHeader) : 0;
        let received = 0;

        const onAbort = () => {
          try { reader.cancel('Download cancelled by user'); } catch (_) {}
        };
        if (abortSignal && typeof abortSignal.addEventListener === 'function') {
          abortSignal.addEventListener('abort', onAbort, { once: true });
          if (abortSignal.aborted) {
            onAbort();
            throw new Error('Download cancelled by user');
          }
        }

        while (true) {
          if (abortSignal?.aborted) throw new Error('Download cancelled by user');
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.length) {
            chunks.push(value);
            received += value.length;
            const pct = totalBytesHint > 0 ? Math.min(99, (received / totalBytesHint) * 100) : 25; // keep under 100 until finalized
            try {
              fallbackUtils.sendProgressUpdate(pct, 'Reading video data...', '', {
                downloadId: fallbackDmKey,
                downloaded: received,
                total: totalBytesHint || 0,
              });
            } catch (_) {}
          }
        }

        // Merge chunks into Blob
        const contentType = response.headers?.get?.('Content-Type') || 'application/octet-stream';
        const merged = new Blob(chunks, { type: contentType });
        blob = merged;
        blobSize = merged.size || received;
      } else {
        // Fallback if streaming not supported
        if (abortSignal?.aborted) throw new Error('Download cancelled by user');
        blob = await response.blob();
        blobSize = blob.size || 0;
      }
    } catch (streamErr) {
      // Normalize aborts to cancellation
      const msg = (streamErr?.message || '').toLowerCase();
      if (abortSignal?.aborted || msg.includes('cancel') || msg.includes('aborted')) {
        throw new Error('Download cancelled by user');
      }
      throw streamErr;
    }
    if (abortSignal?.aborted) {
      throw new Error('Download cancelled by user');
    }
    console.log(` Blob size: ${(blobSize / 1024 / 1024).toFixed(2)} MB`);

    fallbackUtils.sendProgressUpdate(
      50,
      `Processing ${(blobSize / 1024 / 1024).toFixed(1)} MB file...`,
      "",
      {
        downloadId: fallbackDmKey,
        downloaded: Math.floor(blobSize / 2),
        total: blobSize,
      }
    );

    // For all files, use data URL approach (blob URLs not available in service workers)
    if (blobSize > 100 * 1024 * 1024) {
      console.warn(
        " Large file detected:",
        (blobSize / 1024 / 1024).toFixed(2),
        "MB - processing may take time"
      );
    }

    fallbackUtils.sendProgressUpdate(75, "Converting file for download...", "", {
      downloadId: fallbackDmKey,
      downloaded: Math.floor((blobSize * 3) / 4),
      total: blobSize,
    });

    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = (error) => {
        console.error(" FileReader error:", error);
        reject(new Error("Failed to read blob: " + error));
      };
      reader.readAsDataURL(blob);
    });

    fallbackUtils.sendProgressUpdate(90, "Initiating download...", "", {
      downloadId: fallbackDmKey,
      downloaded: blobSize,
      total: blobSize,
    });
    const dataDownloadId = await new Promise((resolve, reject) => {
      chrome.downloads.download({
        url: dataUrl,
        filename: fileName,
        saveAs: true,
      }, (downloadId) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
        } else {
          resolve(downloadId);
        }
      });
    });

    console.log(` Download initiated for: ${fileName} (ID: ${dataDownloadId})`);
    fallbackUtils.sendDownloadComplete(`Download started: ${fileName}`);

    const dataKey = forcedDownloadId || String(dataDownloadId);
    try {
      if (__dmCurrentId && String(__dmCurrentId).startsWith('blob_')) {
        try { sendDownloadManagerMessage({ action: 'hideDownloadProgress', downloadId: String(__dmCurrentId) }); } catch (_) {}
        try { removeDownloadManagerStorageEntry(String(__dmCurrentId)); } catch (_) {}
        __downloadsAwaitingUserInteraction.delete(String(__dmCurrentId));
      }
      __dmCurrentId = dataKey;
      __dmCurrentName = fileName || 'Video';
      __downloadIdToName.set(dataKey, __dmCurrentName);
      __downloadsAwaitingUserInteraction.add(dataKey);
    } catch (_) {}
    if (forcedDownloadId) {
      chromeDownloadIdMap.set(dataKey, dataDownloadId);
      try { downloadTaskRegistry.attachChromeDownload(dataKey, dataDownloadId); } catch (_) {}
    }

    const dataBoundUtils = createBoundUtils({ ...options, queueDownloadId: dataKey }, { filename: fileName, downloadId: dataKey });
    dataBoundUtils.sendProgressUpdate(90, "Awaiting Save As confirmation...", "", {
      downloadId: dataKey,
      downloaded: blobSize,
      total: blobSize,
      awaitingUserInteraction: true,
    });

    try {
      dataBoundUtils.sendProgressToContentScript(
        __dmCurrentName || fileName,
        blobSize || 0,
        blobSize || 0,
        100,
        'Waiting for Save As...',
        { awaitingUserInteraction: true }
      );
    } catch (_) {}

    const dataInterval = setInterval(() => {
      // Check per-id or global cancellation
      if (__dmCancelledIds.has(dataKey) || abortSignal?.aborted) {
        clearInterval(dataInterval);
        console.log(` Data download cancelled: ${fileName}`);
        chrome.downloads.cancel(dataDownloadId, () => {
          if (chrome.runtime.lastError) {
            console.log(` Could not cancel data download ${dataDownloadId}: ${chrome.runtime.lastError.message}`);
          } else {
            console.log(` Cancelled Chrome data download: ${dataDownloadId}`);
          }
        });
        rejectPendingChromeDownload(dataDownloadId, new Error('Download cancelled by user'));
        try { __downloadsAwaitingUserInteraction.delete(dataKey); } catch {}
        try {
          dataBoundUtils.sendProgressToContentScript(
            __downloadIdToName.get(dataKey) || fileName,
            0,
            0,
            0,
            'Cancelled',
            { awaitingUserInteraction: false }
          );
        } catch (_) {}
        if (forcedDownloadId) {
          chromeDownloadIdMap.delete(dataKey);
          try { downloadTaskRegistry.detachChromeDownload(dataDownloadId); } catch (_) {}
        }
        return;
      }
      chrome.downloads.search({ id: dataDownloadId }, (downloads) => {
        if (!Array.isArray(downloads) || downloads.length === 0) return;
        const info = downloads[0];
        if (__downloadsAwaitingUserInteraction.has(dataKey)) {
          if ((info.bytesReceived || 0) > 0 || info.state === 'complete' || info.state === 'interrupted') {
            __downloadsAwaitingUserInteraction.delete(dataKey);
          }
        }
        const awaiting = __downloadsAwaitingUserInteraction.has(dataKey);
        const totalBytes = info.totalBytes || blobSize || 0;
        const received = info.bytesReceived || 0;
        const percentage = totalBytes > 0 ? Math.min(100, (received / totalBytes) * 100) : awaiting ? 100 : 0;
        const status = awaiting ? 'Waiting for Save As...' : 'Downloading...';

        dataBoundUtils.sendProgressUpdate(
          percentage,
          status,
          '',
          {
            downloadId: dataKey,
            filename: __downloadIdToName.get(dataKey) || fileName,
            downloaded: received,
            total: totalBytes,
            awaitingUserInteraction: awaiting,
          }
        );

        try {
          dataBoundUtils.sendProgressToContentScript(
            __downloadIdToName.get(dataKey) || fileName,
            received,
            totalBytes,
            percentage,
            status,
            { awaitingUserInteraction: awaiting }
          );
        } catch (_) {}

        if (!awaiting) {
          if (info.state === 'complete') {
            clearInterval(dataInterval);
            console.log(` Data download completed: ${fileName}`);
            try {
              dataBoundUtils.sendProgressUpdate(
                100,
                'Completed',
                '',
                {
                  downloadId: dataKey,
                  filename: __downloadIdToName.get(dataKey) || fileName,
                  downloaded: totalBytes,
                  total: totalBytes,
                  awaitingUserInteraction: false,
                }
              );
              dataBoundUtils.sendProgressToContentScript(
                __downloadIdToName.get(dataKey) || fileName,
                totalBytes,
                totalBytes,
                100,
                'Completed',
                { awaitingUserInteraction: false }
              );
              dataBoundUtils.sendDownloadComplete(`Download completed: ${fileName}`);
            } catch (_) {}
            if (forcedDownloadId) {
              chromeDownloadIdMap.delete(dataKey);
              try { downloadTaskRegistry.detachChromeDownload(dataDownloadId); } catch (_) {}
            }
          } else if (info.state === 'interrupted') {
            clearInterval(dataInterval);
            const err = (info.error || '').toString();
            const isUserCancel = /USER_?CANCE(?:L|LL)ED/i.test(err) || /cancell?ed by user/i.test(err);
            console.log(` Data download interrupted: ${fileName} Error=${err || 'unknown'}`);
            try {
              if (isUserCancel) {
                dataBoundUtils.sendProgressToContentScript(
                  __downloadIdToName.get(dataKey) || fileName,
                  received,
                  totalBytes,
                  percentage,
                  'Cancelled',
                  { awaitingUserInteraction: false }
                );
                dataBoundUtils.sendDownloadCancelled('Cancelled by user');
              } else {
                dataBoundUtils.sendProgressToContentScript(
                  __downloadIdToName.get(dataKey) || fileName,
                  received,
                  totalBytes,
                  percentage,
                  `Interrupted: ${err || 'Error'}`,
                  { awaitingUserInteraction: false }
                );
                dataBoundUtils.sendDownloadError(`Download interrupted: ${err || 'Error'}`);
              }
            } catch (_) {}
            if (forcedDownloadId) {
              chromeDownloadIdMap.delete(dataKey);
              try { downloadTaskRegistry.detachChromeDownload(dataDownloadId); } catch (_) {}
            }
          }
        }
      });
    }, 500);

    try {
      await registerChromeDownloadPromise(dataDownloadId, dataKey, abortSignal);
    } finally {
      clearInterval(dataInterval);
    }
    return;
  } catch (error) {
    console.error(" Download failed:", error);
    if (isUserCancelledError(error)) {
      try { sendDownloadCancelled('Download cancelled by user'); } catch (_) {}
    } else {
      sendDownloadError(`Download failed: ${error.message}`);
    }
    throw error;
  }
  finally {
    try {
      const elapsed = timingUtils.formatMs(timingUtils.now() - fileTimingStartedAt);
      console.info(` ${fileTimingLabel} finished in ${elapsed}`);
    } catch (_) {}
    __dmCurrentId = null; __dmCurrentName = null;
  }
}

// Download HLS segments with separate audio/video handling
async function downloadHLSSeparateAVSegments(
  segments,
  fileName,
  videoCount,
  audioCount,
  totalDuration = null,
  options = {}
) {
  console.log(
    ` Downloading ${segments.length} HLS segments (${videoCount} video, ${audioCount} audio)`
  );

  const forcedDownloadId = options?.downloadId != null ? String(options.downloadId) : null;
  const abortSignal = options?.abortSignal || null;
  const context = options?.downloadContext || (forcedDownloadId ? getContextById(forcedDownloadId) : null);

  // Create a unique ID for this HLS download to track it
  const hlsDownloadId = forcedDownloadId || `hls_${Date.now()}_${Math.random()
    .toString(36)
    .substr(2, 9)}`;
  console.log(` HLS download ID: ${hlsDownloadId}`);
  const hlsTimingLabel = `downloadHLSSeparateAVSegments#${hlsDownloadId}`;
  const hlsTimingStartedAt = timingUtils.now();
  try { __downloadIdToName.set(String(hlsDownloadId), fileName || 'Video'); } catch {}
  if (context) {
    linkContextId(context, hlsDownloadId);
  }

  let abortController = null;
  let offscreenInfo = null;

  try {
    console.log(
      " HLS video with separate A/V detected - downloading segments directly to offscreen document for FastStream processing"
    );

    // Send progress update IMMEDIATELY to show user feedback
    sendProgressUpdate(
      0,
      `Starting to download ${segments.length} video+audio segments...`,
      "",
      {
        downloadId: hlsDownloadId,
        filename: fileName,
        downloaded: 0,
        total: segments.length,
        unit: 'segments',
      }
    );

    await sendDownloadManagerMessage({
      action: 'showDownloadProgress',
      downloadId: String(hlsDownloadId),
      filename: fileName,
      downloaded: 0,
      total: segments.length,
      progress: 0,
      status: `Starting to download ${segments.length} video+audio segments...`,
      awaitingUserInteraction: false,
      unit: 'segments',
    });

    // Create offscreen document (won't block UI anymore)
    const processorName = "FastStream processor";
    sendProgressUpdate(0, `Preparing ${processorName}...`, "", {
      downloadId: hlsDownloadId,
      filename: fileName,
      downloaded: 0,
      total: segments.length,
      unit: 'segments',
    });

    await sendDownloadManagerMessage({
      action: 'showDownloadProgress',
      downloadId: String(hlsDownloadId),
      filename: fileName,
      downloaded: 0,
      total: segments.length,
      progress: 0,
      status: `Preparing ${processorName}...`,
      awaitingUserInteraction: false,
      unit: 'segments',
    });

    // Download and store segments with optimized batches for rate limit handling
    const BATCH_SIZE = 50; // Larger batch size to enable ~50 concurrent segment fetches per slice
    const MAX_CONCURRENT_BATCHES = 1; // Keep single batch to avoid spiking CDN
    const BATCH_DELAY_MS = 40; // Small delay between batches
    const requestId = uuidv4();
    const segmentsKey = `segments_${requestId}`;

    // Create AbortController to cancel all ongoing fetch operations
    abortController = registerAbortController(context, new AbortController());
    if (abortSignal) {
      if (abortSignal.aborted) throw new Error('Download cancelled by user');
      abortSignal.addEventListener('abort', () => {
        try { abortController.abort('Download cancelled by user'); } catch (_) {}
      }, { once: true });
    }

    sendProgressUpdate(0, "Starting segment downloads...", "", {
      downloadId: hlsDownloadId,
      filename: fileName,
      downloaded: 0,
      total: segments.length,
      unit: 'segments',
    });

    await sendDownloadManagerMessage({
      action: 'showDownloadProgress',
      downloadId: String(hlsDownloadId),
      filename: fileName,
      downloaded: 0,
      total: segments.length,
      progress: 0,
      status: 'Starting segment downloads...',
      awaitingUserInteraction: false,
      unit: 'segments',
    });

    // Create all batches upfront
    const batches = [];
    for (let i = 0; i < segments.length; i += BATCH_SIZE) {
      batches.push({
        startIndex: i,
        segments: segments.slice(i, i + BATCH_SIZE),
      });
    }

    console.log(
      ` Processing ${batches.length} batches of ~${BATCH_SIZE} segments each with ${MAX_CONCURRENT_BATCHES} concurrent batches (${BATCH_DELAY_MS}ms delay between batches)`
    );

    let completedSegments = 0;
    const progressLock = { current: 0 };

    // Helper: check if this download was cancelled (global or per-id)
    const isCancelled = () => (
      __dmCancelledIds.has(String(hlsDownloadId)) ||
      abortSignal?.aborted ||
      abortController.signal.aborted
    );

    // Process a single batch
    const processBatch = async (batch, batchNumber) => {
      const batchLabel = batchNumber != null ? `batch ${batchNumber + 1}/${batches.length}` : 'batch';
      const batchStartedAt = timingUtils.now();
      try {
        // Check for cancellation before processing each batch
        if (isCancelled()) {
          console.log(" Aborting all segment downloads");
          abortController.abort();
          throw new Error("Download cancelled by user");
        }

        const { startIndex, segments: batchSegments } = batch;

        // Fetch segments in small sub-batches (sequentially) with retries to avoid CDN throttling
        // Keep network concurrency reasonably high but avoid overwhelming IndexedDB with writes
        const subBatchSize = 50; // concurrent fetches per slice
        const MAX_ATTEMPTS = 5;
        const PER_REQUEST_TIMEOUT_MS = 60000; // 60s per segment

        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const fetchWithTimeout = async (url, { signal, timeoutMs }) => {
          const controller = new AbortController();
          const onAbort = () => { try { controller.abort('cancelled'); } catch (_) {} };
          try { signal?.addEventListener('abort', onAbort, { once: true }); } catch (_) {}
          const t = setTimeout(() => { try { controller.abort('timeout'); } catch (_) {} }, Math.max(1000, timeoutMs || 0));
          try {
            const resp = await fetch(url, { signal: controller.signal, credentials: 'omit' });
            return resp;
          } finally {
            clearTimeout(t);
            try { signal?.removeEventListener('abort', onAbort); } catch (_) {}
          }
        };
        const fetchSegmentWithRetry = async (segmentMeta, segIndex) => {
          const segUrl = segmentMeta?.uri;
          const segType = segmentMeta?.type || 'video';
          const segMime = segmentMeta?.mimeType || (segType === 'audio' ? 'audio/mp4' : 'video/mp4');
          const isInit = !!segmentMeta?.isInitializationSegment;
          let lastErr = null;
          for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            if (isCancelled()) { abortController.abort(); throw new Error('Download cancelled by user'); }
            try {
              // Inline data: URI support for init segments from playlist.json
              if (typeof segUrl === 'string' && segUrl.startsWith('data:')) {
                try {
                  const [, meta, b64] = segUrl.match(/^data:([^,]*),(.+)$/) || [];
                  const isBase64 = /;base64/i.test(meta || '');
                  let buf;
                  if (isBase64) {
                    const binary = atob(b64);
                    const len = binary.length;
                    const arr = new Uint8Array(len);
                    for (let i = 0; i < len; i++) arr[i] = binary.charCodeAt(i);
                    buf = arr.buffer;
                  } else {
                    const text = decodeURIComponent(b64);
                    buf = new TextEncoder().encode(text).buffer;
                  }
                  return { key: `${segmentsKey}_${segIndex}`, data: buf, type: segType, mimeType: segMime, index: segIndex, isInit };
                } catch (e) {
                  throw new Error(`data-uri decode failed: ${e?.message || e}`);
                }
              }
              const resp = await fetchWithTimeout(segUrl, { signal: abortController.signal, timeoutMs: PER_REQUEST_TIMEOUT_MS });
              if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
              const buf = await resp.arrayBuffer();
              return { key: `${segmentsKey}_${segIndex}`, data: buf, type: segType, mimeType: segMime, index: segIndex, isInit };
            } catch (e) {
              lastErr = e;
              const delay = attempt === 1 ? 300 : (attempt === 2 ? 1000 : (attempt === 3 ? 1700 : 3000));
              console.warn(` Segment ${segIndex} fetch failed (attempt ${attempt}/${MAX_ATTEMPTS}): ${e?.message || e}. Retrying in ${delay}ms...`);
              await sleep(delay);
            }
          }
          throw lastErr || new Error('Segment fetch failed');
        };

        for (let i = 0; i < batchSegments.length; i += subBatchSize) {
          if (isCancelled()) { abortController.abort(); throw new Error('Download cancelled by user'); }
          const slice = batchSegments.slice(i, i + subBatchSize);
          const slicePromises = slice.map((segment, j) => {
            const segmentNumber = startIndex + i + j;
            return fetchSegmentWithRetry(segment, segmentNumber);
          });
          const sliceData = await Promise.all(slicePromises);
          // Store this slice immediately with concurrent puts for speed
          await Promise.all(sliceData.map((item) => set(item.key, {
            data: item.data,
            segmentType: item.type,
            segmentIndex: item.index,
            mimeType: item.mimeType,
            isInitSegment: item.isInit,
          })));
          // Update progress per slice
          completedSegments += slice.length;
          const progressPercent = (completedSegments / segments.length) * 85;
          progressLock.current = progressPercent;
          sendProgressUpdate(
            progressPercent,
            `Downloaded ${completedSegments} / ${segments.length} segments (A/V)`,
            "",
            {
              downloadId: hlsDownloadId,
              filename: fileName,
              downloaded: completedSegments,
              total: segments.length,
              unit: 'segments',
            }
          );
          await sendDownloadManagerMessage({
            action: 'showDownloadProgress',
            downloadId: String(hlsDownloadId),
            filename: fileName,
            downloaded: completedSegments,
            total: segments.length,
            progress: Math.max(0, Math.min(100, progressPercent)),
            status: `Downloaded ${completedSegments} / ${segments.length} segments (A/V)`,
            awaitingUserInteraction: false,
            unit: 'segments',
          });
          // Small pacing delay between slices to avoid spikes
          if (i + subBatchSize < batchSegments.length && !isCancelled()) {
            await sleep(100);
          }
        }

        // Check for cancellation after batch download completes
        if (isCancelled()) {
          console.log(" Aborting all segment downloads");
          abortController.abort();
          throw new Error("Download cancelled by user");
        }

        // Final cancellation check after storing data
        if (isCancelled()) {
          console.log(" Aborting all segment downloads");
          abortController.abort();
          throw new Error("Download cancelled by user");
        }

        // Update progress atomically (batch-level log)
        const progressPercent = (completedSegments / segments.length) * 85; // 85% for download, 15% for merging
        const currentBatch = Math.ceil((completedSegments) / BATCH_SIZE);
        const totalBatches = batches.length;

        console.log(
          ` Batch ${currentBatch}/${totalBatches} completed: ${batchSegments.length} segments (${completedSegments}/${segments.length} total)`
        );
      } finally {
        try {
          const batchElapsed = timingUtils.formatMs(timingUtils.now() - batchStartedAt);
          console.info(` ${hlsTimingLabel} ${batchLabel} finished in ${batchElapsed}`);
        } catch (_) {}
      }
    };

    // Process batches with controlled concurrency using semaphore pattern
    let batchIndex = 0;

    const processNextBatch = async () => {
      while (batchIndex < batches.length && !isCancelled()) {
        const currentBatchIndex = batchIndex++;
        if (currentBatchIndex >= batches.length) break;

        // Check for cancellation before processing each batch
        if (isCancelled()) {
          console.log(" Download cancelled by user");
          console.log(" Aborting all segment downloads");
          abortController.abort();
          throw new Error("Download cancelled by user");
        }

        console.log(
          ` Processing batch ${currentBatchIndex + 1}/${batches.length}...`
        );
        await processBatch(batches[currentBatchIndex], currentBatchIndex);

        // Add delay between batch completions to help with rate limiting
        if (currentBatchIndex < batches.length - 1 && !isCancelled()) {
          console.log(` Waiting ${BATCH_DELAY_MS}ms before next batch...`);
          await new Promise((resolve) => setTimeout(resolve, BATCH_DELAY_MS));
        }
      }
    };

    // Start concurrent batch processing
    const concurrentProcessors = Array.from(
      { length: MAX_CONCURRENT_BATCHES },
      () => processNextBatch()
    );
    await Promise.all(concurrentProcessors);
    console.log(
      ` All ${segments.length} segments downloaded and stored in IndexedDB`
    );

    // Check for cancellation before starting merge phase
    if (isCancelled()) {
      console.log(" Download cancelled before merging phase");
      throw new Error("Download cancelled by user");
    }

    sendProgressUpdate(88, "Queued for merging...", "", {
      downloadId: hlsDownloadId,
      filename: fileName,
      downloaded: segments.length,
      total: segments.length,
    });

    await sendDownloadManagerMessage({
      action: 'showDownloadProgress',
      downloadId: String(hlsDownloadId),
      filename: fileName,
      downloaded: segments.length,
      total: segments.length,
      progress: 88,
      status: 'Merging audio and video segments...',
      awaitingUserInteraction: false,
    });

    // Queue the merge task so offscreen processing runs sequentially
    __lastActiveMergeId = hlsDownloadId;
    const response = await queueOffscreenProcessing(() => new Promise((resolve, reject) => {
      const timeout = watchOffscreenMerge(requestId, (error) => {
        chrome.runtime.onMessage.removeListener(responseListener);
        clearInterval(cancelCheck);
        failWatchedMerge(error, reject);
      }, { maxMs: mergeMaxMsFor(totalDuration) });

      // Periodically check for cancellation during merge
      const cancelCheck = setInterval(() => {
        if (isCancelled()) {
          timeout.stop();
          clearInterval(cancelCheck);
          chrome.runtime.onMessage.removeListener(responseListener);
          reject(new Error("Download cancelled by user"));
        }
      }, 500); // Check every 500ms

      // Set up listener for response (accept legacy and unified types)
      const responseListener = (message) => {
        if (
          (message.type === "MERGE_SEPARATE_AV_RESPONSE" || message.type === "MERGE_SEGMENTS_RESPONSE") &&
          message.requestId === requestId
        ) {
          timeout.stop();
          clearInterval(cancelCheck);
          chrome.runtime.onMessage.removeListener(responseListener);
          if (message.success) {
            resolve(message);
          } else {
            reject(
              new Error(message.error?.message || "Offscreen processing failed")
            );
          }
        }
      };

      chrome.runtime.onMessage.addListener(responseListener);

      // Send message without callback to avoid the error
      const messageType = "MERGE_SEPARATE_AV_FASTSTREAM";
      const mergeMessage = {
        type: messageType,
        requestId,
        segmentsKey,
        fileName,
        totalSegments: segments.length,
        videoCount,
        audioCount,
        totalDuration: totalDuration,
      };
      if (options && options.streamFormat) mergeMessage.streamFormat = options.streamFormat;
      if (options && options.sourceUrl) mergeMessage.sourceUrl = options.sourceUrl;
      if (options && options.manifestContent) mergeMessage.manifestContent = options.manifestContent;

      offscreenInfo = registerOffscreenRequest({
        requestId,
        aliases: [hlsDownloadId, forcedDownloadId].filter((id) => id != null),
        metadata: {
          segmentsKey,
          totalSegments: segments.length,
          type: 'separate-av',
        },
      });

      console.log(
        ` DEBUG: Sending merge message to offscreen:`,
        mergeMessage
      );
      try {
        chrome.runtime.sendMessage(mergeMessage).catch(() => {
          // Silently ignore if message channel is closed
        });
      } catch (error) {
        // Silently ignore if runtime context is invalid
      }
    }));

    if (response && response.success) {
      console.log(" Offscreen processing completed");
      const { downloadInitiated } = response;

      if (!downloadInitiated) {
        console.error(" Download was not initiated by offscreen document");
        throw new Error("Download failed to initiate");
      }

      console.log(" Download initiated by offscreen document");

      console.log(` HLS download ${hlsDownloadId} completed successfully.`);

      // Mark completion in the in-page Download Manager and allow auto-removal.
      // Offscreen uses an <a download> click; we cannot reliably detect whether a Save As prompt was shown.
      // Treat the action as completed (100%) and do not block cleanup behind awaitingUserInteraction.
      const finalFilename = __downloadIdToName.get(String(hlsDownloadId)) || fileName || 'Video';
      try {
        await sendDownloadManagerMessage({
          action: 'showDownloadProgress',
          downloadId: String(hlsDownloadId),
          filename: finalFilename,
          downloaded: totalDuration || 0,
          total: totalDuration || 0,
          progress: 100,
          status: 'Completed',
          awaitingUserInteraction: false,
        });
      } catch {}
      try {
        await sendProgressToContentScript(
          String(hlsDownloadId),
          finalFilename,
          totalDuration || 0,
          totalDuration || 0,
          100,
          'Completed',
          { awaitingUserInteraction: false }
        );
      } catch {}
      try {
        const cleanupId = String(hlsDownloadId);
        setTimeout(() => {
          propagateDownloadManagerRemoval(cleanupId).catch(() => {});
        }, Math.max(0, Number(COMPLETE_LINGER_MS) || 0));
      } catch {}
      sendDownloadComplete(`HLS video with audio download completed: ${fileName}`);
    } else {
      throw new Error("Offscreen processing failed");
    }

    console.log(` Merged HLS download completed: ${fileName}`);
  } catch (error) {
    console.error(" HLS segment download failed:", error);
    if (
      error.message === "Download cancelled by user" ||
      error.name === "AbortError"
    ) {
      console.log(` HLS download ${hlsDownloadId} cancelled.`);
      try { sendDownloadCancelled('Download cancelled by user'); } catch (_) {}
    } else {
      sendDownloadError(`HLS download failed: ${error.message}`);
    }
    throw error;
  } finally {
    try {
      const elapsed = timingUtils.formatMs(timingUtils.now() - hlsTimingStartedAt);
      console.info(` ${hlsTimingLabel} finished in ${elapsed}`);
    } catch (_) {}
    // Clean up HLS download tracking (in case it wasn't cleaned up in success path)
    console.log(` HLS download ${hlsDownloadId} cleanup complete.`);
    if (forcedDownloadId) {
      chromeDownloadIdMap.delete(hlsDownloadId);
    }
    if (offscreenInfo) {
      unregisterOffscreenRequest(offscreenInfo);
    }
    if (context && abortController) {
      unregisterAbortController(context, abortController);
    }
  }
}

async function downloadHLSSegments(segments, fileName, totalDuration = null, options = {}) {
  console.log(` Downloading ${segments.length} HLS segments`);

  const forcedDownloadId = options?.downloadId != null ? String(options.downloadId) : null;
  const abortSignal = options?.abortSignal || null;
  const context = options?.downloadContext || (forcedDownloadId ? getContextById(forcedDownloadId) : null);

  if (abortSignal?.aborted) {
    throw new Error('Download cancelled by user');
  }

  // Create a unique ID for this HLS download to track it
  const hlsDownloadId = forcedDownloadId || `hls_${Date.now()}_${Math.random()
    .toString(36)
    .substr(2, 9)}`;
  console.log(` HLS download ID: ${hlsDownloadId}`);
  const hlsSegmentsLabel = `downloadHLSSegments#${hlsDownloadId}`;
  const hlsSegmentsStartedAt = timingUtils.now();
  try { __downloadIdToName.set(String(hlsDownloadId), fileName || 'Video'); } catch {}
  if (context) {
    linkContextId(context, hlsDownloadId);
  }

  let abortController = null;
  let offscreenInfo = null;

  try {
    // Force all HLS downloads to be processed by the offscreen document
    console.log(
      " HLS video detected - downloading segments directly to offscreen document for FastStream processing"
    );

    // Send progress update IMMEDIATELY to show user feedback
    sendProgressUpdate(
      0,
      `Starting to download ${segments.length} video segments...`,
      "",
      {
        downloadId: hlsDownloadId,
        filename: fileName,
        downloaded: 0,
        total: segments.length,
        unit: 'segments',
      }
    );

    await sendDownloadManagerMessage({
      action: 'showDownloadProgress',
      downloadId: String(hlsDownloadId),
      filename: fileName,
      downloaded: 0,
      total: segments.length,
      progress: 0,
      status: `Starting to download ${segments.length} video segments...`,
      awaitingUserInteraction: false,
      unit: 'segments',
    });

    // Create offscreen document (won't block UI anymore)
    const processorName = "FastStream processor";
    sendProgressUpdate(0, `Preparing ${processorName}...`, "", {
      downloadId: hlsDownloadId,
      filename: fileName,
      downloaded: 0,
      total: segments.length,
      unit: 'segments',
    });

    await sendDownloadManagerMessage({
      action: 'showDownloadProgress',
      downloadId: String(hlsDownloadId),
      filename: fileName,
      downloaded: 0,
      total: segments.length,
      progress: 0,
      status: `Preparing ${processorName}...`,
      awaitingUserInteraction: false,
      unit: 'segments',
    });

    // Download and store segments with optimized batches for rate limit handling
    const BATCH_SIZE = 25; // Slightly smaller to smooth network usage
    const MAX_CONCURRENT_BATCHES = 2; // Modest concurrency for better throughput
    const BATCH_DELAY_MS = 40; // Small delay between batches
    const requestId = uuidv4();
    const segmentsKey = `segments_${requestId}`;

    // Create AbortController to cancel all ongoing fetch operations
    abortController = registerAbortController(context, new AbortController());
    if (abortSignal) {
      if (abortSignal.aborted) throw new Error('Download cancelled by user');
      abortSignal.addEventListener('abort', () => {
        try { abortController.abort('Download cancelled by user'); } catch (_) {}
      }, { once: true });
    }

    sendProgressUpdate(0, "Starting segment downloads...", "", {
      downloadId: hlsDownloadId,
      filename: fileName,
      downloaded: 0,
      total: segments.length,
      unit: 'segments',
    });

    await sendDownloadManagerMessage({
      action: 'showDownloadProgress',
      downloadId: String(hlsDownloadId),
      filename: fileName,
      downloaded: 0,
      total: segments.length,
      progress: 0,
      status: 'Starting segment downloads...',
      unit: 'segments',
    });

    // Create all batches upfront
    const batches = [];
    for (let i = 0; i < segments.length; i += BATCH_SIZE) {
      batches.push({
        startIndex: i,
        segments: segments.slice(i, i + BATCH_SIZE),
      });
    }

    console.log(
      ` Processing ${batches.length} batches of ~${BATCH_SIZE} segments each with ${MAX_CONCURRENT_BATCHES} concurrent batches (${BATCH_DELAY_MS}ms delay between batches)`
    );

    let completedSegments = 0;
    const progressLock = { current: 0 };

    // Helper: check if this download was cancelled (global or per-id)
    const isCancelled = () => (
      __dmCancelledIds.has(String(hlsDownloadId)) ||
      abortSignal?.aborted ||
      abortController.signal.aborted
    );

    // Process a single batch
    const processBatch = async (batch) => {
      // Check for cancellation before processing each batch
      if (isCancelled()) {
        console.log(" Aborting all segment downloads");
        abortController.abort();
        throw new Error("Download cancelled by user");
      }

      const { startIndex, segments: batchSegments } = batch;

      // Fetch segments in small sub-batches via player frame, fallback to SW for misses
      const subBatchSize = 5;
      const segmentPromises = [];
      for (let i = 0; i < batchSegments.length; i += subBatchSize) {
        if (isCancelled()) { abortController.abort(); throw new Error('Download cancelled by user'); }
        const slice = batchSegments.slice(i, i + subBatchSize);
        const urls = slice.map((s) => s.uri);
        let frameResults = null;
        try {
          const ei = options?.embedInfo || null;
          const frameUrlHint = (ei && ei.iframeSrc) || null;
          const videoIdHint = (ei && ei.videoId) || null;
          frameResults = await fetchSegmentBatchFromAnyVimeoFrame(urls, {
            timeoutMs: 60000,
            frameUrl: frameUrlHint,
            videoId: videoIdHint,
            targetTabId: options?.targetTabId || options?.tabId || ei?.tabId || null,
          });
        } catch (_) { frameResults = null; }

        for (let j = 0; j < slice.length; j++) {
          const segment = slice[j];
          const segmentNumber = startIndex + i + j;
          const r = Array.isArray(frameResults) ? frameResults[j] : null;
          if (r && r.ok && r.data) {
            segmentPromises.push(Promise.resolve({
              key: `${segmentsKey}_${segmentNumber}`,
              data: r.data,
              type: segment?.type || 'video',
              mimeType: segment?.mimeType || 'video/mp4',
              index: segmentNumber,
              isInit: !!segment?.isInitializationSegment,
            }));
          } else {
            segmentPromises.push((async () => {
              // Fallback to SW fetch with retry/backoff
              const maxRetries = 4;
              const baseDelay = 800;
              for (let attempt = 1; attempt <= maxRetries; attempt++) {
                if (isCancelled()) { abortController.abort(); throw new Error('Download cancelled by user'); }
                try {
                  const resp = await fetch(segment.uri, { signal: abortController.signal });
                  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                  const buf = await resp.arrayBuffer();
                  return {
                    key: `${segmentsKey}_${segmentNumber}`,
                    data: buf,
                    type: segment?.type || 'video',
                    mimeType: segment?.mimeType || 'video/mp4',
                    index: segmentNumber,
                    isInit: !!segment?.isInitializationSegment,
                  };
                } catch (e) {
                  if (attempt === maxRetries) throw e;
                  const jitter = Math.random() * 0.3;
                  const wait = Math.min(6000, baseDelay * Math.pow(2, attempt - 1) * (1 + jitter));
                  await new Promise((r) => setTimeout(r, wait));
                }
              }
            })());
          }
        }
      }

      // Resolve this batch's downloads
      const batchData = await Promise.all(segmentPromises);

      // Check for cancellation after batch download completes
      if (isCancelled()) {
        console.log(" Aborting all segment downloads");
        abortController.abort();
        throw new Error("Download cancelled by user");
      }

      // Store all segments in this batch concurrently for speed
      await Promise.all(batchData.map((item) => set(item.key, {
        data: item.data,
        segmentType: item.type,
        segmentIndex: item.index,
        mimeType: item.mimeType,
        isInitSegment: item.isInit,
      })));

      // Final cancellation check after storing data
      if (isCancelled()) {
        console.log(" Aborting all segment downloads");
        abortController.abort();
        throw new Error("Download cancelled by user");
      }

      // Update progress atomically
      completedSegments += batchSegments.length;
      const progressPercent = (completedSegments / segments.length) * 85; // 85% for download, 15% for merging
      const currentBatch = Math.ceil(completedSegments / BATCH_SIZE);
      const totalBatches = batches.length;

      // Update progress after each batch completion
      progressLock.current = progressPercent;
      sendProgressUpdate(
        progressPercent,
        `Downloaded ${completedSegments} / ${segments.length} segments`,
        "",
        {
          downloadId: hlsDownloadId,
          filename: fileName,
          downloaded: completedSegments,
          total: segments.length,
          unit: 'segments',
        }
      );

      await sendDownloadManagerMessage({
        action: 'showDownloadProgress',
        downloadId: String(hlsDownloadId),
        filename: fileName,
        downloaded: completedSegments,
        total: segments.length,
        progress: Math.max(0, Math.min(100, progressPercent)),
        status: `Downloaded ${completedSegments} / ${segments.length} segments`,
        awaitingUserInteraction: false,
        unit: 'segments',
      });

      console.log(
        ` Batch ${currentBatch}/${totalBatches} completed: ${batchSegments.length} segments (${completedSegments}/${segments.length} total)`
      );
    };

    // Process batches with controlled concurrency using semaphore pattern
    let batchIndex = 0;

    const processNextBatch = async () => {
      while (batchIndex < batches.length && !isCancelled()) {
        const currentBatchIndex = batchIndex++;
        if (currentBatchIndex >= batches.length) break;

        // Check for cancellation before processing each batch
        if (isCancelled()) {
          console.log(" Download cancelled by user");
          console.log(" Aborting all segment downloads");
          abortController.abort();
          throw new Error("Download cancelled by user");
        }

        console.log(
          ` Processing batch ${currentBatchIndex + 1}/${batches.length}...`
        );
        await processBatch(batches[currentBatchIndex]);

        // Add delay between batch completions to help with rate limiting
        if (currentBatchIndex < batches.length - 1 && !isCancelled()) {
          console.log(` Waiting ${BATCH_DELAY_MS}ms before next batch...`);
          await new Promise((resolve) => setTimeout(resolve, BATCH_DELAY_MS));
        }
      }
    };

    // Start concurrent batch processing
    const concurrentProcessors = Array.from(
      { length: MAX_CONCURRENT_BATCHES },
      () => processNextBatch()
    );
    await Promise.all(concurrentProcessors);
    console.log(
      ` All ${segments.length} segments downloaded and stored in IndexedDB`
    );

    // Check for cancellation before starting merge phase
    if (isCancelled()) {
      console.log(" Download cancelled before merging phase");
      throw new Error("Download cancelled by user");
    }

    sendProgressUpdate(88, "Queued for merging...", "", {
      downloadId: hlsDownloadId,
      filename: fileName,
      downloaded: segments.length,
      total: segments.length,
      unit: 'segments',
    });

    await sendDownloadManagerMessage({
      action: 'showDownloadProgress',
      downloadId: String(hlsDownloadId),
      filename: fileName,
      downloaded: segments.length,
      total: segments.length,
      progress: 88,
      status: 'Preparing merged video...',
      awaitingUserInteraction: false,
      unit: 'segments',
    });

    // Queue the merge task so offscreen processing runs sequentially
    __lastActiveMergeId = hlsDownloadId;
    const response = await queueOffscreenProcessing(() => new Promise((resolve, reject) => {
      const timeout = watchOffscreenMerge(requestId, (error) => {
        chrome.runtime.onMessage.removeListener(responseListener);
        clearInterval(cancelCheck);
        failWatchedMerge(error, reject);
      }, { maxMs: mergeMaxMsFor(totalDuration) });

      // Periodically check for cancellation during merge
      const cancelCheck = setInterval(() => {
        if (isCancelled()) {
          timeout.stop();
          clearInterval(cancelCheck);
          chrome.runtime.onMessage.removeListener(responseListener);
          reject(new Error("Download cancelled by user"));
        }
      }, 500); // Check every 500ms

      // Set up listener for response
      const responseListener = (message) => {
        if (
          message.type === "MERGE_SEGMENTS_RESPONSE" &&
          message.requestId === requestId
        ) {
          timeout.stop();
          clearInterval(cancelCheck);
          chrome.runtime.onMessage.removeListener(responseListener);
          if (message.success) {
            resolve(message);
          } else {
            reject(
              new Error(message.error?.message || "Offscreen processing failed")
            );
          }
        }
      };

      chrome.runtime.onMessage.addListener(responseListener);

      // Send message without callback to avoid the error
      try {
        offscreenInfo = registerOffscreenRequest({
          requestId,
          aliases: [hlsDownloadId, forcedDownloadId].filter((id) => id != null),
          metadata: {
            segmentsKey,
            totalSegments: segments.length,
            type: 'combined',
          },
        });

        const messageType = "MERGE_SEGMENTS_FASTSTREAM";
        const mergeMsg = {
          type: messageType,
          requestId,
          segmentsKey,
          fileName,
          totalSegments: segments.length,
          totalDuration: totalDuration,
        };
        if (options && options.streamFormat) mergeMsg.streamFormat = options.streamFormat;
        if (options && options.sourceUrl) mergeMsg.sourceUrl = options.sourceUrl;
        if (options && options.manifestContent) mergeMsg.manifestContent = options.manifestContent;
        chrome.runtime
          .sendMessage(mergeMsg)
          .catch(() => {
            // Silently ignore if message channel is closed
          });
      } catch (error) {
        // Silently ignore if runtime context is invalid
      }
    }));

    if (response && response.success) {
      console.log(" Offscreen processing completed");
      const { downloadInitiated } = response;

      if (!downloadInitiated) {
        console.error(" Download was not initiated by offscreen document");
        throw new Error("Download failed to initiate");
      }

      console.log(" Download initiated by offscreen document");

      console.log(` HLS download ${hlsDownloadId} completed successfully.`);

      // Mark completion in the in-page Download Manager and allow auto-removal.
      const finalFilename = __downloadIdToName.get(String(hlsDownloadId)) || fileName || 'Video';
      try {
        await sendDownloadManagerMessage({
          action: 'showDownloadProgress',
          downloadId: String(hlsDownloadId),
          filename: finalFilename,
          downloaded: totalDuration || 0,
          total: totalDuration || 0,
          progress: 100,
          status: 'Completed',
          awaitingUserInteraction: false,
        });
      } catch {}
      try {
        await sendProgressToContentScript(
          String(hlsDownloadId),
          finalFilename,
          totalDuration || 0,
          totalDuration || 0,
          100,
          'Completed',
          { awaitingUserInteraction: false }
        );
      } catch {}
      try {
        const cleanupId = String(hlsDownloadId);
        setTimeout(() => {
          propagateDownloadManagerRemoval(cleanupId).catch(() => {});
        }, Math.max(0, Number(COMPLETE_LINGER_MS) || 0));
      } catch {}
      sendDownloadComplete(`HLS video download completed: ${fileName}`);
    } else {
      throw new Error("Offscreen processing failed");
    }

    console.log(` Merged HLS download completed: ${fileName}`);
  } catch (error) {
    console.error(" HLS segment download failed:", error);
    if (
      error.message === "Download cancelled by user" ||
      error.name === "AbortError"
    ) {
      console.log(` HLS download ${hlsDownloadId} cancelled.`);
      try { sendDownloadCancelled('Download cancelled by user'); } catch (_) {}
    } else {
      sendDownloadError(`HLS download failed: ${error.message}`);
    }
    throw error;
  } finally {
    // Clean up HLS download tracking (in case it wasn't cleaned up in success path)
    console.log(` HLS download ${hlsDownloadId} cleanup complete.`);
    if (forcedDownloadId) {
      chromeDownloadIdMap.delete(hlsDownloadId);
    }
    if (offscreenInfo) {
      unregisterOffscreenRequest(offscreenInfo);
    }
    if (context && abortController) {
      unregisterAbortController(context, abortController);
    }
  }
}

// Simplified Vimeo client configuration - web client only
const VIMEO_CLIENT_CONFIG = {
  CACHE_KEY: null,
  CACHE_ONLY: false,
  VIEWER_JWT: true,
  REQUIRES_AUTH: true,
  USER_AGENT: null,
  VIDEOS_FIELDS: [
    "config_url",
    "download",
    "duration",
    "embed_player_config_url",
    "files",
    "name",
    "pictures",
    "created_time",
    "description",
    "license",
    "metadata.connections.comments.total",
    "metadata.connections.likes.total",
    "release_time",
    "stats.plays",
  ],
};

const VIMEO_CLIENT_HEADERS = {
  Accept: "application/vnd.vimeo.*+json; version=3.4.10",
  "Accept-Language": "en",
};

// Helper function to get the best thumbnail (prefer 1280x720 or largest available)
function getBestThumbnail(pictures) {
  if (!pictures?.sizes || pictures.sizes.length === 0) {
    return null;
  }

  // First try to find exactly 1280x720
  let targetThumbnail = pictures.sizes.find(
    (size) => size.width === 1280 && size.height === 720
  );

  if (!targetThumbnail) {
    // If exact match not found, find the largest thumbnail
    targetThumbnail = pictures.sizes.reduce((largest, current) => {
      const largestArea = (largest.width || 0) * (largest.height || 0);
      const currentArea = (current.width || 0) * (current.height || 0);
      return currentArea > largestArea ? current : largest;
    });
  }

  console.log(
    ` Selected thumbnail: ${targetThumbnail?.width}x${targetThumbnail?.height} - ${targetThumbnail?.link}`
  );
  return targetThumbnail?.link;
}

// Check if user is authenticated with Vimeo
async function isVimeoAuthenticated() {
  try {
    const cookie = await chrome.cookies.get({
      url: "https://vimeo.com",
      name: "vimeo",
    });
    return !!cookie;
  } catch (error) {
    console.warn("Could not check Vimeo authentication:", error);
    return false;
  }
}

// Select the best client based on available cached tokens and authentication
async function selectBestClient() {
  console.log(" Using web client (only supported client)");
  return "web";
}

// Get JWT token for web client only
async function getOAuthToken() {
  console.log(` Fetching JWT for web client...`);

  try {
    const viewerResponse = await fetch("https://vimeo.com/_next/viewer", {
      headers: { Accept: "application/json" },
    });

    if (viewerResponse.ok) {
      const viewerInfo = await viewerResponse.json();
      if (viewerInfo.jwt) {
        console.log(` Got JWT token for web client`);
        return `jwt ${viewerInfo.jwt}`;
      }
    } else {
      // Check for rate limiting in JWT request
      const errorText = await viewerResponse.text();
      const isRateLimited =
        viewerResponse.status === 429 ||
        errorText.includes("rate limit") ||
        errorText.includes("quota exceeded") ||
        errorText.includes("Too Many Requests") ||
        errorText.includes("try again");

      if (isRateLimited) {
        console.warn(" Rate limit detected during JWT token request");
        throw new Error("JWT request rate limited");
      }
    }
  } catch (error) {
    console.warn(" Failed to get JWT:", error);
    // If it's a rate limiting error, throw it so the outer fallback can catch it
    if (error.message.includes("rate limit")) {
      throw error;
    }
  }

  return null; // Web client fallback without authentication
}

// Helper function to parse ISO 8601 duration (PT1H23M45S format)
function parseDuration(duration) {
  if (!duration) return null;

  // Handle simple numeric duration (seconds)
  if (typeof duration === "number") return duration;

  // Handle ISO 8601 duration format (PT1H23M45S)
  if (typeof duration === "string" && duration.startsWith("PT")) {
    const match = duration.match(
      /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?/
    );
    if (match) {
      const hours = parseInt(match[1]) || 0;
      const minutes = parseInt(match[2]) || 0;
      const seconds = parseFloat(match[3]) || 0;
      return Math.floor(hours * 3600 + minutes * 60 + seconds);
    }
  }

  return null;
}

// Meta tag content comes HTML-escaped (Vimeo writes "ain&#x27;t"). Decode it to plain text once
// here; the popup shows it with textContent, so the decoded text is never parsed as HTML.
const HTML_NAMED_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };

function decodeHtmlAttributeValue(value) {
  let decoded = String(value || "");
  for (let index = 0; index < 3 && decoded.includes("&amp;"); index++) {
    decoded = decoded.replace(/&amp;/g, "&");
  }
  return decoded
    .replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]+));/g, (match, dec, hex, name) => {
      if (name) return Object.prototype.hasOwnProperty.call(HTML_NAMED_ENTITIES, name) ? HTML_NAMED_ENTITIES[name] : match;
      const code = dec ? parseInt(dec, 10) : parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : match;
    })
    .trim();
}

function extractMetaContent(html, names = []) {
  const source = String(html || "");
  for (const name of names) {
    const escaped = String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const patterns = [
      // content="..." may hold a raw ' (and content='...' a raw "), so match the closing quote.
      new RegExp(`<meta\\b[^>]*(?:name|property)=["']${escaped}["'][^>]*\\bcontent=(?:"([^"]+)"|'([^']+)')[^>]*>`, "i"),
      new RegExp(`<meta\\b[^>]*\\bcontent=(?:"([^"]+)"|'([^']+)')[^>]*(?:name|property)=["']${escaped}["'][^>]*>`, "i"),
    ];
    for (const pattern of patterns) {
      const match = source.match(pattern);
      const content = match && (match[1] || match[2]);
      if (content) return decodeHtmlAttributeValue(content);
    }
  }
  return null;
}

function buildVimeoConfigUrlFromPlayerUrl(playerUrl) {
  try {
    const url = new URL(String(playerUrl || ""));
    if (!/(^|\.)player\.vimeo\.com$/i.test(url.hostname || "")) return null;
    const match = url.pathname.match(/\/video\/(\d+)/);
    if (!match || !match[1]) return null;
    url.pathname = `/video/${match[1]}/config`;
    return url.toString();
  } catch (_) {
    return null;
  }
}

function extractVimeoMetaPlayerInfo(html) {
  const playerUrl = extractMetaContent(html, [
    "twitter:player",
    "og:video:url",
    "og:video:secure_url",
  ]);
  if (!playerUrl || !/player\.vimeo\.com\/video\/\d+/i.test(playerUrl)) return null;

  let videoId = null;
  let unlistedHash = null;
  try {
    const url = new URL(playerUrl);
    const match = url.pathname.match(/\/video\/(\d+)/);
    if (match && match[1]) videoId = String(match[1]);
    unlistedHash = url.searchParams.get("h") || null;
  } catch (_) {}

  return {
    playerUrl,
    configUrl: buildVimeoConfigUrlFromPlayerUrl(playerUrl),
    videoId,
    unlistedHash,
    title: extractMetaContent(html, ["twitter:title", "og:title"]),
    thumbnail: extractMetaContent(html, ["twitter:image", "og:image"]),
    description: extractMetaContent(html, ["description", "og:description", "twitter:description"]),
  };
}

// DIRECT HTML PARSING - bypasses content script CSP issues completely!
async function extractVideoInfoFromPageHTML(url) {
  console.log(" Fetching page HTML directly to extract playerConfig:", url);

  try {
    // Include credentials and best-effort referrer to avoid 403 on third-party embeds
    let referrer = undefined;
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab && tab.url) referrer = tab.url;
    } catch {}
    const response = await fetch(url, {
      credentials: 'include',
      referrer: referrer || undefined,
      headers: {
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch page: ${response.status}`);
    }

    const html = await response.text();
    console.log(" Fetched page HTML, length:", html.length);

    // PRIORITY 1: Look for window.playerConfig with proper brace counting!
    const playerConfigStartRegex = /window\.playerConfig\s*=\s*({)/;
    const startMatch = html.match(playerConfigStartRegex);

    if (startMatch) {
      try {
        console.log(" FOUND window.playerConfig start in HTML!");
        const startIndex = startMatch.index + startMatch[0].length - 1; // Position of opening brace

        // Count braces to find the complete JSON object
        let braceCount = 0;
        let endIndex = startIndex;
        let inString = false;
        let escapeNext = false;

        for (let i = startIndex; i < html.length; i++) {
          const char = html[i];

          if (escapeNext) {
            escapeNext = false;
            continue;
          }

          if (char === "\\") {
            escapeNext = true;
            continue;
          }

          if (char === '"' && !escapeNext) {
            inString = !inString;
            continue;
          }

          if (!inString) {
            if (char === "{") {
              braceCount++;
            } else if (char === "}") {
              braceCount--;
              if (braceCount === 0) {
                endIndex = i;
                break;
              }
            }
          }
        }

        if (braceCount === 0) {
          const jsonString = html.substring(startIndex, endIndex + 1);
          console.log(" Extracted JSON string length:", jsonString.length);
          console.log(
            " JSON string preview:",
            jsonString.substring(0, 100) + "..."
          );

          const playerConfigData = JSON.parse(jsonString);
          console.log(" Successfully parsed playerConfig from HTML!");

          // Process the parsed data immediately while in scope
          if (playerConfigData.video && playerConfigData.video.id) {
            const videoInfo = {
              id: String(playerConfigData.video.id),
              title: playerConfigData.video.title || null,
              duration: playerConfigData.video.duration || null,
              thumbnail:
                playerConfigData.video.thumbnail_url ||
                playerConfigData.request?.thumb_preview?.url ||
                null,
              owner: playerConfigData.video.owner
                ? playerConfigData.video.owner.name
                : null,
              method: "html_player_config_extraction",
              url: url,
              isVimeoVideo: true,
            };

            // CRITICAL: Extract download URLs from HTML playerConfig - EXACTLY LIKE YOUR EXAMPLE!
            if (playerConfigData.request && playerConfigData.request.files) {
              const files = playerConfigData.request.files;
              console.log(" Found files in HTML playerConfig:", files);

              // Progressive URLs (MP4s) - THESE ARE THE DIRECT DOWNLOAD LINKS!
              if (files.progressive && Array.isArray(files.progressive)) {
                videoInfo.progressiveUrls = files.progressive.map((stream) => ({
                  url: stream.url,
                  quality: stream.quality,
                  width: stream.width,
                  height: stream.height,
                  mime: stream.mime,
                  fps: stream.fps,
                  profile: stream.profile,
                }));
                console.log(
                  " Found progressive URLs from HTML:",
                  videoInfo.progressiveUrls.length
                );
                console.log(" Progressive URLs:", videoInfo.progressiveUrls);
              }

              // HLS URLs
              if (files.hls && files.hls.cdns) {
                const hlsCdns = files.hls.cdns;
                const defaultCdn = files.hls.default_cdn;
                const hlsUrl =
                  hlsCdns[defaultCdn]?.url ||
                  hlsCdns[defaultCdn]?.avc_url ||
                  Object.values(hlsCdns)[0]?.url ||
                  Object.values(hlsCdns)[0]?.avc_url;
                if (hlsUrl) {
                  videoInfo.hlsUrl = hlsUrl;
                  videoInfo.hlsConfig = {
                    defaultCdn,
                    separateAV: files.hls.separate_av,
                    cdns: hlsCdns,
                  };
                  console.log(" Found HLS URL from HTML:", hlsUrl);
                }
              }

              // DASH URLs
              if (files.dash && files.dash.cdns) {
                const dashCdns = files.dash.cdns;
                const defaultCdn = files.dash.default_cdn;
                const dashUrl =
                  dashCdns[defaultCdn]?.url ||
                  dashCdns[defaultCdn]?.avc_url ||
                  Object.values(dashCdns)[0]?.url ||
                  Object.values(dashCdns)[0]?.avc_url;
                if (dashUrl) {
                  videoInfo.dashUrl = dashUrl;
                  console.log(" Found DASH URL from HTML:", dashUrl);
                }
              }
            }

            console.log(" Successfully extracted from HTML playerConfig:", {
              id: videoInfo.id,
              title: videoInfo.title,
              hasHls: !!videoInfo.hlsUrl,
              hasProgressive: !!videoInfo.progressiveUrls?.length,
              hasDash: !!videoInfo.dashUrl,
            });

            return videoInfo;
          }
        } else {
          console.error(
            " Failed to find complete JSON object - brace mismatch"
          );
          return null;
        }
      } catch (parseError) {
        console.error(" Failed to parse playerConfig from HTML:", parseError);
      }
    } else {
      console.log(" No window.playerConfig found in HTML");
    }

    // PRIORITY 2: Look for page config-derived config_url in HTML
    try {
      console.log(" Searching for player page config (data-config-url or vimeo.page_config)...");
      // data-config-url attribute path
      const dataCfgMatch = html.match(/\bdata-config-url=\"([^\"]+)\"/);
      let cfgUrlInline = null;
      if (dataCfgMatch && dataCfgMatch[1]) {
        cfgUrlInline = dataCfgMatch[1].replace(/&amp;/g, '&');
        if (cfgUrlInline.startsWith('//')) cfgUrlInline = 'https:' + cfgUrlInline;
      }
      // vimeo.(clip|vod_title)_page_config path
      let pageCfgUrl = null;
      try {
        const pcStart = html.match(/vimeo\.(?:clip|vod_title)_page_config\s*=\s*({)/);
        if (pcStart) {
          const startIndex = pcStart.index + pcStart[0].length - 1;
          let braceCount = 0; let endIndex = startIndex; let inString = false; let escapeNext = false;
          for (let i = startIndex; i < html.length; i++) {
            const ch = html[i];
            if (escapeNext) { escapeNext = false; continue; }
            if (ch === '\\') { escapeNext = true; continue; }
            if (ch === '"' && !escapeNext) { inString = !inString; continue; }
            if (!inString) {
              if (ch === '{') braceCount++;
              else if (ch === '}') { braceCount--; if (braceCount === 0) { endIndex = i; break; } }
            }
          }
          if (braceCount === 0) {
            const jsonStr = html.substring(startIndex, endIndex + 1);
            try {
              const pageConfig = JSON.parse(jsonStr);
              pageCfgUrl = pageConfig?.player?.config_url || null;
              if (typeof pageCfgUrl === 'string') pageCfgUrl = pageCfgUrl.replace(/&amp;/g, '&');
            } catch {}
          }
        }
      } catch {}

      const finalCfgUrl = pageCfgUrl || cfgUrlInline;
      if (finalCfgUrl) {
        console.log(" Found config_url in HTML:", finalCfgUrl);
        const cfgInfo = await extractVideoInfoFromConfig(finalCfgUrl);
        if (cfgInfo && cfgInfo.id) {
          return { ...cfgInfo, method: 'html_player_config_extraction' };
        }
      }
    } catch (e) {
      console.warn(" Page config scan failed:", e);
    }

    // PRIORITY 3: Newer Vimeo watch pages can be sparse and only expose a meta player URL.
    // Example: <meta name="twitter:player" content="https://player.vimeo.com/video/<id>?h=<hash>">
    try {
      console.log(" Searching for Vimeo meta player URL...");
      const metaPlayerInfo = extractVimeoMetaPlayerInfo(html);
      if (metaPlayerInfo && metaPlayerInfo.playerUrl) {
        console.log(" Found Vimeo meta player URL:", metaPlayerInfo.playerUrl);

        let cfgInfo = null;
        if (metaPlayerInfo.configUrl) {
          cfgInfo = await extractVideoInfoFromConfig(metaPlayerInfo.configUrl, {
            frameUrl: metaPlayerInfo.playerUrl,
            videoId: metaPlayerInfo.videoId,
          });
        }

        if (cfgInfo && (cfgInfo.id || metaPlayerInfo.videoId)) {
          const cfgTitle = (cfgInfo.title && String(cfgInfo.title).trim()) || null;
          const isGenericTitle = cfgTitle ? /^\s*untitled(\s*video)?\s*$/i.test(cfgTitle) : false;
          return {
            ...cfgInfo,
            id: String(cfgInfo.id || metaPlayerInfo.videoId),
            title: !isGenericTitle && cfgTitle ? cfgTitle : (metaPlayerInfo.title || cfgTitle || "Untitled Video"),
            thumbnail: cfgInfo.thumbnail || metaPlayerInfo.thumbnail || null,
            description: cfgInfo.description || metaPlayerInfo.description || null,
            method: "html_meta_player_extraction",
            url,
            embedUrl: metaPlayerInfo.playerUrl,
            config_url: metaPlayerInfo.configUrl || cfgInfo.config_url || null,
            isVimeoVideo: true,
          };
        }

        const scan = await scanForStreamsInAnyVimeoFrame({
          frameUrl: metaPlayerInfo.playerUrl,
          videoId: metaPlayerInfo.videoId,
        }).catch(() => null);
        if (scan && scan.url) {
          console.log(` Found stream from meta player performance scan: ${scan.type} ${scan.url}`);
          return {
            title: metaPlayerInfo.title || "Untitled Video",
            id: metaPlayerInfo.videoId,
            duration: null,
            thumbnail: metaPlayerInfo.thumbnail || null,
            description: metaPlayerInfo.description || null,
            owner: null,
            width: null,
            height: null,
            files: [],
            hlsUrl: scan.type === "m3u8" ? scan.url : null,
            playlistJsonUrl: (scan.type === "playlist.json" || scan.type === "playlist") ? scan.url : null,
            config_url: metaPlayerInfo.configUrl || null,
            embedUrl: metaPlayerInfo.playerUrl,
            method: "html_meta_player_extraction",
            url,
            isVimeoVideo: true,
          };
        }

        if (metaPlayerInfo.videoId) {
          try {
            console.log(" Trying targeted Vimeo web API fallback for sparse meta player page...");
            const apiInfo = await extractVideoInfoFromAPI(
              metaPlayerInfo.videoId,
              metaPlayerInfo.unlistedHash || null
            );
            if (apiInfo) {
              const apiTitle = (apiInfo.title && String(apiInfo.title).trim()) || null;
              const isGenericTitle = apiTitle ? /^\s*untitled(\s*video)?\s*$/i.test(apiTitle) : false;
              return {
                ...apiInfo,
                id: String(apiInfo.id || metaPlayerInfo.videoId),
                title: !isGenericTitle && apiTitle ? apiTitle : (metaPlayerInfo.title || apiTitle || "Untitled Video"),
                thumbnail: apiInfo.thumbnail || metaPlayerInfo.thumbnail || null,
                description: apiInfo.description || metaPlayerInfo.description || null,
                method: "html_meta_player_extraction",
                url,
                embedUrl: metaPlayerInfo.playerUrl,
                config_url: apiInfo.config_url || metaPlayerInfo.configUrl || null,
                isVimeoVideo: true,
              };
            }
          } catch (apiError) {
            console.warn(" Targeted Vimeo web API fallback failed:", apiError?.message || apiError);
          }
        }

        if (metaPlayerInfo.videoId && metaPlayerInfo.thumbnail) {
          console.log(" Returning sparse Vimeo meta player info; download path will use performance scan.");
          return {
            title: metaPlayerInfo.title || "Untitled Video",
            id: metaPlayerInfo.videoId,
            duration: null,
            thumbnail: metaPlayerInfo.thumbnail,
            description: metaPlayerInfo.description || null,
            owner: null,
            width: null,
            height: null,
            files: [],
            config_url: metaPlayerInfo.configUrl || null,
            embedUrl: metaPlayerInfo.playerUrl,
            method: "html_meta_player_extraction",
            url,
            isVimeoVideo: true,
          };
        }
      }
    } catch (e) {
      console.warn(" Vimeo meta player fallback failed:", e);
    }

    // PRIORITY 3: Look for JSON-LD microdata (for regular vimeo.com pages)
    console.log(" Searching for JSON-LD microdata...");
    const jsonLdScript = html.match(
      /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/
    );

    if (jsonLdScript) {
      try {
        console.log(" FOUND JSON-LD microdata!");
        const jsonData = JSON.parse(jsonLdScript[1]);
        console.log(" Parsed JSON-LD data:", jsonData);

        // Find the VideoObject in the array
        const videoObject = Array.isArray(jsonData)
          ? jsonData.find((item) => item["@type"] === "VideoObject")
          : jsonData["@type"] === "VideoObject"
          ? jsonData
          : null;

        if (videoObject) {
          console.log(" Found VideoObject in JSON-LD:", videoObject);

          // Extract video ID from URL
          const videoIdMatch = videoObject.url?.match(/(\d+)/);
          const videoId = videoIdMatch ? videoIdMatch[1] : null;

          if (videoId && videoObject.embedUrl) {
            console.log(" Found embedUrl:", videoObject.embedUrl);

            // First try to read inline playerConfig from the actual player frame already on the page
            try {
            const inlinePC = await fetchPlayerConfigFromAnyVimeoFrame({ videoId });
              if (inlinePC && inlinePC.request && inlinePC.video) {
                console.log(" Retrieved inline playerConfig from live frame during HTML extraction");
                const v = inlinePC.video || {};
                const duration = videoObject.duration ? parseDuration(videoObject.duration) : null;
                const info = {
                  id: String(videoId),
                  title: videoObject.name || v.title || null,
                  duration: duration || v.duration || null,
                  thumbnail: videoObject.thumbnailUrl || v.thumbs?.base || null,
                  owner: videoObject.author?.name || v.owner?.name || null,
                  width: videoObject.width || v.width || null,
                  height: videoObject.height || v.height || null,
                  description: videoObject.description || v.description || null,
                  method: 'html_jsonld_with_embed_extraction',
                  isVimeoVideo: true,
                  embedUrl: videoObject.embedUrl,
                };
                if (inlinePC.request && inlinePC.request.files) {
                  const files = inlinePC.request.files;
                  if (files.progressive && Array.isArray(files.progressive)) {
                    info.progressiveUrls = files.progressive.map(s => ({
                      url: s.url, quality: s.quality, width: s.width, height: s.height, mime: s.mime, fps: s.fps, profile: s.profile
                    }));
                  }
                  if (files.hls && files.hls.cdns) {
                    const cdns = files.hls.cdns; const def = files.hls.default_cdn;
                    info.hlsUrl = cdns[def]?.url || cdns[def]?.avc_url || Object.values(cdns)[0]?.url || Object.values(cdns)[0]?.avc_url;
                    info.hlsConfig = { defaultCdn: def, separateAV: files.hls.separate_av, cdns };
                  }
                }
                return info;
              }
            } catch {}

            // Fetch the embed page to get download URLs (works when player injects inline config in HTML)
            console.log(" Fetching embed page for download URLs...");
            const embedResponse = await fetch(videoObject.embedUrl, {
              headers: {
                "User-Agent":
                  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36",
              },
            });

            if (embedResponse.ok) {
              const embedHtml = await embedResponse.text();
              console.log(
                " Fetched embed page HTML, length:",
                embedHtml.length
              );

              // Extract playerConfig from embed page using same logic
              const embedPlayerConfigRegex = /window\.playerConfig\s*=\s*({)/;
              const embedStartMatch = embedHtml.match(embedPlayerConfigRegex);

              if (embedStartMatch) {
                console.log(" Found playerConfig in embed page!");

                // Use same brace counting logic for embed page
                const startIndex =
                  embedStartMatch.index + embedStartMatch[0].length - 1;
                let braceCount = 0;
                let endIndex = startIndex;
                let inString = false;
                let escapeNext = false;

                for (let i = startIndex; i < embedHtml.length; i++) {
                  const char = embedHtml[i];

                  if (escapeNext) {
                    escapeNext = false;
                    continue;
                  }

                  if (char === "\\") {
                    escapeNext = true;
                    continue;
                  }

                  if (char === '"' && !escapeNext) {
                    inString = !inString;
                    continue;
                  }

                  if (!inString) {
                    if (char === "{") {
                      braceCount++;
                    } else if (char === "}") {
                      braceCount--;
                      if (braceCount === 0) {
                        endIndex = i;
                        break;
                      }
                    }
                  }
                }

                if (braceCount === 0) {
                  const embedJsonString = embedHtml.substring(
                    startIndex,
                    endIndex + 1
                  );
                  const embedPlayerConfig = JSON.parse(embedJsonString);
                  console.log(" Successfully parsed embed playerConfig");

                  // Parse duration from ISO 8601 format
                  const duration = videoObject.duration
                    ? parseDuration(videoObject.duration)
                    : null;

                  // Combine main page metadata with embed page download URLs
                  const videoInfo = {
                    id: videoId,
                    title: videoObject.name || null,
                    duration: duration,
                    thumbnail: videoObject.thumbnailUrl || null,
                    owner: videoObject.author?.name || null,
                    width: videoObject.width || null,
                    height: videoObject.height || null,
                    description: videoObject.description || null,
                    method: "html_jsonld_with_embed_extraction",
                    url: url,
                    isVimeoVideo: true,
                  };

                  // Extract download URLs from embed playerConfig
                  if (
                    embedPlayerConfig.request &&
                    embedPlayerConfig.request.files
                  ) {
                    const files = embedPlayerConfig.request.files;
                    console.log(" Found files in embed playerConfig:", files);

                    // Progressive URLs (MP4s)
                    if (files.progressive && Array.isArray(files.progressive)) {
                      videoInfo.progressiveUrls = files.progressive.map(
                        (stream) => ({
                          url: stream.url,
                          quality: stream.quality,
                          width: stream.width,
                          height: stream.height,
                          mime: stream.mime,
                          fps: stream.fps,
                          profile: stream.profile,
                        })
                      );
                      console.log(
                        " Found progressive URLs from embed:",
                        videoInfo.progressiveUrls.length
                      );
                    }

                    // HLS URLs
                    if (files.hls && files.hls.cdns) {
                      const hlsCdns = files.hls.cdns;
                      const defaultCdn = files.hls.default_cdn;
                      const hlsUrl =
                        hlsCdns[defaultCdn]?.url ||
                        hlsCdns[defaultCdn]?.avc_url ||
                        Object.values(hlsCdns)[0]?.url ||
                        Object.values(hlsCdns)[0]?.avc_url;
                      if (hlsUrl) {
                        videoInfo.hlsUrl = hlsUrl;
                        videoInfo.hlsConfig = {
                          defaultCdn,
                          separateAV: files.hls.separate_av,
                          cdns: hlsCdns,
                        };
                        console.log(" Found HLS URL from embed:", hlsUrl);
                      }
                    }

                    // DASH URLs
                    if (files.dash && files.dash.cdns) {
                      const dashCdns = files.dash.cdns;
                      const defaultCdn = files.dash.default_cdn;
                      const dashUrl =
                        dashCdns[defaultCdn]?.url ||
                        dashCdns[defaultCdn]?.avc_url ||
                        Object.values(dashCdns)[0]?.url ||
                        Object.values(dashCdns)[0]?.avc_url;
                      if (dashUrl) {
                        videoInfo.dashUrl = dashUrl;
                        console.log(" Found DASH URL from embed:", dashUrl);
                      }
                    }
                  }

                  console.log(
                    " Successfully combined JSON-LD + embed data:",
                    {
                      id: videoInfo.id,
                      title: videoInfo.title,
                      hasHls: !!videoInfo.hlsUrl,
                      hasProgressive: !!videoInfo.progressiveUrls?.length,
                      hasDash: !!videoInfo.dashUrl,
                    }
                  );

                  return videoInfo;
                }
              }

              // If we couldn't parse inline playerConfig above, try a config fallback now
              try {
                const u = new URL(videoObject.embedUrl);
                const unlistedHash = u.searchParams.get('h');
                const cfgUrl = `https://player.vimeo.com/video/${videoId}/config${unlistedHash ? `?h=${unlistedHash}` : ''}`;
                // First try direct fetch
                let cfg = null;
                try {
                  const cfgRes = await fetch(cfgUrl, {
                    headers: {
                      'Accept': 'application/json',
                      'X-Requested-With': 'XMLHttpRequest'
                    },
                    credentials: 'omit'
                  });
                  if (cfgRes.ok) cfg = await cfgRes.json();
                } catch {}
                // If forbidden, proxy through a player.vimeo.com frame (correct Referer)
                if (!cfg) {
                  cfg = await fetchJSONFromAnyVimeoFrame(cfgUrl, { frameUrl: videoObject.embedUrl, videoId });
                }
        if (cfg) {
          const v = cfg.video || {};
          const duration = videoObject.duration ? parseDuration(videoObject.duration) : null;
          const info = {
            id: String(videoId),
            title: videoObject.name || v.title || null,
            duration: duration || v.duration || null,
            thumbnail: videoObject.thumbnailUrl || v.thumbs?.base || null,
            owner: videoObject.author?.name || v.owner?.name || null,
            width: videoObject.width || v.width || null,
            height: videoObject.height || v.height || null,
            description: videoObject.description || v.description || null,
            method: 'html_jsonld_with_config_fallback',
            isVimeoVideo: true,
            // keep the unlisted hash for API fallback if needed
            unlistedHash: (u && u.searchParams.get('h')) || null,
          };
                  if (cfg.request && cfg.request.files) {
                    const files = cfg.request.files;
                    if (files.progressive && Array.isArray(files.progressive)) {
                      info.progressiveUrls = files.progressive.map(s => ({
                        url: s.url, quality: s.quality, width: s.width, height: s.height, mime: s.mime, fps: s.fps, profile: s.profile
                      }));
                    }
                    if (files.hls && files.hls.cdns) {
                      const cdns = files.hls.cdns; const def = files.hls.default_cdn;
                      info.hlsUrl = cdns[def]?.url || cdns[def]?.avc_url || Object.values(cdns)[0]?.url || Object.values(cdns)[0]?.avc_url;
                      info.hlsConfig = { defaultCdn: def, separateAV: files.hls.separate_av, cdns };
                    }
                  }
                  return info;
                }
              } catch (e) {
                console.warn(' Embed config fallback failed:', e);
              }
            }

            // As a final fallback, return metadata from JSON-LD so UI shows correct title/description
            try {
              const duration = videoObject.duration ? parseDuration(videoObject.duration) : null;
            return {
              id: String(videoId),
              title: videoObject.name || "Untitled Video",
              duration: duration,
              thumbnail: videoObject.thumbnailUrl || (videoObject.thumbnail && videoObject.thumbnail.url) || null,
              owner: videoObject.author?.name || null,
              width: videoObject.width || null,
              height: videoObject.height || null,
              description: videoObject.description || null,
              method: 'html_jsonld_only',
              isVimeoVideo: true,
              embedUrl: videoObject.embedUrl,
              url: url,
              // capture unlisted hash for later API calls
              unlistedHash: (function(){ try { const uu=new URL(videoObject.embedUrl); return uu.searchParams.get('h'); } catch { return null; } })(),
            };
            } catch {}
          }
        }
      } catch (parseError) {
        console.error(" Failed to parse JSON-LD microdata:", parseError);
      }
    } else {
      console.log(" No JSON-LD microdata found");
    }

    return null;
  } catch (error) {
    console.error(" Failed to extract from HTML:", error);
    return null;
  }
}

// Extract video information from Vimeo page using available strategies
async function extractVideoInfoFromPage(url, hints = {}) {
  console.log(" Extracting video info from page:", url);

  // Strategy 1: Direct HTML parsing (dominant success path in field traces)
  // Skip direct HTML fetch for player.vimeo.com to avoid consistent 403s and reduce latency
  let htmlResult = null;
  try {
    const host = (() => { try { return new URL(url).hostname || ''; } catch { return ''; } })();
    const isPlayerHost = /(^|\.)player\.vimeo\.com$/i.test(host);
    if (!isPlayerHost) {
      console.log(" Trying direct HTML parsing (preferred)...");
      htmlResult = await extractVideoInfoFromPageHTML(url);
      if (htmlResult && htmlResult.id) {
        console.log(" Successfully extracted from HTML parsing");
        return htmlResult;
      }
    } else {
      console.log(" Skipping direct HTML fetch on player.vimeo.com (avoids 403)");
    }
  } catch (error) {
    console.error(" HTML parsing failed:", error);
  }

  console.log(" HTML parsing did not produce video info, trying inline playerConfig fallback...");

  // Strategy 2: Inline playerConfig fallback (rarely used)
  try {
    let derivedVideoId = null;
    try {
      const u = new URL(url);
      const m = u.pathname.match(/\/video\/(\d+)/);
      if (m && m[1]) derivedVideoId = String(m[1]);
    } catch {}

    // Prefer remembered selection for current tab if present
    let frameUrlHint = hints?.frameUrl || null;
    let videoIdHint = hints?.videoId || derivedVideoId || null;
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab && tab.id != null && globalThis.__lastSelectedVimeoEmbedByTab && globalThis.__lastSelectedVimeoEmbedByTab.has(tab.id)) {
        const remembered = globalThis.__lastSelectedVimeoEmbedByTab.get(tab.id);
        if (remembered?.iframeSrc) frameUrlHint = frameUrlHint || remembered.iframeSrc;
        if (remembered?.videoId) videoIdHint = videoIdHint || String(remembered.videoId);
      }
    } catch {}

    const inlinePC = await fetchPlayerConfigFromAnyVimeoFrame({ videoId: videoIdHint, frameUrl: frameUrlHint || url });
    if (inlinePC && inlinePC.video && inlinePC.video.id) {
      console.log(" Retrieved inline playerConfig from player frame");
      const v = inlinePC.video || {};
      const info = {
        id: String(v.id),
        title: v.title || null,
        duration: v.duration || null,
        thumbnail: v.thumbnail_url || inlinePC.request?.thumb_preview?.url || null,
        owner: v.owner ? v.owner.name : null,
        method: 'player_config_extraction',
        url,
        isVimeoVideo: true,
      };
      if (inlinePC.request && inlinePC.request.files) {
        const files = inlinePC.request.files;
        if (files.progressive && Array.isArray(files.progressive)) {
          info.progressiveUrls = files.progressive.map((s) => ({ url: s.url, quality: s.quality, width: s.width, height: s.height, mime: s.mime, fps: s.fps, profile: s.profile }));
        }
        if (files.hls && files.hls.cdns) {
          const cdns = files.hls.cdns; const def = files.hls.default_cdn;
          const hlsUrl = cdns[def]?.url || cdns[def]?.avc_url || Object.values(cdns)[0]?.url || Object.values(cdns)[0]?.avc_url;
          if (hlsUrl) {
            info.hlsUrl = hlsUrl;
            info.hlsConfig = { defaultCdn: def, separateAV: files.hls.separate_av, cdns };
          }
        }
        if (files.dash && files.dash.cdns) {
          const cdns = files.dash.cdns; const def = files.dash.default_cdn;
          const dashUrl = cdns[def]?.url || cdns[def]?.avc_url || Object.values(cdns)[0]?.url || Object.values(cdns)[0]?.avc_url;
          if (dashUrl) info.dashUrl = dashUrl;
        }
      }
      if (info.id) return info;
    }
  } catch (e) { console.warn(' Inline playerConfig extraction failed:', e); }

  console.log(" Inline playerConfig extraction fallback did not return video info");
  return null;
}

async function extractVideoInfoFromOnDemandPage(url) {
  try {
    console.log(" Fetching on-demand page:", url);
    const response = await fetch(url, { credentials: 'include' });
    if (!response.ok) {
      throw new Error(`On-demand page request failed: ${response.status}`);
    }
    const webpage = await response.text();

    // Find the config URL in the webpage
    const configUrlMatch = webpage.match(/data-config-url="([^"]+)"/);
    if (configUrlMatch && configUrlMatch[1]) {
      const configUrl = configUrlMatch[1].replace(/&/g, "&");
      console.log(" Found config URL in on-demand page:", configUrl);
      const configInfo = await extractVideoInfoFromConfig(configUrl);
      if (configInfo) {
        return { ...configInfo, method: "ondemand" };
      }
    }

    // Fallback to finding a vimeo.config object
    const vimeoConfigMatch = webpage.match(/vimeo\.config\s*=\s*({.+?});/);
    if (vimeoConfigMatch && vimeoConfigMatch[1]) {
      const config = JSON.parse(vimeoConfigMatch[1]);
      if (config && config.video) {
        const videoId = config.video.id;
        // Now we have the video ID; avoid API if disabled
        if (!DISABLE_VIMEO_API) {
          return await extractVideoInfoFromAPI(videoId);
        }
        console.log(' Skipping Vimeo API lookup (onDemand vimeo.config) due to DISABLE_VIMEO_API');
        return null;
      }
    }

    // Fallback to finding player URL
    const playerUrlMatch = webpage.match(
      /"(https:\/\/player\.vimeo\.com\/video\/\d+[^"]*)"/
    );
    if (playerUrlMatch && playerUrlMatch[1]) {
      return extractVideoInfo(playerUrlMatch[1]);
    }

    throw new Error("Could not find video information on on-demand page");
  } catch (error) {
    console.error(
      " Failed to extract video info from on-demand page:",
      error
    );
    return null;
  }
}

// Extract video information from review page
async function extractVideoInfoFromReviewPage(url) {
  const match = url.match(/vimeo\.com\/([^/]+)\/review\/(\d+)\/([\da-f]+)/);
  if (!match) {
    return null;
  }

  const [, user, videoId, hash] = match;
  const dataUrl = `https://vimeo.com/${user}/review/data/${videoId}/${hash}`;

  try {
    console.log(" Fetching review data from:", dataUrl);
    const dataResponse = await fetch(dataUrl, { credentials: 'include' });
    if (!dataResponse.ok) {
      throw new Error(`Review data request failed: ${dataResponse.status}`);
    }
    const data = await dataResponse.json();

    if (data.clipData && data.clipData.configUrl) {
      console.log(
        " Found config URL in review data:",
        data.clipData.configUrl
      );
      const configInfo = await extractVideoInfoFromConfig(
        data.clipData.configUrl
      );
      if (configInfo) {
        return { ...configInfo, method: "review" };
      }
      return null;
    } else {
      throw new Error("Could not find config URL in review data");
    }
  } catch (error) {
    console.error(" Failed to extract video info from review page:", error);
    return null;
  }
}

// Parse a vimeo.com event URL: /event/<id>, /event/<id>/<hash>, /event/<id>/embed[/<hash>],
// /event/<id>/videos/<clip>. Unlisted events carry a 10-hex hash that the events API and the embed
// page both need (live_events/<id>:<hash>, /event/<id>/embed/<hash>); without it Vimeo answers an
// unlisted event with an error (error_code 5000) and the embed page has no clips.
function parseVimeoEventUrl(url) {
  const m = String(url || '').match(
    /vimeo\.com\/event\/(\d+)(?:\/(?:embed\/)?([\da-f]{10})(?=[/?#]|$)|\/videos\/(\d+))?/i
  );
  if (!m) return null;
  return { eventId: m[1], unlistedHash: m[2] ? m[2].toLowerCase() : null, videoId: m[3] || null };
}

// Extract video information from event page (was live events)
async function extractVideoInfoFromEventPage(url) {
  const parsed = parseVimeoEventUrl(url);
  if (!parsed) {
    return null;
  }

  const { eventId, unlistedHash, videoId } = parsed;

  try {
    console.log(" Extracting video info from event page:", url);

    // Get viewer info for JWT token
    const viewerResponse = await fetch("https://vimeo.com/_next/viewer");
    if (!viewerResponse.ok) {
      throw new Error(`Failed to get viewer info: ${viewerResponse.status}`);
    }
    const viewerInfo = await viewerResponse.json();

    // Call the events API
    const eventsApiUrl = `https://api.vimeo.com/live_events/${eventId}${unlistedHash ? `:${unlistedHash}` : ''}`;
    const query = new URLSearchParams({
      fields:
        "title,uri,clip_to_play.name,clip_to_play.uri,clip_to_play.config_url,clip_to_play.live.status,streamable_clip.name,streamable_clip.uri,streamable_clip.config_url,streamable_clip.live.status",
      clip_to_play_id: videoId || "0",
    });

    const eventResponse = await fetch(`${eventsApiUrl}?${query}`, {
      headers: {
        Authorization: `jwt ${viewerInfo.jwt}`,
        Accept: "application/json",
      },
    });

    if (!eventResponse.ok) {
      throw new Error(`Events API request failed: ${eventResponse.status}`);
    }

    const eventData = await eventResponse.json();
    console.log(" Event API response:", eventData);

    // Look for clip_to_play or streamable_clip (a clip_to_play without config_url, e.g. a placeholder
    // for an unavailable stream, must not hide a playable streamable_clip)
    const clipData = [eventData.clip_to_play, eventData.streamable_clip].find((c) => c && c.config_url) ||
      eventData.clip_to_play || eventData.streamable_clip;
    if (!clipData || !clipData.config_url) {
      throw new Error("Could not find config URL in event data");
    }

    // Extract config info
    const configInfo = await extractVideoInfoFromConfig(clipData.config_url);
    if (configInfo) {
      // Also try to extract thumbnail from the event page DOM
      let pageThumbnail = null;
      try {
        // First try to get thumbnail from content script
        const pageInfo = await extractVideoInfoFromPage(url);
        if (pageInfo && pageInfo.thumbnail) {
          pageThumbnail = pageInfo.thumbnail;
          console.log(
            " Extracted thumbnail from event page DOM via content script:",
            pageThumbnail
          );
        } else {
          // Fallback: fetch the page HTML and extract thumbnail directly
          console.log(" Trying direct HTML parsing as fallback...");
          const response = await fetch(url);
          if (response.ok) {
            const html = await response.text();

            // Look for the thumbnail in HTML
            const thumbnailSelectors = [
              /class="ContentAreaBackground_module_img__[^"]*"[^>]*src="([^"]+)"/,
              /<meta property="og:image"[^>]*content="([^"]+)"/,
              /<meta name="twitter:image"[^>]*content="([^"]+)"/,
            ];

            for (const selector of thumbnailSelectors) {
              const match = html.match(selector);
              if (match && match[1]) {
                pageThumbnail = match[1];
                console.log(
                  " Extracted thumbnail from event page HTML:",
                  pageThumbnail
                );
                break;
              }
            }
          }
        }
      } catch (error) {
        console.log(" Could not extract thumbnail from event page:", error);
      }

      return {
        ...configInfo,
        title: clipData.name || eventData.title || configInfo.title,
        thumbnail: pageThumbnail || configInfo.thumbnail, // Prefer page thumbnail over config thumbnail
        method: "event",
        live_status: clipData.live?.status === "done" ? "was_live" : "is_live",
      };
    }

    return null;
  } catch (error) {
    console.error(" Failed to extract video info from event page:", error);
    return null;
  }
}

// Extract video information using Vimeo API (web client only)
async function extractVideoInfoFromAPI(videoId, unlistedHash = null) {
  console.log(
    ` Extracting video info from API for videoId: ${videoId} using web client`,
    unlistedHash ? `with unlisted hash: ${unlistedHash}` : ""
  );

  // Use unlisted hash format if available: /videos/id:hash
  const videoPath = unlistedHash ? `${videoId}:${unlistedHash}` : videoId;
  const apiUrl = `https://api.vimeo.com/videos/${videoPath}`;

  const authToken = await getOAuthToken();

  const headers = { ...VIMEO_CLIENT_HEADERS };
  if (VIMEO_CLIENT_CONFIG.USER_AGENT) {
    headers["User-Agent"] = VIMEO_CLIENT_CONFIG.USER_AGENT;
  }

  // Only add Authorization header if we have a token
  if (authToken) {
    headers.Authorization = authToken;
  }

  const queryParams = new URLSearchParams({
    fields: VIMEO_CLIENT_CONFIG.VIDEOS_FIELDS.join(","),
  });

  try {
    const response = await fetch(`${apiUrl}?${queryParams}`, { headers });

    if (!response.ok) {
      const errorText = await response.text();

      // Check for rate limiting (429) or quota exceeded errors
      const isRateLimited =
        response.status === 429 ||
        errorText.includes("rate limit") ||
        errorText.includes("quota exceeded") ||
        errorText.includes("Too Many Requests") ||
        errorText.includes("try again");

      // For rate limiting, let it fail and use the normal fallback system
      if (isRateLimited) {
        console.warn(
          ` Rate limit detected with web client - will rely on fallback approaches`
        );
        // Don't attempt retry - let the normal fallback system handle it
      }

      // Try to parse error as JSON for better error messages
      let errorDetails = errorText;
      try {
        const errorJson = JSON.parse(errorText);
        if (errorJson.error) {
          errorDetails = errorJson.error;
        }
        if (errorJson.error_code === 5460) {
          throw new Error(
            "Authentication may be needed due to your location or video restrictions. If your IP address is located in Europe, you might need to use a VPN/proxy, or the video may require login."
          );
        }
        if (response.status === 404 && errorJson.error_code) {
          throw new Error(`Video not found or not accessible: ${errorDetails}`);
        }
        if (
          response.status === 400 &&
          errorJson.invalid_parameters?.some((p) => p.field === "password")
        ) {
          throw new Error(
            "This video is password protected. Password-protected video download is not currently supported by this extension."
          );
        }
      } catch (parseError) {
        // If JSON parsing fails, use the original text
      }

      console.error(
        ` API request failed: ${response.status} ${response.statusText}`,
        errorText
      );
      throw new Error(
        `API request failed: ${response.status} ${response.statusText} - ${errorDetails}`
      );
    }

    const data = await response.json();
    console.log(" API response:", data);

    if (data.config_url) {
      // Derive an appropriate frame URL so we can fetch with proper Referer/cookies if needed
      let frameUrlForConfig = null;
      try {
        const u = new URL(String(data.config_url));
        // Swap '/config' for '' and preserve the unlisted hash 'h=' if present
        const base = u.origin + u.pathname.replace(/\/config(?:$|[?#]).*$/i, '').replace(/\/$/, '');
        const h = u.searchParams.get('h');
        frameUrlForConfig = h ? `${base}?h=${h}` : base;
      } catch (_) {}
      const configInfo = await extractVideoInfoFromConfig(data.config_url, { frameUrl: frameUrlForConfig, videoId });
      if (configInfo) {
        // Add progressive download links from the config to the main video info
        const progressive = configInfo.config?.request?.files?.progressive;
        if (progressive) {
          data.files = (data.files || []).concat(progressive);
        }

        // Preserve thumbnail from either source - prefer API thumbnail_url, then config thumbnail, then API pictures
        const apiThumbnail = data.thumbnail_url;
        const configThumbnail = configInfo.thumbnail;
        const picturesThumbnail = getBestThumbnail(data.pictures);
        const finalThumbnail =
          apiThumbnail || configThumbnail || picturesThumbnail;

        // Merge data, ensuring hlsUrl and config from configInfo are preserved
        const merged = {
          ...configInfo,
          ...data,
          hlsUrl: configInfo.hlsUrl || data.hlsUrl,  // Explicitly preserve hlsUrl
          config: configInfo.config || data.config,  // Explicitly preserve config
          thumbnail: finalThumbnail,
          method: "config_from_api",
        };
        
        console.log(" Merged API + Config data:", {
          hasHlsUrl: !!merged.hlsUrl,
          hasConfig: !!merged.config,
          hasFiles: Array.isArray(merged.files) && merged.files.length > 0,
          hasDownload: Array.isArray(merged.download) && merged.download.length > 0
        });

        return merged;
      }
    }

    // Find the best thumbnail using the helper function
    const bestThumbnail = getBestThumbnail(data.pictures);

    return {
      title: data.name || "Untitled Video",
      id: videoId,
      duration: data.duration,
      thumbnail: bestThumbnail,
      description: data.description,
      owner: data.user?.name,
      width: data.width,
      height: data.height,
      config_url: data.config_url,
      embed_player_config_url: data.embed_player_config_url,
      files: data.files,
      download: data.download,
      method: "api",
    };
  } catch (error) {
    console.error(" API request failed:", error);
    return null;
  }
}

// Extract video information from config URL
  async function extractVideoInfoFromConfig(configUrl, hints = {}) {
  console.log(" Extracting video info from config:", configUrl);

  try {
    let config = null;
    // Normalize /config/request  /config when we see the ephemeral request endpoint.
    let primaryConfigUrl = configUrl;
    try {
      if (/\/config\/request\b/i.test(primaryConfigUrl)) {
        const u = new URL(primaryConfigUrl);
        // Replace trailing '/config/request...' with '/config'
        u.pathname = u.pathname.replace(/\/config\/request.*$/i, '/config');
        primaryConfigUrl = u.toString();
        try { console.log(' Normalized config URL from /config/request ', primaryConfigUrl); } catch (_) {}
      }
    } catch (_) {}
    try {
      // Try direct fetch first against normalized '/config' (preferable to '/config/request')
      const directReferrer = (hints && hints.frameUrl) ? hints.frameUrl : undefined;
      const response = await fetch(primaryConfigUrl, {
        headers: {
          'Accept': 'application/json',
          'X-Requested-With': 'XMLHttpRequest'
        },
        credentials: 'omit',
        referrer: directReferrer
      });
      if (response.ok) {
        config = await response.json();
      }
    } catch {}

    // If that didn't work, try original URL (it may already be '/config') via direct fetch
    if (!config && primaryConfigUrl !== configUrl) {
      try {
        const response2 = await fetch(configUrl, {
          headers: { 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
          credentials: 'omit',
          referrer: (hints && hints.frameUrl) ? hints.frameUrl : undefined,
        });
        if (response2.ok) { config = await response2.json(); }
      } catch (_) {}
    }

    // If direct fetch failed (e.g., 403), try to fetch via a player.vimeo.com frame to preserve Referer
    if (!config) {
      try {
        const frameUrlHint = hints?.frameUrl || null;
        const videoIdHint = hints?.videoId ? String(hints.videoId) : null;
        // Prefer normalized '/config' here as well
        config = await fetchJSONFromAnyVimeoFrame(primaryConfigUrl, { frameUrl: frameUrlHint, videoId: videoIdHint, frameId: hints?.frameId, strictFrameMatch: !!hints?.strictFrameMatch });
        if (!config && primaryConfigUrl !== configUrl) {
          config = await fetchJSONFromAnyVimeoFrame(configUrl, { frameUrl: frameUrlHint, videoId: videoIdHint, frameId: hints?.frameId, strictFrameMatch: !!hints?.strictFrameMatch });
        }
      } catch {}
    }

    // If still no config, try to read inline playerConfig from any player frame already on the page
    if (!config) {
      try {
        const pc = await fetchPlayerConfigFromAnyVimeoFrame({ frameUrl: hints?.frameUrl || null, videoId: hints?.videoId ? String(hints.videoId) : null, frameId: hints?.frameId, strictFrameMatch: !!hints?.strictFrameMatch });
        if (pc && pc.request && pc.video) {
          console.log(" Retrieved inline playerConfig from frame");
          config = pc;
        }
      } catch {}
    }

    // Last-resort: if we still have no config (403s etc.), scan frame resources for HLS/playlist URLs
    if (!config) {
      try {
        const scan = await scanForStreamsInAnyVimeoFrame({ frameUrl: hints?.frameUrl || null, videoId: hints?.videoId ? String(hints.videoId) : null, frameId: hints?.frameId, strictFrameMatch: !!hints?.strictFrameMatch });
        if (scan && scan.url) {
          console.log(` Found stream via performance scan: ${scan.type}  ${scan.url}`);
          let playlistQualities = [];
          if (scan.type !== "m3u8") {
            playlistQualities = await extractPlaylistQualities(scan.url, {
              frameUrl: hints?.frameUrl || null,
              videoId: hints?.videoId ? String(hints.videoId) : null,
              frameId: hints?.frameId,
              strictFrameMatch: !!hints?.strictFrameMatch,
            }).catch(() => []);
            if (playlistQualities.length) {
              console.log(` Extracted ${playlistQualities.length} quality options from playlist JSON`);
            }
          }
          const bestPlaylistQuality = playlistQualities[0] || null;
          return {
            title: null,
            id: hints?.videoId || null,
            duration: null,
            thumbnail: null,
            description: null,
            owner: null,
            width: bestPlaylistQuality?.width || null,
            height: bestPlaylistQuality?.height || null,
            files: playlistQualities,
            playlistQualities,
            hlsUrl: scan.type === "m3u8" ? scan.url : null,
            playlistJsonUrl: (scan.type === "playlist.json" || scan.type === "playlist") ? scan.url : null,
            config: null,
            method: "performance_scan",
          };
        }
      } catch (e) {
        console.warn(' Performance scan failed:', e);
      }
    }

    if (!config) {
      throw new Error(`Config request failed or blocked`);
    }

    console.log(" Config response:", config);
    console.log(" Config.request structure:", config.request);
    console.log(" Config.request.files structure:", config.request?.files);
    console.log(" Config.request.files.hls structure:", config.request?.files?.hls);

    const video = config.video || {};

    // Extract files from config
    let files = [];
    const progressive = config.request?.files?.progressive;
    if (progressive && Array.isArray(progressive)) {
      files = progressive;
      console.log(" Found progressive files in config:", files.length);
    } else {
      console.log(" No progressive files found in config");
    }

    // Extract HLS URL if available
    let hlsUrl = null;
    const hls = config.request?.files?.hls;
    console.log(" Checking for HLS in config.request.files.hls:", hls);
    if (hls) {
      // HLS can be structured as { cdns: { ... }, default_cdn: '...', ... } or { url: '...' }
      if (hls.cdns) {
        const cdnKeys = Object.keys(hls.cdns || {});
        const orderedCdnKeys = (hls.default_cdn && cdnKeys.includes(hls.default_cdn))
          ? [hls.default_cdn, ...cdnKeys.filter((k) => k !== hls.default_cdn)]
          : cdnKeys;
        console.log(" HLS has cdns structure:", orderedCdnKeys);
        for (const cdnName of orderedCdnKeys) {
          const cdnData = hls.cdns[cdnName];
          console.log(` Checking CDN '${cdnName}':`, cdnData);
          const candidateUrl = cdnData?.url || cdnData?.avc_url || cdnData?.fallback_url || null;
          if (candidateUrl) {
            hlsUrl = candidateUrl;
            console.log(` Found HLS URL from CDN '${cdnName}':`, hlsUrl);
            break;
          } else {
            console.log(` CDN '${cdnName}' has no usable url (url/avc_url/fallback_url)`);
          }
        }
        if (!hlsUrl) {
          console.log(" No CDN had a valid URL in hls.cdns");
        }
      } else if (hls.url) {
        hlsUrl = hls.url;
        console.log(" Found HLS URL directly:", hlsUrl);
      } else {
        console.log(" HLS exists but has no cdns or url property");
      }
    } else {
      console.log(" No HLS data found in config.request.files");
      // If the initial config lacks files/HLS, try the request refresh endpoint
      try {
        const refreshUrl = config?.request?.config_refresh_url || config?.request?.config_refresh || null;
        if (typeof refreshUrl === 'string' && refreshUrl.length > 0) {
          console.log(' Fetching config.request refresh payload:', refreshUrl);
          let refreshed = await fetchJSONFromAnyVimeoFrame(refreshUrl, hints).catch(() => null);
          if (!refreshed) {
            try {
              const resp = await fetch(refreshUrl, { credentials: 'omit' });
              if (resp && resp.ok) refreshed = await resp.json();
            } catch (_) {}
          }
          if (refreshed && typeof refreshed === 'object') {
            const refreshedRequest = refreshed.request && typeof refreshed.request === 'object'
              ? refreshed.request
              : refreshed; // tolerate raw request payloads
            config.request = { ...(config.request || {}), ...(refreshedRequest || {}) };
            console.log(' Merged refreshed request payload into config');
            // Re-evaluate HLS from refreshed request
            const hlsRef = config.request?.files?.hls;
            if (hlsRef) {
              if (hlsRef.cdns) {
                const cdnKeys = Object.keys(hlsRef.cdns || {});
                const orderedCdnKeys = (hlsRef.default_cdn && cdnKeys.includes(hlsRef.default_cdn))
                  ? [hlsRef.default_cdn, ...cdnKeys.filter((k) => k !== hlsRef.default_cdn)]
                  : cdnKeys;
                for (const cdnName of orderedCdnKeys) {
                  const cdnData = hlsRef.cdns[cdnName];
                  const candidateUrl = cdnData?.url || cdnData?.avc_url || cdnData?.fallback_url || null;
                  if (candidateUrl) { hlsUrl = candidateUrl; break; }
                }
              } else if (hlsRef.url) {
                hlsUrl = hlsRef.url;
              }
            }
          }
        }
      } catch (e) {
        console.warn(' Config refresh failed:', e?.message || e);
      }
    }

    // Extract DASH URL if available
    let dashUrl = null;
    const dash = config.request?.files?.dash;
    if (dash) {
      if (dash.cdns) {
        const cdnKeys = Object.keys(dash.cdns || {});
        const orderedCdnKeys = (dash.default_cdn && cdnKeys.includes(dash.default_cdn))
          ? [dash.default_cdn, ...cdnKeys.filter((k) => k !== dash.default_cdn)]
          : cdnKeys;
        for (const cdnName of orderedCdnKeys) {
          const cdnData = dash.cdns[cdnName];
          const candidateUrl = cdnData?.url || cdnData?.avc_url || cdnData?.fallback_url || null;
          if (candidateUrl) {
            dashUrl = candidateUrl;
            break;
          }
        }
      } else if (dash.url) {
        dashUrl = dash.url;
      }
    }

    // Extract thumbnail from multiple sources - prefer main thumbnail
    let thumbnail =
      video.thumbnail_url ||
      video.thumbs?.base ||
      config.request?.thumb_preview?.url ||
      null;

    const extractedInfo = {
      title: video.title || "Untitled Video",
      id: video.id,
      duration: video.duration,
      thumbnail: thumbnail,
      description: video.description,
      owner: video.owner?.name,
      width: video.width,
      height: video.height,
      files: files,
      hlsUrl: hlsUrl,
      dashUrl: dashUrl,
      playlistJsonUrl: dashUrl || null,
      config: config,
      method: "config",
    };

    return await enrichVideoInfoWithAdaptiveQualities(extractedInfo, hints);
  } catch (error) {
    console.error(" Config request failed:", error);
    return null;
  }
}

// Main video info extraction function
function isVimeoShareUrl(url) {
  try {
    const u = new URL(String(url || ""));
    return /(^|\.)vimeo\.com$/i.test(u.hostname) && /^\/share\/[^/?#]+/i.test(u.pathname);
  } catch (_) {
    return false;
  }
}

async function extractVideoInfo(url, hints = {}) {
  console.log(" extractVideoInfo called with URL:", url);

  if (url.includes("/review/")) {
    const videoInfo = await extractVideoInfoFromReviewPage(url);
    if (videoInfo) {
      console.log(
        " Video info extracted successfully from review page:",
        videoInfo
      );
      return videoInfo;
    }
  }

  if (url.includes("/ondemand/")) {
    const videoInfo = await extractVideoInfoFromOnDemandPage(url);
    if (videoInfo) {
      console.log(
        " Video info extracted successfully from on-demand page:",
        videoInfo
      );
      return videoInfo;
    }
  }

  if (url.includes("/event/")) {
    const videoInfo = await extractVideoInfoFromEventPage(url);
    if (videoInfo) {
      console.log(
        " Video info extracted successfully from event page:",
        videoInfo
      );
      return videoInfo;
    }
  }

  // Private share links (vimeo.com/share/<token>) carry an opaque token, not a clip id. The clip id
  // and its private hash come from the share page itself (meta player URL / playerConfig). The
  // numeric pattern below must never see these: it either rejected them (token starting with a
  // letter: "Could not extract video information" with no request made) or read the token's
  // leading digits as a bogus clip id (token "4b1c..." -> clip 4), whose config/API requests fail.
  if (isVimeoShareUrl(url)) {
    try {
      const shareInfo = await extractVideoInfoFromPage(url, hints);
      if (shareInfo && shareInfo.id) {
        return await enrichVideoInfoWithAdaptiveQualities(shareInfo, {
          frameUrl: shareInfo?.embedUrl || hints?.frameUrl || null,
          videoId: shareInfo.id,
          frameId: hints?.frameId,
          strictFrameMatch: !!hints?.strictFrameMatch,
        });
      }
    } catch (error) {
      console.warn(" Share link extraction failed:", error?.message || error);
    }
    console.error(" Could not resolve the video behind this Vimeo share link");
    return null;
  }

  // Extract video ID and unlisted hash from URL using comprehensive pattern from reference
  const vimeoPattern =
    /https?:\/\/(?:(?:www|player)\.)?vimeo\.com\/(?:(?:(?!(?:channels|album|showcase)\/[^/?#]+\/?(?:$|[?#])|[^/]+\/review\/|ondemand\/)(?:(?!event\/).*?\/)??(?:(?:play_redirect_hls|moogaloop\.swf)\?clip_id=)?(?:videos?\/)?)(\d+)(?:\/?([\da-f]{10}))?|(?:channels|groups)\/[^/?#]+\/videos\/(\d+)|album\/\d+\/video\/(\d+)|event\/(\d+)(?:\/videos\/(\d+))?)/;

  const match = url.match(vimeoPattern);

  let videoId = null;
  let unlistedHash = null;

  if (match) {
    // Extract from different capture groups based on URL type
    videoId = match[1] || match[3] || match[4] || match[5] || match[6]; // Main video ID from various URL formats
    unlistedHash = match[2]; // Unlisted hash if present

    console.log(" URL parsing results:", {
      videoId,
      unlistedHash,
      fullMatch: match[0],
    });
  }

  if (!videoId) {
    console.error(" Could not extract video ID from URL:", url);
    return null;
  }

  console.log(" Extracted video ID:", videoId);

  // FIRST: Try extracting from content script (DOM/window.playerConfig)
  console.log(" Trying content script extraction first...");
  try {
    const videoInfoFromPage = await extractVideoInfoFromPage(url, hints);
    if (videoInfoFromPage) {
      const enrichedVideoInfo = await enrichVideoInfoWithAdaptiveQualities(
        videoInfoFromPage,
        {
          frameUrl: videoInfoFromPage?.embedUrl || hints?.frameUrl || null,
          videoId: videoInfoFromPage?.id || hints?.videoId || null,
          frameId: hints?.frameId,
          strictFrameMatch: !!hints?.strictFrameMatch,
        }
      );
      console.log(
        " Video info extracted successfully from content script:",
        enrichedVideoInfo
      );
      return enrichedVideoInfo;
    } else {
      console.warn(" Content script extraction returned null");
    }
  } catch (error) {
    console.warn(" Content script extraction failed:", error);
  }

  // FALLBACK: Use web client API
  if (!DISABLE_VIMEO_API) {
    console.log(" Falling back to web client API...");
    try {
      const videoInfo = await extractVideoInfoFromAPI(videoId, unlistedHash);
      if (videoInfo) {
        const enrichedVideoInfo = await enrichVideoInfoWithAdaptiveQualities(videoInfo, {
          frameUrl: hints?.frameUrl || null,
          videoId: videoInfo?.id || videoId || null,
          frameId: hints?.frameId,
          strictFrameMatch: !!hints?.strictFrameMatch,
        });
        console.log(
          " Video info extracted successfully with web client:",
          enrichedVideoInfo
        );
        return enrichedVideoInfo;
      } else {
        console.warn(" Web client returned null");
      }
    } catch (error) {
      console.warn(" Web client failed with error:", error);
    }
  } else {
    console.log(" Skipping Vimeo API fallback by flag (DISABLE_VIMEO_API)");
  }

  console.error(" All extraction approaches failed");
  return null;
}


// TESTING UPDATES
// Download video using extracted video info
async function downloadVimeoVideo(
  url,
  videoInfo = null,
  selectedQualityIndex = null,
  options = {}
) {
  try {
    const labelUrl = (options?.embedInfo?.iframeSrc || options?.embedUrl || url);
    console.log(` Starting download for: ${labelUrl}`);
  } catch (_) { console.log(` Starting download for: ${url}`); }

  // Ensure header modification rules are in place for vimeocdn/cloudfront
  try { await ensureVimeoDnrRules(); } catch (_) {}

  const queueDownloadId = options?.queueDownloadId != null ? String(options.queueDownloadId) : null;
  const abortSignal = options?.abortSignal || null;
  const approachOptions = {
    downloadId: queueDownloadId,
    abortSignal,
    downloadContext: options?.downloadContext || getContextById(queueDownloadId),
    embedInfo: options?.embedInfo || null,
    embedUrl: options?.embedUrl || null,  // Pass embedUrl for iframe creation
    targetTabId: options?.targetTabId || options?.tabId || options?.embedInfo?.tabId || null,
    preferredFrameId: options?.preferredFrameId != null ? options.preferredFrameId : null,
    strictFrameMatch: !!options?.strictFrameMatch,
  };
  const originalSelectedQualityIndex = selectedQualityIndex;
  selectedQualityIndex = normalizeQualityIndex(selectedQualityIndex);
  if (selectedQualityIndex !== originalSelectedQualityIndex) {
    console.log(
      ` Normalized selectedQualityIndex from ${JSON.stringify(originalSelectedQualityIndex)} to ${selectedQualityIndex}`
    );
  }

  const computeDownloadLabel = () => {
    const parts = ['downloadVimeoVideo'];
    if (queueDownloadId) parts.push(`queue:${queueDownloadId}`);
    try {
      if (videoInfo && typeof videoInfo === 'object') {
        const candidate = videoInfo.id || videoInfo.videoId || videoInfo?.config?.video?.id;
        if (candidate) parts.push(`video:${candidate}`);
      }
    } catch (_) {}
    try {
      const embedVid = approachOptions?.embedInfo?.videoId;
      if (embedVid && !parts.some((part) => part.startsWith('video:'))) {
        parts.push(`video:${embedVid}`);
      }
    } catch (_) {}
    return parts.join('#');
  };
  const downloadStartedAt = timingUtils.now();

  const wasCancelled = () => (
    abortSignal?.aborted ||
    (queueDownloadId != null && __dmCancelledIds.has(queueDownloadId))
  );

  const markDownloadPhase = (status, percentage = 0) => {
    if (!queueDownloadId) return;
    try {
      downloadTaskRegistry.updateProgress(queueDownloadId, {
        percentage,
        status,
      });
    } catch (_) {}
    try {
      sendProgressUpdate(percentage, status, "", {
        downloadId: queueDownloadId,
        filename: videoInfo?.title || "Vimeo download",
      });
    } catch (_) {}
  };

  if (abortSignal?.aborted) {
    throw new Error('Download cancelled by user');
  }

  try {
    markDownloadPhase("Preparing Vimeo download...", 1);
    // Get video info if not provided
    if (!videoInfo) {
      console.log(" Extracting video info for download...");
      markDownloadPhase("Extracting Vimeo video info...", 1);
      // Build frame hints from provided embedInfo or URL
      let hints = {};
      const ei = approachOptions?.embedInfo || null;
      if (ei) {
        hints = { frameUrl: ei.iframeSrc || null, videoId: ei.videoId || null };
      }
      // Quick path: if we already know the video id, try config first (prefer embed-provided id)
      let quickId = null;
      if (ei && ei.videoId) quickId = String(ei.videoId);
      if (!quickId) {
        try {
          const u = new URL(url);
          const m = u.pathname.match(/\/video\/(\d+)/);
          if (m && m[1]) quickId = String(m[1]);
        } catch {}
      }
      if (quickId) {
        try {
          const cfgUrl = `https://player.vimeo.com/video/${quickId}/config${(ei && ei.iframeSrc && new URL(ei.iframeSrc).searchParams.get('h')) ? `?h=${new URL(ei.iframeSrc).searchParams.get('h')}` : ''}`;
          const cfg = await extractVideoInfoFromConfig(cfgUrl, { frameUrl: ei?.iframeSrc || url, videoId: quickId, frameId: approachOptions.preferredFrameId, strictFrameMatch: approachOptions.strictFrameMatch });
          if (cfg) videoInfo = cfg;
        } catch (_) {}
        if (!videoInfo && !DISABLE_VIMEO_API) {
          try {
            const apiInfo = await extractVideoInfoFromAPI(quickId, (ei && ei.iframeSrc) ? new URL(ei.iframeSrc).searchParams.get('h') : null);
            if (apiInfo) videoInfo = apiInfo;
          } catch (_) {}
        }
      }
      if (!videoInfo) {
        try {
          const u = new URL(url);
          const m = u.pathname.match(/\/video\/(\d+)/);
          if (m && m[1]) hints.videoId = String(m[1]);
          hints.frameUrl = url;
          hints.frameId = approachOptions.preferredFrameId;
          hints.strictFrameMatch = approachOptions.strictFrameMatch;
        } catch {}
        videoInfo = await extractVideoInfo(url, hints);
      }
      if (!videoInfo && ei) {
        try {
          const viaEmbed = await extractVideoInfoFromThirdPartyEmbed(ei);
          if (viaEmbed) {
            videoInfo = viaEmbed;
          }
        } catch (e) {
          console.warn(' extractVideoInfoFromThirdPartyEmbed failed in download path, will fallback:', e?.message || e);
        }
      }
      if (!videoInfo) {
        throw new Error("Could not extract video information");
      }
    }

    // Augment sparse API results with embed-derived config when available
    try {
      const embedInfo = approachOptions?.embedInfo || null;
      const hasDownloadData = (() => {
        if (!videoInfo) return false;
        if (videoInfo.hlsUrl || videoInfo.dashUrl) return true;
        if (Array.isArray(videoInfo.progressiveUrls) && videoInfo.progressiveUrls.length > 0) return true;
        if (Array.isArray(videoInfo.download) && videoInfo.download.length > 0) return true;
        if (Array.isArray(videoInfo.files) && videoInfo.files.length > 0) return true;
        const cfgFiles = videoInfo?.config?.request?.files;
        if (cfgFiles) {
          if (Array.isArray(cfgFiles.progressive) && cfgFiles.progressive.length > 0) return true;
          if (cfgFiles.hls && Object.keys(cfgFiles.hls).length > 0) return true;
          if (cfgFiles.dash && Object.keys(cfgFiles.dash).length > 0) return true;
        }
        return false;
      })();

      if (embedInfo && !hasDownloadData) {
        console.log(" API response lacked download data, attempting embed enrichment...");
        try {
          const embedVideoInfo = await extractVideoInfoFromThirdPartyEmbed(embedInfo);
          if (embedVideoInfo) {
            const merged = { ...embedVideoInfo, ...videoInfo };
            const choose = (current, fallback) => (current != null && current !== undefined ? current : fallback);
            if (!videoInfo.config && embedVideoInfo.config) merged.config = embedVideoInfo.config;
            if (!videoInfo.config_url && embedVideoInfo.config_url) merged.config_url = embedVideoInfo.config_url;
            if (!videoInfo.embedUrl && embedVideoInfo.embedUrl) merged.embedUrl = embedVideoInfo.embedUrl;
            if (!videoInfo.pageUrl && embedVideoInfo.pageUrl) merged.pageUrl = embedVideoInfo.pageUrl;
            if (!videoInfo.referer && embedVideoInfo.referer) merged.referer = embedVideoInfo.referer;
            if (!videoInfo.hlsUrl && embedVideoInfo.hlsUrl) merged.hlsUrl = embedVideoInfo.hlsUrl;
            if (!videoInfo.dashUrl && embedVideoInfo.dashUrl) merged.dashUrl = embedVideoInfo.dashUrl;
            if (!videoInfo.hlsConfig && embedVideoInfo.hlsConfig) merged.hlsConfig = embedVideoInfo.hlsConfig;
            if ((!Array.isArray(videoInfo.progressiveUrls) || videoInfo.progressiveUrls.length === 0) && Array.isArray(embedVideoInfo.progressiveUrls)) {
              merged.progressiveUrls = embedVideoInfo.progressiveUrls;
            }
            if ((!Array.isArray(videoInfo.files) || videoInfo.files.length === 0) && Array.isArray(embedVideoInfo.files)) {
              merged.files = embedVideoInfo.files;
            }
            if (
              (!Array.isArray(videoInfo.playlistQualities) || videoInfo.playlistQualities.length === 0) &&
              Array.isArray(embedVideoInfo.playlistQualities)
            ) {
              merged.playlistQualities = embedVideoInfo.playlistQualities;
            }
            if ((!Array.isArray(videoInfo.download) || videoInfo.download.length === 0) && Array.isArray(embedVideoInfo.download)) {
              merged.download = embedVideoInfo.download;
            }
            if (!videoInfo.title || /^\s*untitled(\s*video)?\s*$/i.test(String(videoInfo.title))) {
              merged.title = choose(embedVideoInfo.title, videoInfo.title);
            }
            if (!videoInfo.thumbnail && embedVideoInfo.thumbnail) merged.thumbnail = embedVideoInfo.thumbnail;
            if (!videoInfo.duration && embedVideoInfo.duration) merged.duration = embedVideoInfo.duration;
            if (!videoInfo.owner && embedVideoInfo.owner) merged.owner = embedVideoInfo.owner;
            videoInfo = merged;
            console.log(" Embed enrichment succeeded  merged config and download data.");
          } else {
            console.warn(" Embed enrichment returned no data.");
          }
        } catch (embedErr) {
          console.warn(" Embed enrichment failed:", embedErr);
        }
      }
    } catch (mergeError) {
      console.warn(" Failed to evaluate embed enrichment:", mergeError);
    }

    try {
      markDownloadPhase("Resolving Vimeo adaptive qualities...", 2);
      videoInfo = await enrichVideoInfoWithAdaptiveQualities(videoInfo, {
        frameUrl:
          approachOptions?.embedInfo?.iframeSrc ||
          videoInfo?.embedUrl ||
          approachOptions?.embedUrl ||
          null,
        videoId:
          approachOptions?.embedInfo?.videoId ||
          videoInfo?.id ||
          videoInfo?.videoId ||
          null,
        frameId: approachOptions?.preferredFrameId,
        strictFrameMatch: !!approachOptions?.strictFrameMatch,
      });
    } catch (enrichError) {
      console.warn(" Adaptive quality enrichment failed in download path:", enrichError);
    }

    try {
      const hasDownloadSource = (
        !!videoInfo?.hlsUrl ||
        !!videoInfo?.dashUrl ||
        !!derivePlaylistJsonUrlFromVideoInfo(videoInfo) ||
        !!videoInfo?.config ||
        (Array.isArray(videoInfo?.progressiveUrls) && videoInfo.progressiveUrls.length > 0) ||
        (Array.isArray(videoInfo?.files) && videoInfo.files.length > 0) ||
        (Array.isArray(videoInfo?.download) && videoInfo.download.length > 0)
      );
      if (videoInfo?.method === "html_meta_player_extraction" && !hasDownloadSource) {
        const apiVideoId =
          videoInfo?.id ||
          videoInfo?.videoId ||
          approachOptions?.embedInfo?.videoId ||
          null;
        let apiHash = videoInfo?.unlistedHash || null;
        if (!apiHash) {
          try {
            const playerUrl = new URL(String(videoInfo?.embedUrl || approachOptions?.embedInfo?.iframeSrc || ""));
            apiHash = playerUrl.searchParams.get("h") || null;
          } catch (_) {}
        }
        if (apiVideoId) {
          console.log(" Sparse meta download lacks sources; trying targeted Vimeo API enrichment...");
          markDownloadPhase("Resolving signed Vimeo streams...", 3);
          const apiInfo = await extractVideoInfoFromAPI(String(apiVideoId), apiHash || null);
          if (apiInfo) {
            videoInfo = {
              ...apiInfo,
              ...videoInfo,
              config: videoInfo.config || apiInfo.config || null,
              hlsUrl: videoInfo.hlsUrl || apiInfo.hlsUrl || null,
              dashUrl: videoInfo.dashUrl || apiInfo.dashUrl || null,
              playlistJsonUrl: videoInfo.playlistJsonUrl || derivePlaylistJsonUrlFromVideoInfo(apiInfo) || null,
              playlistQualities:
                Array.isArray(videoInfo.playlistQualities) && videoInfo.playlistQualities.length
                  ? videoInfo.playlistQualities
                  : apiInfo.playlistQualities,
              files:
                Array.isArray(videoInfo.files) && videoInfo.files.length
                  ? videoInfo.files
                  : apiInfo.files,
              download:
                Array.isArray(videoInfo.download) && videoInfo.download.length
                  ? videoInfo.download
                  : apiInfo.download,
            };
            videoInfo = await enrichVideoInfoWithAdaptiveQualities(videoInfo, {
              frameUrl: videoInfo?.embedUrl || approachOptions?.embedInfo?.iframeSrc || null,
              videoId: String(apiVideoId),
              targetTabId: approachOptions?.targetTabId || null,
            }).catch(() => videoInfo);
          }
        }
      }
    } catch (apiEnrichError) {
      console.warn(" Sparse meta API enrichment failed in download path:", apiEnrichError?.message || apiEnrichError);
    }

    console.log(" Using video info for download:", videoInfo);
    // A DRM-only config cannot be saved by any approach: fail before trying them.
    assertVimeoConfigNotDrmOnly(videoInfo?.config, 'video-info');
    console.log(" Selected quality index:", selectedQualityIndex);
    markDownloadPhase("Starting Vimeo download approach...", 5);

    // Try different download approaches  prefer direct sources first
    const downloadApproaches = [];
    let __addedPerfScan = false;

    if (
      videoInfo.method === "third_party_embed" ||
      videoInfo.method === "third_party_embed_api_fallback" ||
      videoInfo.method === "third_party_embed_dom_parse"
    ) {
      // For third-party embeds, prefer content-script/HTML URLs first, then config, then API
      if (videoInfo.hlsUrl || videoInfo.progressiveUrls || (videoInfo.config && videoInfo.config.request)) {
        downloadApproaches.push(() => {
          console.log(" APPROACH: downloadFromContentScript");
          return downloadFromContentScript(videoInfo, selectedQualityIndex, approachOptions);
        });
      }
      downloadApproaches.push(() =>
        downloadFromConfig(videoInfo, selectedQualityIndex, approachOptions)
      );
      if (!DISABLE_VIMEO_API) {
        downloadApproaches.push(() =>
          downloadFromAPI(videoInfo, selectedQualityIndex, approachOptions)
        );
      }
    } else if (videoInfo.method === "event") {
      // Event pages: prefer config, then API; only use performance scan as last resort
      downloadApproaches.push(() =>
        downloadFromConfig(videoInfo, selectedQualityIndex, approachOptions)
      );
      if (!DISABLE_VIMEO_API) {
        downloadApproaches.push(() =>
          downloadFromAPI(videoInfo, selectedQualityIndex, approachOptions)
        );
      }
      downloadApproaches.push(() => {
        console.log(" APPROACH: downloadFromPerformanceScan");
        __addedPerfScan = true;
        return downloadFromPerformanceScan(videoInfo, selectedQualityIndex, approachOptions);
      });
    } else if (
      videoInfo.method === "review" ||
      videoInfo.method === "ondemand" ||
      videoInfo.method === "config" ||
      videoInfo.method === "third_party_embed_config_url" ||
      videoInfo.method === "third_party_embed_playlist" ||
      videoInfo.method === "third_party_embed_ottdata_html"
    ) {
      // For review/on-demand pages, try config first since that's how they were extracted
      downloadApproaches.push(() =>
        downloadFromConfig(videoInfo, selectedQualityIndex, approachOptions)
      );
      // If this came from or is embedded on an event page, include perf-scan as a last resort
      try {
        const eventLike =
          /\/event\//i.test(String(videoInfo?.pageUrl || '')) ||
          /\/event\//i.test(String(approachOptions?.embedInfo?.pageUrl || '')) ||
          /\/event\//i.test(String(approachOptions?.embedUrl || '')) ||
          String(approachOptions?.embedInfo?.embedType || '').toLowerCase().includes('ottdata') ||
          (String(videoInfo?.method || '').toLowerCase() === 'event');
        if (eventLike) {
          // push after API to keep perf-scan as last resort for event pages
          downloadApproaches.push(() => {
            console.log(" APPROACH: downloadFromPerformanceScan");
            __addedPerfScan = true;
            return downloadFromPerformanceScan(videoInfo, selectedQualityIndex, approachOptions);
          });
        }
      } catch (_) {}
      if (!DISABLE_VIMEO_API) {
        downloadApproaches.push(() =>
          downloadFromAPI(videoInfo, selectedQualityIndex, approachOptions)
        );
      }
  } else if (
      videoInfo.method === "player_config_extraction" ||
      videoInfo.method === "html_player_config_extraction" ||
      videoInfo.method === "html_jsonld_with_embed_extraction" ||
      videoInfo.method === "html_jsonld_with_config_fallback" ||
      videoInfo.method === "html_jsonld_only" ||
      videoInfo.method === "html_meta_player_extraction" ||
      videoInfo.method === "third_party_embed_page_fallback"
    ) {
    // For content script OR HTML extracted videos with direct URLs, prioritize them
    const isJsonLdOnly =
      videoInfo.method === "html_jsonld_only" ||
      videoInfo.method === "html_jsonld_with_config_fallback";

    if (videoInfo.hlsUrl || videoInfo.progressiveUrls || derivePlaylistJsonUrlFromVideoInfo(videoInfo)) {
      downloadApproaches.push(() => {
        console.log(" APPROACH: downloadFromContentScript");
        return downloadFromContentScript(videoInfo, selectedQualityIndex, approachOptions);
      });
    }
    // Always include performance scan as the true fallback at the end
    downloadApproaches.push(() => {
      console.log(" APPROACH: downloadFromPerformanceScan");
      __addedPerfScan = true;
      return downloadFromPerformanceScan(videoInfo, selectedQualityIndex, approachOptions);
    });
    // Choose fallback order: for JSON-LD only, prefer config before API
    if (isJsonLdOnly && !(videoInfo.hlsUrl || videoInfo.progressiveUrls)) {
      downloadApproaches.push(() => {
        console.log(" APPROACH: downloadFromConfig");
        return downloadFromConfig(videoInfo, selectedQualityIndex, approachOptions);
      });
      if (!DISABLE_VIMEO_API) {
        downloadApproaches.push(() => {
          console.log(" APPROACH: downloadFromAPI");
          return downloadFromAPI(videoInfo, selectedQualityIndex, approachOptions);
        });
      }
    } else {
      // Default order
      downloadApproaches.push(() => {
        console.log(" APPROACH: downloadFromAPI");
        return downloadFromAPI(videoInfo, selectedQualityIndex, approachOptions);
      });
      downloadApproaches.push(() => {
        console.log(" APPROACH: downloadFromConfig");
        return downloadFromConfig(videoInfo, selectedQualityIndex, approachOptions);
      });
    }
    } else {
      // For API-extracted videos, try API first
      if (!DISABLE_VIMEO_API) {
        downloadApproaches.push(() =>
          downloadFromAPI(videoInfo, selectedQualityIndex, approachOptions)
        );
      }
      downloadApproaches.push(() =>
        downloadFromConfig(videoInfo, selectedQualityIndex, approachOptions)
      );
    }

    // Safety net: if perf-scan was not added by any branch, append it as the very last fallback
    try {
      const likelyVimeo = /vimeo\.com|player\.vimeo\.com/i.test(
        String(videoInfo?.embedUrl || '') +
        String(approachOptions?.embedInfo?.iframeSrc || '') +
        String(videoInfo?.pageUrl || '') +
        String(approachOptions?.embedUrl || '')
      );
      if (!__addedPerfScan && likelyVimeo) {
        downloadApproaches.push(() => {
          console.log(" APPROACH: downloadFromPerformanceScan (safety net)");
          return downloadFromPerformanceScan(videoInfo, selectedQualityIndex, approachOptions);
        });
      }
    } catch (_) {}

  for (const approach of downloadApproaches) {
      if (abortSignal?.aborted) {
        throw new Error('Download cancelled by user');
      }
      // Check for cancellation before trying each approach
      if (wasCancelled()) {
        console.log(" Download cancelled - stopping fallback attempts");
        throw new Error("Download cancelled by user");
      }

      try {
        console.log(" Starting download approach...");
        await approach();
        console.log(" Download completed successfully!");
        return;
      } catch (error) {
        // If this was a cancellation, don't try more approaches
        const msg = (error?.message || '').toLowerCase();
        const isUserCancel = (
          error?.name === 'AbortError' ||
          msg.includes('cancel') ||
          msg.includes('user_canceled') ||
          msg.includes('user cancelled') ||
          msg.includes('user canceled') ||
          msg.includes('download cancelled') ||
          msg.includes('download canceled') ||
          msg.includes('demux') ||
          msg.includes('failed to find demuxer')
        );
        if (isUserCancel) {
          console.log(" Download cancelled - stopping fallback attempts");
          throw error;
        }
        if (isVimeoDrmError(error)) {
          console.warn(" DRM-protected video - stopping fallback attempts:", error.detail || error.message);
          throw error;
        }
        console.warn(" Download approach failed, trying next:", error);
      }
    }

    throw new Error("All download approaches failed");
  } catch (error) {
    console.error(" Download failed:", error);

    throw error;
  } finally {
    try {
      const elapsed = timingUtils.formatMs(timingUtils.now() - downloadStartedAt);
      console.info(` ${computeDownloadLabel()} finished in ${elapsed}`);
    } catch (_) {}
  }
}

// Download from API response
async function downloadFromAPI(videoInfo, selectedQualityIndex = null, options = {}) {
  if (DISABLE_VIMEO_API) {
    console.log(" downloadFromAPI skipped (DISABLE_VIMEO_API)");
    throw new Error('API disabled');
  }
  const normalizedSelectedQualityIndex = normalizeQualityIndex(selectedQualityIndex);
  console.log(" Attempting download from API data");

  // If this videoInfo didn't originate from the API (e.g., HTML/JSON-LD),
  // fetch fresh API data so we have files/download arrays when logged in.
  try {
    const hasApiArrays =
      (videoInfo.files && videoInfo.files.length > 0) ||
      (videoInfo.download && videoInfo.download.length > 0);
    if (!hasApiArrays && videoInfo.id) {
      // Pass unlisted hash if we have it (from JSON-LD embedUrl)
      let hash = null;
      if (videoInfo.unlistedHash) hash = videoInfo.unlistedHash;
      else if (videoInfo.embedUrl) {
        try { const u = new URL(videoInfo.embedUrl); hash = u.searchParams.get('h'); } catch {}
      }
      const apiInfo = await extractVideoInfoFromAPI(videoInfo.id, hash);
      console.log(" API Info returned:", {
        hasFiles: !!apiInfo?.files?.length,
        hasDownload: !!apiInfo?.download?.length,
        hasHlsUrl: !!apiInfo?.hlsUrl,
        hasConfig: !!apiInfo?.config,
        hlsUrl: apiInfo?.hlsUrl
      });
      if (apiInfo) {
        // Merge keeping any prior fields but allowing API/config to add hlsUrl/config/files/download
        videoInfo = {
          ...videoInfo,
          ...apiInfo,
          hlsUrl: apiInfo.hlsUrl || videoInfo.hlsUrl,
          config: apiInfo.config || videoInfo.config,
          files: (Array.isArray(apiInfo.files) && apiInfo.files.length) ? apiInfo.files : videoInfo.files,
          download: (Array.isArray(apiInfo.download) && apiInfo.download.length) ? apiInfo.download : videoInfo.download,
        };
        console.log(" Enriched videoInfo with API data:", {
          hasFiles: !!videoInfo?.files?.length,
          hasDownload: !!videoInfo?.download?.length,
          hasHlsUrl: !!videoInfo?.hlsUrl,
          hasConfig: !!videoInfo?.config
        });
      }
    }
  } catch (e) {
    console.warn(" Unable to enrich with API data:", e?.message || e);
  }

  // Prioritize files array with user-selected quality over download array
  if (videoInfo.files && videoInfo.files.length > 0) {
    let selectedFile = null;

    // Use selected quality if provided and valid
    if (
      normalizedSelectedQualityIndex !== null &&
      videoInfo.files[normalizedSelectedQualityIndex] &&
      (videoInfo.files[normalizedSelectedQualityIndex].link || videoInfo.files[normalizedSelectedQualityIndex].url)
    ) {
      selectedFile = videoInfo.files[normalizedSelectedQualityIndex];
      console.log(
        ` Using user-selected quality: ${
          selectedFile.rendition || "Unknown"
        } (${selectedFile.width}x${selectedFile.height})`
      );
    } else {
      // Find the best quality file as fallback
      selectedFile = videoInfo.files.reduce((best, file) => {
        return (file.width || 0) > (best.width || 0) ? file : best;
      });
      console.log(
        ` Using best quality as fallback: ${
          selectedFile.rendition || "Unknown"
        } (${selectedFile.width}x${selectedFile.height})`
      );
    }

    // Vimeo API "download" entries use `link`; player config progressive entries use `url`.
    const selectedLink = selectedFile && (selectedFile.link || selectedFile.url);
    if (selectedFile && selectedLink) {
      const fileName = sanitizeFileName(videoInfo.title) + ".mp4";
      console.log(` Downloading from files URL: ${selectedLink}`);
      await downloadFile(selectedLink, fileName, options);
      return;
    }
  }

  // Fallback to download array if files array didn't work
  if (videoInfo.download && videoInfo.download.length > 0) {
    const downloadUrl = videoInfo.download[0].link;
    const fileName = sanitizeFileName(videoInfo.title) + ".mp4";

    console.log(` Fallback: Downloading from API URL: ${downloadUrl}`);
    await downloadFile(downloadUrl, fileName, options);
    return;
  }

  // Fallback to HLS if no progressive downloads available
  if (videoInfo.hlsUrl || videoInfo.config?.request?.files?.hls) {
    console.log(" No progressive downloads available, falling back to HLS download");
    console.log(" HLS Info:", {
      hlsUrl: videoInfo.hlsUrl,
      hasConfig: !!videoInfo.config,
      hasConfigHls: !!videoInfo.config?.request?.files?.hls
    });
    // Delegate to downloadFromContentScript which handles HLS
    return await downloadFromContentScript(videoInfo, normalizedSelectedQualityIndex, options);
  }

  console.error(" No download options found. VideoInfo:", {
    hasFiles: !!videoInfo.files?.length,
    hasDownload: !!videoInfo.download?.length,
    hasHlsUrl: !!videoInfo.hlsUrl,
    hasConfig: !!videoInfo.config,
    hasConfigHls: !!videoInfo.config?.request?.files?.hls,
    method: videoInfo.method,
    id: videoInfo.id
  });
  throw new Error("No download URLs found in API response");
}

// Download using URLs extracted directly from content script (window.playerConfig)
async function downloadFromContentScript(
  videoInfo,
  selectedQualityIndex = null,
  options = {}
) {
  console.log(" Attempting download from content script extracted URLs...");
  const normalizedSelectedQualityIndex = normalizeQualityIndex(selectedQualityIndex);

  if (!videoInfo) {
    throw new Error("No video info provided for content script download");
  }

  const fileName = sanitizeFileName(videoInfo.title) + ".mp4";
  console.log(` Using filename: ${fileName}`);

  // Try progressive download first (direct MP4 URLs)
  if (videoInfo.progressiveUrls && videoInfo.progressiveUrls.length > 0) {
    console.log(
      ` Found ${videoInfo.progressiveUrls.length} progressive download URLs`
    );

    // Sort by quality (highest first)
    const sortedUrls = [...videoInfo.progressiveUrls].sort((a, b) => {
      const heightA = parseInt(a.height) || 0;
      const heightB = parseInt(b.height) || 0;
      return heightB - heightA;
    });

    // Debug logging
    console.log(" DEBUG sortedUrls:", sortedUrls);
    console.log(" DEBUG selectedQualityIndex:", normalizedSelectedQualityIndex);

    const selectedFromOriginalOrder =
      normalizedSelectedQualityIndex !== null &&
      videoInfo.progressiveUrls[normalizedSelectedQualityIndex]
        ? videoInfo.progressiveUrls[normalizedSelectedQualityIndex]
        : null;

    // Use explicit user index against the original list first, then fall back to highest.
    const selectedUrl = selectedFromOriginalOrder || sortedUrls[0];

    console.log(" DEBUG selectedUrl:", selectedUrl);

    if (!selectedUrl) {
      throw new Error("No progressive download URL found after sorting");
    }

    console.log(
      ` Selected quality: ${selectedUrl.quality} (${selectedUrl.width}x${selectedUrl.height})`
    );
    console.log(` Direct download URL: ${selectedUrl.url}`);

    try {
      await downloadFile(selectedUrl.url, fileName, options);
      return;
    } catch (error) {
      const msg = (error?.message || '').toLowerCase();
      const isUserCancel = (
        error?.name === 'AbortError' ||
        msg.includes('cancel') ||
        msg.includes('user_canceled') ||
        msg.includes('user cancelled') ||
        msg.includes('user canceled') ||
        msg.includes('download cancelled') ||
        msg.includes('download canceled')
      );
      if (isUserCancel) {
        // Bubble up cancellations so the outer controller stops trying fallbacks
        throw error;
      }
      console.warn(` Progressive download failed: ${error.message}`);
    }
  }

  const playlistJsonUrl = derivePlaylistJsonUrlFromVideoInfo(videoInfo);
  if (playlistJsonUrl) {
    console.log(
      normalizedSelectedQualityIndex !== null
        ? ` Quality index ${normalizedSelectedQualityIndex} requested - using playlist JSON path: ${playlistJsonUrl}`
        : ` Using playlist JSON path: ${playlistJsonUrl}`
    );
    try {
      await downloadFromPlaylistJson(
        {
          url: playlistJsonUrl,
          frameUrl:
            videoInfo?.embedUrl ||
            options?.embedInfo?.iframeSrc ||
            options?.embedUrl ||
            null,
          videoId:
            videoInfo?.id ||
            options?.embedInfo?.videoId ||
            null,
        },
        videoInfo,
        normalizedSelectedQualityIndex,
        options
      );
      return;
    } catch (error) {
      console.warn(
        ` Playlist JSON download failed, continuing to HLS fallback: ${error?.message || error}`
      );
    }
  }

  // Try HLS download if progressive failed or unavailable
  if (videoInfo.hlsUrl) {
    let hlsUrl = videoInfo.hlsUrl;

    // Debug: Always log when we reach this point
    console.log(
      `DEBUG: About to check format forcing (videoInfo path) - FORCE_TS_FORMAT: ${TESTING_CONFIG?.FORCE_TS_FORMAT}, FORCE_FMP4_FORMAT: ${TESTING_CONFIG?.FORCE_FMP4_FORMAT}`
    );

    // Testing feature: Force TS format for testing (original format)
    if (TESTING_CONFIG.FORCE_TS_FORMAT) {
      console.log(`TESTING (videoInfo path): Original URL: ${hlsUrl}`);
      console.log(
        `TESTING (videoInfo path): FORCE_TS_FORMAT is ${TESTING_CONFIG.FORCE_TS_FORMAT}`
      );

      const originalUrl = hlsUrl;
      hlsUrl = hlsUrl.replace(/([&?])sf=fmp4/g, "$1sf=ts");

      if (originalUrl !== hlsUrl) {
        console.log(
          `TESTING (videoInfo path): Successfully replaced sf=fmp4 with sf=ts`
        );
        console.log(`TESTING (videoInfo path): Modified URL: ${hlsUrl}`);
      } else {
        // Check if sf=ts already exists
        if (hlsUrl.includes("sf=ts")) {
          console.log(`TESTING (videoInfo path): URL already has sf=ts, no changes needed`);
        } else {
          console.log(`TESTING (videoInfo path): No sf parameter found, adding sf=ts`);
          // Force add sf=ts if no sf parameter exists
          if (hlsUrl.includes("?")) {
            hlsUrl += "&sf=ts";
          } else {
            hlsUrl += "?sf=ts";
          }
          console.log(`TESTING (videoInfo path): Added sf=ts to URL: ${hlsUrl}`);
        }
      }
    }
    // Testing feature: Force FMP4 format for testing
    else if (TESTING_CONFIG.FORCE_FMP4_FORMAT) {
      console.log(`TESTING (videoInfo path): Original URL: ${hlsUrl}`);
      console.log(
        `TESTING (videoInfo path): FORCE_FMP4_FORMAT is ${TESTING_CONFIG.FORCE_FMP4_FORMAT}`
      );

      const originalUrl = hlsUrl;
      hlsUrl = hlsUrl.replace(/([&?])sf=ts/g, "$1sf=fmp4");

      if (originalUrl !== hlsUrl) {
        console.log(
          `TESTING (videoInfo path): Successfully replaced sf=ts with sf=fmp4`
        );
        console.log(`TESTING (videoInfo path): Modified URL: ${hlsUrl}`);
      } else {
        // Check if sf=fmp4 already exists
        if (hlsUrl.includes("sf=fmp4")) {
          console.log(`TESTING (videoInfo path): URL already has sf=fmp4, no changes needed`);
        } else {
          console.log(`TESTING (videoInfo path): No sf parameter found, adding sf=fmp4`);
          // Force add sf=fmp4 if no sf parameter exists
          if (hlsUrl.includes("?")) {
            hlsUrl += "&sf=fmp4";
          } else {
            hlsUrl += "?sf=fmp4";
          }
          console.log(`TESTING (videoInfo path): Added sf=fmp4 to URL: ${hlsUrl}`);
        }
      }
    }

    console.log(` Falling back to HLS download: ${hlsUrl}`);

    // Pass embedUrl to options for iframe creation
    const hlsOptions = {
      ...options,
      selectedQualityIndex: normalizedSelectedQualityIndex,
      embedUrl: videoInfo.embedUrl || options.embedUrl || null
    };

    // Check if the stream actually contains audio before using combined approach
    const hasAudio = await hlsStreamContainsAudio(hlsUrl, hlsOptions);

    if (hasAudio) {
      try {
        console.log(
          ` Stream contains audio - using combined stream download (preferred)`
        );
        await downloadHLSVideo(hlsUrl, fileName, hlsOptions);
        return;
      } catch (error) {
        console.warn(` Combined stream download failed: ${error.message}`);
        console.log(` Falling back to separate audio/video download`);
        console.log(`TESTING MODE: FILE CHANGES ARE WORKING!`);
        await downloadHLSVideoWithSeparateAudio(
          hlsUrl,
          fileName,
          videoInfo.hlsConfig,
          hlsOptions
        );
        return;
      }
    } else {
      console.log(` Stream requires separate audio/video download`);
      console.log(`TESTING MODE: FILE CHANGES ARE WORKING!`);
      await downloadHLSVideoWithSeparateAudio(
        hlsUrl,
        fileName,
        videoInfo.hlsConfig,
        hlsOptions
      );
      return;
    }
  }

  throw new Error("No usable download URLs found in content script data");
}

// Download from config URL
  async function downloadFromConfig(videoInfo, selectedQualityIndex = null, options = {}) {
  console.log(" Attempting download from config");
  const normalizedSelectedQualityIndex = normalizeQualityIndex(selectedQualityIndex);

  let config = videoInfo.config;
  // Prepare frame hints, prefer explicit embedInfo passed from caller, then videoInfo
  const frameHints = (() => {
    const ei = options?.embedInfo || null;
    const vId = videoInfo?.id ? String(videoInfo.id) : null;
    const eUrl = videoInfo?.embedUrl || null;
    return {
      frameUrl: (ei && ei.iframeSrc) || eUrl || null,
      videoId: (ei && ei.videoId) || vId || null,
    };
  })();

  // Build/resolve config when missing
  if (!config) {
    let cfgUrl = null;
    if (videoInfo.config_url) {
      cfgUrl = videoInfo.config_url;
    } else if (videoInfo.embedUrl) {
      try {
        let embedHref = String(videoInfo.embedUrl);
        if (embedHref.startsWith('//')) embedHref = 'https:' + embedHref;
        const u = new URL(embedHref);
        const idFromEmbed = (videoInfo.id) || (u.pathname.match(/\/video\/(\d+)/)?.[1]);
        const h = u.searchParams.get('h');
        if (idFromEmbed) {
          cfgUrl = `https://player.vimeo.com/video/${idFromEmbed}/config${h ? `?h=${h}` : ''}`;
        }
      } catch {}
    } else if (videoInfo.id) {
      cfgUrl = `https://player.vimeo.com/video/${videoInfo.id}/config`;
    }

    if (cfgUrl) {
      const configInfo = await extractVideoInfoFromConfig(cfgUrl, frameHints);
      if (configInfo) {
        // Fill missing metadata from videoInfo if config lacks them
        config = configInfo.config;
        if (configInfo.hlsUrl && !videoInfo.hlsUrl) videoInfo.hlsUrl = configInfo.hlsUrl;
        if (configInfo.playlistJsonUrl && !videoInfo.playlistJsonUrl) videoInfo.playlistJsonUrl = configInfo.playlistJsonUrl;
        if ((!Array.isArray(videoInfo.files) || videoInfo.files.length === 0) && Array.isArray(configInfo.files)) {
          videoInfo.files = configInfo.files;
        }
        if (
          (!Array.isArray(videoInfo.playlistQualities) || videoInfo.playlistQualities.length === 0) &&
          Array.isArray(configInfo.playlistQualities)
        ) {
          videoInfo.playlistQualities = configInfo.playlistQualities;
        }
        const ciTitle = (configInfo.title && String(configInfo.title).trim()) || null;
        const ciGeneric = ciTitle ? /^\s*untitled(\s*video)?\s*$/i.test(ciTitle) : false;
        if (!videoInfo.title || /^\s*untitled(\s*video)?\s*$/i.test(String(videoInfo.title))) {
          videoInfo.title = !ciGeneric && ciTitle ? ciTitle : (videoInfo.title || null);
        }
        if (!videoInfo.thumbnail && configInfo.thumbnail) videoInfo.thumbnail = configInfo.thumbnail;
        if (!videoInfo.duration && configInfo.duration) videoInfo.duration = configInfo.duration;
        if (!videoInfo.owner && configInfo.owner) videoInfo.owner = configInfo.owner;
        if (!videoInfo.width && configInfo.width) videoInfo.width = configInfo.width;
        if (!videoInfo.height && configInfo.height) videoInfo.height = configInfo.height;
      }
    }
  }

  if (config) {
    // If initial playerConfig lacks files/HLS but exposes a config_refresh_url,
    // fetch the refreshed request to populate files/HLS.
    try {
      const needsRefresh = !config?.request?.files || (
        !config.request.files?.hls && !config.request.files?.progressive
      );
      const refreshUrl = config?.request?.config_refresh_url || config?.request?.config_refresh || null;
      if (needsRefresh && typeof refreshUrl === 'string' && refreshUrl.length > 0) {
        console.log(' Refreshing config.request via config_refresh_url');
        let refreshed = await fetchJSONFromAnyVimeoFrame(refreshUrl, frameHints).catch(() => null);
        if (!refreshed) {
          try {
            const resp = await fetch(refreshUrl, { credentials: 'omit' });
            if (resp && resp.ok) refreshed = await resp.json();
          } catch (_) {}
        }
        if (refreshed && typeof refreshed === 'object') {
          const refreshedRequest = refreshed.request && typeof refreshed.request === 'object'
            ? refreshed.request
            : refreshed; // some endpoints return the request payload directly
          config.request = { ...(config.request || {}), ...(refreshedRequest || {}) };
          console.log(' Refreshed config.request payload merged');
        }
      }
    } catch (_) {}
    assertVimeoConfigNotDrmOnly(config, 'config');
    // Look for progressive download URLs
    const progressive = config.request?.files?.progressive;
    if (progressive && progressive.length > 0) {
      let selectedQuality = null;

      // Try to match the selected quality with known file metadata.
      if (
        normalizedSelectedQualityIndex !== null &&
        videoInfo.files &&
        videoInfo.files[normalizedSelectedQualityIndex]
      ) {
        const selectedFile = videoInfo.files[normalizedSelectedQualityIndex];
        selectedQuality = progressive.find(
          (file) =>
            Number(file.width || 0) === Number(selectedFile.width || 0) &&
            Number(file.height || 0) === Number(selectedFile.height || 0)
        );
      }

      if (
        !selectedQuality &&
        normalizedSelectedQualityIndex !== null &&
        videoInfo.progressiveUrls &&
        videoInfo.progressiveUrls[normalizedSelectedQualityIndex]
      ) {
        const selectedFile = videoInfo.progressiveUrls[normalizedSelectedQualityIndex];
        selectedQuality = progressive.find(
          (file) =>
            Number(file.width || 0) === Number(selectedFile.width || 0) &&
            Number(file.height || 0) === Number(selectedFile.height || 0)
        );
      }

      // Fallback to direct index match when metadata is unavailable.
      if (
        !selectedQuality &&
        normalizedSelectedQualityIndex !== null &&
        progressive[normalizedSelectedQualityIndex]
      ) {
        selectedQuality = progressive[normalizedSelectedQualityIndex];
      }

      if (selectedQuality) {
        console.log(
          ` Using user-selected progressive quality: ${selectedQuality.width}x${selectedQuality.height}`
        );
      }

      // Fallback to best quality if no match found
      if (!selectedQuality) {
        selectedQuality = progressive.reduce((best, file) => {
          return (file.width || 0) > (best.width || 0) ? file : best;
        });
        console.log(
          ` Using best progressive quality as fallback: ${selectedQuality.width}x${selectedQuality.height}`
        );
      }

      if (selectedQuality.url) {
        const fileName = sanitizeFileName(videoInfo.title) + ".mp4";
        console.log(
          ` Downloading from config progressive: ${selectedQuality.url}`
        );
        await downloadFile(selectedQuality.url, fileName, options);
        return;
      }
    }

    const playlistJsonUrl = derivePlaylistJsonUrlFromVideoInfo(videoInfo);
    if (playlistJsonUrl) {
      console.log(
        normalizedSelectedQualityIndex !== null
          ? ` Config path honoring selected quality via playlist JSON: ${playlistJsonUrl}`
          : ` Config path using playlist JSON: ${playlistJsonUrl}`
      );
      try {
        await downloadFromPlaylistJson(
          {
            url: playlistJsonUrl,
            frameUrl: frameHints.frameUrl || null,
            videoId: frameHints.videoId || null,
          },
          videoInfo,
          normalizedSelectedQualityIndex,
          options
        );
        return;
      } catch (error) {
        console.warn(
          ` Config playlist JSON download failed, continuing to HLS fallback: ${error?.message || error}`
        );
      }
    }

    // Look for HLS streams
    const hls = config.request?.files?.hls;
    if (hls && hls.cdns) {
      let hlsUrl = Object.values(hls.cdns)[0]?.url;

      // Debug: Always log when we reach this point
      console.log(
        `DEBUG: About to check format forcing - FORCE_TS_FORMAT: ${TESTING_CONFIG?.FORCE_TS_FORMAT}, FORCE_FMP4_FORMAT: ${TESTING_CONFIG?.FORCE_FMP4_FORMAT}`
      );

      // Testing feature: Force TS format for testing (original format)
      if (TESTING_CONFIG.FORCE_TS_FORMAT) {
        console.log(`TESTING: Original URL: ${hlsUrl}`);
        console.log(
          `TESTING: FORCE_TS_FORMAT is ${TESTING_CONFIG.FORCE_TS_FORMAT}`
        );

        const originalUrl = hlsUrl;
        hlsUrl = hlsUrl.replace(/([&?])sf=fmp4/g, "$1sf=ts");

        if (originalUrl !== hlsUrl) {
          console.log(`TESTING: Successfully replaced sf=fmp4 with sf=ts`);
          console.log(`TESTING: Modified URL: ${hlsUrl}`);
        } else {
          // Check if sf=ts already exists
          if (hlsUrl.includes("sf=ts")) {
            console.log(`TESTING: URL already has sf=ts, no changes needed`);
          } else {
            console.log(`TESTING: No sf parameter found, adding sf=ts`);
            // Force add sf=ts if no sf parameter exists
            if (hlsUrl.includes("?")) {
              hlsUrl += "&sf=ts";
            } else {
              hlsUrl += "?sf=ts";
            }
            console.log(`TESTING: Added sf=ts to URL: ${hlsUrl}`);
          }
        }
      }
      // Testing feature: Force FMP4 format for testing
      else if (TESTING_CONFIG.FORCE_FMP4_FORMAT) {
        console.log(`TESTING: Original URL: ${hlsUrl}`);
        console.log(
          `TESTING: FORCE_FMP4_FORMAT is ${TESTING_CONFIG.FORCE_FMP4_FORMAT}`
        );

        const originalUrl = hlsUrl;
        hlsUrl = hlsUrl.replace(/([&?])sf=ts/g, "$1sf=fmp4");

        if (originalUrl !== hlsUrl) {
          console.log(`TESTING: Successfully replaced sf=ts with sf=fmp4`);
          console.log(`TESTING: Modified URL: ${hlsUrl}`);
        } else {
          // Check if sf=fmp4 already exists
          if (hlsUrl.includes("sf=fmp4")) {
            console.log(`TESTING: URL already has sf=fmp4, no changes needed`);
          } else {
            console.log(`TESTING: No sf parameter found, adding sf=fmp4`);
            // Force add sf=fmp4 if no sf parameter exists
            if (hlsUrl.includes("?")) {
              hlsUrl += "&sf=fmp4";
            } else {
              hlsUrl += "?sf=fmp4";
            }
            console.log(`TESTING: Added sf=fmp4 to URL: ${hlsUrl}`);
          }
        }
      }

      if (hlsUrl) {
        const fileName = sanitizeFileName(videoInfo.title) + ".mp4";
        const hlsDownloadOptions = { ...options, selectedQualityIndex: normalizedSelectedQualityIndex };
        console.log(` Downloading from HLS: ${hlsUrl}`);

        // Check if the stream actually contains audio before using combined approach
        const hasAudio = await hlsStreamContainsAudio(hlsUrl, hlsDownloadOptions);

        if (hasAudio) {
          try {
            console.log(
              ` Stream contains audio - using combined stream download (preferred)`
            );
        await downloadHLSVideo(hlsUrl, fileName, hlsDownloadOptions);
            return;
          } catch (error) {
            console.warn(
              ` Combined stream download failed: ${error.message}`
            );
            console.log(` Falling back to separate audio/video download`);
            console.log(`TESTING MODE: FILE CHANGES ARE WORKING!`);
            await downloadHLSVideoWithSeparateAudio(hlsUrl, fileName, hls, hlsDownloadOptions);
            return;
          }
        } else {
          console.log(` Stream requires separate audio/video download`);
          console.log(`TESTING MODE: FILE CHANGES ARE WORKING!`);
          await downloadHLSVideoWithSeparateAudio(hlsUrl, fileName, hls, hlsDownloadOptions);
          return;
        }
      }
    }
  }

  // Fallback: if config remains unavailable but we discovered an HLS URL via performance scan
  if (!config && videoInfo.hlsUrl) {
    const hlsUrl = String(videoInfo.hlsUrl);
    const fileName = sanitizeFileName(videoInfo.title || 'Video') + ".mp4";
    console.log(` Downloading from HLS (scan fallback): ${hlsUrl}`);
    const hasAudio = await hlsStreamContainsAudio(hlsUrl, options).catch(() => true);
    if (hasAudio) {
      try { await downloadHLSVideo(hlsUrl, fileName, options); return; } catch (e) {
        console.warn(' Combined stream download failed (scan fallback), trying separate A/V:', e?.message || e);
        await downloadHLSVideoWithSeparateAudio(hlsUrl, fileName, {}, options); return;
      }
    } else {
      await downloadHLSVideoWithSeparateAudio(hlsUrl, fileName, {}, options); return;
    }
  }

  // Final fallback: if we only found a playlist.json, parse it for m3u8
  if (!config && videoInfo.playlistJsonUrl) {
    try {
      const playlistUrl = String(videoInfo.playlistJsonUrl);
      console.log(` Parsing playlist.json for quality-aware download: ${playlistUrl}`);
      await downloadFromPlaylistJson(
        {
          url: playlistUrl,
          frameUrl: frameHints.frameUrl || null,
          videoId: frameHints.videoId || null,
        },
        videoInfo,
        normalizedSelectedQualityIndex,
        options
      );
      return;
    } catch (e) {
      console.warn(' Failed to parse playlist.json:', e?.message || e);
    }
  }

  throw new Error("No download URLs found in config");
}

// Download from video element URL
async function downloadFromVideoElement(videoInfo, options = {}) {
  console.log(" Attempting download from video element");

  if (videoInfo.url && videoInfo.method === "video_element") {
    const fileName = sanitizeFileName(videoInfo.title) + ".mp4";
    console.log(` Downloading from video element: ${videoInfo.url}`);
    await downloadFile(videoInfo.url, fileName, options);
    return;
  }

  throw new Error("No video element URL available");
}

// Download from third-party embed with proper referer headers and cookies
async function extractVideoInfoFromThirdPartyEmbed(embedInfo) {
  console.log(" Extracting video info from third-party embed:", embedInfo);

  if (!embedInfo) {
    return null;
  }
  // Normalize common shapes from detectors (some use `src`/`config_url`/`vimeoId`).
  try { if (!embedInfo.iframeSrc && embedInfo.src) embedInfo.iframeSrc = embedInfo.src; } catch (_) {}
  try { if (!embedInfo.configUrl && embedInfo.config_url) embedInfo.configUrl = embedInfo.config_url; } catch (_) {}
  try { if (!embedInfo.videoId && embedInfo.vimeoId) embedInfo.videoId = String(embedInfo.vimeoId); } catch (_) {}
  // Fast-path for Vimeo review pages: use the review data endpoint directly
  try {
    const page = String(embedInfo.pageUrl || '');
    if (/\/review\//i.test(page)) {
      const info = await extractVideoInfoFromReviewPage(page);
      if (info && (info.hlsUrl || (info.config && info.config.request && (info.config.request.files?.hls || info.config.request.files?.progressive)))) {
        return {
          ...info,
          method: (info.method && String(info.method)) || 'third_party_embed_review',
          embedUrl: embedInfo.iframeSrc || info.embedUrl || null,
          pageUrl: page,
          referer: page,
        };
      }
    }
  } catch (_) {}
  const __preferredFrameId = (typeof embedInfo.preferredFrameId === 'number') ? embedInfo.preferredFrameId : null;
  const __strict = String(embedInfo?.source || '').toLowerCase() === 'overlay';
  // Treat event/playlist embeds even when iframeSrc is a clip URL
  // Also detect event context via pageUrl/referer so we don't miss dataForPlayer on event pages
  const __isEventLike = !!(
    (embedInfo?.iframeSrc && embedInfo.iframeSrc.includes('/event/')) ||
    (embedInfo?.pageUrl && /\/event\//i.test(String(embedInfo.pageUrl))) ||
    (embedInfo?.referer && /\/event\//i.test(String(embedInfo.referer))) ||
    (typeof embedInfo?.embedType === 'string' && embedInfo.embedType.toLowerCase().startsWith('dataforplayer')) ||
    (embedInfo && embedInfo.playlistId)
  );
  // Derive id/hash from iframeSrc if not provided
  let videoId = embedInfo.videoId || null;
  let unlistedHash = null;
  // Some detectors surface the unlisted hash separately (without embedding it in iframeSrc).
  // If we miss this, we'll incorrectly try https://vimeo.com/<id> and get a 404 for unlisted videos.
  try {
    const hinted = embedInfo.unlistedHash || embedInfo.hash || embedInfo.h || null;
    if (!unlistedHash && hinted && /^[0-9a-z]{6,}$/i.test(String(hinted))) {
      unlistedHash = String(hinted);
    }
  } catch (_) {}
  try {
    if (embedInfo.iframeSrc) {
      const u = new URL(embedInfo.iframeSrc);
      let m = u.pathname.match(/\/video\/(\d+)/);
      if (!videoId && m && m[1]) videoId = String(m[1]);
      const segs = u.pathname.split('/').filter(Boolean);
      if (!videoId) {
        if (segs.length >= 1 && /^\d+$/.test(segs[0])) videoId = String(segs[0]);
      }
      if (!unlistedHash && segs.length >= 2 && /^\d+$/.test(segs[0]) && /^[0-9a-z]{6,}$/i.test(segs[1]) && !/^\d+$/.test(segs[1])) {
        unlistedHash = segs[1];
      }
      const h = u.searchParams.get('h');
      if (!unlistedHash && h) unlistedHash = h;
    }
    // If hash still missing, try to derive from pageUrl path pattern: /{id}/{hash}
    if (!unlistedHash && embedInfo.pageUrl) {
      try {
        const pu = new URL(embedInfo.pageUrl);
        // Typical unlisted format: https://vimeo.com/1234567890/abcdefghij
        const segs = pu.pathname.split('/').filter(Boolean);
        if (segs.length >= 2) {
          const maybeId = segs[0];
          const maybeHash = segs[1];
          if (!videoId && /^\d+$/.test(maybeId)) videoId = maybeId;
          if (!/^\d+$/.test(maybeHash) && /^[0-9a-z]{6,}$/i.test(maybeHash)) unlistedHash = maybeHash;
        }
        // Some pages also use ?h=hash on the pageUrl
        if (!unlistedHash) {
          const h2 = pu.searchParams.get('h');
          if (h2) unlistedHash = h2;
        }
      } catch (_) {}
    }
  } catch {}

  // If we're dealing with an unlisted video, the hash may only exist elsewhere on the page
  // (for example, in a "share" URL like https://vimeo.com/<id>/<hash>). Try to discover it cheaply.
  try {
    if (!unlistedHash && videoId) {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab?.id != null) {
        const vid = String(videoId);
        const results = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          args: [vid],
          func: (videoIdStr) => {
            const isHash = (value) => {
              const s = String(value || '').trim();
              return s.length >= 6 && /^[0-9a-z]+$/i.test(s) && !/^\d+$/.test(s);
            };
            const extractFromString = (value) => {
              const s = String(value || '');
              if (!s || s.length < 8) return null;

              // player URL: .../video/<id>?h=<hash>
              if (s.includes(`player.vimeo.com/video/${videoIdStr}`)) {
                const idx = s.indexOf('h=');
                if (idx >= 0) {
                  const rest = s.slice(idx + 2);
                  const candidate = rest.split(/[&#"'<>\u0020\r\n\t]/)[0];
                  if (isHash(candidate)) return candidate;
                }
              }

              // watch/share URL: vimeo.com/<id>/<hash>
              const token = `vimeo.com/${videoIdStr}/`;
              const pos = s.indexOf(token);
              if (pos >= 0) {
                const rest = s.slice(pos + token.length);
                const candidate = rest.split(/[/?#"'<>\u0020\r\n\t&]/)[0];
                if (isHash(candidate)) return candidate;
              }

              return null;
            };

            try {
              const selectors = [
                'a[href*="vimeo.com"]',
                'iframe[src*="vimeo"]',
                'source[src*="vimeo"]',
                'video[src*="vimeo"]',
                'meta[content*="vimeo.com"]',
              ];
              const nodes = Array.from(document.querySelectorAll(selectors.join(',')));
              for (const el of nodes) {
                const cand = extractFromString(el.href || el.src || el.content || el.getAttribute?.('href') || el.getAttribute?.('src') || null);
                if (cand) return cand;
              }
            } catch (_) {}

            try {
              const scripts = Array.from(document.scripts || []);
              for (const s of scripts) {
                const text = s?.textContent || s?.innerText || '';
                if (!text || text.length < 64) continue;
                if (!text.includes(videoIdStr) || !text.includes('vimeo')) continue;
                const cand = extractFromString(text);
                if (cand) return cand;
              }
            } catch (_) {}

            return null;
          },
        });
        const discovered = Array.isArray(results) ? results[0]?.result : null;
        if (discovered && typeof discovered === 'string') {
          unlistedHash = discovered;
        }
      }
    }
  } catch (_) {}

  // If we didn't get a configUrl from findVimeoEmbed, try to read window.OTTData in MAIN world now
  try {
    if (!embedInfo.configUrl) {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab) {
        const cfgResults = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          func: () => {
            try {
              const cfg = (window.OTTData && (window.OTTData.config_url || (window.OTTData.player && window.OTTData.player.config_url))) || null;
              return typeof cfg === 'string' ? cfg : null;
            } catch (_) { return null; }
          },
        });
        const cfgUrl = Array.isArray(cfgResults) ? cfgResults[0]?.result : null;
        if (cfgUrl && typeof cfgUrl === 'string' && cfgUrl.includes('player.vimeo.com')) {
          embedInfo.configUrl = cfgUrl;
          if (!videoId) {
            try {
              const u = new URL(cfgUrl);
              const m = u.pathname.match(/\/video\/(\d+)/);
              if (m && m[1]) videoId = String(m[1]);
            } catch (_) {}
          }
        }
      }
    }
  } catch (_) {}

  // If a clip-specific configUrl is available, prefer using it before DOM frame scans.
  // This avoids picking a wrong playerConfig from another iframe when multiple players exist.
  try {
    if (embedInfo && embedInfo.configUrl) {
      const idHint = videoId ? String(videoId) : (embedInfo.videoId ? String(embedInfo.videoId) : null);
      const cfgInfo = await extractVideoInfoFromConfig(embedInfo.configUrl, { videoId: idHint, frameUrl: embedInfo.iframeSrc || null, frameId: __preferredFrameId, strictFrameMatch: __strict });
      if (cfgInfo && (cfgInfo.id != null || idHint)) {
        const cfgTitle = (cfgInfo.title && String(cfgInfo.title).trim()) || null;
        const isGeneric = cfgTitle ? /^\s*untitled(\s*video)?\s*$/i.test(cfgTitle) : false;
        const chosenTitle = !isGeneric && cfgTitle ? cfgTitle : ((embedInfo.title && String(embedInfo.title).trim()) || embedInfo.pageTitle || cfgTitle || null);
        return {
          ...cfgInfo,
          id: String(cfgInfo.id || idHint || ''),
          title: chosenTitle,
          method: __isEventLike ? 'third_party_embed_playlist' : 'third_party_embed_config_url',
          embedUrl: embedInfo.iframeSrc || null,
          pageUrl: embedInfo.pageUrl || null,
          referer: embedInfo.pageUrl || null,
        };
      }
    }
  } catch (earlyCfgErr) {
    console.warn(' Early configUrl extraction failed:', earlyCfgErr?.message || earlyCfgErr);
  }

  // Primary approach: Get the full DOM from the content script and parse it.
  try {
    console.log(" Attempting to get full DOM from content script.");
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    // First, try to target the exact player frame for this embed
    let targetFrameId = __preferredFrameId != null ? __preferredFrameId : await resolveVimeoPlayerFrameIdByEmbed(embedInfo);
    if (targetFrameId != null) {
      try {
        // Try to read window.playerConfig directly (MAIN world)
        const results = await chrome.scripting.executeScript({
          target: { tabId: tab.id, frameIds: [targetFrameId] },
          world: 'MAIN',
          func: () => { try { return (window && window.playerConfig) || null; } catch (_) { return null; } },
        });
        const pc = Array.isArray(results) ? results[0]?.result : null;

        const isEventEmbed = __isEventLike;

        if (!isEventEmbed && pc && pc.video && pc.request) {
          // If a specific videoId was requested, ensure the ids match
          try {
            if (embedInfo?.videoId && String(pc.video.id) !== String(embedInfo.videoId)) {
              console.warn(` Target frame playerConfig videoId mismatch (wanted=${embedInfo.videoId}, got=${pc.video.id}). Will scan all frames.`);
            } else {
              console.log(" Successfully extracted playerConfig from target frame");
              const v = pc.video || {};
              const video = {
                id: String(v.id || embedInfo.videoId || ''),
                title: v.title || embedInfo.pageTitle || 'Untitled Video',
                duration: v.duration || null,
                thumbnail: v.thumbnail_url || pc.request?.thumb_preview?.url || null,
                owner: v.owner?.name || null,
              };
              const result = {
                ...video,
                // Provide full playerConfig to downstream downloadFromConfig
                config: pc,
                // Prefer explicit player.config_url; fall back to request.config_refresh_url if present
                config_url: (pc && pc.player && pc.player.config_url)
                  ? String(pc.player.config_url)
                  : (pc && pc.request && pc.request.config_refresh_url ? String(pc.request.config_refresh_url) : undefined),
                method: "third_party_embed_dom_parse",
                embedUrl: embedInfo.iframeSrc,
                pageUrl: embedInfo.pageUrl,
                referer: embedInfo.pageUrl,
                preferredFrameId: targetFrameId,
              };
              return result;
            }
          } catch (_) {}
        }

        // If this is an event embed, prefer dataForPlayer playlist
        if (isEventEmbed) {
          try {
            const dpfResults = await chrome.scripting.executeScript({
              target: { tabId: tab.id, frameIds: [targetFrameId] },
              world: 'MAIN',
              func: () => { try { return (window && window.dataForPlayer) || null; } catch (_) { return null; } },
            });
            const dpf = Array.isArray(dpfResults) ? dpfResults[0]?.result : null;
            if (dpf && Array.isArray(dpf.clips) && dpf.clips.length > 0) {
              console.log(` Found dataForPlayer in target frame with ${dpf.clips.length} clip(s)`);
              const chosenClip = dpf.clips.find((c) => c && c.is_pending === false) || dpf.clips[0];
              const chosenConfigUrl = chosenClip.config_no_autoplay || chosenClip.config || null;
              const chosenId = chosenClip.id ? String(chosenClip.id) : (videoId || embedInfo.videoId || null);
              let cfgInfo = null;
              if (chosenConfigUrl) {
                try {
                  cfgInfo = await extractVideoInfoFromConfig(chosenConfigUrl, { videoId: chosenId, frameUrl: embedInfo.iframeSrc || null });
                } catch (e) {
                  console.warn(' Failed to extract via clip config from dataForPlayer:', e);
                }
              }
              if (!cfgInfo) {
                // Fallback: event API using the event URL (strip /embed)
                try {
                  const eventUrl = embedInfo.iframeSrc.replace(/\/embed(?:\/.*)?$/, '');
                  cfgInfo = await extractVideoInfoFromEventPage(eventUrl);
                } catch (_) {}
              }
              if (cfgInfo) {
                const cfgTitle = (cfgInfo.title && String(cfgInfo.title).trim()) || null;
                const isGenericTitle = cfgTitle ? /^\s*untitled(\s*video)?\s*$/i.test(cfgTitle) : false;
                const chosenTitle = !isGenericTitle && cfgTitle
                  ? cfgTitle
                  : ((chosenClip.title && String(chosenClip.title).trim()) || dpf.playlist_data?.title || embedInfo.pageTitle || cfgTitle || null);
                return {
                  ...cfgInfo,
                  id: String(cfgInfo.id || chosenId || ''),
                  title: chosenTitle,
                  method: 'third_party_embed_playlist',
                  embedUrl: embedInfo.iframeSrc,
                  pageUrl: embedInfo.pageUrl,
                  referer: embedInfo.pageUrl,
                };
              }
            }
          } catch (_) {}
        }
      } catch (_) {}
    }

    // Fallback: optionally execute across all frames and pick the first that contains playerConfig
    let domResults = null;
    // For event/playlist embeds, we DO need the DOM to reach dataForPlayer. Override the skip.
    if (SKIP_SLOW_DOM_EXTRACTION && !__isEventLike) {
      console.log(" Skipping slow DOM snapshot across all frames.");
    } else {
      domResults = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: () => document.documentElement.outerHTML });
    }

    if (domResults && domResults.length > 0) {
      // Map frameId -> url so we can prefer the selected embed
      let frames = [];
      try { frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id }); } catch {}
      const urlById = new Map((frames || []).map((f) => [f.frameId, f.url || '']));
      const wantedUrl = embedInfo?.iframeSrc || null;
      const wantedId = embedInfo?.videoId ? String(embedInfo.videoId) : null;

      // Sort results by best match to the requested embed
      const scored = domResults.slice().sort((a, b) => {
        const ua = urlById.get(a.frameId) || '';
        const ub = urlById.get(b.frameId) || '';
        const nau = __normalizeUrlForMatch(ua);
        const nub = __normalizeUrlForMatch(ub);
        const nw = __normalizeUrlForMatch(wantedUrl);
        const score = (u, nu) => {
          let s = 0;
          if (wantedUrl && (u === wantedUrl || (nw && nu === nw))) s += 8;
          if (wantedUrl && (u.startsWith(wantedUrl) || (nw && nu.startsWith(nw)))) s += 6;
          if (wantedId && /\/video\/(\d+)/.test(u)) {
            const m = u.match(/\/video\/(\d+)/);
            if (m && String(m[1]) === wantedId) s += 4;
          }
          if (u.includes('player.vimeo.com')) s += 1;
          return s;
        };
        return score(ub, nub) - score(ua, nau);
      });

      let firstParsedConfig = null;
      for (const result of scored) {
        if (
          result.result && (
            result.result.includes("window.playerConfig") ||
            (__isEventLike && result.result.includes('dataForPlayer'))
          )
        ) {
          const html = result.result;
          console.log(` Got DOM HTML from a frame, length: ${html.length}. Now parsing for config.`);

          // Save the DOM to a file for inspection
          try {
            chrome.runtime
              .sendMessage({ action: "saveDOM", domContent: html })
              .catch(() => {
                // Silently ignore if message channel is closed
              });
          } catch (error) {
            // Silently ignore if runtime context is invalid
          }

          // If this is an event embed, try to parse dataForPlayer playlist first
          try {
            const isEventEmbed = __isEventLike;
            if (isEventEmbed) {
              const dpfStart = html.match(/dataForPlayer\s*=\s*({)/);
              if (dpfStart && dpfStart.index != null) {
                let idx = dpfStart.index + (dpfStart[0].indexOf('{'));
                let open = 0;
                let end = -1;
                for (let i = idx; i < html.length; i++) {
                  const ch = html[i];
                  if (ch === '{') open++;
                  else if (ch === '}') open--;
                  if (open === 0) { end = i; break; }
                }
                if (end !== -1) {
                  const jsonString = html.substring(idx, end + 1);
                  try {
                    const dpf = JSON.parse(jsonString);
                    if (dpf && Array.isArray(dpf.clips) && dpf.clips.length > 0) {
                      console.log(` Parsed dataForPlayer from HTML with ${dpf.clips.length} clip(s)`);
                      const chosenClip = dpf.clips.find((c) => c && c.is_pending === false) || dpf.clips[0];
                      const chosenConfigUrl = chosenClip.config_no_autoplay || chosenClip.config || null;
                      const chosenId = chosenClip.id ? String(chosenClip.id) : (videoId || embedInfo.videoId || null);
                      let cfgInfo = null;
                      if (chosenConfigUrl) {
                        try {
                          cfgInfo = await extractVideoInfoFromConfig(chosenConfigUrl, { videoId: chosenId, frameUrl: embedInfo.iframeSrc || null });
                        } catch (e) {
                          console.warn(' Failed to extract via clip config from parsed dataForPlayer:', e);
                        }
                      }
                      if (cfgInfo) {
                        const cfgTitle = (cfgInfo.title && String(cfgInfo.title).trim()) || null;
                        const isGeneric = cfgTitle ? /^\s*untitled(\s*video)?\s*$/i.test(cfgTitle) : false;
                        const chosenTitle = !isGeneric && cfgTitle
                          ? cfgTitle
                          : ((chosenClip.title && String(chosenClip.title).trim()) || dpf.playlist_data?.title || embedInfo.pageTitle || cfgTitle || null);
                        return {
                          ...cfgInfo,
                          id: String(cfgInfo.id || chosenId || ''),
                          title: chosenTitle,
                          method: 'third_party_embed_playlist',
                          embedUrl: embedInfo.iframeSrc,
                          pageUrl: embedInfo.pageUrl,
                          referer: embedInfo.pageUrl,
                        };
                      }
                    }
                  } catch (e) {
                    console.warn(' Failed to parse dataForPlayer JSON from HTML', e);
                  }
                }
              }
            }
          } catch (_) {}

          const playerConfigMatch = html.match(
            /window\.playerConfig\s*=\s*({[\s\S]*})/
          );
          if (playerConfigMatch && playerConfigMatch[1]) {
            let configString = playerConfigMatch[1];
            let openBraces = 0;
            let endIndex = -1;

            // Find the matching closing brace to get the correct JSON object
            for (let i = 0; i < configString.length; i++) {
              if (configString[i] === "{") {
                openBraces++;
              } else if (configString[i] === "}") {
                openBraces--;
              }
              if (openBraces === 0) {
                endIndex = i;
                break;
              }
            }

            if (endIndex !== -1) {
              configString = configString.substring(0, endIndex + 1);
            }

            try {
              const config = JSON.parse(configString);
              console.log(
                " Successfully extracted playerConfig from DOM:",
                config
              );
              const video = config.video || {};

              // Extract thumbnail from multiple sources - prefer main thumbnail
              let thumbnail =
                video.thumbnail_url ||
                video.thumbs?.base ||
                config.request?.thumb_preview?.url ||
                null;

              // Prepare thumb preview data if available
              let thumbPreview = null;
              if (config.request?.thumb_preview) {
                thumbPreview = {
                  url: config.request.thumb_preview.url,
                  height: config.request.thumb_preview.height,
                  width: config.request.thumb_preview.width,
                  frameHeight: config.request.thumb_preview.frame_height,
                  frameWidth: config.request.thumb_preview.frame_width,
                  columns: config.request.thumb_preview.columns,
                  frames: config.request.thumb_preview.frames,
                };
              }

              const parsed = {
                title: video.title || embedInfo.pageTitle || "Untitled Video",
                id: String(video.id || embedInfo.videoId),
                duration: video.duration,
                thumbnail: thumbnail,
                thumbPreview: thumbPreview,
                description: video.description,
                owner: video.owner?.name,
                width: video.width,
                height: video.height,
                config: config,
                method: "third_party_embed_dom_parse",
                embedUrl: embedInfo.iframeSrc,
                pageUrl: embedInfo.pageUrl,
                referer: embedInfo.pageUrl,
                preferredFrameId: targetFrameId,
              };
              // If a specific videoId was requested, prefer a matching config
              if (embedInfo?.videoId && String(video.id || '') !== String(embedInfo.videoId)) {
                console.warn(` Frame playerConfig id mismatch (wanted=${embedInfo.videoId}, got=${video.id}). Continuing search...`);
                if (!firstParsedConfig) firstParsedConfig = parsed; // Remember first, but keep searching
              } else {
                return parsed;
              }
            } catch (e) {
              console.error("Error parsing playerConfig JSON", e);
            }
          }
        }
        // Try to pull id/hash from JSON-LD embedUrl if still missing
        if (!videoId && result.result) {
          try {
            const s = result.result;
            let urlStr = null;
            try {
              const reEmbed = new RegExp('"embedUrl"\\s*:\\s*"(https:\\/\\/player\\.vimeo\\.com\\/video\\/\\d+[^"\\]*)"');
              const m1 = s.match(reEmbed);
              if (m1 && m1[1]) urlStr = m1[1].replace(/\\\//g,'/');
            } catch {}
            let directMatch = urlStr;
            if (!directMatch) {
              try {
                const reDirect = new RegExp("https:\\\\/\\\\/player\\\\.vimeo\\\\.com\\\\/video\\\\/\\\\d+[^\\\"'<>]*");
                const m2 = s.match(reDirect);
                if (m2 && m2[0]) directMatch = m2[0].replace(/\\\//g,'/');
              } catch {}
            }
            if (directMatch) {
              const u = new URL(directMatch);
              const m = u.pathname.match(/\/video\/(\d+)/);
              if (m && m[1]) videoId = String(m[1]);
              const h = u.searchParams.get('h');
              if (h) unlistedHash = h;
            }
          } catch {}
        }
      }
      // If we parsed a config but did not find an id match, return the first parsed one as a fallback
      if (firstParsedConfig) {
        // Only fallback to a mismatched config when user did NOT explicitly select a clip (no wanted id)
        const wantedId = embedInfo?.videoId ? String(embedInfo.videoId) : null;
        if (!wantedId) {
          console.warn(' Using first parsed playerConfig (no explicit selection / no exact id match found across frames)');
          return firstParsedConfig;
        }
        // We have an explicit selection but couldn't find a matching frame; try configUrl last
        if (embedInfo && embedInfo.configUrl) {
          try {
            const cfgInfo = await extractVideoInfoFromConfig(embedInfo.configUrl, { videoId: wantedId, frameUrl: embedInfo.iframeSrc || null });
            if (cfgInfo) {
              const cfgTitle = (cfgInfo.title && String(cfgInfo.title).trim()) || null;
              const isGeneric = cfgTitle ? /^\s*untitled(\s*video)?\s*$/i.test(cfgTitle) : false;
              const chosenTitle = !isGeneric && cfgTitle ? cfgTitle : ((embedInfo.title && String(embedInfo.title).trim()) || embedInfo.pageTitle || cfgTitle || null);
              return {
                ...cfgInfo,
                id: String(cfgInfo.id || wantedId || ''),
                title: chosenTitle,
                method: __isEventLike ? 'third_party_embed_playlist' : 'third_party_embed_config_url',
                embedUrl: embedInfo.iframeSrc,
                pageUrl: embedInfo.pageUrl,
                referer: embedInfo.pageUrl,
              };
            }
          } catch (_) {}
        }
        console.warn(' Skipping mismatched playerConfig fallback due to explicit selection id');
      }
      console.warn(" Could not find playerConfig in any of the frames.");
    } else {
      if (!SKIP_SLOW_DOM_EXTRACTION) {
        console.warn(" Could not get DOM from any frame.");
      }

      // Network fallback for event embeds: fetch the embed HTML directly and parse dataForPlayer
      try {
        if (__isEventLike) {
          const resp = await fetch(embedInfo.iframeSrc, { credentials: 'include', headers: { Accept: 'text/html' } });
          if (resp.ok) {
            const html = await resp.text();
            const dpfStart = html.match(/dataForPlayer\s*=\s*({)/);
            if (dpfStart && dpfStart.index != null) {
              let idx = dpfStart.index + (dpfStart[0].indexOf('{'));
              let open = 0;
              let end = -1;
              for (let i = idx; i < html.length; i++) {
                const ch = html[i];
                if (ch === '{') open++;
                else if (ch === '}') open--;
                if (open === 0) { end = i; break; }
              }
              if (end !== -1) {
                try {
                  const dpf = JSON.parse(html.substring(idx, end + 1));
                  if (dpf && Array.isArray(dpf.clips) && dpf.clips.length > 0) {
                    console.log(` Parsed dataForPlayer from fetched embed HTML with ${dpf.clips.length} clip(s)`);
                    const chosenClip = dpf.clips.find((c) => c && c.is_pending === false) || dpf.clips[0];
                    const chosenConfigUrl = chosenClip.config_no_autoplay || chosenClip.config || null;
                    const chosenId = chosenClip.id ? String(chosenClip.id) : (videoId || embedInfo.videoId || null);
                    let cfgInfo = null;
                    if (chosenConfigUrl) {
                      try {
                        cfgInfo = await extractVideoInfoFromConfig(chosenConfigUrl, { videoId: chosenId, frameUrl: embedInfo.iframeSrc || null });
                      } catch (e) {
                        console.warn(' Failed to extract via clip config from fetched dataForPlayer:', e);
                      }
                    }
                    if (cfgInfo) {
                      const cfgTitle = (cfgInfo.title && String(cfgInfo.title).trim()) || null;
                      const isGeneric = cfgTitle ? /^\s*untitled(\s*video)?\s*$/i.test(cfgTitle) : false;
                      const chosenTitle = !isGeneric && cfgTitle
                        ? cfgTitle
                        : ((chosenClip.title && String(chosenClip.title).trim()) || dpf.playlist_data?.title || embedInfo.pageTitle || cfgTitle || null);
                      return {
                        ...cfgInfo,
                        id: String(cfgInfo.id || chosenId || ''),
                        title: chosenTitle,
                        method: 'third_party_embed_playlist',
                        embedUrl: embedInfo.iframeSrc,
                        pageUrl: embedInfo.pageUrl,
                        referer: embedInfo.pageUrl,
                      };
                    }
                  }
                } catch (e) {
                  console.warn(' Failed to parse dataForPlayer JSON from fetched embed HTML', e);
                }
              }
            }
          }
        }
      } catch (e) {
        console.warn(' Network fallback for event embed failed:', e);
      }
    }
  } catch (error) {
    console.error(
      " Failed to execute script in frames or parse config:",
      error
    );
  }

  // Fallback to original methods if the new approach fails
  console.log(
    " Falling back to original extraction methods for third-party embed."
  );
  try {
    const pageUrl = new URL(embedInfo.pageUrl);
    let pageCookies = [];
    let vimeoCookies = [];

    try {
      pageCookies = await chrome.cookies.getAll({ domain: pageUrl.hostname });
    } catch (cookieError) {
      console.warn(" Could not get page cookies:", cookieError);
    }

    try {
      vimeoCookies = await chrome.cookies.getAll({ domain: ".vimeo.com" });
    } catch (cookieError) {
      console.warn(" Could not get Vimeo cookies:", cookieError);
    }

    const allCookies = [...vimeoCookies, ...pageCookies];
    const cookieHeader = allCookies
      .map((cookie) => `${cookie.name}=${encodeURIComponent(cookie.value)}`)
      .join("; ");

    const headers = {
      Referer: embedInfo.pageUrl,
      Origin: pageUrl.origin,
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    };
    if (cookieHeader) {
      headers.Cookie = cookieHeader;
    }

    // Prefer explicit configUrl if surfaced by the page (e.g., window.OTTData.config_url)
    if (embedInfo && embedInfo.configUrl) {
      try {
        const cfgInfo = await extractVideoInfoFromConfig(embedInfo.configUrl, { videoId: videoId || null });
        if (cfgInfo) {
          // Prefer a non-empty, non-generic title; fallback to embedInfo/page title
          const cfgTitle = (cfgInfo.title && String(cfgInfo.title).trim()) || null;
          const isGeneric = cfgTitle ? /^\s*untitled(\s*video)?\s*$/i.test(cfgTitle) : false;
          const chosenTitle = !isGeneric && cfgTitle
            ? cfgTitle
            : ((embedInfo.title && String(embedInfo.title).trim()) || embedInfo.pageTitle || cfgTitle || null);
          return {
            ...cfgInfo,
            title: chosenTitle,
            method: "third_party_embed_config_url",
            pageUrl: embedInfo.pageUrl,
            referer: embedInfo.pageUrl,
          };
        }
      } catch (configError) {
        console.warn(" Provided configUrl failed:", configError);
      }
    }

    // Fallback: Use robust page extractor on a playable URL (mirrors download path)
    try {
      const pickPlayableUrl = () => {
        // Prefer the canonical vimeo.com watch page when we know the id         // it carries JSON-LD microdata (title/thumbnail) that the player iframe lacks.
        try {
          if (videoId) {
            return `https://vimeo.com/${videoId}`;
          }
          const raw = String(embedInfo?.iframeSrc || '');
          const u = new URL(raw);
          const host = (u.hostname || '').toLowerCase();
          if (host === 'vimeo.com') {
            const segs = (u.pathname || '').split('/').filter(Boolean);
            if (segs.length >= 1 && /^\d+$/.test(segs[0])) return raw;
          }
          if (host === 'player.vimeo.com') return raw;
        } catch (_) {}
        return null;
      };
      const targetUrl = pickPlayableUrl();
      if (targetUrl) {
        const isVimeoWatchUrlForId = (value) => {
          try {
            const u = new URL(String(value));
            if ((u.hostname || '').toLowerCase() !== 'vimeo.com') return false;
            const seg = (u.pathname || '').split('/').filter(Boolean)[0] || '';
            return seg && /^\d+$/.test(seg) && String(seg) === String(videoId);
          } catch (_) {
            return false;
          }
        };

        let info = null;
        try {
          info = await extractVideoInfo(targetUrl);
        } catch (_) {}

        // Unlisted videos commonly 404 on https://vimeo.com/<id> and require the unlisted hash.
        // Retry with a player URL that includes ?h=<hash> when available (even if extractVideoInfo returned null).
        if (!info && videoId && unlistedHash && isVimeoWatchUrlForId(targetUrl)) {
          const raw = String(embedInfo?.iframeSrc || '');
          let retryUrl = null;
          try {
            const u = new URL(raw);
            const host = (u.hostname || '').toLowerCase();
            if (host === 'player.vimeo.com') {
              if (!u.searchParams.get('h')) u.searchParams.set('h', unlistedHash);
              retryUrl = u.toString();
            }
          } catch (_) {}
          if (!retryUrl) retryUrl = `https://player.vimeo.com/video/${videoId}?h=${unlistedHash}`;
          try {
            info = await extractVideoInfo(retryUrl);
          } catch (_) {}
        }
        if (info) {
          return {
            ...info,
            method: 'third_party_embed_page_fallback',
            pageUrl: embedInfo.pageUrl || null,
            referer: embedInfo.pageUrl || null,
          };
        }
      }
    } catch (pageErr) {
      console.warn(' Page fallback extraction failed:', pageErr?.message || pageErr);
    }

    // Fallback 1: direct config URL (support unlisted hash)
    try {
      // Do NOT try id-based direct config for VHX/OTT embeds to avoid using internal ids
      if (embedInfo && /\b(vhx|ottdata|ott)\b/i.test(String(embedInfo.embedType || ''))) {
        throw new Error('Skipping direct config by id for VHX/OTT embed');
      }
      const idForConfig = videoId || embedInfo.videoId;
      if (!idForConfig) throw new Error('No videoId available');
      const configUrl = `https://player.vimeo.com/video/${idForConfig}/config${unlistedHash ? `?h=${unlistedHash}` : ''}`;
      const configResponse = await fetch(configUrl, {
        headers: {
          ...headers,
          "X-Requested-With": "XMLHttpRequest",
          Accept: "application/json",
        },
        credentials: "include",
      });

      if (configResponse.ok) {
        const config = await configResponse.json();
        const video = config.video || {};
        return {
          title: video.title || embedInfo.pageTitle || "Untitled Video",
          id: String(idForConfig),
          duration: video.duration,
          thumbnail: video.thumbs?.base,
          config: config,
          method: "third_party_embed",
          pageUrl: embedInfo.pageUrl,
          referer: embedInfo.pageUrl,
        };
      }
    } catch (configError) {
      console.warn(" Direct config URL failed:", configError);
    }

    // Fallback 2: API call (pass unlistedHash when available for unlisted videos)
    if (!DISABLE_VIMEO_API) {
      const apiInfo = await extractVideoInfoFromAPI(videoId || embedInfo.videoId, unlistedHash || null);
      if (apiInfo) {
        return {
          ...apiInfo,
          method: "third_party_embed_api_fallback",
          pageUrl: embedInfo.pageUrl,
          referer: embedInfo.pageUrl,
        };
      }
    } else {
      console.log(' Skipping API fallback (third_party_embed) due to DISABLE_VIMEO_API');
    }

    // Fallback 3: Parse OTTData from page HTML (robust regex, handles \u0026)
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab) {
        const domResults = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          func: () => { try { return document.documentElement.innerHTML; } catch (_) { return null; } },
        });
        const html = Array.isArray(domResults) ? domResults[0]?.result : null;
        if (html && typeof html === 'string') {
          const m = html.match(/window\.OTTData\s*=\s*\{[\s\S]*?"config_url"\s*:\s*"([^"]+)"/);
          if (m && m[1]) {
            let cfgUrl = m[1].replace(/\\u0026/g, '&');
            console.log(' Found OTTData config_url in HTML:', cfgUrl);
            const cfgInfo = await extractVideoInfoFromConfig(cfgUrl, { videoId: videoId || null });
            if (cfgInfo) {
              return {
                ...cfgInfo,
                method: 'third_party_embed_ottdata_html',
                pageUrl: embedInfo.pageUrl,
                referer: embedInfo.pageUrl,
              };
            }
          }
        }
      }
    } catch (e) {
      console.warn(' OTTData HTML parse fallback failed:', e);
    }

    throw new Error("All extraction methods failed for third-party embed.");
  } catch (error) {
    console.error(" Failed to extract video info from embed:", error);
    return null;
  }
}

function collectHlsManifestCandidates(primaryUrl, hlsConfig = {}) {
  const candidates = [];
  const add = (value) => {
    if (!value) return;
    const url = String(value);
    if (!url || candidates.includes(url)) return;
    candidates.push(url);
  };

  add(primaryUrl);

  try {
    const cdns = hlsConfig?.cdns;
    if (cdns && typeof cdns === "object") {
      const keys = Object.keys(cdns);
      const defaultCdn = hlsConfig.default_cdn || hlsConfig.defaultCdn || null;
      const orderedKeys =
        defaultCdn && keys.includes(defaultCdn)
          ? [defaultCdn, ...keys.filter((key) => key !== defaultCdn)]
          : keys;

      for (const key of orderedKeys) {
        const cdn = cdns[key] || {};
        add(cdn.url);
        add(cdn.avc_url);
        add(cdn.fallback_url);
      }
    }

    add(hlsConfig.url);
    add(hlsConfig.avc_url);
    add(hlsConfig.fallback_url);
  } catch (_) {}

  return candidates;
}

// vimeo:drm:start
// DRM-protected Vimeo videos (owner decision 2026-10-28). Vimeo serves some videos only as
// encrypted streams (FairPlay cbcs / Widevine cenc under /drm/ manifest paths, no progressive
// files). The extension cannot decrypt them: it used to stitch the encrypted segments into an
// unplayable MP4 (after ~2 min of sf=ts 400 retries) and charge the trial for it. Every download
// path now stops at the first sign of DRM with one terminal error, so no file is saved and the
// trial hold is released (telemetry error code drm_protected).
const VIMEO_DRM_ERROR_CODE = 'DRM_PROTECTED';
const VIMEO_DRM_TRIAL_ERROR_CODE = 'drm_protected';
const VIMEO_DRM_MESSAGE = "This Vimeo video is DRM-protected and can't be downloaded.";
const VIMEO_DRM_TRIAL_NOTE = "Your free download wasn't used.";

function createVimeoDrmError(detail = '') {
  const error = new Error(VIMEO_DRM_MESSAGE);
  error.code = VIMEO_DRM_ERROR_CODE;
  error.trialErrorCode = VIMEO_DRM_TRIAL_ERROR_CODE;
  if (detail) error.detail = String(detail).slice(0, 120);
  return error;
}

function isVimeoDrmError(error) {
  return Boolean(error && typeof error === 'object' && error.code === VIMEO_DRM_ERROR_CODE);
}

// A Vimeo manifest/segment URL whose path names a DRM packaging (.../v2/playlist/drm/cbcs,...).
function isVimeoDrmManifestUrl(value) {
  if (!value) return false;
  let pathname = '';
  try {
    pathname = new URL(String(value)).pathname;
  } catch (_) {
    pathname = String(value).split(/[?#]/)[0];
  }
  return /\/drm\//i.test(pathname);
}

// An HLS playlist encrypted with a DRM scheme (FairPlay / Widevine / PlayReady sample encryption).
// Plain AES-128 with a fetchable key is not DRM and is left to the normal pipeline.
function isDrmHlsManifestText(text) {
  if (typeof text !== 'string' || !text) return false;
  const keyLines = text.match(/^#EXT-X-(?:SESSION-)?KEY:.*$/gim) || [];
  return keyLines.some((line) =>
    /METHOD=SAMPLE-AES(?:-CTR|-CENC)?\b/i.test(line) ||
    /URI="skd:\/\//i.test(line) ||
    /KEYFORMAT="(?:com\.apple\.streamingkeydelivery|com\.widevine|com\.microsoft\.playready|urn:uuid:)/i.test(line)
  );
}

// A player config that offers no clear stream: no progressive files and every CDN manifest URL
// (hls / dash / hls_cenc) is a /drm/ path. Unknown or partial configs are not treated as DRM.
function isVimeoConfigDrmOnly(config) {
  const files = config?.request?.files;
  if (!files || typeof files !== 'object') return false;
  if (Array.isArray(files.progressive) && files.progressive.length > 0) return false;
  const urls = [];
  for (const kind of ['hls', 'dash', 'hls_cenc']) {
    const cdns = files[kind]?.cdns;
    if (!cdns || typeof cdns !== 'object') continue;
    for (const cdn of Object.values(cdns)) {
      for (const field of ['url', 'avc_url', 'fallback_url']) {
        if (typeof cdn?.[field] === 'string' && /^https?:/i.test(cdn[field])) urls.push(cdn[field]);
      }
    }
  }
  return urls.length > 0 && urls.every(isVimeoDrmManifestUrl);
}

function assertVimeoUrlNotDrm(url, where) {
  if (isVimeoDrmManifestUrl(url)) throw createVimeoDrmError(`${where}: drm manifest path`);
}

function assertHlsManifestNotDrm(text, where) {
  if (isDrmHlsManifestText(text)) throw createVimeoDrmError(`${where}: encrypted playlist`);
}

function assertVimeoConfigNotDrmOnly(config, where) {
  if (isVimeoConfigDrmOnly(config)) throw createVimeoDrmError(`${where}: drm-only config`);
}

// The user-facing failure text; the trial note only when a trial download was held for it.
function vimeoDrmUserMessage(trialHeld) {
  return trialHeld ? `${VIMEO_DRM_MESSAGE} ${VIMEO_DRM_TRIAL_NOTE}` : VIMEO_DRM_MESSAGE;
}
// vimeo:drm:end

// Download HLS video with separate audio/video streams
async function downloadHLSVideoWithSeparateAudio(hlsUrl, fileName, hlsConfig, options = {}) {
  console.log(` Downloading HLS video with separate audio: ${hlsUrl}`);
  const separateLabel = `downloadHLSVideoWithSeparateAudio#${fileName || 'unknown'}`;
  const separateStartedAt = timingUtils.now();

  try {
    const abortSignal = options?.abortSignal || null;
    const fetchWithSignal = (resource, init = {}) =>
      fetch(resource, abortSignal ? { ...init, signal: abortSignal } : init);

    // Encrypted manifests also answer 400 to the forced sf=ts: stop before fetching them.
    assertVimeoUrlNotDrm(hlsUrl, 'hls-separate');
    let manifestUrl = hlsUrl;
    let response = null;
    const failedCandidates = [];
    for (const candidateUrl of collectHlsManifestCandidates(hlsUrl, hlsConfig)) {
      response = await fetchWithSignal(candidateUrl);
      if (response.ok) {
        manifestUrl = candidateUrl;
        if (candidateUrl !== hlsUrl) {
          console.log(` HLS manifest fetched from alternate CDN URL: ${candidateUrl}`);
        }
        break;
      }
      failedCandidates.push(`${response.status}:${candidateUrl}`);
      console.warn(` HLS manifest candidate failed (${response.status}): ${candidateUrl}`);
    }

    if (!response || !response.ok) {
      const status = response ? response.status : "no-response";
      const details = failedCandidates.length ? ` (${failedCandidates.join(", ")})` : "";
      throw new Error(`Failed to fetch HLS manifest: ${status}${details}`);
    }

    const manifestContent = await response.text();
    assertHlsManifestNotDrm(manifestContent, 'hls-separate master');
    const manifest = parseM3U8(manifestContent);

    if (manifest.isMasterPlaylist && manifest.variants.length > 0) {
      const normalizedSelectedQualityIndex = normalizeQualityIndex(
        options?.selectedQualityIndex
      );
      const sortedVariants = sortManifestVariantsByQuality(manifest.variants);
      const hasRequestedVariant =
        normalizedSelectedQualityIndex !== null &&
        sortedVariants[normalizedSelectedQualityIndex];
      // Find the requested quality variant, otherwise highest quality.
      const videoVariant = hasRequestedVariant
        ? sortedVariants[normalizedSelectedQualityIndex]
        : (sortedVariants[0] || manifest.variants[0]);
      console.log(
        ` Selected master variant for separate A/V: ${getManifestVariantLabel(videoVariant)} (${parseTrackMetric(videoVariant?.width)}x${parseTrackMetric(videoVariant?.height)})`
      );
      const videoVariantUrl = new URL(videoVariant.uri, manifestUrl).toString();

      // Get video segments
      const videoResponse = await fetchWithSignal(videoVariantUrl);
      const videoContent = await videoResponse.text();
      assertHlsManifestNotDrm(videoContent, 'hls-separate video');
      const videoManifest = parseM3U8(videoContent);

      const videoSegments = videoManifest.segments.map((segment) => ({
        uri: new URL(segment.uri, videoVariantUrl).toString(),
        type: "video",
        mimeType: 'video/mp4',
      }));

      // Add initialization segment for video if present
      if (videoManifest.initializationSegment) {
        const initSegmentUrl = new URL(
          videoManifest.initializationSegment,
          videoVariantUrl
        ).toString();
        console.log(" Adding video initialization segment:", initSegmentUrl);
        videoSegments.unshift({
          uri: initSegmentUrl,
          type: "video",
          mimeType: 'video/mp4',
          isInitializationSegment: true,
        });
      }

      // Find audio stream - look for audio-only variant or separate audio URL
      let audioSegments = [];

      // FIXED: Extract audio URL from EXT-X-MEDIA line with TYPE=AUDIO
      const masterLines = manifestContent.split("\n");
      let audioVariantUrl = null;

      console.log(" DEBUG: Looking for TYPE=AUDIO in master manifest...");
      for (let i = 0; i < masterLines.length; i++) {
        const line = masterLines[i];
        if (line.includes("EXT-X-MEDIA") && line.includes("TYPE=AUDIO")) {
          console.log(" DEBUG: Found EXT-X-MEDIA TYPE=AUDIO line:", line);
          // Extract URI from within the EXT-X-MEDIA line
          const uriMatch = line.match(/URI="([^"]+)"/);
          if (uriMatch && uriMatch[1]) {
            audioVariantUrl = new URL(uriMatch[1], manifestUrl).toString();
            console.log(" DEBUG: Extracted audio URL:", audioVariantUrl);
            break;
          } else {
            console.log(" DEBUG: No URI found in EXT-X-MEDIA line");
          }
        }
      }

      // If no separate audio URL found, try using the same URL but look for audio segments
      if (!audioVariantUrl) {
        // Sometimes audio segments are in the same manifest but with different paths
        console.log(
          " Looking for audio segments in video manifest or trying audio-specific URL patterns"
        );

        // Try to construct audio URL from video URL pattern
        const audioPatterns = [
          // Replace av/primary with audio/primary in the base URL
          manifestUrl.replace("/av/primary/", "/audio/primary/"),
          // Replace av/ with audio/ in the path
          manifestUrl.replace("/av/", "/audio/"),
          // Try video variant URL with av replaced by audio
          videoVariantUrl.replace("/av/", "/audio/"),
          videoVariantUrl.replace("av/primary", "audio/primary"),
          // Also try replacing st=video with st=audio in query params
          videoVariantUrl.replace("st=video", "st=audio"),
          videoVariantUrl
            .replace("/video/", "/audio/")
            .replace("st=video", "st=audio"),
        ];

        for (const audioPattern of audioPatterns) {
          try {
            console.log(` Trying audio URL pattern: ${audioPattern}`);
            const audioTestResponse = await fetchWithSignal(audioPattern);
            if (audioTestResponse.ok) {
              const testContent = await audioTestResponse.text();
              // Verify this is actually an audio manifest by checking it's different from video
              if (
                testContent.includes("#EXTM3U") &&
                testContent !== videoContent
              ) {
                audioVariantUrl = audioPattern;
                console.log(` Found audio stream at: ${audioVariantUrl}`);
                break;
              } else {
                console.log(
                  ` Pattern ${audioPattern} returned same content as video or not valid M3U8`
                );
              }
            }
          } catch (e) {
            // Continue to next pattern
          }
        }
      }

      if (audioVariantUrl) {
        console.log(` Found separate audio stream: ${audioVariantUrl}`);
        const audioResponse = await fetchWithSignal(audioVariantUrl);
        const audioContent = await audioResponse.text();
        assertHlsManifestNotDrm(audioContent, 'hls-separate audio');
        const audioManifest = parseM3U8(audioContent);

        audioSegments = audioManifest.segments.map((segment) => ({
          uri: new URL(segment.uri, audioVariantUrl).toString(),
          type: "audio",
          mimeType: 'audio/mp4',
        }));

        // Add initialization segment for audio if present
        if (audioManifest.initializationSegment) {
          const initSegmentUrl = new URL(
            audioManifest.initializationSegment,
            audioVariantUrl
          ).toString();
          console.log(
            " Adding audio initialization segment:",
            initSegmentUrl
          );
          audioSegments.unshift({
            uri: initSegmentUrl,
            type: "audio",
            mimeType: 'audio/mp4',
            isInitializationSegment: true,
          });
        }

        console.log(` Audio segments found: ${audioSegments.length}`);
      } else {
        console.warn(
          " Could not find separate audio stream, downloading video-only"
        );
        // Fallback to video-only download
        audioSegments = [];
      }

      // Combine video and audio segments for download
      const allSegments = [...videoSegments, ...audioSegments];
      console.log(
        ` Total segments to download: ${allSegments.length} (${videoSegments.length} video, ${audioSegments.length} audio)`
      );

      // Calculate total duration from video manifest (primary stream)
      const totalDuration = videoManifest.totalDuration || null;
      console.log(` Calculated total duration: ${totalDuration}s`);

      if (audioSegments.length > 0) {
        // Download both audio and video segments, then merge with FastStream
        console.log(
          " FIXED: Found audio segments, downloading both streams for FastStream merge"
        );
        await downloadHLSSeparateAVSegments(
          allSegments,
          fileName,
          videoSegments.length,
          audioSegments.length,
          totalDuration,
          options
        );
      } else {
        // Fallback to video-only
        console.log(" No audio segments found, downloading video-only");
        await downloadHLSSegments(videoSegments, fileName, totalDuration, options);
      }

      return;
    }

    // Fallback to regular HLS download if not a master playlist
    await downloadHLSVideo(hlsUrl, fileName, options);
  } catch (error) {
    console.error(" HLS separate AV download failed:", error);

    // NEVER restart downloads - just fail
    console.log(" Download failed. Not attempting any fallback or retry.");
    throw error;
  } finally {
    try {
      const elapsed = timingUtils.formatMs(timingUtils.now() - separateStartedAt);
      console.info(` ${separateLabel} finished in ${elapsed}`);
    } catch (_) {}
  }
}

// Check if HLS stream contains audio by analyzing the manifest
async function hlsStreamContainsAudio(hlsUrl, options = {}) {
  try {
    console.log(" Checking if HLS stream contains audio...");

    const abortSignal = options?.abortSignal || null;
    const fetchWithSignal = (resource, init = {}) =>
      fetch(resource, abortSignal ? { ...init, signal: abortSignal } : init);

    const response = await fetchWithSignal(hlsUrl);
    if (!response.ok) return false;

    const manifestContent = await response.text();
    const manifest = parseM3U8(manifestContent);

    // Check master manifest for audio indicators
    if (manifest.isMasterPlaylist) {
      // Look for EXT-X-MEDIA with TYPE=AUDIO
      if (manifestContent.includes("TYPE=AUDIO")) {
        console.log(
          " Found TYPE=AUDIO in master manifest - has separate audio track"
        );
        return false; // Has separate audio, don't use combined
      }

      // Check if variants have CODECS that include audio (like "avc1.42E01E,mp4a.40.2")
      for (const variant of manifest.variants) {
        if (variant.codecs && variant.codecs.includes("mp4a")) {
          console.log(
            " Found audio codec in variant - stream contains audio"
          );
          return true;
        }
      }

      // Get the first variant and check its manifest
      if (manifest.variants.length > 0) {
        const variantUrl = new URL(manifest.variants[0].uri, hlsUrl).toString();
        const variantResponse = await fetchWithSignal(variantUrl);
        const variantContent = await variantResponse.text();

        // Look for audio indicators in segment URLs
        const hasAudioInSegments =
          variantContent.includes("audio") ||
          variantContent.includes("st=audio");

        if (!hasAudioInSegments) {
          console.log(
            " No audio indicators in segments - likely combined stream"
          );
          return true;
        } else {
          console.log(
            " Found audio indicators in segments - likely video-only variant"
          );
          return false;
        }
      }
    }

    console.log(" Could not determine audio presence, assuming no audio");
    return false;
  } catch (error) {
    console.warn(" Error checking audio in stream:", error);
    return false;
  }
}

// Download HLS video
async function downloadHLSVideo(hlsUrl, fileName, options = {}) {
  console.log(` Downloading HLS video: ${hlsUrl}`);
  const hlsLabel = `downloadHLSVideo#${fileName || 'unknown'}`;
  const hlsStartedAt = timingUtils.now();

  try {
    const abortSignal = options?.abortSignal || null;
    const fetchWithSignal = (resource, init = {}) =>
      fetch(resource, abortSignal ? { ...init, signal: abortSignal } : init);

    assertVimeoUrlNotDrm(hlsUrl, 'hls');
    const response = await fetchWithSignal(hlsUrl);
    if (!response.ok) {
      throw new Error(`Failed to fetch HLS manifest: ${response.status}`);
    }

    const manifestContent = await response.text();
    assertHlsManifestNotDrm(manifestContent, 'hls master');
    const manifest = parseM3U8(manifestContent);

    if (manifest.isMasterPlaylist && manifest.variants.length > 0) {
      const normalizedSelectedQualityIndex = normalizeQualityIndex(
        options?.selectedQualityIndex
      );
      const sortedVariants = sortManifestVariantsByQuality(manifest.variants);
      const hasRequestedVariant =
        normalizedSelectedQualityIndex !== null &&
        sortedVariants[normalizedSelectedQualityIndex];
      const selectedVariant = hasRequestedVariant
        ? sortedVariants[normalizedSelectedQualityIndex]
        : (sortedVariants[0] || manifest.variants[0]);
      console.log(
        ` Selected master variant: ${getManifestVariantLabel(selectedVariant)} (${parseTrackMetric(selectedVariant?.width)}x${parseTrackMetric(selectedVariant?.height)})`
      );
      const variantUrl = new URL(selectedVariant.uri, hlsUrl).toString();
      const variantResponse = await fetchWithSignal(variantUrl);
      const variantContent = await variantResponse.text();
      assertHlsManifestNotDrm(variantContent, 'hls variant');
      const variantManifest = parseM3U8(variantContent);

      if (variantManifest.segments.length > 0) {
        const absoluteSegments = variantManifest.segments.map((segment) => ({
          uri: new URL(segment.uri, variantUrl).toString(),
        }));

        // Add initialization segment if present
        if (variantManifest.initializationSegment) {
          const initSegmentUrl = new URL(
            variantManifest.initializationSegment,
            variantUrl
          ).toString();
          console.log(" Adding initialization segment:", initSegmentUrl);
          absoluteSegments.unshift({
            uri: initSegmentUrl,
            isInitializationSegment: true,
          });
        }

        // DETAILED DEBUG: Log first few segment URLs to analyze their content
        console.log(
          " DEBUG: First few segment URLs:",
          absoluteSegments.slice(0, 3).map((s) => s.uri)
        );

        // Check if URLs contain any audio indicators
        const sampleUrl = absoluteSegments[0]?.uri || "";
        const hasAudioIndicators =
          sampleUrl.includes("audio") ||
          sampleUrl.includes("st=audio") ||
          sampleUrl.includes("TYPE=AUDIO");
        const hasVideoIndicators =
          sampleUrl.includes("video") ||
          sampleUrl.includes("st=video") ||
          sampleUrl.includes("TYPE=VIDEO");

        console.log(
          ` DEBUG: Sample URL analysis - Has audio indicators: ${hasAudioIndicators}, Has video indicators: ${hasVideoIndicators}`
        );
        console.log(` DEBUG: Sample URL: ${sampleUrl}`);

      await downloadHLSSegments(
        absoluteSegments,
        fileName,
        variantManifest.totalDuration,
        options
      );
        return;
      }
    }

    if (manifest.segments.length > 0) {
      const absoluteSegments = manifest.segments.map((segment) => ({
        uri: new URL(segment.uri, hlsUrl).toString(),
      }));

      // DETAILED DEBUG: Log first few segment URLs to analyze their content
      console.log(
        " DEBUG: Direct manifest segments - First few URLs:",
        absoluteSegments.slice(0, 3).map((s) => s.uri)
      );

      await downloadHLSSegments(
        absoluteSegments,
        fileName,
        manifest.totalDuration,
        options
      );
      return;
    }

    throw new Error("No playable segments found in HLS manifest");
  } catch (error) {
    console.error(" HLS download failed:", error);
    throw error;
  } finally {
    try {
      const elapsed = timingUtils.formatMs(timingUtils.now() - hlsStartedAt);
      console.info(` ${hlsLabel} finished in ${elapsed}`);
    } catch (_) {}
  }
}

// Sanitize filename
function sanitizeFileName(title) {
  if (!title) return "Untitled_Video";
  return title
    .replace(/[^a-z0-9\s\-_]/gi, "")
    .replace(/\s+/g, "_")
    .toLowerCase();
}

// Listen for download changes to prevent service worker suspension
const __activeChromeDownloads = new Set();
// Track last offscreen-suggested filename to stabilize blob downloads naming
let __lastOffscreenSuggestedName = null;
let __lastOffscreenSuggestedAt = 0;

// Enforce consistent filenames using titles
try {
  if (!globalThis.__vdOnDeterminingFilenameInstalled) {
    chrome.downloads.onDeterminingFilename.addListener((downloadItem, suggest) => {
      try {
        // Only touch downloads initiated by this extension (background or offscreen)
        const isFromThisExtension = (downloadItem.byExtensionId && downloadItem.byExtensionId === chrome.runtime.id)
          || /^chrome-extension:\/\//i.test(String(downloadItem.finalUrl || downloadItem.url || ''));

        if (!isFromThisExtension) {
          // Leave unrelated downloads alone
          suggest();
          return;
        }

        // Best effort: map Chrome download id -> our internal id
        let desiredName = null;
        try {
          const extId = (typeof downloadTaskRegistry?.getDownloadIdForChromeId === 'function')
            ? downloadTaskRegistry.getDownloadIdForChromeId(downloadItem.id)
            : null;
          if (extId) {
            desiredName = __downloadIdToName.get(String(extId)) || null;
            if (!desiredName) {
              // Fallback to any known title on the registry entry
              const entry = downloadTaskRegistry.get(String(extId));
              if (entry?.videoInfo?.title) {
                desiredName = sanitizeFileName(entry.videoInfo.title) + '.mp4';
              }
            }
          }
        } catch (_) {}

        // If we don't have a registry mapping (e.g., offscreen blob anchor),
        // fall back to the last offscreen-provided filename for a brief window.
        if (!desiredName) {
          const now = Date.now();
          if (__lastOffscreenSuggestedName && (now - __lastOffscreenSuggestedAt) < (5 * 60 * 1000)) {
            desiredName = __lastOffscreenSuggestedName;
          }
        }

        // Last resort: accept current suggestion
        desiredName = desiredName || downloadItem.filename || 'video.mp4';

        // Ensure safe filename
        try {
          // If we already have an extension, keep it; else default to .mp4
          const hasExt = /\.[a-z0-9]{2,5}$/i.test(desiredName);
          const base = hasExt ? desiredName.replace(/\.[a-z0-9]{2,5}$/i, '') : desiredName;
          const clean = sanitizeFileName(base);
          desiredName = clean + (hasExt ? desiredName.match(/\.[a-z0-9]{2,5}$/i)[0] : '.mp4');
        } catch (_) {}

        suggest({ filename: desiredName, conflictAction: 'uniquify' });
      } catch (_) {
        try { suggest(); } catch {}
      }
    });
    globalThis.__vdOnDeterminingFilenameInstalled = true;
  }
} catch (_) {}
// vimeo:opfs-output-release:start
// The merge writes its output to the extension's OPFS and saves it through a blob: URL. That copy
// (19 GB for a two-hour 4K video) was never removed. The offscreen document reports the blob URL and
// OPFS entry name when it starts the save; once the browser has finished or failed the download of
// that URL, the entry is removed here. Files missed here (service worker restarted) are removed by
// the offscreen document's 6-hour sweep.
const opfsOutputsByUrl = new Map(); // blob: URL -> OPFS entry name
function noteOpfsOutput(message) {
  if (!message || typeof message.blobUrl !== "string" || !message.blobUrl.startsWith("blob:")) return;
  if (typeof message.opfsName !== "string" || !message.opfsName) return;
  opfsOutputsByUrl.set(message.blobUrl, message.opfsName);
}
async function releaseOpfsOutput(downloadId, deps = {}) {
  if (opfsOutputsByUrl.size === 0) return null;
  const search = deps.search || ((query) => chrome.downloads.search(query));
  const getRoot = deps.getRoot || (() => navigator.storage.getDirectory());
  let item = null;
  try { item = (await search({ id: Number(downloadId) }))?.[0] || null; } catch (_) { return null; }
  const url = item && [item.url, item.finalUrl].find((u) => typeof u === "string" && opfsOutputsByUrl.has(u));
  if (!url) return null;
  const name = opfsOutputsByUrl.get(url);
  opfsOutputsByUrl.delete(url);
  try {
    await (await getRoot()).removeEntry(name);
    console.log(` Removed merge output from extension storage after download ${downloadId}`);
    return name;
  } catch (_) {
    return null;
  }
}
// vimeo:opfs-output-release:end

chrome.downloads.onChanged.addListener((downloadDelta) => {
  const ended = downloadDelta.state && (downloadDelta.state.current === "complete" || downloadDelta.state.current === "interrupted");
  if (ended) void releaseOpfsOutput(downloadDelta.id);
  if (downloadDelta.state && downloadDelta.state.current === "complete") {
    console.log(` Download completed: ${downloadDelta.id}`);
    resolvePendingChromeDownload(downloadDelta.id, downloadDelta);
    try { __activeChromeDownloads.delete(Number(downloadDelta.id)); } catch (_) {}
    if (__activeChromeDownloads.size === 0) {
      // No active Chrome downloads; allow offscreen doc to idle-close
      scheduleOffscreenIdleClose();
    }
  }

  if (downloadDelta.state && downloadDelta.state.current === "interrupted") {
    const err = (downloadDelta.error?.current || '').toString();
    console.log(` Download interrupted: ${downloadDelta.id}${err ? `  ${err}` : ''}`);
    const isUserCancel = /USER_?CANCE(?:L|LL)ED/i.test(err) || /cancell?ed by user/i.test(err);
    rejectPendingChromeDownload(
      downloadDelta.id,
      new Error(isUserCancel ? 'Download cancelled by user' : (err || 'Download interrupted'))
    );
    try { __activeChromeDownloads.delete(Number(downloadDelta.id)); } catch (_) {}
    if (__activeChromeDownloads.size === 0) {
      scheduleOffscreenIdleClose();
    }
  }

  if (downloadDelta.error && downloadDelta.error.current && (!downloadDelta.state || downloadDelta.state.current !== 'interrupted')) {
    const err = downloadDelta.error.current.toString();
    const isUserCancel = /USER_?CANCE(?:L|LL)ED/i.test(err) || /cancell?ed by user/i.test(err);
    rejectPendingChromeDownload(downloadDelta.id, new Error(isUserCancel ? 'Download cancelled by user' : err));
  }

  // Keep offscreen alive during active downloads
  const inProgress = (downloadDelta.state && downloadDelta.state.current === 'in_progress')
    || (typeof downloadDelta.bytesReceived?.current === 'number');
  if (inProgress) {
    // Progress has started; ensure the offscreen remains alive long enough for the browser
    // to fully read the blob during Save As. Extend the hold window generously.
    const HOLD_MS = 15 * 60 * 1000; // 15 minutes
    const extendUntil = Date.now() + HOLD_MS;
    if (!offscreenPreventCloseUntil || offscreenPreventCloseUntil < extendUntil) {
      offscreenPreventCloseUntil = extendUntil;
    }
    try { __activeChromeDownloads.add(Number(downloadDelta.id)); } catch (_) {}
    resetOffscreenIdleTimer();
  }
});

// Clean up offscreen document when extension shuts down
chrome.runtime.onSuspend.addListener(() => {
  console.log(" Extension suspending, cleaning up offscreen document...");
  // Note: FastStream offscreen document is managed automatically
});

// Function to find Vimeo iframe on third-party sites
async function findVimeoEmbed() {
  console.log(" Searching for Vimeo embeds on current page");
  const __findTs = Date.now();

  try {
    // Helper: choose a non-extension content tab to scan
    const pickContentTab = async () => {
      const isHttpLike = (u) => {
        try { return /^https?:\/\//i.test(String(u || '')); } catch { return false; }
      };
      const isExtensionLike = (u) => {
        try { return /^(chrome|edge|brave|vivaldi|opera|safari|moz|about|file|chrome-extension):/i.test(String(u || '')); } catch { return false; }
      };
      const preferScore = (t) => {
        const u = String(t?.url || '').toLowerCase();
        let s = 0;
        if (!isExtensionLike(u) && isHttpLike(u)) s += 5;
        if (u.includes('vimeo.com')) s += 5;
        if (u.includes('/event/') || u.includes('player.vimeo.com')) s += 3;
        if (t?.active) s += 2;
        if (t?.audible) s += 1;
        return s;
      };

      // First try: active tab in current window
      try {
        const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (activeTab && isHttpLike(activeTab.url) && !isExtensionLike(activeTab.url)) return activeTab;
      } catch {}

      // Second try: any active tab in the last focused window that looks like a web page
      try {
        const tabs = await chrome.tabs.query({ lastFocusedWindow: true });
        const candidates = (tabs || []).filter((t) => isHttpLike(t.url) && !isExtensionLike(t.url));
        if (candidates.length > 0) {
          candidates.sort((a, b) => preferScore(b) - preferScore(a));
          return candidates[0];
        }
      } catch {}

      // Final try: any tab across all windows, prefer Vimeo/content tabs
      try {
        const all = await chrome.tabs.query({});
        const candidates = (all || []).filter((t) => isHttpLike(t.url) && !isExtensionLike(t.url));
        if (candidates.length > 0) {
          candidates.sort((a, b) => preferScore(b) - preferScore(a));
          return candidates[0];
        }
      } catch {}

      return null;
    };

    const tab = await pickContentTab();

    if (!tab) {
      console.error("No suitable content tab found to scan for Vimeo embeds");
      return null;
    }

    const isLikelyVimeoHost = (url) => {
      if (!url) return false;
      try {
        const host = new URL(String(url)).hostname.toLowerCase();
        return host === "vimeo.com" || host.endsWith(".vimeo.com");
      } catch (_) {
        return /(^|\/\/)(?:[\w-]+\.)*vimeo\.com/i.test(String(url));
      }
    };
    const preferMultipleEmbeds = tab?.url ? !isLikelyVimeoHost(tab.url) : false;
    // Previously we capped multiple-embed results to 8 to keep the popup small.
    // Remove the cap by making it effectively unlimited.
    const multiEmbedCap = Infinity;
    const selectionOptionsFor = (rawCount = 1) => {
      if (!preferMultipleEmbeds) {
        return { limit: 1, probe: false };
      }
      const numericCount = Number.isFinite(rawCount) ? rawCount : multiEmbedCap;
      const maxCount = Math.max(2, Math.min(multiEmbedCap, numericCount || multiEmbedCap));
      return {
        limit: maxCount,
        maxResults: maxCount,
        probe: false,
        collectMultiple: true,
      };
    };
    if (preferMultipleEmbeds) {
      try {
        console.log(
          " [FIND] Page is non-Vimeo; will surface multiple embed candidates where possible"
        );
      } catch (_) {}
    }

    const extractionCache = new Map();
    const embedKey = (embed) => {
      if (!embed || typeof embed !== 'object') return null;
      if (embed.configUrl) return `cfg:${embed.configUrl}`;
      if (embed.config_url) return `cfg:${embed.config_url}`;
      if (embed.videoId) return `id:${embed.videoId}`;
      if (embed.vimeoId) return `id:${embed.vimeoId}`;
      if (embed.iframeSrc) return `src:${embed.iframeSrc}`;
      if (embed.src) return `src:${embed.src}`;
      return null;
    };
    const normalizeEmbedShape = (embed) => {
      if (!embed || typeof embed !== 'object') return null;
      const normalized = { ...embed };
      if (normalized.vimeoId != null && normalized.videoId == null) {
        normalized.videoId = String(normalized.vimeoId);
      }
      if (normalized.src && !normalized.iframeSrc) {
        normalized.iframeSrc = normalized.src;
      }
      if (normalized.config_url && !normalized.configUrl) {
        normalized.configUrl = normalized.config_url;
      }
      return normalized;
    };
    const scoreEmbed = (embed) => {
      const type = String(embed?.embedType || embed?.type || '').toLowerCase();
      let score = 0;
      if (embed?.configUrl) score += 6;
      // Unlisted videos require a hash; prefer candidates that already include it.
      if (embed?.hash || embed?.unlistedHash) score += 3;
      if (type.startsWith('ott')) score += 5;
      else if (type.includes('ott')) score += 3;
      if (type.startsWith('dataforplayer')) score += 4;
      if (type.startsWith('playerconfig')) score += 3;
      if (type.includes('iframe')) score += 1;
      // Prefer real player iframes over plain links when multiple candidates exist
      try {
        const src = embed?.iframeSrc || embed?.src || '';
        if (src) {
          const host = new URL(src, 'https://example.com').hostname.toLowerCase();
          if (host === 'player.vimeo.com') score += 3;
          if (/[?&]h=[0-9a-z]{6,}/i.test(src)) score += 2;
          if ((type.startsWith('link') || type.includes('link')) && host === 'vimeo.com') score -= 2;
        }
      } catch (_) {}
      if (embed?.playlistId != null) score -= 1;
      if (embed?.clipIndex != null) score -= Math.min(Number(embed.clipIndex) || 0, 3) * 0.25;
      return score;
    };
    const enrichWithVideoInfo = (embed, videoInfo) => {
      const enriched = { ...embed, videoInfo };
      if (videoInfo) {
        if (videoInfo.id != null && !enriched.videoId) {
          enriched.videoId = String(videoInfo.id);
        }
        if (videoInfo.embedUrl && !enriched.iframeSrc) {
          enriched.iframeSrc = videoInfo.embedUrl;
        }
        if (videoInfo.title && !enriched.title) {
          enriched.title = videoInfo.title;
        }
        if (videoInfo.thumbnail && !enriched.thumbnail) {
          enriched.thumbnail = videoInfo.thumbnail;
        }
        if (videoInfo.config_url && !enriched.configUrl) {
          enriched.configUrl = videoInfo.config_url;
        } else if (videoInfo.config && !enriched.configUrl) {
          enriched.configUrl = videoInfo.config;
        }
        if (videoInfo.unlistedHash && !enriched.hash) {
          enriched.hash = videoInfo.unlistedHash;
        }
        if (!enriched.pageUrl && videoInfo.pageUrl) {
          enriched.pageUrl = videoInfo.pageUrl;
        }
      }
      return enriched;
    };
    const finalizeEmbedSelection = async (
      rawList,
      { limit = 1, probe = false, collectMultiple = false, maxResults = null } = {}
    ) => {
      if (!Array.isArray(rawList) || rawList.length === 0) return null;
      const looksPlayableUrl = (value) => {
        if (!value || typeof value !== 'string') return false;
        try {
          const u = new URL(value, 'https://example.com');
          const host = (u.hostname || '').toLowerCase();
          if (host === 'player.vimeo.com') {
            return /\/video\/(\d+)/.test(u.pathname || '');
          }
          if (host === 'vimeo.com') {
            const segs = (u.pathname || '').split('/').filter(Boolean);
            return segs.length >= 1 && /^\d+$/.test(segs[0]);
          }
          return false;
        } catch (_) {
          // Accept bare player URLs that aren't absolute (e.g., //player.vimeo.com/...) or protocol-relative
          return /(^|\/\/|https?:)\/\/player\.vimeo\.com\/video\/(\d+)/i.test(String(value)) || /(^|\/\/|https?:)\/\/vimeo\.com\/(\d+)/i.test(String(value));
        }
      };
      const normalizedList = rawList
        .map(normalizeEmbedShape)
        .filter((embed) => embed && (embed.videoId || embed.configUrl || looksPlayableUrl(embed.iframeSrc)));
      if (!normalizedList.length) return null;

      const seen = new Set();
      const deduped = [];
      for (const embed of normalizedList) {
        const key = embedKey(embed);
        if (key && seen.has(key)) continue;
        if (key) seen.add(key);
        deduped.push(embed);
      }

      deduped.sort((a, b) => scoreEmbed(b) - scoreEmbed(a));

      if (collectMultiple) {
        const normalizeCount = (value) => {
          if (value == null) return null;
          const num = Number(value);
          if (!Number.isFinite(num) || num <= 0) return null;
          return Math.floor(num);
        };
        const maxCount =
          normalizeCount(maxResults) ||
          normalizeCount(limit) ||
          deduped.length;
        const topCandidates = deduped.slice(
          0,
          Math.max(1, Math.min(maxCount, deduped.length))
        );
        if (topCandidates.length > 1) {
          return { multipleEmbeds: true, embeds: topCandidates };
        }
        if (topCandidates.length === 1) {
          return topCandidates[0];
        }
        return null;
      }

      if (!probe) {
        // Fast path: return the single best candidate
        return deduped[0] || null;
      }

      // Optional probe path: verify a few candidates with extraction (slower)
      const successes = [];
      const maxProbe = Math.min(deduped.length, Math.max(1, Number(limit) || 1));
      for (let idx = 0; idx < maxProbe; idx++) {
        const candidate = deduped[idx];
        if (!candidate) continue;
        const key = embedKey(candidate);
        if (key && extractionCache.has(key)) {
          const cached = extractionCache.get(key);
          if (cached && cached.videoInfo) successes.push(cached);
          continue;
        }
        try {
          const videoInfo = await extractVideoInfoFromThirdPartyEmbed(candidate);
          if (videoInfo) {
            const enriched = enrichWithVideoInfo(candidate, videoInfo);
            successes.push(enriched);
            if (key) extractionCache.set(key, enriched);
            break; // one good hit is enough
          } else if (key) {
            extractionCache.set(key, null);
          }
        } catch (_) {
          if (key) extractionCache.set(key, null);
        }
      }
      return successes[0] || (deduped[0] || null);
    };

    // Execute script to find Vimeo iframes
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      args: [preferMultipleEmbeds],
      func: (includeHidden) => {
        console.log(" Searching for Vimeo embeds in page...");

        // Check for various types of Vimeo embeds
        const findAllVimeoEmbeds = () => {
          const allEmbeds = [];
          const parseOttDataFromScripts = () => {
            try {
              const scripts = Array.from(document.scripts || []);
              for (const scriptEl of scripts) {
                const text = scriptEl?.textContent || scriptEl?.innerText || '';
                if (!text || text.length < 32) continue;
                if (text.indexOf('window.OTTData') === -1) continue;
                const assignIndex = text.indexOf('window.OTTData');
                const braceIndex = text.indexOf('{', assignIndex);
                if (braceIndex === -1) continue;
                let depth = 0;
                let end = -1;
                for (let i = braceIndex; i < text.length; i++) {
                  const ch = text[i];
                  if (ch === '{') depth++;
                  else if (ch === '}') {
                    depth--;
                    if (depth === 0) {
                      end = i;
                      break;
                    }
                  }
                }
                if (end === -1) continue;
                const jsonSlice = text.slice(braceIndex, end + 1);
                try {
                  const parsed = JSON.parse(jsonSlice);
                  const cfgUrl = parsed?.config_url || parsed?.player?.config_url || null;
                  if (cfgUrl) {
                    return {
                      configUrl: cfgUrl,
                      videoId: parsed?.video?.id ? String(parsed.video.id) : null,
                      title: parsed?.video?.title || null,
                      thumbnail: parsed?.video?.thumbnail_url || null,
                    };
                  }
                } catch (parseError) {
                  console.warn(' Failed to parse OTTData script JSON:', parseError);
                }
              }
            } catch (err) {
              console.warn(' Error scanning scripts for OTTData:', err);
            }
            return null;
          };

          const resolveOttData = () => {
            try {
              if (window.OTTData && (window.OTTData.config_url || (window.OTTData.player && window.OTTData.player.config_url))) {
                const cfgUrl = window.OTTData.config_url || (window.OTTData.player && window.OTTData.player.config_url);
                if (typeof cfgUrl === 'string' && cfgUrl.includes('player.vimeo.com')) {
                  let vid = null;
                  try {
                    const u = new URL(cfgUrl);
                    const m = u.pathname.match(/\/video\/(\d+)/);
                    if (m && m[1]) vid = m[1];
                  } catch (_) {}
                  let thumb = null;
                  try {
                    const img = document.querySelector('img[src*="i.vimeocdn.com/video/"]') || document.querySelector('meta[property="og:image"][content]');
                    if (img) thumb = img.content || img.src || null;
                  } catch (_) {}
                  return {
                    source: 'ottdata',
                    configUrl: cfgUrl,
                    videoId: vid || (window.OTTData && window.OTTData.video && window.OTTData.video.id ? String(window.OTTData.video.id) : null),
                    title: window.OTTData && window.OTTData.video && window.OTTData.video.title ? String(window.OTTData.video.title) : null,
                    thumbnail: thumb,
                  };
                }
              }
            } catch (_) {}
            const scriptOtt = parseOttDataFromScripts();
            if (scriptOtt && scriptOtt.configUrl) {
              console.log(' Parsed OTTData config_url from scripts:', scriptOtt.configUrl);
              return {
                source: 'ottdata-script',
                configUrl: scriptOtt.configUrl,
                videoId: scriptOtt.videoId || null,
                title: scriptOtt.title || null,
                thumbnail: scriptOtt.thumbnail || null,
              };
            }
            return null;
          };

          const ottData = resolveOttData();
          const ottConfigUrl = ottData?.configUrl || null;

          const toPlainObject = (dataset) => {
            try { return Object.fromEntries(Object.entries(dataset || {})); } catch (_) { return {}; }
          };
          const parseVimeoId = (candidate) => {
            if (!candidate) return null;
            const str = String(candidate);
            const direct = str.match(/\/video\/(\d+)/);
            if (direct && direct[1]) return String(direct[1]);
            try {
              const url = new URL(str, document.baseURI);
              let m = url.pathname.match(/\/video\/(\d+)/);
              if (m && m[1]) return String(m[1]);
              m = url.pathname.match(/\/(\d{6,})($|\/)/);
              if (m && m[1]) return String(m[1]);
              for (const value of url.searchParams.values()) {
                const inner = String(value || '');
                const innerMatch = inner.match(/\/video\/(\d+)/) || inner.match(/\b(\d{6,})\b/);
                if (innerMatch && innerMatch[1]) return String(innerMatch[1]);
                try {
                  const nestedUrl = new URL(inner, document.baseURI);
                  const nestedMatch = nestedUrl.pathname.match(/\/video\/(\d+)/) || nestedUrl.pathname.match(/\/(\d{6,})($|\/)/);
                  if (nestedMatch && nestedMatch[1]) return String(nestedMatch[1]);
                } catch (_) {}
              }
            } catch (_) {
              const loose = str.match(/\b(\d{6,})\b/);
              if (loose && loose[1]) return String(loose[1]);
            }
            return null;
          };
          const parseHash = (candidate) => {
            if (!candidate) return null;
            try {
              const url = new URL(String(candidate), document.baseURI);
              const fromSearch = url.searchParams.get('h') || url.searchParams.get('hash');
              if (fromSearch && /^[0-9a-z]{6,}$/i.test(fromSearch)) return fromSearch;
              const segments = url.pathname.split('/').filter(Boolean);
              if (segments.length >= 2) {
                const maybeHash = segments[segments.length - 1];
                if (!/^\d+$/.test(maybeHash) && /^[0-9a-z]{6,}$/i.test(maybeHash)) return maybeHash;
              }
            } catch (_) {
              const loose = String(candidate).match(/\b([0-9a-z]{6,})\b/i);
              if (loose && loose[1] && !/^\d+$/.test(loose[1])) return loose[1];
            }
            return null;
          };
          const buildIframeEmbed = (iframe, typeHint) => {
            if (!iframe) return null;
            const rawSrc = iframe.getAttribute('src') || '';
            const unwrapProxySrc = (value) => {
              try {
                const url = new URL(String(value), document.baseURI);
                if (/player\.vimeo\.com\/static\/proxy\.html/i.test(url.pathname)) {
                  const proxyKeys = ['url', 'iframe', 'src', 'player', 'player_url'];
                  for (const key of proxyKeys) {
                    const nested = url.searchParams.get(key);
                    if (nested) return nested;
                  }
                }
              } catch (_) {}
              return value;
            };
            const normalizedSrc = unwrapProxySrc(rawSrc);
            const dataset = toPlainObject(iframe.dataset || {});
            const title = iframe.getAttribute('title') || iframe.getAttribute('aria-label') || null;
            const attrsToInspect = [
              'data-config-url',
              'data-config',
              'data-src',
              'data-url',
              'data-iframe',
              'data-player',
              'data-video',
              'data-vimeo-id',
              'data-embed-url',
            ];
            let inferredConfigUrl = null;
            let inferredEmbedUrl = null;
            let inferredId = null;
            let inferredHash = null;

            const considerCandidate = (value, keyHint = '') => {
              if (!value) return;
              const str = String(value);
              if (!inferredConfigUrl && (/config_url|player_config/i.test(str) || /config/i.test(keyHint))) {
                inferredConfigUrl = str;
              }
              if (!inferredId) {
                const candidateId = parseVimeoId(str);
                if (candidateId) inferredId = candidateId;
              }
              if (!inferredEmbedUrl && str.includes('player.vimeo.com')) {
                inferredEmbedUrl = str;
              }
              if (!inferredHash) {
                const candidateHash = parseHash(str);
                if (candidateHash) inferredHash = candidateHash;
              }
            };

            considerCandidate(normalizedSrc || rawSrc);
            if (normalizedSrc && normalizedSrc !== rawSrc) {
              considerCandidate(rawSrc);
            }
            const inspectUrl = (value) => {
              try {
                const url = new URL(String(value), document.baseURI);
                for (const [key, val] of url.searchParams.entries()) {
                  considerCandidate(val, key);
                }
              } catch (_) {}
            };
            inspectUrl(rawSrc);
            if (normalizedSrc && normalizedSrc !== rawSrc) {
              inspectUrl(normalizedSrc);
            }

            for (const name of attrsToInspect) {
              const attrVal = iframe.getAttribute(name);
              considerCandidate(attrVal, name);
            }

            for (const [key, value] of Object.entries(dataset)) {
              considerCandidate(value, key);
            }

            if (!inferredId && dataset) {
              const datasetId = dataset.vimeoId || dataset.videoId || dataset.clipId || dataset.clipid || dataset.videoid;
              if (datasetId && /^\d+$/.test(String(datasetId))) {
                inferredId = String(datasetId);
              }
            }

            if (!inferredEmbedUrl && inferredId) {
              inferredEmbedUrl = `https://player.vimeo.com/video/${inferredId}`;
            }

            if (!inferredHash) {
              inferredHash = parseHash(normalizedSrc) || parseHash(rawSrc) || parseHash(inferredEmbedUrl);
            }
            if (inferredEmbedUrl && inferredHash && !/[?&]h=/.test(inferredEmbedUrl)) {
              inferredEmbedUrl += inferredEmbedUrl.includes('?') ? `&h=${inferredHash}` : `?h=${inferredHash}`;
            }

            const finalConfigUrl = inferredConfigUrl || ottConfigUrl || null;
            const finalId = inferredId || null;
            if (!finalId && !finalConfigUrl) {
              return null;
            }

            return {
              type: typeHint || 'iframe',
              src: inferredEmbedUrl || normalizedSrc || rawSrc,
              rawSrc,
              vimeoId: finalId,
              configUrl: finalConfigUrl,
              title,
              hash: inferredHash || null,
              dataset,
            };
          };

          const isProbablyVisible = (el) => {
            try {
              const style = window.getComputedStyle(el);
              if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
              const r = el.getBoundingClientRect();
              if (!r || r.width < 160 || r.height < 90) return false; // small or zero
              if (r.bottom < 0 || r.right < 0 || r.top > (window.innerHeight || 0) || r.left > (window.innerWidth || 0)) return false;
              return true;
            } catch (_) { return true; }
          };

          // 1. Look for all standard Vimeo player iframes
          const playerIframes = document.querySelectorAll('iframe[src*="player.vimeo.com"]');
          for (const iframe of playerIframes) {
            if (!includeHidden && !isProbablyVisible(iframe)) continue;
            const entry = buildIframeEmbed(iframe, 'iframe');
            if (entry) {
              console.log(' Found standard Vimeo iframe:', entry.rawSrc || entry.src);
              allEmbeds.push(entry);
            }
          }

          // 2. Look for all iframes with vimeo.com in src (but not already found)
          const vimeoIframes = document.querySelectorAll(
            'iframe[src*="vimeo.com"]'
          );
          for (const iframe of vimeoIframes) {
            if (iframe.src.includes('player.vimeo.com')) continue;
            if (!includeHidden && !isProbablyVisible(iframe)) continue;
            const entry = buildIframeEmbed(iframe, 'iframe');
            if (entry) {
              console.log(' Found Vimeo iframe:', entry.rawSrc || entry.src);
              allEmbeds.push(entry);
            }
          }

          // 3. Look for window.playerConfig (loaded players)
          if (window.playerConfig && window.playerConfig.video && window.playerConfig.video.id) {
            try {
              const pc = window.playerConfig;
              const vid = String(pc.video.id);
              let embedUrl = `https://player.vimeo.com/video/${vid}`;
              try { if (pc.video.unlisted_hash && !/[?&]h=/.test(embedUrl)) embedUrl += `?h=${pc.video.unlisted_hash}`; } catch {}
              const cfgUrl = pc?.player?.config_url || pc?.config_refresh_url || null;
              console.log(' Found window.playerConfig:', vid, cfgUrl || '(no cfg)');
              allEmbeds.push({
                type: 'playerConfig',
                src: embedUrl,
                element: null,
                playerConfig: pc,
                configUrl: cfgUrl || null,
                vimeoId: vid,
                title: pc?.video?.title || null,
                thumbnail: pc?.video?.thumbnail_url || null,
              });
            } catch (_) {
              console.warn(' Failed to normalize window.playerConfig');
              allEmbeds.push({ type: 'playerConfig', src: window.location.href, element: null, playerConfig: window.playerConfig });
            }
          }

          if (ottData && ottData.configUrl) {
            let ottVid = ottData.videoId || null;
            if (!ottVid) {
              try {
                const u = new URL(ottData.configUrl);
                const m = u.pathname.match(/\/video\/(\d+)/);
                if (m && m[1]) ottVid = m[1];
              } catch (_) {}
            }
            const type = ottData.source || 'ottdata';
            if (!allEmbeds.some(e => (e.configUrl || e.config_url) === ottData.configUrl)) {
              allEmbeds.push({
                type,
                src: ottVid ? `https://player.vimeo.com/video/${ottVid}` : null,
                element: null,
                vimeoId: ottVid,
                configUrl: ottData.configUrl,
                title: ottData.title || null,
                thumbnail: ottData.thumbnail || null,
              });
            }
          }

          const pushDataForPlayerClips = (source, playlist) => {
            try {
              const rawClips = playlist && Array.isArray(playlist.clips) ? playlist.clips : [];
              if (!rawClips.length) return;
              const playlistData = playlist && playlist.playlist_data ? playlist.playlist_data : null;
              const playlistId = playlistData && playlistData.id != null ? String(playlistData.id) : null;
              const playlistTitle = playlistData && playlistData.title ? String(playlistData.title) : null;
              rawClips.forEach((clip, clipIndex) => {
                if (!clip) return;
                const isPending = clip.is_pending === true;
                if (isPending) return;
                const configUrl = clip.config_no_autoplay || clip.config || null;
                if (!configUrl) return;
                let vid = clip.id != null ? String(clip.id) : null;
                if (!vid) {
                  try {
                    const u = new URL(configUrl);
                    const m = u.pathname.match(/\/video\/(\d+)/);
                    if (m && m[1]) vid = String(m[1]);
                  } catch (_) {}
                }
                const clipTitleRaw = clip.title != null ? String(clip.title).trim() : '';
                const clipTitle = clipTitleRaw && clipTitleRaw.length > 0 ? clipTitleRaw : (playlistTitle || null);
                const thumb = clip.thumbnail || clip.thumbnail_url || null;
                const iframeCandidate = clip.embed_url || clip.embed_src || null;
                allEmbeds.push({
                  type: source || 'dataForPlayer',
                  src: iframeCandidate || (vid ? `https://player.vimeo.com/video/${vid}` : null),
                  element: null,
                  vimeoId: vid,
                  configUrl,
                  title: clipTitle || null,
                  thumbnail: thumb,
                  playlistId,
                  playlistTitle,
                  clipIndex,
                  isPending,
                });
              });
            } catch (_) {}
          };

          let playlist = null;
          try {
            if (window.dataForPlayer && typeof window.dataForPlayer === 'object') {
              playlist = window.dataForPlayer;
            }
          } catch (_) {}

          if (playlist && Array.isArray(playlist.clips) && playlist.clips.length > 0) {
            pushDataForPlayerClips('dataForPlayer', playlist);
          } else {
            try {
              const scripts = Array.from(document.scripts || []);
              for (const scriptEl of scripts) {
                const textContent = scriptEl?.textContent || scriptEl?.innerText || '';
                if (!textContent || textContent.indexOf('dataForPlayer') === -1) continue;
                const match = textContent.match(/dataForPlayer\s*=\s*({)/);
                if (!match) continue;
                const braceStart = match.index + match[0].indexOf('{');
                let depth = 0;
                let end = -1;
                for (let idx = braceStart; idx < textContent.length; idx++) {
                  const ch = textContent[idx];
                  if (ch === '{') depth++;
                  else if (ch === '}') {
                    depth--;
                    if (depth === 0) {
                      end = idx;
                      break;
                    }
                  }
                }
                if (end === -1) continue;
                const jsonString = textContent.slice(braceStart, end + 1);
                try {
                  const parsed = JSON.parse(jsonString);
                  if (parsed && Array.isArray(parsed.clips) && parsed.clips.length > 0) {
                    pushDataForPlayerClips('dataForPlayer-script', parsed);
                    break;
                  }
                } catch (_) {}
              }
            } catch (_) {}
          }

          // 3b. Detect Vimeo OTT/VHX embeds that surface a Vimeo video id
          try {
            if (window.VHX && window.VHX.config && typeof window.VHX.config.embed_url === 'string') {
              const u = String(window.VHX.config.embed_url);
              // Only trust embed_url if it directly references player.vimeo.com/video/<id>
              if (u.includes('player.vimeo.com/video/')) {
                let vid = null;
                try {
                  const v = new URL(u);
                  const m = v.pathname.match(/\/video\/(\d+)/);
                  if (m && m[1]) vid = m[1];
                } catch(_) {}
                if (vid) {
                  // Try to find a thumbnail on the page to enrich the preview
                  let thumb = null;
                  try {
                    const img = document.querySelector('img[src*="i.vimeocdn.com/video/"]') || document.querySelector('img[alt*="thumbnail" i]');
                    if (img && img.src) thumb = img.src;
                  } catch (_) {}
                  allEmbeds.push({ type: 'vhx', src: `https://player.vimeo.com/video/${vid}` , element: null, vimeoId: vid, thumbnail: thumb });
                }
              }
            }
          } catch (_) {}

          // 3c. As a heuristic, detect blob video from embed.vhx.tv and fallback to VHX block
          try {
            const videoEl = document.querySelector('video[src^="blob:https://embed.vhx.tv"], video');
            if (videoEl && window.VHX && window.VHX.config && window.VHX.config.embed_url) {
              const m2 = String(window.VHX.config.embed_url).match(/\/videos\/(\d+)/);
              if (m2 && m2[1]) {
                const vid2 = m2[1];
                if (!allEmbeds.some(e => (e.vimeoId || e.videoId) === vid2)) {
                  allEmbeds.push({ type: 'vhx', src: `https://player.vimeo.com/video/${vid2}`, element: null, vimeoId: vid2 });
                }
              }
            }
          } catch (_) {}

          // 4. Look for data attributes or other Vimeo indicators
          const vimeoElements = document.querySelectorAll(
            '[data-vimeo-id], [data-video-id*="vimeo"], .vimeo-player'
          );
          for (const element of vimeoElements) {
            const vimeoId = element.dataset.vimeoId || element.dataset.videoId;
            if (vimeoId) {
              console.log(" Found Vimeo data attribute:", vimeoId);
              allEmbeds.push({
                type: "data-attribute",
                src: window.location.href,
                element: element,
                vimeoId: vimeoId,
                configUrl: ottConfigUrl,
              });
            }
          }

          // 4b/4c. Only as a last resort, inspect generic vimeo links or JSON-LD if nothing real was found
          if (allEmbeds.length === 0) {
            try {
              const attrSelectors = [
                '[data-src*="vimeo.com"]',
                '[data-url*="vimeo.com"]',
                '[data-href*="vimeo.com"]',
                '[data-embed*="vimeo.com"]',
                '[data-iframe*="vimeo.com"]',
                '[data-video*="vimeo.com"]',
                '[data-video-url*="vimeo.com"]',
                'a[href*="vimeo.com"]',
                'button[data-target*="vimeo.com"], button[data-src*="vimeo.com"], button[data-url*="vimeo.com"]',
                'link[href*="vimeo.com"]',
                'meta[content*="vimeo.com"]',
              ].join(',');
              const nodes = Array.from(document.querySelectorAll(attrSelectors));
              const seen = new Set();
              const getAnyUrl = (el) => (
                el.getAttribute('data-src') ||
                el.getAttribute('data-url') ||
                el.getAttribute('data-href') ||
                el.getAttribute('data-embed') ||
                el.getAttribute('data-iframe') ||
                el.getAttribute('data-video-url') ||
                el.getAttribute('data-video') ||
                el.getAttribute('href') ||
                el.getAttribute('content') ||
                el.getAttribute('src') ||
                ''
              );
              for (const el of nodes) {
                const url = getAnyUrl(el);
                if (!url || typeof url !== 'string') continue;
                if (url.indexOf('vimeo.com') === -1) continue;
                if (seen.has(url)) continue;
                seen.add(url);
                let vid = null;
                try { const m = url.match(/\/video\/(\d+)/); if (m && m[1]) vid = String(m[1]); } catch (_) {}
                allEmbeds.push({ type: 'link-attr', src: url, element: el, vimeoId: vid });
              }
            } catch (_) {}

            try {
              const ldScripts = Array.from(document.querySelectorAll('script[type="application/ld+json"]'));
              for (const s of ldScripts) {
                const text = s?.textContent || s?.innerText || '';
                if (!text || text.length < 16) continue;
                try {
                  const json = JSON.parse(text);
                  const arr = Array.isArray(json) ? json : [json];
                  for (const obj of arr) {
                    const eu = obj && (obj.embedUrl || obj.embedURL || obj.contentUrl);
                    if (typeof eu === 'string' && eu.includes('player.vimeo.com')) {
                      let vid = null;
                      try { const m = eu.match(/\/video\/(\d+)/); if (m && m[1]) vid = String(m[1]); } catch (_) {}
                      allEmbeds.push({ type: 'jsonld', src: eu, element: null, vimeoId: vid });
                    }
                  }
                } catch (_) {}
              }
            } catch (_) {}
          }

          if (allEmbeds.length === 0) {
            console.log(" No Vimeo embeds found");
            return [];
          }

          return allEmbeds;
        };

        const embedInfos = findAllVimeoEmbeds();
        if (embedInfos.length > 0) {
          const processedEmbeds = embedInfos.map((embedInfo, index) => {
            let videoId = null;
            let iframeSrc = embedInfo.src;
            let title = null;

            if (embedInfo.type === "iframe" && embedInfo.src) {
              // Extract video ID from iframe src
              const videoIdMatch = embedInfo.src.match(/video\/(\d+)/);
              videoId = videoIdMatch ? videoIdMatch[1] : null;

              // Try to get title from iframe title attribute or nearby text
              if (embedInfo.element) {
                title =
                  embedInfo.element.title ||
                  embedInfo.element.getAttribute("aria-label");
                // If no title found, try to get title from nearby heading or container
                if (!title) {
                  const container = embedInfo.element.closest(
                    "div, section, article"
                  );
                  if (container) {
                    const heading = container.querySelector(
                      "h1, h2, h3, h4, h5, h6"
                    );
                    if (heading) {
                      title = heading.textContent.trim();
                    }
                  }
                }
              }
            } else if (
              embedInfo.type === "playerConfig" &&
              embedInfo.playerConfig
            ) {
              videoId = String(embedInfo.playerConfig.video.id);
              title = embedInfo.playerConfig.video.title || null;
            } else if (
              embedInfo.type === "data-attribute" &&
              embedInfo.vimeoId
            ) {
              videoId = embedInfo.vimeoId.replace(/\D/g, ""); // Extract numbers only
            } else if (
              embedInfo.type === "ottdata" ||
              embedInfo.type === "ottdata-script" ||
              embedInfo.type === "ott"
            ) {
              // Vimeo OTT (VHX) exposes a config_url containing the Vimeo clip id
              if (embedInfo.vimeoId) {
                videoId = String(embedInfo.vimeoId).replace(/\D/g, "");
              } else if (embedInfo.configUrl) {
                try {
                  const u = new URL(embedInfo.configUrl);
                  const m = u.pathname.match(/\/video\/(\d+)/);
                  if (m && m[1]) videoId = String(m[1]);
                } catch (_) {}
              }
              iframeSrc = embedInfo.src || (videoId ? `https://player.vimeo.com/video/${videoId}` : null);
            } else if (String(embedInfo.type || '').toLowerCase().startsWith('dataforplayer')) {
              if (embedInfo.vimeoId) {
                videoId = String(embedInfo.vimeoId).replace(/\D/g, "");
              } else if (embedInfo.configUrl) {
                try {
                  const u = new URL(embedInfo.configUrl);
                  const m = u.pathname.match(/\/video\/(\d+)/);
                  if (m && m[1]) videoId = String(m[1]);
                } catch (_) {}
              }
              iframeSrc = embedInfo.src || (videoId ? `https://player.vimeo.com/video/${videoId}` : null);
              if (!title && embedInfo.playlistTitle) {
                title = String(embedInfo.playlistTitle);
              }
            } else if (embedInfo.type === "vhx") {
              // VHX/Vimeo OTT surface a Vimeo numeric id in their embed_url
              videoId = (embedInfo.vimeoId || '').replace(/\D/g, "");
              iframeSrc = embedInfo.src || (videoId ? `https://player.vimeo.com/video/${videoId}` : null);
            }

            return {
              iframeSrc: iframeSrc,
              videoId: videoId,
              pageUrl: window.location.href,
              pageTitle: document.title,
              embedType: embedInfo.type,
              title: (embedInfo.title && embedInfo.title.trim()) || title || `Video ${index + 1}`,
              configUrl: embedInfo.configUrl || null,
              index: index,
              playlistTitle: embedInfo.playlistTitle || null,
              playlistId: embedInfo.playlistId || null,
              thumbnail: embedInfo.thumbnail || null,
              clipIndex: typeof embedInfo.clipIndex === 'number' ? embedInfo.clipIndex : null,
              isPending: embedInfo.isPending === true,
            };
          });

          // Filter out obviously invalid entries (no id and no configUrl)
          let filteredEmbeds = processedEmbeds.filter((e) => {
            if (e && e.isPending) return false;
            const hasId = !!(e && e.videoId);
            const hasCfg = !!(e && (e.configUrl || e.config_url));
            const hasVimeoSrc = !!(e && e.iframeSrc && String(e.iframeSrc).includes('vimeo.com'));
            if (!hasId && !hasCfg && !hasVimeoSrc) return false;
            return true;
          });

          // De-duplicate by configUrl or videoId keeping highest-scoring entry
          try {
            const norm = (val) => String(val || '').toLowerCase();
            const score = (e) => {
              const type = norm(e?.embedType || e?.type);
              let s = 0;
              if (e && (e.configUrl || e.config_url)) s += 4;
              if (type.startsWith('ott')) s += 3;
              if (type.startsWith('dataforplayer')) s += 3;
              if (type.startsWith('playerconfig')) s += 2;
              if (type.startsWith('vhx')) s += 1;
              return s;
            };
            const bestByKey = new Map();
            for (const e of filteredEmbeds) {
              const key = (e.configUrl || e.config_url) ? `cfg:${e.configUrl || e.config_url}` : (e.videoId ? `id:${e.videoId}` : (e.iframeSrc ? `src:${e.iframeSrc}` : Math.random().toString()));
              const prev = bestByKey.get(key);
              if (!prev || score(e) > score(prev)) bestByKey.set(key, e);
            }
            filteredEmbeds = Array.from(bestByKey.values());

            // Prefer OTT/OTTData embeds (with configUrl) first so single-embed paths pick the most useful one
            filteredEmbeds.sort((a, b) => score(b) - score(a));
          } catch (_) {}

          try {
            console.log(` Found ${filteredEmbeds.length} Vimeo embed(s):`, {
              types: filteredEmbeds.map(e => e?.embedType || e?.type || 'unknown').slice(0, 5),
              hasCfg: filteredEmbeds.map(e => !!(e?.configUrl || e?.config_url)).slice(0, 5),
              ids: filteredEmbeds.map(e => e?.videoId || null).slice(0, 5),
              titles: filteredEmbeds.map(e => e?.title || null).slice(0, 3),
            });
          } catch (_) {}
          return filteredEmbeds;
        }

        return [];
      },
    });

    if (
      results &&
      results[0] &&
      results[0].result &&
      results[0].result.length > 0
    ) {
      const rawEmbeds = results[0].result || [];
      try { console.log(` Found ${rawEmbeds.length} Vimeo embed(s):`, rawEmbeds); } catch (_) {}

      // If we're on a third-party page and only plain iframes were found (no config/playlist info),
      // do NOT return early. Continue to deep per-frame scan to surface dataForPlayer/playerConfig.
      const onlyPlainIframes = (() => {
        try {
          return rawEmbeds.every((e) => {
            const t = String(e?.embedType || e?.type || '').toLowerCase();
            const hasCfg = !!(e?.configUrl || e?.config_url);
            const hasPlaylist = !!(e?.playlistId != null);
            const isDpf = t.startsWith('dataforplayer');
            return !hasCfg && !hasPlaylist && !isDpf;
          });
        } catch (_) { return false; }
      })();

      if (!(preferMultipleEmbeds && onlyPlainIframes)) {
        const selection = await finalizeEmbedSelection(
          rawEmbeds,
          selectionOptionsFor(rawEmbeds.length)
        );
        if (selection) {
          try {
            if (selection.multipleEmbeds && Array.isArray(selection.embeds)) {
              console.log(` [FIND] Returning ${selection.embeds.length} refined embed option(s)`);
            } else {
              console.log(' [FIND] Returning single refined embed option');
            }
          } catch (_) {}
          return selection;
        }
      } else {
        try { console.log(' [FIND] Only plain iframes detected; proceeding to deep per-frame scan for playlist/config'); } catch (_) {}
      }
    }

    // If no embed found immediately, wait and try again for dynamic content
    console.log(
      " No embed found immediately (or only plain iframes), waiting for dynamic content..."
    );
    await new Promise((resolve) => setTimeout(resolve, 2000));

    // Try again after waiting
    const retryResults = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func: () => {
        console.log(" Retrying Vimeo embed search...");

        const allEmbeds = [];

        // Look for all iframes
        const toPlain = (dataset) => { try { return Object.fromEntries(Object.entries(dataset || {})); } catch (_) { return {}; } };
        const parseId = (value) => {
          if (!value) return null;
          const str = String(value);
          const direct = str.match(/\/video\/(\d+)/);
          if (direct && direct[1]) return String(direct[1]);
          try {
            const url = new URL(str, document.baseURI);
            let m = url.pathname.match(/\/video\/(\d+)/);
            if (m && m[1]) return String(m[1]);
            m = url.pathname.match(/\/(\d{6,})($|\/)/);
            if (m && m[1]) return String(m[1]);
            for (const val of url.searchParams.values()) {
              const inner = String(val || '');
              const innerMatch = inner.match(/\/video\/(\d+)/) || inner.match(/\b(\d{6,})\b/);
              if (innerMatch && innerMatch[1]) return String(innerMatch[1]);
              try {
                const nested = new URL(inner, document.baseURI);
                const nestedMatch = nested.pathname.match(/\/video\/(\d+)/) || nested.pathname.match(/\/(\d{6,})($|\/)/);
                if (nestedMatch && nestedMatch[1]) return String(nestedMatch[1]);
              } catch (_) {}
            }
          } catch (_) {
            const loose = str.match(/\b(\d{6,})\b/);
            if (loose && loose[1]) return String(loose[1]);
          }
          return null;
        };
        const parseHash = (value) => {
          if (!value) return null;
          try {
            const url = new URL(String(value), document.baseURI);
            const h = url.searchParams.get('h') || url.searchParams.get('hash');
            if (h && /^[0-9a-z]{6,}$/i.test(h) && !/^\d+$/.test(h)) return h;
            const segs = url.pathname.split('/').filter(Boolean);
            if (segs.length >= 2) {
              const maybe = segs[segs.length - 1];
              if (/^[0-9a-z]{6,}$/i.test(maybe) && !/^\d+$/.test(maybe)) return maybe;
            }
          } catch (_) {
            const loose = String(value).match(/\b([0-9a-z]{6,})\b/i);
            if (loose && loose[1] && !/^\d+$/.test(loose[1])) return loose[1];
          }
          return null;
        };
        const buildEntry = (iframe) => {
          if (!iframe) return null;
          const rawSrc = iframe.getAttribute('src') || '';
          const unwrapProxy = (value) => {
            try {
              const url = new URL(String(value), document.baseURI);
              if (/player\.vimeo\.com\/static\/proxy\.html/i.test(url.pathname)) {
                const proxyKeys = ['url', 'iframe', 'src', 'player', 'player_url'];
                for (const key of proxyKeys) {
                  const nested = url.searchParams.get(key);
                  if (nested) return nested;
                }
              }
            } catch (_) {}
            return value;
          };
          const normalizedSrc = unwrapProxy(rawSrc);
          const dataset = toPlain(iframe.dataset || {});
          let inferredId = parseId(normalizedSrc) || parseId(rawSrc);
          let inferredHash = parseHash(normalizedSrc) || parseHash(rawSrc);
          let inferredEmbed = null;
          let inferredConfig = null;

          const consider = (candidate, keyHint = '') => {
            if (!candidate) return;
            const str = String(candidate);
            if (!inferredId) {
              const cid = parseId(str);
              if (cid) inferredId = cid;
            }
            if (!inferredHash) {
              const ch = parseHash(str);
              if (ch) inferredHash = ch;
            }
            if (!inferredEmbed && str.includes('player.vimeo.com')) inferredEmbed = str;
            if (!inferredConfig && (/config/i.test(keyHint) || /config_url|player_config/i.test(str))) inferredConfig = str;
          };

          const inspectUrl = (value) => {
            try {
              const url = new URL(String(value), document.baseURI);
              for (const [key, val] of url.searchParams.entries()) {
                consider(val, key);
              }
            } catch (_) {}
          };

          inspectUrl(rawSrc);
          if (normalizedSrc && normalizedSrc !== rawSrc) inspectUrl(normalizedSrc);

          const attrNames = ['data-config-url','data-config','data-src','data-url','data-player','data-video','data-embed-url','data-iframe'];
          for (const name of attrNames) {
            consider(iframe.getAttribute(name) || '', name);
          }
          for (const [key, val] of Object.entries(dataset)) {
            consider(val, key);
          }

          if (!inferredId) {
            const dsId = dataset.vimeoId || dataset.videoId || dataset.clipId || dataset.clipid || dataset.videoid;
            if (dsId && /^\d+$/.test(String(dsId))) inferredId = String(dsId);
          }

          if (!inferredEmbed && inferredId) inferredEmbed = `https://player.vimeo.com/video/${inferredId}`;
          if (!inferredEmbed && normalizedSrc) inferredEmbed = normalizedSrc;
          if (!inferredEmbed && rawSrc) inferredEmbed = rawSrc;
          if (inferredEmbed && inferredHash && !/[?&]h=/.test(inferredEmbed)) {
            inferredEmbed += inferredEmbed.includes('?') ? `&h=${inferredHash}` : `?h=${inferredHash}`;
          }

          const finalConfig = inferredConfig || null;
          const finalId = inferredId || null;
          if (!finalId && !finalConfig) return null;

          return {
            iframeSrc: inferredEmbed,
            rawSrc,
            videoId: finalId,
            pageUrl: window.location.href,
            pageTitle: document.title,
            embedType: 'iframe-retry',
            title: iframe.getAttribute('title') || iframe.getAttribute('aria-label') || `Video ${allEmbeds.length + 1}`,
            index: allEmbeds.length,
            configUrl: finalConfig,
            hash: inferredHash || null,
          };
        };

        const iframes = document.querySelectorAll('iframe[src*="player.vimeo.com"], iframe[src*="vimeo.com"]');
        for (const iframe of iframes) {
          const entry = buildEntry(iframe);
          if (entry) {
            allEmbeds.push(entry);
          }
        }

        if (
          window.playerConfig &&
          window.playerConfig.video &&
          window.playerConfig.video.id
        ) {
          allEmbeds.push({
            iframeSrc: window.location.href,
            videoId: String(window.playerConfig.video.id),
            pageUrl: window.location.href,
            pageTitle: document.title,
            embedType: "playerConfig-retry",
            title: window.playerConfig.video.title || "Current Video",
            index: allEmbeds.length,
          });
        }

        // Retry: read OTTData in MAIN world if present
        try {
          if (window.OTTData && (window.OTTData.config_url || (window.OTTData.player && window.OTTData.player.config_url))) {
            const cfgUrl = window.OTTData.config_url || (window.OTTData.player && window.OTTData.player.config_url);
            if (typeof cfgUrl === 'string' && cfgUrl.includes('player.vimeo.com')) {
              let vid = null;
              try {
                const u = new URL(cfgUrl);
                const m = u.pathname.match(/\/video\/(\d+)/);
                if (m && m[1]) vid = m[1];
              } catch (_) {}
              allEmbeds.push({
                iframeSrc: vid ? `https://player.vimeo.com/video/${vid}` : null,
                videoId: vid,
                pageUrl: window.location.href,
                pageTitle: document.title,
                embedType: 'ottdata-retry',
                title: (window.OTTData && window.OTTData.video && window.OTTData.video.title) || `Video ${allEmbeds.length + 1}`,
                index: allEmbeds.length,
                configUrl: cfgUrl,
              });
            }
          }
        } catch (_) {}

        return allEmbeds;
      },
    });

    if (
      retryResults &&
      retryResults[0] &&
      retryResults[0].result &&
      retryResults[0].result.length > 0
    ) {
      const raw = retryResults[0].result || [];
      try {
        console.log(" [FIND] Retry raw count:", raw.length, { sample: raw.slice(0, 2) });
      } catch (_) {}
      // Normalize shape to { iframeSrc, videoId, embedType, ... }
      let embeds = raw.map((e, i) => {
        const rawSrc = e?.rawSrc || e?.iframeSrc || e?.src || null;
        let resolvedSrc = e?.src || e?.iframeSrc || rawSrc || null;
        let vid = e?.vimeoId || e?.videoId || null;
        if (!vid && resolvedSrc) {
          try { const m = String(resolvedSrc).match(/\/video\/(\d+)/); if (m && m[1]) vid = m[1]; } catch (_) {}
        }
        if (!vid && rawSrc) {
          try { const m = String(rawSrc).match(/\/video\/(\d+)/); if (m && m[1]) vid = m[1]; } catch (_) {}
        }
        let hash = e?.hash || null;
        if (!hash && resolvedSrc) {
          try { const u = new URL(resolvedSrc, tab.url); const h = u.searchParams.get('h'); if (h && /^[0-9a-z]{6,}$/i.test(h) && !/^\d+$/.test(h)) hash = h; } catch (_) {}
        }
        if (!resolvedSrc && vid) {
          resolvedSrc = `https://player.vimeo.com/video/${vid}`;
          if (hash) {
            resolvedSrc += `?h=${hash}`;
          }
        }
        return {
          iframeSrc: resolvedSrc,
          rawSrc,
          videoId: vid ? String(vid) : null,
          pageUrl: tab.url,
          pageTitle: null,
          embedType: e?.type || 'iframe',
          title: e?.title || `Video ${i + 1}`,
          index: i,
          configUrl: e?.configUrl || null,
          hash: hash || null,
        };
      }).filter((e) => !!(e.videoId || e.configUrl || (e.iframeSrc && e.iframeSrc.includes('vimeo.com'))));

      console.log(
        ` Found ${embeds.length} Vimeo embed(s) after retry:`,
        embeds
      );

      // If only plain iframes, proceed to deep scan; else return selection
      const onlyPlainIframes = (() => {
        try {
          return embeds.every((e) => {
            const t = String(e?.embedType || e?.type || '').toLowerCase();
            const hasCfg = !!(e?.configUrl || e?.config_url);
            const hasPlaylist = !!(e?.playlistId != null);
            const isDpf = t.startsWith('dataforplayer');
            return !hasCfg && !hasPlaylist && !isDpf;
          });
        } catch (_) { return false; }
      })();

      if (!(preferMultipleEmbeds && onlyPlainIframes)) {
        const retrySelection = await finalizeEmbedSelection(
          embeds,
          selectionOptionsFor(embeds.length)
        );
        if (retrySelection) {
          try {
            if (retrySelection.multipleEmbeds && Array.isArray(retrySelection.embeds)) {
              console.log(` [FIND] Returning ${retrySelection.embeds.length} refined retry embed option(s)`);
            } else {
              console.log(' [FIND] Returning single refined retry embed option');
            }
          } catch (_) {}
          return retrySelection;
        }
      } else {
        try { console.log(' [FIND] Retry found only plain iframes; proceeding to deep per-frame scan'); } catch (_) {}
      }
      // No embeds found on retry; continue to deep scan below
    }

    console.log(" No Vimeo embed found on page after retry");

    // Deep scan: check all frames (MAIN world) for OTTData/playerConfig/iframes
    try {
      const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
      const frameIds = (frames || []).map(f => f.frameId).filter((id) => typeof id === 'number');
      try { console.log(" [FIND] Frames discovered:", (frames || []).map(f => ({ id: f.frameId, url: f.url })).slice(0, 6)); } catch (_) {}
      if (frameIds.length) {
        console.log(` Scanning ${frameIds.length} frame(s) for Vimeo embeds...`);
        const perFrame = await Promise.all(frameIds.map(async (fid) => {
          try {
            const r = await chrome.scripting.executeScript({
              target: { tabId: tab.id, frameIds: [fid] },
              world: 'MAIN',
              func: () => {
                try {
                  const results = [];
                  // Prefer playerConfig if present
                  if (window.playerConfig && window.playerConfig.video && window.playerConfig.video.id) {
                    results.push({
                      type: 'playerConfig',
                      src: window.location.href,
                      element: null,
                      playerConfig: window.playerConfig,
                    });
                  }

                  // Detect dataForPlayer playlist (Vimeo events/playlists) in this frame
                  try {
                    const dpf = (window && window.dataForPlayer) || null;
                    if (dpf && Array.isArray(dpf.clips) && dpf.clips.length > 0) {
                      const pId = dpf?.playlist_data && dpf.playlist_data.id != null ? String(dpf.playlist_data.id) : null;
                      const pTitle = dpf?.playlist_data?.title || null;
                      for (let i = 0; i < dpf.clips.length; i++) {
                        const clip = dpf.clips[i];
                        if (!clip || clip.is_pending === true) continue;
                        const cfg = clip.config_no_autoplay || clip.config || null;
                        if (!cfg) continue;
                        let vid = clip.id != null ? String(clip.id) : null;
                        if (!vid) {
                          try { const u = new URL(cfg); const m = u.pathname.match(/\/video\/(\d+)/); if (m && m[1]) vid = String(m[1]); } catch (_) {}
                        }
                        const title = (clip.title && String(clip.title).trim()) || pTitle || null;
                        const thumb = clip.thumbnail || clip.thumbnail_url || null;
                        results.push({ type: 'dataForPlayer', src: vid ? `https://player.vimeo.com/video/${vid}` : null, vimeoId: vid, configUrl: cfg, title, thumbnail: thumb, playlistId: pId, playlistTitle: pTitle, clipIndex: i });
                      }
                    }
                  } catch (_) {}

                  // Parse dataForPlayer from inline scripts (brace counting) if window.dataForPlayer not accessible
                  try {
                    const scripts = Array.from(document.scripts || []);
                    for (const el of scripts) {
                      const t = el?.textContent || el?.innerText || '';
                      if (!t || t.indexOf('dataForPlayer') === -1) continue;
                      const start = t.match(/dataForPlayer\s*=\s*({)/);
                      if (!start) continue;
                      const brace = start.index + start[0].indexOf('{');
                      let d = 0, end = -1;
                      for (let i = brace; i < t.length; i++) { const ch = t[i]; if (ch === '{') d++; else if (ch === '}') { d--; if (d === 0) { end = i; break; } } }
                      if (end !== -1) {
                        try {
                          const parsed = JSON.parse(t.slice(brace, end + 1));
                          if (parsed && Array.isArray(parsed.clips) && parsed.clips.length > 0) {
                            const pId = parsed?.playlist_data && parsed.playlist_data.id != null ? String(parsed.playlist_data.id) : null;
                            const pTitle = parsed?.playlist_data?.title || null;
                            parsed.clips.forEach((clip, i) => {
                              if (!clip || clip.is_pending === true) return;
                              const cfg = clip.config_no_autoplay || clip.config || null;
                              if (!cfg) return;
                              let vid = clip.id != null ? String(clip.id) : null;
                              if (!vid) { try { const u = new URL(cfg); const m = u.pathname.match(/\/video\/(\d+)/); if (m && m[1]) vid = String(m[1]); } catch (_) {} }
                              const title = (clip.title && String(clip.title).trim()) || pTitle || null;
                              const thumb = clip.thumbnail || clip.thumbnail_url || null;
                              results.push({ type: 'dataForPlayer-script', src: vid ? `https://player.vimeo.com/video/${vid}` : null, vimeoId: vid, configUrl: cfg, title, thumbnail: thumb, playlistId: pId, playlistTitle: pTitle, clipIndex: i });
                            });
                            // First playlist parsed is usually sufficient
                            break;
                          }
                        } catch (_) {}
                      }
                    }
                  } catch (_) {}
                  // Parse OTTData from this frame's inline scripts
                  try {
                    const scripts = Array.from(document.scripts || []);
                    for (const el of scripts) {
                      const t = el?.textContent || el?.innerText || '';
                      const idx = t.indexOf('window.OTTData');
                      if (idx === -1) continue;
                      const brace = t.indexOf('{', idx);
                      if (brace === -1) continue;
                      let d = 0, end = -1;
                      for (let i = brace; i < t.length; i++) {
                        const ch = t[i];
                        if (ch === '{') d++; else if (ch === '}') { d--; if (d === 0) { end = i; break; } }
                      }
                      if (end !== -1) {
                        try {
                          const parsed = JSON.parse(t.slice(brace, end + 1));
                          const cfgUrl = parsed?.config_url || parsed?.player?.config_url || null;
                          if (cfgUrl) {
                            let vid = null;
                            try { const u = new URL(cfgUrl); const m = u.pathname.match(/\/video\/(\d+)/); if (m && m[1]) vid = m[1]; } catch {}
                            results.push({ type: 'ottdata-script', src: vid ? `https://player.vimeo.com/video/${vid}` : null, vimeoId: vid, configUrl: cfgUrl, title: parsed?.video?.title || null });
                            break; // first hit is good enough
                          }
                        } catch {}
                      }
                    }
                  } catch {}
                  // Regular iframe detection in this frame
                  try {
                    const toPlain = (dataset) => { try { return Object.fromEntries(Object.entries(dataset || {})); } catch (_) { return {}; } };
                    const parseId = (value) => {
                      if (!value) return null;
                      const str = String(value);
                      const direct = str.match(/\/video\/(\d+)/);
                      if (direct && direct[1]) return String(direct[1]);
                      try {
                        const url = new URL(str, document.baseURI);
                        let m = url.pathname.match(/\/video\/(\d+)/);
                        if (m && m[1]) return String(m[1]);
                        m = url.pathname.match(/\/(\d{6,})($|\/)/);
                        if (m && m[1]) return String(m[1]);
                        for (const val of url.searchParams.values()) {
                          const inner = String(val || '');
                          const innerMatch = inner.match(/\/video\/(\d+)/) || inner.match(/\b(\d{6,})\b/);
                          if (innerMatch && innerMatch[1]) return String(innerMatch[1]);
                          try {
                            const nested = new URL(inner, document.baseURI);
                            const nestedMatch = nested.pathname.match(/\/video\/(\d+)/) || nested.pathname.match(/\/(\d{6,})($|\/)/);
                            if (nestedMatch && nestedMatch[1]) return String(nestedMatch[1]);
                          } catch (_) {}
                        }
                      } catch (_) {
                        const loose = str.match(/\b(\d{6,})\b/);
                        if (loose && loose[1]) return String(loose[1]);
                      }
                      return null;
                    };
                    const parseHash = (value) => {
                      if (!value) return null;
                      try {
                        const url = new URL(String(value), document.baseURI);
                        const h = url.searchParams.get('h') || url.searchParams.get('hash');
                        if (h && /^[0-9a-z]{6,}$/i.test(h) && !/^\d+$/.test(h)) return h;
                        const segs = url.pathname.split('/').filter(Boolean);
                        if (segs.length >= 2) {
                          const maybe = segs[segs.length - 1];
                          if (/^[0-9a-z]{6,}$/i.test(maybe) && !/^\d+$/.test(maybe)) return maybe;
                        }
                      } catch (_) {
                        const loose = String(value).match(/\b([0-9a-z]{6,})\b/i);
                        if (loose && loose[1] && !/^\d+$/.test(loose[1])) return loose[1];
                      }
                      return null;
                    };
                    const buildIframe = (iframe) => {
                      if (!iframe) return null;
                      const rawSrc = iframe.getAttribute('src') || '';
                      const unwrapProxy = (value) => {
                        try {
                          const url = new URL(String(value), document.baseURI);
                          if (/player\.vimeo\.com\/static\/proxy\.html/i.test(url.pathname)) {
                            const proxyKeys = ['url', 'iframe', 'src', 'player', 'player_url'];
                            for (const key of proxyKeys) {
                              const nested = url.searchParams.get(key);
                              if (nested) return nested;
                            }
                          }
                        } catch (_) {}
                        return value;
                      };
                      const normalizedSrc = unwrapProxy(rawSrc);
                      const dataset = toPlain(iframe.dataset || {});
                      let inferredId = parseId(normalizedSrc) || parseId(rawSrc);
                      let inferredHash = parseHash(normalizedSrc) || parseHash(rawSrc);
                      let inferredConfig = null;
                      let inferredEmbed = null;
                      const rawLooksLikeEvent = /\/event\//i.test(String(rawSrc || ''));
                      const consider = (candidate, keyHint = '') => {
                        if (!candidate) return;
                        const str = String(candidate);
                        if (!inferredId) {
                          const cid = parseId(str);
                          if (cid) inferredId = cid;
                        }
                        if (!inferredHash) {
                          const ch = parseHash(str);
                          if (ch) inferredHash = ch;
                        }
                        if (!inferredEmbed && str.includes('player.vimeo.com')) inferredEmbed = str;
                        if (!inferredConfig && (/config/i.test(keyHint) || /config_url|player_config/i.test(str))) inferredConfig = str;
                      };

                      const inspectUrl = (value) => {
                        try {
                          const url = new URL(String(value), document.baseURI);
                          for (const [key, val] of url.searchParams.entries()) {
                            consider(val, key);
                          }
                        } catch (_) {}
                      };

                      inspectUrl(rawSrc);
                      if (normalizedSrc && normalizedSrc !== rawSrc) inspectUrl(normalizedSrc);

                      const attrNames = ['data-config-url','data-config','data-src','data-url','data-player','data-video','data-embed-url','data-iframe'];
                      for (const name of attrNames) {
                        consider(iframe.getAttribute(name) || '', name);
                      }
                      for (const [key, val] of Object.entries(dataset)) {
                        consider(val, key);
                      }

                      if (!inferredId) {
                        const dsId = dataset.vimeoId || dataset.videoId || dataset.clipId || dataset.clipid || dataset.videoid;
                        if (dsId && /^\d+$/.test(String(dsId))) {
                          inferredId = String(dsId);
                        }
                      }

                      // Prefer preserving event/embed URLs to keep playlist context
                      if (!inferredEmbed && rawLooksLikeEvent && rawSrc) {
                        inferredEmbed = rawSrc;
                      }
                      if (!inferredEmbed && inferredId) {
                        inferredEmbed = `https://player.vimeo.com/video/${inferredId}`;
                      }
                      if (!inferredEmbed && normalizedSrc) inferredEmbed = normalizedSrc;
                      if (!inferredEmbed && rawSrc) inferredEmbed = rawSrc;
                      if (inferredEmbed && inferredHash && !/[?&]h=/.test(inferredEmbed)) {
                        inferredEmbed += inferredEmbed.includes('?') ? `&h=${inferredHash}` : `?h=${inferredHash}`;
                      }

                      const finalConfig = inferredConfig || null;
                      const finalId = inferredId || null;
                      if (!finalId && !finalConfig) return null;

                      return {
                        type: 'iframe',
                        src: inferredEmbed,
                        rawSrc,
                        vimeoId: finalId,
                        configUrl: finalConfig,
                        hash: inferredHash || null,
                        dataset,
                        title: iframe.getAttribute('title') || iframe.getAttribute('aria-label') || null,
                      };
                    };
                    const ifr1 = document.querySelectorAll('iframe[src*="player.vimeo.com"]');
                    for (const iframe of ifr1) {
                      const entry = buildIframe(iframe);
                      if (entry) results.push(entry);
                    }
                    const ifr2 = document.querySelectorAll('iframe[src*="vimeo.com"]');
                    for (const iframe of ifr2) {
                      if (!iframe.src.includes('player.vimeo.com')) {
                        const entry = buildIframe(iframe);
                        if (entry) results.push(entry);
                      }
                    }
                  } catch {}
                  return results;
                } catch { return []; }
              },
            });
            const res = Array.isArray(r) ? (r[0]?.result || []) : [];
            try { console.log(' [FIND] Per-frame scan result count:', res.length, 'for frame', fid); } catch (_) {}
            return res;
          } catch { return []; }
        }));
        const collected = [].concat(...perFrame);
        if (collected.length) {
          console.log(` Found ${collected.length} Vimeo embed(s) in frames.`);
          try {
            const sample = collected[0];
            const keys = sample && typeof sample === 'object' ? Object.keys(sample) : [];
            console.log(' [FIND] First frame raw entry keys:', keys, 'hasPlayerConfig:', !!(sample && sample.playerConfig));
            if (sample && sample.playerConfig && sample.playerConfig.video) {
              console.log(' [FIND] PlayerConfig sample video id/title:', sample.playerConfig.video.id, sample.playerConfig.video.title);
            }
            if (sample && sample.configUrl) {
              console.log(' [FIND] Raw entry configUrl:', sample.configUrl);
            }
            if (sample && sample.src) {
              console.log(' [FIND] Raw entry src:', sample.src);
            }
          } catch (_) {}
          // Prefer OTTData embeds
          try {
            collected.sort((a, b) => {
              const sc = (e) => {
                let s = 0; const t = String(e?.type || '').toLowerCase();
                if (e.configUrl) s += 4; if (t.startsWith('ott')) s += 3; if (t.startsWith('dataforplayer')) s += 3; if (t.startsWith('playerconfig')) s += 2; if (t.startsWith('vhx')) s += 1; return s;
              }; return sc(b) - sc(a);
            });
          } catch {}
          let embeds = collected.map((e, i) => {
            const playerConfigId = (e && e.playerConfig && e.playerConfig.video && e.playerConfig.video.id != null)
              ? String(e.playerConfig.video.id)
              : null;
            const srcCandidate = e?.src || e?.iframeSrc || null;
            const rawSrc = e?.rawSrc || null;
            const deriveIdFrom = (value) => {
              if (!value) return null;
              try {
                const str = String(value);
                let m = str.match(/\/video\/(\d+)/);
                if (m && m[1]) return m[1];
                const url = new URL(str, tab.url);
                m = url.pathname.match(/\/video\/(\d+)/);
                if (m && m[1]) return m[1];
                m = url.pathname.match(/\/(\d{6,})($|\/)/);
                if (m && m[1]) return m[1];
              } catch (_) {}
              return null;
            };
            const derivedIdFromSrc = deriveIdFrom(srcCandidate) || deriveIdFrom(rawSrc);
            const videoId = (e?.vimeoId || playerConfigId || derivedIdFromSrc) || null;
            const pcTitle = (e && e.playerConfig && e.playerConfig.video && e.playerConfig.video.title) || null;
            const title = e.title || pcTitle || `Video ${i + 1}`;
            const cfgUrlFromPc = (e && e.playerConfig && e.playerConfig.player && e.playerConfig.player.config_url)
              ? String(e.playerConfig.player.config_url)
              : null;
            let hash = e?.hash || null;
            const resolveHash = (value) => {
              if (!value) return null;
              try {
                const url = new URL(String(value), tab.url);
                const h = url.searchParams.get('h') || url.searchParams.get('hash');
                if (h && /^[0-9a-z]{6,}$/i.test(h) && !/^\d+$/.test(h)) return h;
                const segs = url.pathname.split('/').filter(Boolean);
                if (segs.length >= 2) {
                  const maybe = segs[segs.length - 1];
                  if (/^[0-9a-z]{6,}$/i.test(maybe) && !/^\d+$/.test(maybe)) return maybe;
                }
              } catch (_) {}
              return null;
            };
            if (!hash) hash = resolveHash(srcCandidate) || resolveHash(rawSrc);
            let iframeSrc = srcCandidate || rawSrc || null;
            if (!iframeSrc && videoId) {
              iframeSrc = `https://player.vimeo.com/video/${videoId}`;
            }
            if (iframeSrc && hash && !/[?&]h=/.test(iframeSrc)) {
              iframeSrc += iframeSrc.includes('?') ? `&h=${hash}` : `?h=${hash}`;
            }

            return {
              iframeSrc,
              rawSrc,
              videoId,
              pageUrl: tab.url,
              pageTitle: null,
              embedType: e?.type,
              title,
              index: i,
              configUrl: e?.configUrl || cfgUrlFromPc || null,
              playlistTitle: e?.playlistTitle || null,
              playlistId: e?.playlistId || null,
              thumbnail: e?.thumbnail || null,
              clipIndex: typeof e?.clipIndex === 'number' ? e.clipIndex : null,
              isPending: e?.isPending === true,
              hash: hash || null,
            };
          });
          // Drop only entries that provide no useful identifiers at all
          embeds = embeds.filter((e) => {
            if (!e) return false;
            if (e.videoId || e.configUrl) return true;
            const src = String(e.iframeSrc || '');
            if (src.includes('vimeo.com')) return true;
            return false;
          });
          // De-duplicate by configUrl or id, keep highest preference (ott/config > playerConfig > others)
          try {
            const score = (e) => {
              const t = String(e?.embedType || '').toLowerCase();
              let s = 0; if (e.configUrl) s += 4; if (t.startsWith('ott')) s += 3; if (t.startsWith('playerconfig')) s += 2; if (t.startsWith('vhx')) s += 1; return s;
            };
            const bestByKey = new Map();
            for (const e of embeds) {
              const key = e.configUrl ? `cfg:${e.configUrl}` : (e.videoId ? `id:${e.videoId}` : (e.iframeSrc ? `src:${e.iframeSrc}` : Math.random().toString()));
              const prev = bestByKey.get(key);
              if (!prev || score(e) > score(prev)) bestByKey.set(key, e);
            }
            embeds = Array.from(bestByKey.values());
            embeds.sort((a, b) => score(b) - score(a));
          } catch {}

          const deepSelection = await finalizeEmbedSelection(
            embeds,
            selectionOptionsFor(embeds.length)
          );
          // If we are on a 3rdparty host with a playlist, prefer the currently selected clip
          let finalized = deepSelection;
          try {
            const looksLikePlaylist = Array.isArray(embeds) && embeds.some(e => String(e.embedType || '').toLowerCase().startsWith('dataforplayer'));
            if (preferMultipleEmbeds && looksLikePlaylist) {
              // Try to query the active clip via the Vimeo postMessage API from the parent page
              const active = await chrome.scripting.executeScript({
                target: { tabId: tab.id },
                world: 'MAIN',
                func: () => new Promise((resolve) => {
                  try {
                    const iframes = Array.from(document.querySelectorAll('iframe[src*="player.vimeo.com"]'));
                    if (!iframes.length) return resolve(null);
                    let settled = false;
                    const cleanup = () => { try { window.removeEventListener('message', onMsg, true); } catch (_) {} };
                    const done = (id) => { if (settled) return; settled = true; cleanup(); resolve(id ? String(id) : null); };
                    const onMsg = (ev) => {
                      try {
                        if (!ev || !ev.data || typeof ev.data !== 'object') return;
                        // Known reply shapes from Vimeo player
                        // { event: 'getVideoId', value: <id> }  OR  { method: 'getVideoId', value: <id> }
                        const val = (ev.data && (ev.data.value || ev.data.id || ev.data.videoId)) || null;
                        const tag = (ev.data && (ev.data.event || ev.data.method)) || '';
                        if (val && String(tag).toLowerCase().includes('getvideoid')) {
                          done(val);
                        }
                      } catch (_) {}
                    };
                    window.addEventListener('message', onMsg, true);
                    // Ask all players; the first to respond wins
                    for (const f of iframes) {
                      try { f.contentWindow?.postMessage?.({ method: 'getVideoId' }, '*'); } catch (_) {}
                    }
                    // Fallback timeout
                    setTimeout(() => done(null), 700);
                  } catch (_) { resolve(null); }
                }),
              });
              const activeId = Array.isArray(active) ? (active[0]?.result || null) : null;
              if (activeId) {
                try {
                  const norm = String(activeId);
                  // Reorder embeds so the active one appears first and we surface the selection list
                  const idx = embeds.findIndex(e => String(e.videoId || '') === norm);
                  if (idx >= 0) {
                    const picked = embeds[idx];
                    embeds = [picked, ...embeds.filter((_, i) => i !== idx)];
                    finalized = { multipleEmbeds: true, embeds };
                  }
                } catch (_) {}
              }
            }
          } catch (_) {}
          // If user is on a nonVimeo host and we only discovered a plain iframe
          // without any config/playlist context, don't stop here  continue to
          // the deep frame scan below so we can parse dataForPlayer and return
          // the full playlist as explicit choices in the popup.
          // If deep scan produced any selection (single or multiple), return it.
          // This fixes cases where only a plain player iframe is available on thirdparty hosts.
          const canReturnEarly = !!finalized;

          if (canReturnEarly) {
            try {
              if (finalized.multipleEmbeds && Array.isArray(finalized.embeds)) {
                console.log(` [FIND] Returning ${finalized.embeds.length} refined frame embed option(s)`);
              } else {
                console.log(' [FIND] Returning single refined frame embed option');
              }
            } catch (_) {}
            return finalized;
          }
          // Otherwise, fall through to the deep scan that inspects every frame
          // (including the MAIN document) for dataForPlayer/playerConfig.
          return null;
        }
      }
    } catch (e) {
      console.warn(' Frame scan failed:', e);
    }

    return null;
  } catch (error) {
    console.error("Error finding Vimeo embed:", error);
    return null;
  }
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  // Merge heartbeats arrive every few seconds; record them without logging each one.
  if (request && request.type === "MERGE_HEARTBEAT") {
    noteMergeHeartbeat(request);
    return;
  }
  console.log(" Background received message:", request);

  // These are fire-and-forget messages from the offscreen document or self.
  // We don't send a response, so we don't return true.
  const fireAndForgetTypes = [
    "MERGE_AUDIO_VIDEO",
    "MERGE_SEGMENTS",
    "MERGE_SEGMENTS_RESPONSE",
    "MERGE_SEPARATE_AV",
    "MERGE_SEPARATE_AV_RESPONSE",
    "MERGE_COMPLETE",
    "MERGE_PROGRESS",
    "FASTSTREAM_OFFSCREEN_READY",
    "OFFSCREEN_ERROR",
    "DEBUG_MESSAGE",
    // New notifications from offscreen to coordinate Save As lifecycle
    "FASTSTREAM_DOWNLOAD_WILL_PROMPT",
    "FASTSTREAM_DOWNLOAD_CLICKED",
    "DOWNLOAD_COMPLETE_NOTIFICATION",
  ];

  const fireAndForgetActions = ["saveDOM"];

  if (
    fireAndForgetTypes.includes(request.type) ||
    fireAndForgetActions.includes(request.action)
  ) {
    handleRequest(request, sender, sendResponse);
    return; // Explicitly return undefined (falsy)
  }

  // Handle synchronous queries that need a direct response
  if (request && request.action === 'getActiveVimeoSelection') {
    (async () => {
      try {
        const targetTabId = sender?.tab?.id || (await chrome.tabs.query({ active: true, lastFocusedWindow: true })).find(Boolean)?.id;
        if (!targetTabId) return sendResponse?.(null);
        const frames = await chrome.webNavigation.getAllFrames({ tabId: targetTabId });
        const frameIds = (frames || []).map(f => f.frameId).filter((id) => typeof id === 'number');
        let found = null;
        for (const fid of frameIds) {
          try {
            const [res] = await chrome.scripting.executeScript({
              target: { tabId: targetTabId, frameIds: [fid] },
              world: 'MAIN',
              func: () => {
                try {
                  // Try the event playlist DOM inside the Vimeo player
                  const li = document.querySelector('li[role="option"][aria-selected="true"]');
                  if (li) {
                    const pickText = () => {
                      const t1 = li.querySelector('[class*="playlistTrackClipTitle"], [class*="ClipTitle"], [data-title], .title');
                      const raw = (t1?.textContent) || li.textContent || '';
                      return String(raw).replace(/\s+/g, ' ').trim();
                    };
                    const pickId = () => {
                      const anchor = li.querySelector('a[href*="vimeo.com"]');
                      const href = anchor?.getAttribute('href') || '';
                      const m = href.match(/\/(?:video\/)?(\d{6,})\b/);
                      if (m && m[1]) return String(m[1]);
                      const any = li.getAttribute('data-clip-id') || li.getAttribute('data-id');
                      if (any && /^\d+$/.test(String(any))) return String(any);
                      return null;
                    };
                    return { title: pickText(), videoId: pickId() };
                  }
                } catch {}
                return null;
              },
            });
            const val = res?.result || null;
            if (val && (val.title || val.videoId)) { found = { ...val, frameId: fid }; break; }
          } catch {}
        }
        return sendResponse?.(found);
      } catch (e) {
        console.warn(' getActiveVimeoSelection failed:', e);
        return sendResponse?.(null);
      }
    })();
    return true; // async response
  }

  // Actions that expect an async response (only these should return true)
  const actionsNeedingResponse = new Set([
    "update/check",
    "getVideoInfo",
    "findVimeoEmbed",
    "downloadVideo",
    "cancelDownload",
    "checkDownloadStatus",
    "getAuthStatus",
  ]);

  // Actions that should be blocked unless the user is entitled OR has trial remaining.
  // (We still enforce consumption inside downloadVideo via Auth.ensureDownloadAccess.)
  const actionsRequiringAccess = new Set([
  ]);

  if (request && typeof request.action === 'string' && actionsRequiringAccess.has(request.action)) {
    chrome.storage.local.get("isActivated", (data) => {
      if (data.isActivated) {
        handleRequest(request, sender, sendResponse);
      } else {
        sendResponse({
          success: false,
          error: "Please sign in and start your free trial, or purchase access to continue.",
        });
      }
    });
  } else {
    // All other actions (including cancel/status) should not be blocked behind activation.
    try { handleRequest(request, sender, sendResponse); } catch {}
  }

  // Only indicate async response for actions that we will respond to
  return !!(request && typeof request.action === 'string' && actionsNeedingResponse.has(request.action));
});

function handleRequest(request, sender, sendResponse) {
  switch (request.action) {
    case "saveDOM":
      // This is a fire-and-forget action, no response needed.
      (async () => {
        try {
          const { domContent } = request;
          // This is a simplified way to "write" a file from a service worker.
          // It will trigger a download of the DOM content.
          const blob = new Blob([domContent], { type: "text/plain" });
          const url = URL.createObjectURL(blob);
          chrome.downloads.download({
            url: url,
            filename: "dom.txt",
            saveAs: false,
          });
        } catch (e) {
          console.error("Error saving DOM", e);
        }
      })();
      break;
    case "update/check":
      (async () => {
        try {
          const result = await checkForExtensionUpdate({ force: !!request.force });
          sendResponse?.({ success: true, ...result });
        } catch (error) {
          sendResponse?.({
            success: false,
            error: error?.message || "Update check failed."
          });
        }
      })();
      break;
    case "getVideoInfo":
      console.log(" Processing extractVideoInfo request");
      // Track the last embed the user selected per-tab to avoid accidental fallback to the first frame
      const tabId = sender?.tab?.id || null;
      // If the popup selected a specific embed, use the embed-aware extractor and remember it
      if (request.embedInfo && (request.embedInfo.iframeSrc || request.embedInfo.videoId)) {
        try {
          // Propagate preferred frame and source (overlay/popup) when present
          if (sender?.frameId != null) request.embedInfo.preferredFrameId = sender.frameId;
          if (typeof request.source === 'string') request.embedInfo.source = request.source;
        } catch (_) {}
        try {
          globalThis.__lastSelectedVimeoEmbedByTab ||= new Map();
          if (tabId != null) {
            globalThis.__lastSelectedVimeoEmbedByTab.set(tabId, request.embedInfo);
          }
        } catch (_) {}
        extractVideoInfoFromThirdPartyEmbed(request.embedInfo)
          .then(async (videoInfo) => {
            const enrichedVideoInfo = await enrichVideoInfoWithAdaptiveQualities(videoInfo, {
              frameUrl: request?.embedInfo?.iframeSrc || videoInfo?.embedUrl || null,
              videoId: request?.embedInfo?.videoId || videoInfo?.id || null,
              frameId: sender?.frameId != null ? sender.frameId : request?.embedInfo?.preferredFrameId,
              strictFrameMatch: !!request?.embedInfo?.strictFrameMatch,
            });
            if (videoInfo) {
              sendResponse({ success: true, videoInfo: enrichedVideoInfo });
            } else {
              sendResponse({ success: false, error: 'Could not extract video information from selected embed.' });
            }
          })
          .catch((error) => {
            console.error(' Error in extractVideoInfoFromThirdPartyEmbed:', error);
            sendResponse({ success: false, error: error?.message || 'Unknown error' });
          });
        return true;
      }
      // If no embedInfo provided but we have a remembered selection for this tab, prefer that
      try {
        if (tabId != null && globalThis.__lastSelectedVimeoEmbedByTab && globalThis.__lastSelectedVimeoEmbedByTab.has(tabId)) {
          const remembered = globalThis.__lastSelectedVimeoEmbedByTab.get(tabId);
          if (remembered && (remembered.iframeSrc || remembered.videoId)) {
            extractVideoInfoFromThirdPartyEmbed(remembered)
              .then(async (videoInfo) => {
                const enrichedVideoInfo = await enrichVideoInfoWithAdaptiveQualities(videoInfo, {
                  frameUrl: remembered?.iframeSrc || videoInfo?.embedUrl || null,
                  videoId: remembered?.videoId || videoInfo?.id || null,
                  frameId: sender?.frameId != null ? sender.frameId : remembered?.preferredFrameId,
                  strictFrameMatch: !!remembered?.strictFrameMatch,
                });
                if (videoInfo) {
                  sendResponse({ success: true, videoInfo: enrichedVideoInfo });
                } else {
                  sendResponse({ success: false, error: 'Could not extract video information from selected embed.' });
                }
              })
              .catch((error) => {
                console.error(' Error in extractVideoInfoFromThirdPartyEmbed (remembered):', error);
                sendResponse({ success: false, error: error?.message || 'Unknown error' });
              });
            return true;
          }
        }
      } catch (_) {}
      extractVideoInfo(request.url)
        .then((videoInfo) => {
          if (videoInfo) {
            sendResponse({
              success: true,
              videoInfo: videoInfo,
            });
          } else {
            sendResponse({
              success: false,
              error:
                "Could not extract video information. Please make sure this is a valid Vimeo video URL. If you recently made multiple requests, you may have hit the rate limit - wait 15 minutes and try again. Try login out and downloading if the video doesn't require you to be logged in.",
            });
          }
        })
        .catch((error) => {
          console.error(" Error in extractVideoInfo:", error);

          // Check for 429 rate limit errors
          if (
            error.message.includes("429") ||
            error.message.includes("Too Many Requests")
          ) {
            sendResponse({
              success: false,
              error:
                " Vimeo API rate limit exceeded. The extension automatically tried fallback methods, but all failed. Please try again later or consider using a proxy/VPN.",
            });
          } else {
            sendResponse({ success: false, error: error.message });
          }
        });
      break;
    case "openDownloadManager":
      try {
        // Ask top page and any Vimeo frames to open the Download Manager panel (non-blocking)
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
          const tab = tabs && tabs[0];
          if (tab && tab.id) {
            try { chrome.tabs.sendMessage(tab.id, { action: 'openDownloadManager' }); } catch {}
          }
        });
        try { broadcastToVimeoFrames({ action: 'openDownloadManager' }); } catch {}
      } catch {}
      try { sendResponse && sendResponse({ success: true }); } catch {}
      break;
    case "downloadVideo": {
      console.log(" Processing downloadVideo request");
      // Ask top page and any Vimeo frames to open the Download Manager panel (non-blocking)
      try {
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
          const tab = tabs && tabs[0];
          if (tab && tab.id) {
            try { chrome.tabs.sendMessage(tab.id, { action: 'openDownloadManager' }); } catch {}
          }
        });
      } catch {}
      try { broadcastToVimeoFrames({ action: 'openDownloadManager' }); } catch {}

      (async () => {
        try {
          const downloadId = generateDownloadId();
          const tabIdForDownload = request.targetTabId || request.tabId || request.embedInfo?.tabId || sender?.tab?.id || null;
          let remembered = null;
          try {
            if (tabIdForDownload != null && globalThis.__lastSelectedVimeoEmbedByTab && globalThis.__lastSelectedVimeoEmbedByTab.has(tabIdForDownload)) {
              remembered = globalThis.__lastSelectedVimeoEmbedByTab.get(tabIdForDownload);
            }
          } catch (_) {}

          let fallbackVideoId = null;
          try {
            const u = new URL(request.url);
            const m = u.pathname.match(/\/video\/(\d+)/);
            if (m && m[1]) fallbackVideoId = String(m[1]);
          } catch {}

          let embedInfo = request.embedInfo || remembered || {
            iframeSrc: request.url || null,
            videoId: fallbackVideoId || null,
            pageUrl: sender?.tab?.url || null,
            tabId: tabIdForDownload,
          };
          if (embedInfo && !embedInfo.tabId && tabIdForDownload) embedInfo.tabId = tabIdForDownload;

          // Merge configUrl from request if supplied
          try {
            if (request.configUrl) {
              embedInfo ||= { iframeSrc: request.url || null, pageUrl: sender?.tab?.url || null };
              if (!embedInfo.configUrl) embedInfo.configUrl = request.configUrl;
              if (!embedInfo.videoId) {
                try {
                  const u = new URL(request.configUrl);
                  const m = u.pathname.match(/\/video\/(\d+)/);
                  if (m && m[1]) embedInfo.videoId = String(m[1]);
                } catch {}
              }
            }
          } catch {}

          const needsAutoEmbed = (
            !embedInfo ||
            (!embedInfo.videoId && !embedInfo.configUrl)
          );

          if (needsAutoEmbed) {
            try {
              const detected = await findVimeoEmbed();
              let picked = null;
              if (detected && detected.multipleEmbeds && Array.isArray(detected.embeds)) {
                picked = detected.embeds.find((e) => e && (e.configUrl || e.videoId)) || detected.embeds[0];
              } else if (detected && (detected.configUrl || detected.videoId || detected.iframeSrc)) {
                picked = detected;
              }
              if (picked) {
                embedInfo = embedInfo ? { ...picked, ...embedInfo } : picked;
              }
            } catch (autoError) {
              console.warn(' Auto embed detection failed during downloadVideo:', autoError?.message || autoError);
            }
          }

          // Remember the embed selection for this tab to stabilize subsequent lookups
          try {
            if (tabIdForDownload != null && embedInfo && (embedInfo.iframeSrc || embedInfo.videoId)) {
              globalThis.__lastSelectedVimeoEmbedByTab ||= new Map();
              globalThis.__lastSelectedVimeoEmbedByTab.set(tabIdForDownload, embedInfo);
            }
          } catch (_) {}

          let downloadUrl = request.url || null;
          // Pin the sender frame to this download when coming from an overlay or frame click
          try {
            if (sender?.frameId != null) {
              embedInfo ||= {};
              embedInfo.preferredFrameId = sender.frameId;
            }
            if (typeof request.source === 'string') {
              embedInfo.source = request.source;
            }
          } catch (_) {}
          try {
            if (embedInfo) {
              if (embedInfo.iframeSrc) downloadUrl = embedInfo.iframeSrc;
              if ((!downloadUrl || !/vimeo\.com/i.test(downloadUrl)) && embedInfo.videoId) {
                downloadUrl = `https://player.vimeo.com/video/${String(embedInfo.videoId)}`;
              }
            }
          } catch {}
          const normalizedRequestQualityIndex = normalizeQualityIndex(
            Object.prototype.hasOwnProperty.call(request, 'selectedQualityIndex')
              ? request.selectedQualityIndex
              : null
          );

          const taskPayload = {
            id: downloadId,
            url: downloadUrl || request.url,
            videoInfo: request.videoInfo || null,
            selectedQualityIndex: normalizedRequestQualityIndex,
            password: request.password || null,
            embedInfo,
            targetTabId: tabIdForDownload,
            senderFrameId: sender?.frameId != null ? sender.frameId : null,
            source: typeof request.source === 'string' ? request.source : null,
          };

          // Same-asset admission: reserve synchronously right before the Auth call. The key is built from the same
          // sources as the Auth call minus the fresh per-request downloadId (taskPayload.id), which made every
          // click a distinct key; the selected quality stays part of the key so distinct formats remain independent.
          const reservationKey = buildTrialDownloadAccessContext({ ...taskPayload, id: null }, embedInfo, request).assetKey
            + '|quality:' + (normalizedRequestQualityIndex ?? 'default');
          const reservation = downloadTaskRegistry.reserveAssetKey(reservationKey);
          if (!reservation.ok) {
            sendResponse({ success: false, error: reservation.reason === 'active' ? ACTIVE_DOWNLOAD_ERROR : MISSING_ASSET_KEY_ERROR });
            return;
          }
          // Every exit before queueDownload returns (Auth refusal, queueing failure) releases the key. Once queued,
          // the registry binds it to that execution and only its own terminal cleanup releases it.
          const admission = { queued: false, trialAccess: null };
          let queuedDownloadId;
          try {
            // Vimeo: consume trial / verify entitlement once the selected embed/url is resolved.
            if (globalThis.Auth?.ensureDownloadAccess) {
              admission.trialAccess = await ensureTrialDownloadAccess(taskPayload, embedInfo, request);
            } else if (globalThis.Auth?.checkActivationStatus) {
              const s = await globalThis.Auth.checkActivationStatus();
              if (!s?.isActivated) throw new Error("Please sign in to continue.");
            }

            queuedDownloadId = queueDownload(taskPayload, reservation);
            admission.queued = true;
            rememberTrialAccess(queuedDownloadId, admission.trialAccess);
          } finally {
            if (!admission.queued) {
              downloadTaskRegistry.releaseReservation(reservation);
              releaseUnqueuedTrialAccess(admission.trialAccess);
            }
          }
          sendResponse({
            success: true,
            message: "Download queued successfully!",
            downloadId: queuedDownloadId,
          });
        } catch (error) {
          console.error(" Error queueing download:", error);
          sendResponse({ success: false, error: error?.message || String(error) });
        }
      })();
      return true;
    }
    case "cancelDownload": {
      console.log(" Processing cancelDownload request");
      const { downloadId } = request ?? {};

      if (downloadId != null) {
        cancelDownload(String(downloadId))
          .then((success) => {
            sendResponse?.({ success, message: success ? 'Cancellation successful.' : 'Download not found.' });
          })
          .catch((error) => {
            console.error(' Error cancelling download:', error);
            sendResponse?.({ success: false, error: error?.message || 'Cancellation failed.' });
          });
        return true;
      }

      const allIds = Array.from(new Set([
        ...downloadTaskRegistry.getAllIds().map((id) => String(id)),
        ...downloadTaskRegistry.getTrackedChromeDownloadIds().map((id) => String(id)),
      ]));

      Promise.all(allIds.map((id) => cancelDownload(id)))
        .then(() => {
          sendResponse?.({ success: true, message: 'All downloads have been cancelled.' });
        })
        .catch((error) => {
          console.error(' Error cancelling downloads:', error);
          sendResponse?.({ success: false, error: error?.message || 'Cancellation failed.' });
        });
      return true;
    }
    case "cancelAllDownloads": {
      console.log(" Processing cancelAllDownloads request");
      const allIds = Array.from(new Set([
        ...downloadTaskRegistry.getAllIds().map((id) => String(id)),
        ...downloadTaskRegistry.getTrackedChromeDownloadIds().map((id) => String(id)),
      ]));

      Promise.all(allIds.map((id) => cancelDownload(id)))
        .then(() => {
          try { sendDownloadCancelled('Download cancelled by user'); } catch (_) {}
          sendResponse?.({ success: true, message: 'All downloads have been cancelled.' });
        })
        .catch((error) => {
          console.error(' Error in cancelAllDownloads:', error);
          sendResponse?.({ success: false, error: error?.message || 'Cancellation failed.' });
        });
      return true;
    }
    case "downloadManagerRemoveEntries": {
      const ids = Array.isArray(request.downloadIds)
        ? request.downloadIds
        : (request.downloadId != null ? [request.downloadId] : []);
      if (ids.length > 0) {
        (async () => {
          for (const rawId of ids) {
            const id = rawId != null ? String(rawId) : null;
            if (!id) continue;
            try { await propagateDownloadManagerRemoval(id); } catch (_) {}
          }
        })();
      }
      try { sendResponse && sendResponse({ success: true }); } catch {}
      break;
    }
    case "getQueueStatus": {
      (async () => {
        await timingUtils.timeAsync('handleRequest:getQueueStatus', async () => {
          try {
            const snapshot = await buildDownloadManagerSnapshot();
            sendResponse?.({ success: true, ...snapshot });
          } catch (error) {
            console.warn(' Failed to build queue status snapshot:', error?.message || error);
            sendResponse?.({ success: false, error: error?.message || 'Unable to read download status' });
          }
        });
      })();
      return true;
    }
    case "checkDownloadStatus":
      // Check if any download is currently active
      const activeQueueIds = downloadTaskRegistry.getActiveDownloadIds().map((id) => String(id));
      const trackedChromeIds = downloadTaskRegistry.getTrackedChromeDownloadIds().map((id) => String(id));
      const combinedActiveIds = Array.from(new Set([...activeQueueIds, ...trackedChromeIds]));
      const isDownloadActive = combinedActiveIds.length > 0;
      const activeDebug = activeQueueIds.map((id) => {
        const entry = downloadTaskRegistry.get(id);
        const payload = entry?.videoInfo || {};
        const info = payload.videoInfo || {};
        const embed = payload.embedInfo || {};
        return {
          id,
          status: entry?.status || null,
          progress: entry?.progress || null,
          url: payload.url || null,
          targetTabId: payload.targetTabId || embed.tabId || null,
          method: info.method || null,
          videoId: info.id || info.videoId || embed.videoId || null,
          hasConfig: !!info.config,
          hasHlsUrl: !!info.hlsUrl,
          hasPlaylistJsonUrl: !!info.playlistJsonUrl,
          playlistJsonUrl: info.playlistJsonUrl || null,
          hlsUrl: info.hlsUrl || null,
          playlistQualities: Array.isArray(info.playlistQualities) ? info.playlistQualities.length : 0,
          files: Array.isArray(info.files) ? info.files.length : 0,
          embedInfo: {
            iframeSrc: embed.iframeSrc || null,
            pageUrl: embed.pageUrl || null,
            configUrl: embed.configUrl || null,
            tabId: embed.tabId || null,
          },
        };
      });
      console.log(
        ` Download status check: queue=${activeQueueIds.length}, chrome=${trackedChromeIds.length}`
      );
      sendResponse({
        success: true,
        inProgress: isDownloadActive,
        activeCount: activeQueueIds.length,
        activeIds: combinedActiveIds,
        chromeIds: trackedChromeIds,
        activeDebug,
        // Include current progress for immediate UI update
        currentProgress: isDownloadActive ? currentDownloadProgress : null,
      });
      break;
    case "getAuthStatus":
      isVimeoAuthenticated().then((isAuthenticated) => {
        sendResponse({ success: true, isAuthenticated: isAuthenticated });
      });
      break;
    case "findVimeoEmbed":
      console.log(" Processing findVimeoEmbed request");
      findVimeoEmbed()
        .then(async (embedInfo) => {
          if (embedInfo) {
            // Check if we have multiple embeds
            if (embedInfo.multipleEmbeds && Array.isArray(embedInfo.embeds) && embedInfo.embeds.length > 1) {
              console.log(
                ` Found ${embedInfo.embeds.length} multiple embeds, returning to popup for selection`
              );
              try {
                console.log(' [FIND] Multiple embeds sample:', embedInfo.embeds.slice(0, 3));
              } catch (_) {}
              const usableEmbeds = embedInfo.embeds.filter((entry) => entry && (entry.videoInfo || entry.videoId || entry.configUrl || (entry.iframeSrc && entry.iframeSrc.includes('vimeo.com'))));
              if (usableEmbeds.length === 1) {
                const single = usableEmbeds[0];
                try { console.log(' [FIND] Collapsing multiple embeds to single refined option'); } catch (_) {}
                let singleVideoInfo = single.videoInfo || null;
                if (!singleVideoInfo) {
                  try {
                    singleVideoInfo = await extractVideoInfoFromThirdPartyEmbed(single);
                  } catch (err) {
                    try { console.warn(' [FIND] Extraction failed for refined embed:', err?.message || err); } catch (_) {}
                  }
                }
                if (singleVideoInfo) {
                  single.videoInfo = singleVideoInfo;
                  // Cache the chosen embed for this tab so we don't re-scan on download
                  try {
                    const tabId = sender?.tab?.id ?? null;
                    if (tabId != null) {
                      globalThis.__lastSelectedVimeoEmbedByTab ||= new Map();
                      globalThis.__lastSelectedVimeoEmbedByTab.set(tabId, single);
                    }
                  } catch (_) {}
                  sendResponse({ success: true, embedInfo: single, videoInfo: singleVideoInfo });
                  return;
                }
                embedInfo = single;
              } else {
                sendResponse({
                  success: true,
                  multipleEmbeds: true,
                  embeds: usableEmbeds,
                });
                return;
              }
            }

            // Single embed (or collapsed multi) - respond quickly; heavy extraction deferred to getVideoInfo/download
            try { console.log('[FIND] Single embedInfo picked:', embedInfo); } catch (_) {}
            try {
              console.log('[FIND] Picked embed summary:', {
                type: embedInfo?.embedType || embedInfo?.type || null,
                videoId: embedInfo?.videoId || embedInfo?.vimeoId || null,
                hash: embedInfo?.hash || embedInfo?.unlistedHash || null,
                hasConfigUrl: !!(embedInfo?.configUrl || embedInfo?.config_url),
                iframeSrc: embedInfo?.iframeSrc || embedInfo?.src || null,
              });
            } catch (_) {}
            // Cache for downloadVideo to reuse without a second crawl
            try {
              const tabId = sender?.tab?.id ?? null;
              if (tabId != null && embedInfo) {
                globalThis.__lastSelectedVimeoEmbedByTab ||= new Map();
                globalThis.__lastSelectedVimeoEmbedByTab.set(tabId, embedInfo);
              }
            } catch (_) {}
            sendResponse({ success: true, embedInfo });
          } else {
            try { console.warn(' [FIND] No Vimeo embed found (null result)'); } catch (_) {}
            sendResponse({
              success: false,
              error: "No Vimeo embed found on this page.",
            });
          }
        })
        .catch((error) => {
          console.error(" Error in findVimeoEmbed:", error);
          sendResponse({ success: false, error: error.message });
        });
      // Keep the message channel alive for async sendResponse above
      return true;
    default:
      if (request && request.action === 'debug') {
        try {
          console.log(` DEBUG (${request.note || 'note'}):`, request);
        } catch {}
        break;
      }
      // Handle fire-and-forget messages here
      switch (request.type) {
        case "MERGE_PROGRESS": {
          const requestId = request?.requestId;
          if (!requestId) {
            console.warn(" MERGE_PROGRESS missing requestId", request);
            break;
          }

          const offscreenInfo = offscreenRequestsByRequestId.get(requestId);
          if (!offscreenInfo) {
            console.warn(
              ` MERGE_PROGRESS received for unknown request: ${requestId}`
            );
            break;
          }

          const aliasList = Array.from(offscreenInfo.aliases || []);
          let matchedDownloadId = null;
          let registryEntry = null;

          for (const alias of aliasList) {
            const candidateId = String(alias);
            const candidateEntry = downloadTaskRegistry.get(candidateId);
            if (candidateEntry) {
              matchedDownloadId = candidateId;
              registryEntry = candidateEntry;
              break;
            }
          }

          if (!matchedDownloadId && aliasList.length > 0) {
            matchedDownloadId = String(aliasList[0]);
          }

          const rawPercentageValue = Number(request?.percentage);
          const normalizedPercentage = Number.isFinite(rawPercentageValue)
            ? Math.max(0, Math.min(100, rawPercentageValue))
            : 0;

          const rawProgressValue = Number(request?.rawProgress);
          const normalizedRawProgress = Number.isFinite(rawProgressValue)
            ? Math.max(0, Math.min(1, rawProgressValue))
            : null;

          const progressForStatus = normalizedRawProgress != null
            ? Math.round(normalizedRawProgress * 100)
            : Math.round(normalizedPercentage);

          const statusMessage =
            typeof request?.status === 'string' && request.status.trim().length > 0
              ? request.status
              : `Merging segments... ${progressForStatus}%`;

          const totalSegments = Number(offscreenInfo.metadata?.totalSegments);
          const context = {};

          if (matchedDownloadId) {
            context.downloadId = matchedDownloadId;
          }

          const fallbackName =
            registryEntry?.videoInfo?.title ||
            (matchedDownloadId ? __downloadIdToName.get(matchedDownloadId) : null) ||
            (typeof request?.filename === 'string' && request.filename.trim().length > 0
              ? request.filename.trim()
              : null) ||
            'Video';

          context.filename = fallbackName;

          if (Number.isFinite(totalSegments) && totalSegments > 0) {
            const estimatedMergedSegments = normalizedRawProgress != null
              ? Math.round(totalSegments * normalizedRawProgress)
              : totalSegments;
            context.downloaded = Math.max(0, Math.min(totalSegments, estimatedMergedSegments));
            context.total = totalSegments;
            context.unit = 'segments';
          } else if (typeof request?.unit === 'string' && request.unit.trim().length > 0) {
            context.unit = request.unit.trim();
          }

          sendProgressUpdate(normalizedPercentage, statusMessage, '', context);

          if (matchedDownloadId) {
            try {
              downloadTaskRegistry.updateProgress(matchedDownloadId, {
                percentage: normalizedPercentage,
                status: statusMessage,
              });
            } catch (_) {}
          }
          break;
        }
        case "MERGE_AUDIO_VIDEO":
          console.log(
            " Ignoring MERGE_AUDIO_VIDEO message in background script"
          );
          break;
        case "MERGE_SEGMENTS":
          console.log(
            " Ignoring MERGE_SEGMENTS message in background script"
          );
          break;
        case "MERGE_SEGMENTS_RESPONSE":
          console.log(
            " Ignoring MERGE_SEGMENTS_RESPONSE message in background script"
          );
          break;
        case "MERGE_COMPLETE":
          console.log(
            ` Merge complete for request: ${request.requestId}, cleaning up...`
          );
          break;
        case "FASTSTREAM_OFFSCREEN_READY":
          console.log(" FastStream offscreen document is ready.");
          break;
        case "FASTSTREAM_DOWNLOAD_WILL_PROMPT": {
          noteOpfsOutput(request);
          // User will see a Save As dialog; keep offscreen alive generously
          const HOLD_MS = 15 * 60 * 1000; // 15 minutes safety window
          offscreenPreventCloseUntil = Date.now() + HOLD_MS;
          resetOffscreenIdleTimer();
          console.log(
            ` Holding offscreen open for Save As (until ${new Date(offscreenPreventCloseUntil).toISOString()})`
          );
          // Record the filename suggested by offscreen to stabilize onDeterminingFilename
          try {
            if (request && typeof request.fileName === 'string' && request.fileName.trim().length > 0) {
              __lastOffscreenSuggestedName = request.fileName.trim();
              __lastOffscreenSuggestedAt = Date.now();
            }
          } catch (_) {}
          break;
        }
        case "FASTSTREAM_DOWNLOAD_CLICKED": {
          // Reaffirm the hold in case the click precedes onChanged events
          const HOLD_MS = 15 * 60 * 1000;
          offscreenPreventCloseUntil = Math.max(
            offscreenPreventCloseUntil,
            Date.now() + HOLD_MS
          );
          resetOffscreenIdleTimer();
          console.log(" Save As clicked; offscreen hold extended");
          // Refresh the last-suggested name to extend its validity
          try {
            if (request && typeof request.fileName === 'string' && request.fileName.trim().length > 0) {
              __lastOffscreenSuggestedName = request.fileName.trim();
              __lastOffscreenSuggestedAt = Date.now();
            }
          } catch (_) {}
          break;
        }
        case "DOWNLOAD_COMPLETE_NOTIFICATION": {
          // Offscreen has clicked the <a download> anchor. Ensure the in-page Download Manager
          // reaches 100% and then auto-cleans up.
          const effectiveId = request?.downloadId != null ? String(request.downloadId) : (__lastActiveMergeId != null ? String(__lastActiveMergeId) : null);
          if (!effectiveId) break;

          const finalName =
            __downloadIdToName.get(effectiveId) ||
            (typeof request?.fileName === 'string' && request.fileName.trim().length > 0 ? request.fileName.trim() : null) ||
            'Video';

          Promise.resolve(sendDownloadManagerMessage({
            action: 'showDownloadProgress',
            downloadId: effectiveId,
            filename: finalName,
            downloaded: 0,
            total: 0,
            progress: 100,
            status: 'Completed',
            awaitingUserInteraction: false,
          })).catch(() => {});

          Promise.resolve(sendProgressToContentScript(
            effectiveId,
            finalName,
            0,
            0,
            100,
            'Completed',
            { awaitingUserInteraction: false }
          )).catch(() => {});

          try {
            setTimeout(() => {
              propagateDownloadManagerRemoval(effectiveId).catch(() => {});
            }, Math.max(0, Number(COMPLETE_LINGER_MS) || 0));
          } catch (_) {}
          break;
        }
        case "DEBUG_MESSAGE":
          console.log(` OFFSCREEN DEBUG: ${request.message}`);
          break;
        default:
          console.warn(" Unhandled message:", request);
      }
  }
}

// Pre-load FastStream on extension startup to eliminate download delays
chrome.runtime.onStartup.addListener(async () => {
  console.log(" Extension startup - pre-loading FastStream...");
  try { await pruneGlobalDownloadStateNow(); } catch (_) {}
  try { await ensureVimeoDnrRules(); } catch (_) {}
  try {
    await createFastStreamOffscreenDocument();
    console.log(" FastStream pre-loaded successfully during startup");
  } catch (error) {
    console.error(" Failed to pre-load FastStream during startup:", error);
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  console.log(" Extension installed/updated - pre-loading FastStream...");
  try { await pruneGlobalDownloadStateNow(); } catch (_) {}
  try { await ensureVimeoDnrRules(); } catch (_) {}
  try {
    await createFastStreamOffscreenDocument();
    console.log(" FastStream pre-loaded successfully during installation");
  } catch (error) {
    console.error(
      " Failed to pre-load FastStream during installation:",
      error
    );
  }
});

console.log(" Background script loaded successfully");

// Install DNR rules to add Referer/Origin for Vimeo CDN requests when fetched from SW
// and relax CORS by setting ACAO on segment responses (so extension fetch succeeds)
async function ensureVimeoDnrRules() {
  try {
    const rules = [
      {
        id: 21011,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          requestHeaders: [
            { header: 'origin', operation: 'set', value: 'https://player.vimeo.com' },
            { header: 'referer', operation: 'set', value: 'https://player.vimeo.com/' },
          ],
        },
        condition: {
          requestDomains: ['vimeocdn.com'],
          resourceTypes: ['xmlhttprequest','media','other'],
        },
      },
      {
        id: 21012,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          requestHeaders: [
            { header: 'origin', operation: 'set', value: 'https://player.vimeo.com' },
            { header: 'referer', operation: 'set', value: 'https://player.vimeo.com/' },
          ],
        },
        condition: {
          requestDomains: ['cloudfront.net'],
          resourceTypes: ['xmlhttprequest','media','other'],
        },
      },
      // Relax CORS for segment responses from Vimeo CDNs
      {
        id: 21021,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          responseHeaders: [
            { header: 'access-control-allow-origin', operation: 'set', value: '*' },
            { header: 'access-control-expose-headers', operation: 'set', value: '*' },
            { header: 'timing-allow-origin', operation: 'set', value: '*' }
          ],
        },
        condition: {
          requestDomains: ['vimeocdn.com'],
          resourceTypes: ['xmlhttprequest','media','other'],
        },
      },
      {
        id: 21022,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          responseHeaders: [
            { header: 'access-control-allow-origin', operation: 'set', value: '*' },
            { header: 'access-control-expose-headers', operation: 'set', value: '*' },
            { header: 'timing-allow-origin', operation: 'set', value: '*' }
          ],
        },
        condition: {
          requestDomains: ['cloudfront.net'],
          resourceTypes: ['xmlhttprequest','media','other'],
        },
      },
    ];
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: rules.map(r => r.id),
      addRules: rules,
    });
    console.log(' DNR rules installed for Vimeo CDN hosts');
  } catch (e) {
    console.warn(' Failed to install Vimeo DNR rules:', e?.message || e);
  }
}

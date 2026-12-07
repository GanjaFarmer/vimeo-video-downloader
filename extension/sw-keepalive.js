// Keeps the MV3 service worker alive while a download is running.
//
// Chrome stops an idle extension service worker after 30 seconds without an extension event or
// extension API call. Pending fetch() bodies do not count. Password-protected and other HLS-only
// Vimeo videos are fetched segment by segment from this worker, and progress is only sent after a
// whole batch, so on a slow or large video the worker was stopped mid-download: progress froze at
// 5% and no file was saved. Calling a cheap extension API on a timer resets the idle timer.
export const KEEPALIVE_INTERVAL_MS = 20_000;

export function createServiceWorkerKeepAlive({
  isBusy,
  ping = () => globalThis.chrome?.runtime?.getPlatformInfo?.(),
  intervalMs = KEEPALIVE_INTERVAL_MS,
  setIntervalFn = (fn, ms) => setInterval(fn, ms),
  clearIntervalFn = (h) => clearInterval(h),
} = {}) {
  let handle = null;
  const safePing = () => {
    try {
      const result = ping();
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch (_) { /* best effort */ }
  };
  const busy = () => {
    try { return !!isBusy?.(); } catch (_) { return false; }
  };
  const stop = () => {
    if (handle !== null) clearIntervalFn(handle);
    handle = null;
  };
  const tick = () => {
    if (!busy()) { stop(); return; }
    safePing();
  };
  return {
    start() {
      if (handle !== null) return;
      safePing();
      handle = setIntervalFn(tick, intervalMs);
    },
    stop,
    isRunning: () => handle !== null,
  };
}

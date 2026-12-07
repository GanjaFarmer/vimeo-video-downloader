# Vimeo Popup Latency Analysis

## Purpose
This note dissects why the popup sometimes takes several seconds to surface video metadata, using the trace captured in `background-enhanced.js`. It maps the exact extraction order that ran, highlights the slow points, and lists safe optimisation ideas you can pursue without altering behaviour.

---

## Timeline from the captured session
The following timestamps are in log-order (top→bottom) and show the tasks the background worker performed before the popup received usable metadata:

1. **Service initialisation**
   - `🚀 Background script starting…`
   - `VIMEO HANDLER FILE LOADED…` / `FORCE_TS_FORMAT: true`
   - FastStream offscreen document is created and pre-warmed (`Creating new FastStream offscreen document…`, `✅ FastStream offscreen document is ready.`). This is background work and not directly responsible for the popup delay, but it happens on startup.

2. **Embed discovery**
   - `🔍 Processing findVimeoEmbed request`
   - `🔍 Searching for Vimeo embeds on current page`
   - `✅ Found 40 Vimeo embed(s)` → `🪵 Returning single refined embed option`
   - **Cost driver:** enumerating every iframe and scoring it. With 40 matches, this step alone can take hundreds of milliseconds before the popup even knows which embed to query.

3. **Third-party embed extraction attempt**
   - `🎬 Processing extractVideoInfo request`
   - `🔍 Extracting video info from third-party embed`
   - `🚀 Attempting to get full DOM from content script.`
   - `⚠️ Could not find playerConfig in any of the frames.`
   - `🔍 Falling back to original extraction methods for third-party embed.`
   - **Cost driver:** the code tried to pull a full serialized DOM from the embed frame; every failure means re-parsing large HTML strings and scanning again. That’s an expensive and synchronous operation inside the service worker.

4. **Generic fallback pipeline (`extractVideoInfo`)**
   - `🔍 extractVideoInfo called with URL`
   - `🔄 Trying content script extraction first…`
   - `🔄 Trying direct HTML parsing…`
   - `🔍 Fetching page HTML directly to extract playerConfig: https://vimeo.com/76979871`
   - `✅ Fetched page HTML, length: 148768`
   - `🎯 FOUND JSON-LD microdata!`
   - `🔄 Fetching embed page for download URLs…`
   - `✅ Fetched embed page HTML, length: 23144`
   - `🎯 Found playerConfig in embed page!`
   - `✅ Successfully parsed embed playerConfig`
   - `✅ Successfully extracted from HTML parsing`
   - **Cost driver:** two sequential network fetches (the watch page and the player iframe), each parsed in full. Until those complete, the popup is waiting.

5. **Popup finally receives data**
   - `✅ Video info extracted successfully from content script`
   - Popup now renders the details.

This sequence demonstrates that the user had to wait for *find-embed → DOM scrape attempt → full-page HTML fetch → embed HTML fetch* before seeing anything.

---

## Extraction order currently in play
The observed code path executes in this order:

1. `popup-enhanced.js` → `chrome.runtime.sendMessage({ action: "findVimeoEmbed" })`
2. `background-enhanced.js` → `findVimeoEmbed()` → returns best embed
3. `popup` immediately calls `getVideoInfo` with that `embedInfo`
4. `handleRequest('getVideoInfo')` routes to `extractVideoInfoFromThirdPartyEmbed(embedInfo)`
5. Inside that function:
   1. Try inline `configUrl` / OTT data (none available here)
   2. Attempt expensive per-frame DOM capture *(the log shows this ran despite the `skipSlowDOMExtraction` guard)*
   3. On failure, fall back to the generic `extractVideoInfo(url)` pipeline
6. `extractVideoInfo(url)` runs its own priority order:
   1. Direct config fetch (skipped/fails in this trace)
   2. Content-script assisted extraction (skipped, leads into HTML path)
   3. HTML parsing of the public page → JSON-LD parse → embed page fetch → parse `window.playerConfig`
7. Successful result bubbled back to popup.

Because each step is synchronous and sequential, any miss forces the next layer to start, compounding latency.

---

## Why the popup waits so long
1. **Large fan-out in `findVimeoEmbed`** – 40 embeds had to be scored before one was chosen.
2. **DOM scrape attempt ran despite `skipSlowDOMExtraction`** – the log shows full DOM capture still executed. Even when it works, transferring `documentElement.outerHTML` for every frame is slow.
3. **Fallback chaining** – once the DOM scrape failed, the background executed *two* additional `fetch()` calls and parsed ~170 KB of HTML synchronously.
4. **No reuse of intermediate results** – the embed playerConfig discovered in step 4 is not cached, so repeating the action on the same page would redo all work.

---

## Recommendations (documentation only)
These are safe levers to explore later; documenting them here keeps behaviour unchanged today.

1. **Short-circuit when `configUrl` exists**
   - `findVimeoEmbed` already surfaces `configUrl` for many iframe variants. Passing that straight into `getVideoInfo` (and trusting it in `extractVideoInfoFromThirdPartyEmbed`) skips DOM capture and the public-page fetch entirely.
2. **Honour the `skipSlowDOMExtraction` flag**
   - The logs show `🚀 Attempting to get full DOM…` despite the guard being set to `true` in source. Confirm the deployed bundle matches the repo or tighten the guard so the slow path never runs unless explicitly requested.
3. **Cache successful playerConfig lookups**
   - Storing the result of `extractVideoInfoFromConfig` / `extractVideoInfoFromPageHTML` keyed by `videoId+hash` would let repeated popup opens return instantly.
4. **Parallelise fallback fetches**
   - When the generic path triggers, fetching the watch page and embed page in parallel (rather than sequentially) would halve the wait time.
5. **Limit iframe scoring scope**
   - If the active tab is already known (popup query provided a concrete URL), cap `findVimeoEmbed` to the first N candidates or filter by `videoId` hint to avoid inspecting dozens of irrelevant iframes.
6. **Defer FastStream preloading on popup open**
   - The offscreen FastStream warm-up runs at startup. It does not block the popup here, but if startup and detection coincide its logs can obscure where time is spent. Keeping it on a background timer reduces log noise during UX-critical moments.

These ideas stay within existing behaviour—they simply propose doing the same work sooner or fewer times.

---

## Next steps for investigation
- Instrument each stage with performance timers (e.g. `performance.now()`) to quantify which steps dominate real-world latency.
- Record whether `embedInfo` already includes `configUrl` or a hash so you can safely skip the heavyweight HTML parsing path.
- Validate whether the production build still executes the slow DOM extraction block; if so, track down the build-time value of `skipSlowDOMExtraction`.

Documenting these findings should make future optimisation efforts targeted and low-risk.


Thats for url https://vimeo.com/76979871
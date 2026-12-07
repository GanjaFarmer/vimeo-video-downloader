# Vimeo Popup Latency Analysis 2

## Purpose
This companion note documents the latency path observed while loading metadata for `https://vimeo.com/channels/keypeele/75629013`. It follows the log statements from `background-enhanced.js`, clarifies the extraction order, and lists low-risk ideas to shorten the wait without altering behaviour.

---

## Timeline from the captured session
Chronological highlights from the trace:

1. **Service initialisation**
   - `🚀 Background script starting…`
   - Handler debug flags (`FORCE_TS_FORMAT: true`, `FORCE_FMP4_FORMAT: false`).
   - FastStream offscreen worker spins up (`Creating new FastStream offscreen document…` → `✅ FastStream offscreen document is ready.`). As before, this is startup noise rather than the popup bottleneck.

2. **Background chatter**
   - Multiple `🔔 Background received message: Object` and offscreen debug lines with "Received undefined message". These show the worker is processing general runtime signals; they do not provide video data yet but can clutter logs during troubleshooting.

3. **Extraction request**
   - `🎬 Processing extractVideoInfo request`
   - `🔍 extractVideoInfo called with URL: https://vimeo.com/channels/keypeele/75629013`
   - The `findVimeoEmbed` phase is **absent** here—this request went straight to the page-level extractor.

4. **Content-script strategy**
   - `🔄 Trying content script extraction first…`
   - `🔍 Extracting video info from page…`
   - Immediately falls through to HTML parsing.

5. **HTML parsing pipeline**
   - `🔍 Fetching page HTML directly to extract playerConfig: https://vimeo.com/channels/keypeele/75629013`
   - `✅ Fetched page HTML, length: 196864`
   - `❌ No window.playerConfig found in HTML`
   - `🔍 Searching for player page config…`
   - `🎯 Found config_url in HTML: https://player.vimeo.com/video/75629013/config?...`

6. **Config-based extraction**
   - `🔍 Extracting video info from config: https://player.vimeo.com/video/75629013/config?...`
   - `✅ Config response: Object`
   - `✅ Found progressive files in config: 3`
   - `✅ Successfully extracted from HTML parsing`
   - `✅ Video info extracted successfully from content script`

This series shows only two network fetches were required: the channel page HTML and the player config endpoint. Even without an embed scan, the synchronous parsing of a ~197 KB page added measurable latency before the popup updated.

---

## Extraction order in this scenario
1. Popup (or auto-detection) requests `getVideoInfo` with the page URL.
2. `extractVideoInfo(url)` kicks in directly (no `findVimeoEmbed`).
3. Strategy A (reuse `window.playerConfig` via content script) fails because the player data is not exposed to the DOM.
4. Strategy B (HTML parsing) fetches the page source, scanning for `config_url` or JSON-LD payloads.
5. Once `config_url` is discovered, the background fetches the player config JSON and builds `videoInfo` from it.
6. The popup finally displays the metadata.

All three stages run sequentially; failure to hit Strategy A immediately triggers the heavyweight HTML work.

---

## Latency contributors
1. **Large page fetch** – Downloading and parsing ~197 KB of HTML before doing anything else.
2. **Sequential network requests** – The config fetch only starts after the entire page HTML has been retrieved and parsed.
3. **Lack of caching** – Subsequent requests to the same channel rely on fresh fetches; none of the data is reused.
4. **Background log noise** – The repeated "Received undefined message" logs make it harder to spot real blockers when profiling.

---

## Optimisation ideas (behaviour unchanged)
1. **Cache channel-page discoveries**
   - Store the resolved `config_url` (keyed by `videoId` and hash) so future popup opens skip the 196 KB HTML fetch.
2. **Parallelise fetches**
   - If both HTML parsing and config fetch might be needed, initiate the config request immediately after extracting the video ID, in parallel with HTML retrieval.
3. **Weak content-script probes**
   - Before downloading the entire page, try a lightweight `chrome.scripting.executeScript` that returns `window.playerConfig?.request?.files` in the main frame; if it succeeds, HTML parsing can be skipped.
4. **Quiet offscreen debug spam**
   - Rate-limit or suppress the "undefined message" logs so that future latency traces are easier to audit.
5. **Expose config_url earlier**
   - If the popup already knows the channel layout, pre-scan the DOM for `data-config-url` attributes on demand. That avoids fetching the full HTML a second time via the background.

---

## Suggested follow-up experiments
- Time each phase with `performance.now()` to quantify HTML parsing versus config fetch cost.
- Implement a short-lived cache (e.g., using `chrome.storage.session`) for `config_url` results and measure the impact on repeat popup opens.
- Audit channel templates to see if `data-config-url` is already present in the live DOM (visible to content scripts); if so, leverage it before resorting to background fetches.

Keeping the workflow identical while trimming redundant work should make the popup feel much snappier for channel pages like `/channels/keypeele/75629013`.


https://vimeo.com/channels/keypeele/75629013
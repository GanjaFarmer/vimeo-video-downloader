# Vimeo Downloader Detection & Download Flow

## Scope
This document focuses on how the Vimeo Downloader extension detects playable videos and orchestrates downloads. It covers the message choreography between the popup, content script, and background service worker, the order of the extraction fallbacks, and how the downloader assembles the final file (progressive MP4 or merged HLS).

## Key Components
- `popup-enhanced.js` &mdash; user interface that initiates detection (`checkCurrentTabForVideo`) and downloads (`handleDownload`).
- `content-enhanced.js` &mdash; injected into every Vimeo page; extracts playback metadata (`extractVideoInfo`), injects inline download buttons, and hosts the download manager UI bridge.
- `background-enhanced.js` &mdash; central orchestrator that serves popup requests, runs the multi-stage extraction pipeline (`extractVideoInfo`), queues downloads (`queueDownload`/`DownloadTaskRegistry`), and decides which download strategy to run.
- `modules/` & `download-manager/` &mdash; shared utilities (for example `FSBlob.mjs`, HLS tooling) and queue bookkeeping (`DownloadTaskRegistry`).

## Detection on Vimeo-controlled pages
### Popup-driven detection sequence
1. When the popup loads (`DOMContentLoaded`), `checkCurrentTabForVideo` inspects the active tab URL for known Vimeo patterns (direct player URLs, review, event, on-demand, channels, albums, groups).
2. If a match is found, the popup calls `chrome.runtime.sendMessage({ action: "getVideoInfo", url })`.
3. The background service worker validates activation via `chrome.storage.local.get('isActivated')`. If activated, it calls `handleRequest` with `action === 'getVideoInfo'`.
4. `handleRequest` delegates to `extractVideoInfo(url)` unless the popup supplied a pre-selected `embedInfo` (covered later). The resulting metadata is sent back to the popup (`{ success: true, videoInfo }`).
5. The popup renders the response (`displayVideoInfo`) and un-hides the download button, keeping the message loop entirely asynchronous.

### Inline overlay detection
- The content script attaches an inline "Download" button to each detected Vimeo player (`vimeoPlayerOverlayButtons`).
  - It reads `chrome.storage.local.isActivated`; inactive users never see inline buttons.
  - Candidates are discovered via the `CONTAINER_SELECTORS` set; MutationObserver keeps overlays in sync with SPA navigation.
  - When clicked, the button asks the download manager to open and forwards `{ action: 'downloadVideo', url, embedInfo, videoInfo }` to the background.

## Detection for third-party embeds
### Active embed scan (`findVimeoEmbed`)
When the popup or background needs an embed reference (e.g. on external domains), it calls `findVimeoEmbed`:
1. The background queries the active tab frames via `chrome.webNavigation.getAllFrames`.
2. For each frame, it injects a collector that enumerates `<iframe>` tags pointed at Vimeo hosts, inspecting dataset attributes, query parameters, and nested config URLs.
3. Each candidate is normalized with inferred `videoId`, `hash` and `configUrl`, then ranked (config URLs or OTT embeds score highest).
4. Results feed into `finalizeEmbedSelection`, which can either:
   - return a single best guess,
   - or collapse to `{ multipleEmbeds: true, embeds: [...] }` so the popup can prompt the user.
5. The popup displays selection UI (`showVideoSelection`). Choosing an entry sends the embed back through `getVideoInfo` with `embedInfo` attached, anchoring subsequent extraction to the chosen frame.

### Third-party embed extraction (`extractVideoInfoFromThirdPartyEmbed`)
When `getVideoInfo` receives `embedInfo` it executes `extractVideoInfoFromThirdPartyEmbed` instead of the generic flow:
1. Normalizes `iframeSrc`, promoting scheme-relative URLs to HTTPS.
2. Derives `videoId` / `unlistedHash` from the iframe URL, dataset attributes, or remembered selection.
3. Prioritizes explicit config URLs (`embedInfo.configUrl` or `window.OTTData.config_url`) before any frame scraping.
4. Attempts to reuse the chosen player frame via `extractVideoInfoFromConfig` or `fetchPlayerConfigFromAnyVimeoFrame` to avoid picking the wrong iframe.
5. For Vimeo event playlists, it reads `dataForPlayer` JSON and maps the selected clip to its config.
6. Falls back to API calls (`extractVideoInfoFromAPI`) only after DOM/config options decline, ensuring the same data is reused throughout download.
7. The resolved metadata mirrors the shape used elsewhere (title, progressive URLs, HLS info) but carries a `method` such as `third_party_embed_config_url` for downstream routing.

## Content script extraction logic (`content-enhanced.js`)
`extractVideoInfo` inside the content script is the main DOM-side extractor. The precise order is:
1. Verify the URL hosts `vimeo.com`; bail otherwise.
2. Gather diagnostics (DOM snapshots, `window.playerConfig` presence) via `debugDOMContents`.
3. If `window.playerConfig` exists:
   - Collect `id`, `title`, `duration`, thumbnails, owner.
   - Copy `request.files` progressive URLs, HLS CDN map, DASH URLs, and thumb preview metadata.
4. Otherwise scan inline `<script>` tags to locate serialized `window.playerConfig` assignments, JSON-LD, `window.vimeo.config`, or other bootstrap payloads.
5. Parse structured data `<script type="application/ld+json">` for `VideoObject` entries.
6. As a final fallback, harvest data attributes (`data-video-id`, etc.), headings, meta tags, and thumbnail selectors around the page, scheduling a delayed retry for dynamic thumbnails.
7. The listener for `getVideoInfo` requests retries up to 5 times with exponential delay until it finds both a video ID and at least one download avenue (progressive/HLS/DASH). Failures return a descriptive error so the background can try alternative approaches.

## Background extraction order (`extractVideoInfo`)
The background service worker composes metadata from multiple sources, preferring the most direct download options:
1. **Direct config fetch** &mdash; builds `https://player.vimeo.com/video/{id}/config` (respecting unlisted hashes) and calls `extractVideoInfoFromConfig`. This handles review/on-demand/event pages without touching the DOM.
2. **Content-script assisted extraction** &mdash; if config fetch fails, it queries in-page player frames via `extractVideoInfoFromPage`:
   - first tries `fetchPlayerConfigFromAnyVimeoFrame` in the selected frame,
   - then falls back to HTML parsing (`extractVideoInfoFromPageHTML`), mirroring the content script heuristics.
3. **Web client API** &mdash; if neither path succeeds, it calls `extractVideoInfoFromAPI(videoId, hash)`, enriching the response with embed/config hints so subsequent downloads can try again with more context.
4. The returned object always includes `method` describing which path succeeded; `downloadVimeoVideo` uses this method to choose download priorities.

## Download launch workflow
1. The popup or inline button sends `{ action: 'downloadVideo', url, videoInfo?, selectedQualityIndex?, embedInfo? }`.
2. The background ensures the download manager panel is open (`openDownloadManager` message) and looks up any previously remembered embed for the tab.
3. It merges supplied `embedInfo` with auto-detected data, ensuring it has either a `videoId` or `configUrl`. If still ambiguous, it invokes `findVimeoEmbed` as a last resort.
4. A queue entry is created via `queueDownload`, backed by `DownloadTaskRegistry` with `maxConcurrentDownloads = 3`.
5. The popup receives `{ success: true, downloadId }` immediately while the background defers execution to the queue processor.

## Download execution pipeline (`downloadVimeoVideo`)
Once a queued task starts, `downloadVimeoVideo` runs the following choreography:
1. **Ensure metadata** &mdash; reuse provided `videoInfo` or re-run `extractVideoInfo`. For embed downloads it may call `extractVideoInfoFromThirdPartyEmbed` again to enrich API results with player-config URLs.
2. **Evaluate available assets** &mdash; checks for progressive MP4s, HLS playlists, or DASH manifests. Embeds missing download info trigger an enrichment attempt via `extractVideoInfoFromThirdPartyEmbed`.
3. **Select strategy order** based on `videoInfo.method`:
   - `third_party_embed_*`: try content-script URLs → config → API.
   - `review`, `ondemand`, `config`, playlist-specific methods: config → API.
   - `player_config_extraction` & other HTML-based detections: content-script (if it already has URLs) → API → config.
   - API-derived results: API → config.
4. **Attempt strategies sequentially** until one succeeds or a cancellation occurs. User cancellations short-circuit remaining fallbacks.

### `downloadFromContentScript`
- Prefers progressive URLs harvested from `window.playerConfig`. Sorts by resolution and honors `selectedQualityIndex` when provided.
- If no MP4 succeeds, it switches to HLS playlists:
  - Applies testing overrides for `sf=ts` / `sf=fmp4` (controlled by `TESTING_CONFIG`).
  - Calls `hlsStreamContainsAudio` to determine if video and audio are combined.
  - Uses `downloadHLSVideo` for muxed streams or `downloadHLSVideoWithSeparateAudio` when separate tracks are required (delegating to FastStream merging).

### `downloadFromConfig`
- Reuses progressive/HLS data that may already live on `videoInfo` to avoid redundant network requests.
- Otherwise fetches `videoInfo.config` via `extractVideoInfoFromConfig`, mirrors the progressive-first then HLS fallback order, and reuses the same HLS handlers as above.

### `downloadFromAPI`
- Ensures fresh API data (re-fetches if the `files`/`download` arrays are missing) so private videos work when the user is authenticated.
- Picks the requested quality (`selectedQualityIndex`) or the highest resolution file.
- Falls back from `files` to `download` arrays if needed, then uses the generic `downloadFile` path.

## HLS segment handling
- `parseM3U8` provides lightweight parsing for master/media playlists, initialization segments, and duration calculations.
- `downloadHLSVideo` handles muxed streams by downloading the chosen variant and assembling segments sequentially.
- `downloadHLSVideoWithSeparateAudio` and, more specifically, `downloadHLSSeparateAVSegments`:
  - Batch-downloads audio and video segments (using service worker fetch first, then frame-based fetch as fallback).
  - Persists segment data in IndexedDB via `set(...)` from `indexed-db.js`.
  - Queues a task for the offscreen FastStream document (`offscreen-faststream.html`) to merge A/V segments, keeping the service worker responsive.
  - Tracks progress in segment units, reserving the final 15% for the merge phase.
- Offscreen tasks are registered with `registerOffscreenRequest` so cancellation requests can propagate to the worker.

## Progress reporting & UI updates
- Each download has a registry entry (`DownloadTaskRegistry`) that owns progress, chrome download IDs, and status text.
- `sendProgressUpdate` mirrors status to:
  - The popup via runtime messages (`DOWNLOAD_PROGRESS`, etc.).
  - The in-page download manager via `sendDownloadManagerMessage({ action: 'showDownloadProgress', ... })`.
- `updateGlobalDownloadState` persists snapshots in `chrome.storage.local` so the download manager can reconstruct state after reloads. Entries linger briefly (`COMPLETE_LINGER_MS = 2500`) to show 100% completion before cleanup.
- The content script bridges download-manager controls back to the background through DOM events (`vimeoDownloader:control`).

## Cancellation & cleanup
- Popup or download-manager cancellation sends `{ action: 'cancelDownload', downloadId }`.
- `cancelDownload` in the background reconciles queue IDs, chrome download IDs, and offscreen requests, aborting any active `AbortController` and propagating status updates.
- For segmented downloads, cancellation hits `cancelContextById`, invokes `requestOffscreenCancellation`, and clears cached segments / storage entries.
- Cleanup removes entries from `DownloadTaskRegistry`, storage snapshots, and progress caches so re-downloads start fresh.

## Sequence summaries
### Direct Vimeo page (progressive success)
1. Popup detects Vimeo URL → sends `getVideoInfo`.
2. Background `extractVideoInfo` succeeds via direct config → popup displays metadata.
3. User clicks **Download** → background queues task.
4. `downloadVimeoVideo` reuses config data → `downloadFromConfig` picks a progressive MP4.
5. `downloadFile` hands off to `chrome.downloads.download`; progress updates stream back to the download manager.

### Third-party embed (separate audio/video)
1. Popup cannot match the current URL → requests `findVimeoEmbed`.
2. User chooses an embed; popup re-issues `getVideoInfo` with `embedInfo`.
3. Background anchors extraction to the selected frame; player config lacks progressive URLs, so only HLS is available.
4. `downloadVideo` queues the task. When dequeued, `downloadVimeoVideo` prioritizes `downloadFromContentScript`, discovers HLS-only playback, and calls `downloadHLSVideoWithSeparateAudio`.
5. Segments download in batches, saved to IndexedDB, then merged by FastStream. Completion updates propagate through the download manager before cleanup.

---
This flow mirrors the current implementation and should be used as the authoritative reference when modifying detection or download behaviour.

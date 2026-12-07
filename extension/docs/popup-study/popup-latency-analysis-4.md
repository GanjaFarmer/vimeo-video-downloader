# Vimeo Popup Latency Analysis 4

## Purpose
This report documents the slower metadata resolution observed while resolving `https://vimeo.com/1125786946` from a third-party embed. It traces each stage in `background-enhanced.js`, clarifies the fallback chain, and outlines low-risk optimisations to reduce waiting time.

---

## Timeline from the captured session
Chronological highlights:

1. **Startup routines**
   - `🚀 Background script starting...`
   - `VIMEO HANDLER FILE LOADED WITH FMP4 TESTING CODE`
   - `VIMEO HANDLER CREATED - FORCE_TS_FORMAT: true, FORCE_FMP4_FORMAT: false`
   - Installation hooks run (`✅ Background script loaded successfully`, `✅ DNR rules installed...`).
   - FastStream offscreen document is created and marked ready (multiple `Creating new FastStream offscreen document...` → `✅ FastStream offscreen document is ready.` messages). These are cold-start tasks and not the primary latency cause, though they add log noise.

2. **Background chatter**
   - Repeated `🔔 Background received message: Object` paired with `🔍 MESSAGE: Received undefined message` continue throughout. They come from the FastStream bridge and can obscure the timing of real work.

3. **Embed discovery stage**
   - `🔍 Processing findVimeoEmbed request`
   - `🔍 Searching for Vimeo embeds on current page`
   - `✅ Found 28 Vimeo embed(s): Array(28)`
   - `🪵 [FIND] Returning single refined embed option` and `🪵 [FIND] Single embedInfo picked: Object`
   - The handler spends time ranking and refining among 28 options before moving forward.

4. **Third-party embed extraction (failed)**
   - `🎬 Processing extractVideoInfo request`
   - `🔍 Extracting video info from third-party embed: Object`
   - `🚀 Attempting to get full DOM from content script.`
   - `⚠️ Could not find playerConfig in any of the frames.` → the embed didn’t expose `window.playerConfig`, so the fast path fails.
   - `🔍 Falling back to original extraction methods for third-party embed.`

5. **Primary page extraction (successful but heavy)**
   - `🔍 extractVideoInfo called with URL: https://vimeo.com/1125786946`
   - `✅ Extracted video ID: 1125786946`
   - `🔄 Trying content script extraction first...`
   - Content script immediately switches to HTML parsing: `🔄 Trying direct HTML parsing...`
   - `🔍 Fetching page HTML directly...` → `✅ Fetched page HTML, length: 246025`
   - `❌ No window.playerConfig found in HTML`
   - Searches for structured data: `🎯 FOUND JSON-LD microdata!` → `📋 Parsed JSON-LD data: Array(2)` → `✅ Found VideoObject in JSON-LD`
   - Extracts `embedUrl` and fetches embed page: `🎯 Found embedUrl: https://player.vimeo.com/video/1125786946?h=5ed8e64063`
   - `🔄 Fetching embed page for download URLs...` → `✅ Fetched embed page HTML, length: 26808`
   - `🎯 Found playerConfig in embed page!`
   - Builds final payload: `✅ Successfully parsed embed playerConfig`, `✅ Found HLS URL...`, `✅ Found DASH URL...`, `✅ Successfully combined JSON-LD + embed data`
   - `✅ Successfully extracted from HTML parsing`
   - `✅ Video info extracted successfully from content script`

The popup only updates after all of these sequential fallbacks complete, which explains the noticeable delay.

---

## Extraction order in this scenario
1. Popup triggers `findVimeoEmbed`; 28 candidates are discovered and reduced to one embed option.
2. Background attempts `extractVideoInfoFromThirdPartyEmbed` but fails to access `playerConfig` in the iframe.
3. Handler falls back to the canonical page URL and invokes `extractVideoInfo` again.
4. Content script can’t read `window.playerConfig`, so it launches the HTML parsing pipeline.
5. Large page HTML is fetched and scanned for JSON-LD.
6. JSON-LD yields the secure `embedUrl`.
7. Background fetches the embed page, parses `playerConfig`, and assembles HLS/DASH URLs.
8. Result is returned to the popup.

Every fallback is sequential, so each network call waits for the previous phase to finish.

---

## Latency contributors
1. **Embed ranking overhead** – Evaluating 28 embeds before choosing one adds DOM inspection time.
2. **Third-party iframe probe failure** – Collecting full DOM snapshots and searching each frame takes time before the fallback triggers.
3. **Large HTML fetch** – Downloading and parsing ~246 KB of watch-page HTML is the dominant network cost.
4. **Secondary embed fetch** – An additional 26 KB request for the embed page happens after the main page parse.
5. **Log noise** – Offscreen debug spam makes profiler timelines harder to interpret and diagnose.

---

## Optimisation ideas (behaviour unchanged)
1. **Short-circuit via JSON-LD** – If `findVimeoEmbed` already surfaced a canonical video ID, jump straight to JSON-LD parsing without attempting full DOM dumps of every iframe.
2. **Cache embed selection** – Store the refined embed choice for a short TTL so repeated popup opens avoid re-scanning 28 candidates.
3. **Parallel requests** – Kick off the embed-page fetch as soon as JSON-LD reveals the `embedUrl`, instead of waiting for other parsing steps to complete.
4. **Selective DOM capture** – Limit `extractVideoInfoFromThirdPartyEmbed` to the top-ranked iframe rather than iterating all frames in depth-first order.
5. **Mute offscreen heartbeats** – Rate-limit "Received undefined message" logs so latency traces remain readable.

---

## Suggested follow-up experiments
- Instrument timers around each phase (embed discovery, DOM capture, page fetch, embed fetch) using `performance.now()` to quantify contributions.
- Prototype a cache for `embedUrl` resolutions keyed by video ID using `chrome.storage.session` to measure repeat-load benefits.
- Compare behaviour on pages with fewer embeds to verify if the bulk of the delay comes from the iframe DOM collection.
- Evaluate whether requesting the `config` JSON directly (if authenticated) can bypass both HTML fetches in this fallback path.

Understanding this heavy fallback makes it easier to focus optimisation work on embed detection efficiencies and redundant network requests.


https://vimeo.com/1125786946

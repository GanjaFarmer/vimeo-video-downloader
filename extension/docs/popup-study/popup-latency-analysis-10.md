# Vimeo Popup Latency Analysis 10

## Purpose
This trace covers a straightforward third-party page with a single Vimeo embed that is immediately available. It documents how the downloader identifies the embed, extracts `playerConfig` on the first attempt, and notes minor improvements to keep this fast path consistent.

---

## Timeline from the captured session
Chronological highlights:

1. **Startup routines**
   - Standard cold-start noise: `🚀 Background script starting...`, handler flags, FastStream preloading, DNR rule installation, and the offscreen worker’s readiness cycle. These precede the popup interaction and do not drive latency here.

2. **Offscreen chatter**
   - Repeated `🔔 Background received message: Object` and `🔍 MESSAGE: Received undefined message` logs from the FastStream bridge appear throughout the trace. They are informational noise rather than a bottleneck.

3. **Embed discovery**
   - `🔍 Processing findVimeoEmbed request`
   - `🔍 Searching for Vimeo embeds on current page`
   - `✅ Found 1 Vimeo embed(s): Array(1)`
   - `🪵 [FIND] Returning single refined embed option`
   - `🪵 [FIND] Single embedInfo picked: Object`
   - Because the embed is present on initial scan, no retries or extra DOM work are required.

4. **Third-party embed extraction (fast path)**
   - `🎬 Processing extractVideoInfo request`
   - `🔍 Extracting video info from third-party embed: Object`
   - `🚀 Attempting to get full DOM from content script.`
   - `✅ Successfully extracted playerConfig from target frame`
   - With `playerConfig` available in the iframe, the handler can immediately assemble metadata and stream URLs, returning the result to the popup.

---

## Extraction order in this scenario
1. Popup triggers `findVimeoEmbed` for the third-party page.
2. First DOM scan finds the embed and selects it.
3. Background executes `extractVideoInfoFromThirdPartyEmbed`.
4. Content script captures the iframe DOM and reads `window.playerConfig` successfully.
5. Video metadata and download URLs are returned to the popup without any additional network calls.

---

## Latency contributors
1. **Single DOM snapshot** – Capturing the iframe DOM is the only meaningful work; it completes quickly.
2. **Offscreen log spam** – The “Received undefined message” entries clutter the trace but don’t slow execution.

Overall latency is minimal because there are no retries and no fallback network fetches.

---

## Optimisation ideas (behaviour unchanged)
1. **Skip redundant logging** – Suppress or batch the offscreen heartbeat logs to keep traces concise during profiling.
2. **Cache iframe configs** – Store recently accessed `playerConfig` blobs (keyed by video ID) in session storage so reopening the popup avoids another DOM snapshot within a short window.
3. **Telemetry for quick hits** – Emit a structured event (e.g., `extraction_path = iframe_playerConfig`) to track the percentage of requests hitting this ideal path over time.

---

## Suggested follow-up experiments
- Measure the actual DOM snapshot duration with `performance.now()` to ensure future script changes don’t make this path slower.
- Validate behaviour on pages with multiple iframes to confirm that the heuristic reliably chooses the intended embed without retries.
- Test pages where the iframe is hidden behind interactions (accordion/tab) to understand when this fast path ceases to apply.

This log exemplifies the best-case experience: finding `playerConfig` immediately keeps the popup snappy and avoids heavier extraction strategies.


https://app.gtowizard.com/coaching?video_id=2f6e266f-90fe-422f-83dc-2147ff5a6d4e
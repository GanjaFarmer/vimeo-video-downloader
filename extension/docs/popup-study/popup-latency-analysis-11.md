# Vimeo Popup Latency Analysis 11

## Purpose
This log combines two successive popup interactions on the same page, each hitting the fast iframe path. It highlights how the first pass establishes context, the second pass reuses the same embed, and how excessive queue-status polling and debug spam can still clutter the trace.

---

## Timeline from the captured session
Chronological highlights:

1. **Startup routines**
   - Standard background boot sequence: `🚀 Background script starting...`, handler flags, FastStream preload, DNR rules, and the offscreen worker’s readiness handshake. These precede the user action and serve as log noise here.

2. **Offscreen chatter**
   - Continuous `🔔 Background received message` entries and the recurring `📱 FASTSTREAM OFFSCREEN: 🔍 MESSAGE: Received undefined message` debug lines dominate the trace. Later, the popup begins polling `getQueueStatus` for `visibility`/`bootstrap`, amplifying the noise.

3. **First popup interaction**
   - `🔍 Processing findVimeoEmbed request`
   - `🔍 Searching for Vimeo embeds on current page`
   - `✅ Found 1 Vimeo embed(s)`
   - `🪵 [FIND] Returning single refined embed option`
   - `🪵 [FIND] Single embedInfo picked`
   - `🎬 Processing extractVideoInfo request`
   - `🔍 Extracting video info from third-party embed`
   - `🚀 Attempting to get full DOM from content script.`
   - `✅ Successfully extracted playerConfig from target frame`
   - The embed is available immediately, so the fast path succeeds without retries or network fallbacks.

4. **Queue polling noise**
   - After the first extraction, the popup issues repeated `getQueueStatus` messages with reasons `visibility`, `bootstrap`, and `checkDownloadStatus`. Each response generates additional debug entries, making the log harder to read even though no actual work is pending.

5. **Second popup interaction (same page)**
   - Another `findVimeoEmbed` request is triggered, likely by reopening the popup or refreshing the embed list.
   - The same single iframe is found instantly.
   - `getVideoInfo` runs again with the cached embedInfo.
   - `extractVideoInfoFromThirdPartyEmbed` repeats the DOM snapshot and retrieves `playerConfig` successfully a second time.

Throughout, the heavy log chatter obscures the fact that both extractions are fast and successful.

---

## Extraction order in this scenario
1. Popup opens and scans the page for embeds (single iframe found).
2. `extractVideoInfoFromThirdPartyEmbed` grabs `playerConfig` directly from the iframe; popup shows metadata/download options.
3. Popup (or background) polls `getQueueStatus` repeatedly even though no downloads are queued.
4. Popup reissues `findVimeoEmbed` / `getVideoInfo` for the same embed; the handler repeats the fast iframe extraction.

---

## Latency contributors
1. **DOM snapshot** – Quick, both times. No retries or fallbacks needed.
2. **Queue polling spam** – Repeated `getQueueStatus` requests post-extraction add overhead and flood logs.
3. **Offscreen heartbeat logs** – The "Received undefined message" spam persists, reducing trace readability.

Actual extraction latency is minimal; most noise stems from redundant messaging.

---

## Optimisation ideas (behaviour unchanged)
1. **Throttle queue polling** – Back off or suspend `getQueueStatus` messages once the queue is empty to reduce log chatter and background work.
2. **Cache iframe results** – After the first successful `playerConfig` extraction for a given video ID, reuse it for subsequent popup opens within the session to skip the second DOM snapshot entirely.
3. **Deduplicate debug messages** – Rate-limit identical "undefined message" logs from the offscreen worker and `DEBUG_MESSAGE` echoes to keep traces manageable.
4. **Structured logging for duplicate hits** – Emit a log like `extraction_path=iframe (cached=true/false)` to differentiate initial versus repeat extractions when analysing traces.

---

## Suggested follow-up experiments
- Instrument a counter for `getQueueStatus` requests per popup session to identify over-polling.
- Test whether caching `playerConfig` in memory or `chrome.storage.session` avoids the repeat DOM snapshot while keeping data fresh.
- Monitor user flows where the popup auto-refreshes embed lists to ensure logging stays human-readable.

This dual-pass trace shows the ideal extraction path executed twice in quick succession; refining the surrounding message traffic will make future debugging much easier without changing core behaviour.

https://shiatsuapos.com/55-convegno-nazionale-apos

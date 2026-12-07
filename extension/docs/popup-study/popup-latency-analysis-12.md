# Vimeo Popup Latency Analysis 12

## Purpose
This log captures repeated popup interactions on a page with a single Vimeo iframe. Both extractions succeed instantly via the iframe’s `playerConfig`, but the session is flooded with queue-status polling and mirrored debug messages. This write-up highlights the successful path, the redundant chatter, and opportunities to keep traces lean.

---

## Timeline from the captured session
Chronological highlights:

1. **Startup routines**
   - Same cold-start noise as earlier traces: background launch, handler flags, FastStream preload, DNR installation, offscreen document creation, and readiness acknowledgements. These are incidental to the popup’s performance.

2. **Offscreen chatter begins**
   - From the start, the logs are saturated with `🔔 Background received message` events and `📱 FASTSTREAM OFFSCREEN: 🔍 MESSAGE: Received undefined message`. Later, every popup poll echoes these messages, doubling the spam.

3. **First popup interaction**
   - `🔍 Processing findVimeoEmbed request`
   - `🔍 Searching for Vimeo embeds on current page`
   - `✅ Found 1 Vimeo embed(s)` → `🪵 Returning single refined embed option` → `🪵 Single embedInfo picked`
   - `🎬 Processing extractVideoInfo request`
   - `🔍 Extracting video info from third-party embed`
   - `🚀 Attempting to get full DOM from content script.`
   - `✅ Successfully extracted playerConfig from target frame`
   - The first query completes through the fast iframe path—no fallbacks needed.

4. **Queue polling storm**
   - Immediately after the first extraction, the popup issues repeated `getQueueStatus` requests (`reason: visibility/bootstrap/focus`) plus `checkDownloadStatus`. Each poll triggers a `DEBUG_MESSAGE` echo of the offscreen “undefined message,” dramatically increasing noise while no downloads are active.

5. **Second popup interaction (shortly after)**
   - Another `findVimeoEmbed` / `getVideoInfo` cycle runs for the same iframe (`//player.vimeo.com/video/1097413677`).
   - `extractVideoInfoFromThirdPartyEmbed` repeats the iframe DOM snapshot and retrieves `playerConfig` instantly again.
   - Following this, the queue polling continues, repeating the same pattern of redundant messages.

Overall, the functional work is trivial; the surrounding telemetry dominates the log volume.

---

## Extraction order in this scenario
1. Popup opens, discovers the sole iframe, and extracts `playerConfig` directly.
2. Popup (or background) keeps polling queue status despite an empty queue, echoing offscreen debug messages.
3. Popup repeats the embed discovery/extraction for the same iframe; again the fast path succeeds immediately.
4. Queue polling and debug echo spam resume even though nothing changed.

---

## Latency contributors
1. **DOM snapshot** – Minimal cost; the iframe yields `playerConfig` instantly in both passes.
2. **Excessive queue polling** – Hundreds of `getQueueStatus` calls add overhead and bury useful logs.
3. **Debug echo spam** – Each poll duplicates the “Received undefined message” logs, obscuring the true signal.

Extraction latency stays low; the user-visible delays (if any) would stem from UI polling rather than data retrieval.

---

## Optimisation ideas (behaviour unchanged)
1. **Throttle queue polling** – Pause or exponentially back off `getQueueStatus` when the queue is empty to reduce message volume and CPU churn.
2. **Cache iframe results** – Store `playerConfig` for video `1097413677` (or any ID) in session memory so repeated popup opens skip the DOM snapshot entirely.
3. **Deduplicate debug logs** – Coalesce identical `DEBUG_MESSAGE` lines or gate them behind a verbosity flag so traces remain readable.
4. **Structured logging** – Emit a succinct entry like `extraction_path=iframe cached=false/true` to identify when the second extraction reuses cached data, aiding telemetry.

---

## Suggested follow-up experiments
- Add metrics for `getQueueStatus` frequency per popup session to detect over-polling.
- Implement a silent mode for offscreen heartbeat logs when `DEBUG` isn’t explicitly enabled.
- Verify that the popup UI stops polling once the user closes it; lingering polls might indicate a cleanup bug.
- Test caches across multiple video IDs to ensure stale data isn’t served while still avoiding redundant DOM work.

Despite the overwhelming logging noise, the core downloader path functions perfectly here—streamlining telemetry will make future debugging sessions far less painful.

https://kinstretchwithbeard.vhx.tv/10-20-minutes/videos/short-class-34-full-body-warm-up

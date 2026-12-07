# Vimeo Popup Latency Analysis 8

## Purpose
This trace examines a Vimeo Live/Event page (`https://vimeo.com/event/4745644`). It shows how the downloader combines the event API with fallback HTML parsing attempts, why the config path wins, and what could streamline the experience further.

---

## Timeline from the captured session
Chronological highlights:

1. **Startup routines**
   - Standard cold-start chatter: `🚀 Background script starting...`, handler flags, FastStream preloading, DNR rule installation.
   - Offscreen worker bootstrap (`Creating new FastStream offscreen document...` → `✅ FastStream offscreen document is ready.`) generates noise but doesn’t affect the popup request directly.

2. **Offscreen chatter**
   - Repeated `🔔 Background received message: Object` and `🔍 MESSAGE: Received undefined message` lines from the FastStream bridge continue throughout.

3. **Event extraction flow**
   - `🎬 Processing extractVideoInfo request`
   - `🔍 extractVideoInfo called with URL: https://vimeo.com/event/4745644`
   - `🔍 Extracting video info from event page: https://vimeo.com/event/4745644`
   - `✅ Event API response: Object` – the event endpoint returns structured data including a signed `config` URL.
   - `🔍 Extracting video info from config: https://player.vimeo.com/video/1126424782/config?...`
   - `✅ Config response: Object`

4. **HTML parsing attempt (fails)**
   - Despite having config data, the handler also triggers the general page parsing path:
     - `🔍 Extracting video info from page: https://vimeo.com/event/4745644`
     - `🔄 Trying direct HTML parsing...`
     - `✅ Fetched page HTML, length: 102661`
     - `❌ No window.playerConfig found in HTML`
     - `🔍 Searching for player page config...`
     - `🔍 Searching for JSON-LD microdata...`
     - `❌ No JSON-LD microdata found`
     - `⚠️ HTML parsing failed`
   - A final fallback (`🔄 Trying direct HTML parsing as fallback...`) is logged but the handler ultimately relies on the earlier config payload.

5. **Success via event data**
   - `✅ Video info extracted successfully from event page`
   - Popup can display metadata and offer downloads based on the config response.

---

## Extraction order in this scenario
1. Popup requests `extractVideoInfo` for the event URL.
2. Handler contacts the event API (`/event/<id>`) and retrieves a signed `config` URL.
3. Player `config` JSON is fetched and parsed successfully.
4. In parallel, the generic HTML parsing pipeline runs but finds no embedded config or JSON-LD, ultimately failing.
5. Final result is built from the config JSON and returned to the popup.

---

## Latency contributors
1. **Event API call** – A single JSON request; generally quick.
2. **Config JSON fetch** – Primary data source for playback URLs.
3. **Redundant HTML parsing** – Fetching 100 KB of page HTML and scanning for player data adds extra latency even though the config was already available.
4. **Log noise** – Offscreen heartbeat messages clutter the trace, making it harder to profile real delays.

Latency is still acceptable because the config path succeeds early, but the HTML fetch adds avoidable overhead.

---

## Optimisation ideas (behaviour unchanged)
1. **Skip HTML parsing when config already resolved** – After a successful event API response, short-circuit the generic page parser to avoid redundant network calls.
2. **Cache event metadata** – Store `{ eventId → configUrl }` for a short TTL (e.g., session storage) so re-opening the popup is instant.
3. **Throttle offscreen debug noise** – Suppress "Received undefined message" logs while profiling to keep traces readable.
4. **Prepopulate UI from event response** – If the event API already supplies title/thumbnails, surface them in the popup while the config fetch finalises.

---

## Suggested follow-up experiments
- Instrument `performance.now()` timings for the event API, config fetch, and HTML parsing to quantify the redundant cost.
- Test expired or password-protected event links to ensure the handler surfaces meaningful errors before hitting fallbacks.
- Evaluate whether the event API contains stream quality info that could bypass some config lookups.

This event page flow represents a mostly happy path leveraging the event API, with room to shave a network request by bypassing the generic parser once the config URL is known.


https://vimeo.com/event/4745644

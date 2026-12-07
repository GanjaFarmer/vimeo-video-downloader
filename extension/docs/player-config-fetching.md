# Player Config Fetching Methods

This document summarizes how the Vimeo Downloader discovers and fetches Vimeo player configuration (playerConfig) and related config URLs across different page types and embeds.

## Summary
- We obtain Vimeo “player config” JSON primarily from the page or player frame, and secondarily from signed config URLs discovered via HTML, JSON-LD, or Vimeo APIs. When Referer/cookies are required, we fetch via the actual player iframe to preserve headers.

## Primary Methods
- Direct HTML parse of `window.playerConfig` on Vimeo pages, brace-counted extraction to a full JSON object (`vimeo-downloader/background-enhanced.js:3616, 3642`).
- HTML scan for embedded config URLs:
  - `data-config-url` attribute and `vimeo.(clip|vod_title)_page_config → player.config_url` (`vimeo-downloader/background-enhanced.js:3799, 3812`).
- JSON-LD (VideoObject) detection → use `embedUrl` to get inline `playerConfig` or construct a config URL fallback (`vimeo-downloader/background-enhanced.js:3851, 4087`).
- Inline `playerConfig` from a live `player.vimeo.com` frame (MAIN world) using scripting (`vimeo-downloader/background-enhanced.js:1366`).
- Direct config fetch by video ID, including unlisted hash `h=...` (`vimeo-downloader/background-enhanced.js:4087, 5425, 5438`).

## Frame-Assisted Fetch
- JSON fetch via the player iframe to preserve Referer/cookies when direct fetch is blocked:
  - Background locates `player.vimeo.com` frames and asks content script to fetch JSON (`vimeo-downloader/background-enhanced.js:1210`).
  - Content script `fetchJSON` runs in-frame with credentials and JSON headers (`vimeo-downloader/content-enhanced.js:1714`).
- Inline `window.playerConfig` retrieval from frames (`vimeo-downloader/background-enhanced.js:1366`). Also exposed via message `getPlayerConfig` (`vimeo-downloader/content-enhanced.js:1796`).

## Special Page Types
- Review pages: call review data endpoint to get `clipData.configUrl`, then fetch config (`vimeo-downloader/background-enhanced.js:4307, 4315, 4330`).
- Event pages: obtain JWT (`/_next/viewer`) then call Live Events API to get `config_url`, then fetch config (`vimeo-downloader/background-enhanced.js:4359, 4366, 4394`).
- On‑Demand pages: scan HTML for `data-config-url` or `vimeo.config` as fallback to get ID/URL (`vimeo-downloader/background-enhanced.js:4268, 4279`).

## URLs Used
- Player config (central): `https://player.vimeo.com/video/<videoId>/config[?h=<unlisted_hash>]` (`vimeo-downloader/background-enhanced.js:4087, 5425, 5438`).
- Player embed (for inline config and in-frame fetch): `https://player.vimeo.com/video/<videoId>[?h=<hash>]`.
- Review data → config URL:
  - `https://vimeo.com/<user>/review/data/<videoId>/<hash>` → `clipData.configUrl` (`vimeo-downloader/background-enhanced.js:4315`).
- Events → config URL:
  - Get JWT: `https://vimeo.com/_next/viewer` (`vimeo-downloader/background-enhanced.js:4359, 3556`).
  - Live events API: `https://api.vimeo.com/live_events/<eventId>?fields=...` (Authorization: `jwt <token>`) (`vimeo-downloader/background-enhanced.js:4366–4378`).
- Videos API (fallback/merge path):
  - `https://api.vimeo.com/videos/<videoId[:hash]>?fields=config_url,...` (`vimeo-downloader/background-enhanced.js:4463, 4478`).
  - If `config_url` present, fetch it and merge results (`vimeo-downloader/background-enhanced.js:4542–4566`).
- HTML-derived config URLs:
  - `data-config-url="...player.vimeo.com/video/<id>/config..."` (`vimeo-downloader/background-enhanced.js:3803`).
  - `vimeo.clip_page_config.player.config_url` or `vimeo.vod_title_page_config.player.config_url` in HTML (`vimeo-downloader/background-enhanced.js:3812–3831`).
- OTT pages: `window.OTTData.config_url` or `.player.config_url` (`vimeo-downloader/background-enhanced.js:5684`).

## What We Extract From Config
- Progressive MP4s: `request.files.progressive[*].url`, plus quality/width/height/mime (`vimeo-downloader/background-enhanced.js:3718–3731, 4634–4649`).
- HLS: `request.files.hls.cdns[default_cdn].url|avc_url` with `separate_av`, CDN map (`vimeo-downloader/background-enhanced.js:3737–3756, 4656–4680`).
- DASH (when present): `request.files.dash.cdns` (`vimeo-downloader/background-enhanced.js:3760–3772`).
- Metadata: `video.id`, `video.title`, duration, owner, thumbnails, description.

## Key Code References
- Page HTML extraction and config URL discovery: `vimeo-downloader/background-enhanced.js:3616, 3642, 3799, 3812, 3851`.
- Frame JSON fetch helper (preserve Referer): `vimeo-downloader/background-enhanced.js:1210`; content handler: `vimeo-downloader/content-enhanced.js:1714`.
- Inline frame playerConfig read: `vimeo-downloader/background-enhanced.js:1366`; responder: `vimeo-downloader/content-enhanced.js:1796`.
- Build config by ID/hash: `vimeo-downloader/background-enhanced.js:4087`.
- Review: `vimeo-downloader/background-enhanced.js:4315`.
- Events (JWT + API): `vimeo-downloader/background-enhanced.js:4359, 4366`.
- Videos API fallback: `vimeo-downloader/background-enhanced.js:4455, 4463, 4542`.
- OTTData config URL: `vimeo-downloader/background-enhanced.js:5684`.
- Flow overview doc: `vimeo-downloader/docs/detection-and-download-flow.md:1`.

## Notes
- When direct fetch of `.../config` fails (403/Referer), we retry via a player iframe (`fetchJSONFromAnyVimeoFrame`), or fall back to inline `window.playerConfig`.
- Each result carries a `method` tag (e.g., `html_player_config_extraction`, `review`, `event`, `third_party_embed_config_url`, `config_from_api`) to inform downstream download logic.


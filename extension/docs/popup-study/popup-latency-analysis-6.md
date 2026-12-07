# Vimeo Popup Latency Analysis 6

## Purpose
This trace documents an on-demand title (`https://vimeo.com/ondemand/thetalent`) that ultimately failed to download. It walks through the log from `background-enhanced.js`, pinpoints where the usual fallbacks break, and outlines mitigation ideas for paywalled / DRM-protected content.

---

## Timeline from the captured session
Chronological highlights:

1. **Startup routines**
   - Standard cold-start noise: `🚀 Background script starting...`, handler flags, FastStream preloading, DNR rule installation, and the offscreen worker’s readiness cycle. These aren’t responsible for the failure but add log clutter.

2. **Offscreen chatter**
   - Continual `🔔 Background received message: Object` and `🔍 MESSAGE: Received undefined message` lines from the FastStream bridge.

3. **On-demand discovery**
   - `🎬 Processing extractVideoInfo request`
   - `🔍 extractVideoInfo called with URL: https://vimeo.com/ondemand/thetalent`
   - `🔍 Fetching on-demand page: https://vimeo.com/ondemand/thetalent`
   - The handler identifies the embedded player URL and immediately pivots to it.

4. **Player iframe attempt (blocked)**
   - `🔍 extractVideoInfo called with URL: https://player.vimeo.com/video/1106412691?autoplay=1&h=bc3aaf007a`
   - `✅ Extracted video ID: 1106412691`
   - `🔄 Trying content script extraction first...`
   - `🔍 Extracting video info from page: ...`
   - Falls into HTML parsing because inline config isn’t exposed.
   - `🔍 Fetching page HTML directly ...`
   - `❌ Failed to extract from HTML: Error: Failed to fetch page: 403`
   - The player endpoint returns 403 (likely geo/DRM/paywall restricted). This kills both the DOM probe and HTML parsing path.
   - `⚠️ HTML parsing failed` → `⚠️ Content script extraction returned null`

5. **Fallback to web client API (succeeds partially)**
   - `🔄 Falling back to web client API...`
   - `🔍 Extracting video info from API for videoId: 1106412691 using web client`
   - `🔄 Fetching JWT for web client...` → `✅ Got JWT token`
   - `✅ API response: Object`
   - `✅ Video info extracted successfully with web client`
   - `✅ Video info extracted successfully from on-demand page`

Despite retrieving metadata via the API, the extension cannot download the asset because the actual media URLs remain inaccessible (likely DRM-protected HLS/DASH or rental-only). The popup shows details, but the download button fails.

---

## Extraction order in this scenario
1. Submit on-demand catalog URL to `extractVideoInfo`.
2. Background fetches the catalog page and finds the embedded player link.
3. Attempts to extract from the player iframe; HTML fetch returns 403, so content-script path fails.
4. Handler falls back to the authenticated “web client” API, obtains metadata successfully.
5. Download step fails afterward because the API metadata doesn’t include usable media URLs (DRM, purchase required, or playback protected).

---

## Latency & failure contributors
1. **HTTP 403 from player iframe** – Prevents access to inline `playerConfig` and the usual HTML parsing route.
2. **Missing media URLs in API response** – The web client metadata reveals title info but not downloadable streams.
3. **DRM / purchase gating** – On-demand titles often require purchase/rental; the refresh token used by the extension likely lacks entitlements, leading to protected streams.
4. **Offscreen log spam** – The “undefined message” noise continues to clutter traces.

---

## Why the final download fails
- The extension ultimately reaches the web client API, which returns metadata but no direct progressive/HLS URLs.
- On-demand assets typically deliver DRM-protected streams (Widevine) or require a valid purchase token. Without the user owning the title, the CDN responds 403 or provides encrypted manifests that FastStream cannot decrypt.
- Consequently, even though the popup displays video details, attempting to download yields an error or empty payload.

---

## Mitigation ideas (within product scope)
1. **Entitlement check surfaces** – Detect the 403 during iframe HTML fetch and surface a user-facing message (“Purchase required / DRM protected; download disabled”).
2. **Graceful button disable** – When fallback data comes from the API without usable URLs, disable the download button and show a tooltip explaining the entitlement requirement.
3. **Telemetry flag** – Log a structured event when API data lacks downloadable streams to monitor frequency.
4. **Cache JWT attempts** – Avoid repeated JWT fetches for the same on-demand item when 403s were already observed.
5. **DRM capability detection** – If the API indicates Widevine-encrypted streams, route the user to a help article instead of attempting a doomed download.

---

## Suggested follow-up experiments
- Instrument explicit error codes (`iframe_fetch_403`, `api_no_streams`) so support sees why downloads fail.
- Verify behaviour with a legitimately purchased on-demand title to confirm the flow succeeds when entitlements exist.
- Explore whether the API response includes `drm_types` or `purchase_required` flags that can be surfaced in the UI.
- Evaluate if the extension should attempt a login flow for entitled users or defer to official download mechanisms.

This trace demonstrates the limits of the current downloader against protected on-demand content: metadata is accessible via the API, but the media streams remain gated behind DRM/purchase requirements, so the UI must communicate the restriction instead of offering a broken download.


https://vimeo.com/ondemand/thetalent

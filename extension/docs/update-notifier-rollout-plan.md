# Update Notifier Rollout Plan (Vimeo First, Then All Apps)

## Current Status (Vimeo)
- Implemented in `vimeo-downloader` popup + background service worker.
- Banner is rendered in `popup.html` outside auth/main sections, so it appears in:
  - activation/auth screen
  - normal post-activation popup screen

## Goal
Show a small banner at the bottom of the popup when a newer extension version is available.

## Scope
- Phase 1: implement for `vimeo-downloader`.
- Phase 2: replicate same pattern across all apps.

## Key Decision
Do **not** add another service worker.

Reason:
- Chrome MV3 already uses a single background service worker (`background-enhanced.js`).
- Adding a second worker is not the right model for extension architecture.
- Reuse existing background service worker for update checks and caching.

## Update Source
Use GitHub Releases API for each app repo:
- Vimeo repo: `serpapps/vimeo-video-downloader`
- Endpoint: `https://api.github.com/repos/serpapps/vimeo-video-downloader/releases/latest`

No auth token required for public repos.
- Optional: add token later if rate limits become a problem.

## Vimeo Implementation Plan

### 1) Config
Add update-check config to `site-config.js`:
- enabled flag
- repo slug (`serpapps/vimeo-video-downloader`)
- check interval (e.g. 6h)
- CTA URL fallback (`https://github.com/<repo>/releases/latest`)

Implemented:
- `SiteConfig.UPDATE_CHECK` in `site-config.js`

### 2) Background service worker
In `background-enhanced.js`, add update module responsibilities:
- Read current version from `chrome.runtime.getManifest().version`
- Fetch latest release from GitHub API
- Compare versions (semver-aware with `v` prefix normalization)
- Cache result in `chrome.storage.local` with timestamp
- Return cached result when still fresh (TTL not expired)
- Expose message action like `update/check`

Suggested stored keys:
- `update:lastCheckedAt`
- `update:lastResult` (latest version, URL, hasUpdate, error)

Implemented:
- Message action: `update/check`
- Caching keys:
  - `update:lastCheckedAt`
  - `update:lastResult`
- Semver-like compare with `v` normalization and pre-release handling

### 3) Popup UI (bottom banner)
In `popup.html`, add bottom area in existing footer:
- Hidden by default
- Text: current version + available version
- CTA button: `View update`
- Dismiss action (optional)

Implemented:
- Banner block added in `popup.html` as `#updateNotice`
- Dismiss button persists per-version via `update:dismissedVersion`

### 4) Popup behavior
In `popup-enhanced.js`:
- On popup load (after auth section state resolved), call background `update/check`
- If `hasUpdate`, show footer banner
- If not, keep hidden
- If check fails, fail silently (no noisy error to user)

Implemented:
- Calls `chrome.runtime.sendMessage({ action: "update/check" })` on popup load
- Handles cache/network/error responses without breaking popup UX

### 5) Styling
In `styles/popup-enhanced.css`:
- Add compact, non-disruptive footer banner styles
- Reuse existing theme variables from `site-config.js`

Implemented:
- Added `.update-notice*` styles using theme variables

### 6) Testing
- Same version as latest release -> no banner
- Local version lower than latest -> banner shown
- API unavailable -> no banner, no popup break
- Cached response path works (no repeated fetch spam)
- Dismissed version remains hidden until a newer release appears

## Vimeo Files Changed
- `site-config.js`
- `background-enhanced.js`
- `popup.html`
- `popup-enhanced.js`
- `styles/popup-enhanced.css`

## Version Compare Rules
- Normalize `v3.0.1` -> `3.0.1`
- Split into numeric parts and compare left-to-right
- Support missing patch (e.g. `3.1` -> `3.1.0`)
- Ignore non-numeric suffix for first pass (can harden later if needed)

## Rollout Template for All Apps
For each app:
1. Set repo slug in app `site-config.js`
2. Reuse shared message contract (`update/check`)
3. Add same popup footer component
4. Reuse same CSS class names and JS handler
5. Validate with that app's repo latest release

## Future Hardening (Optional)
- Add `chrome.alarms` periodic background refresh
- Add ETag support to reduce API usage
- Add optional GitHub token via env-backed build-time inject
- Add reusable shared `update-check.js` module for all apps

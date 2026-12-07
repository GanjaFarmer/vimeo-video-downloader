# Vimeo Video Downloader

Chromium Manifest V3 extension for archiving Vimeo videos — both standalone `vimeo.com` watch pages and embedded `player.vimeo.com` players on external learning portals — directly to local MP4 files.

## Technical Overview

Vimeo frequently serves high-resolution streams as segmented HLS or DASH manifests tied to referrer headers and browser session cookies. This extension reads the active stream inside your browser context and remuxes video and audio tracks locally into a single `.mp4` file without uploading anything to third-party servers.

- **Homepage & documentation:** https://apps.serp.co/vimeo-video-downloader
- **Extension standard:** Chrome Manifest V3 (`service_worker`, `offscreen`, `declarativeNetRequest`)
- **Compatible browsers:** Google Chrome, Brave, Microsoft Edge, Opera, Vivaldi, and Arc

## Unpacked Installation

1. Download `vimeo-video-downloader-v4.0.25-chrome.zip` from GitHub Releases, or clone this repository and use the `extension/` directory.
2. Extract the archive into a permanent folder on your machine.
3. Visit `chrome://extensions` and toggle **Developer mode** on.
4. Choose **Load unpacked** and pick the extracted folder containing `manifest.json`.
5. Open any Vimeo video or course embed page and click the toolbar icon to queue a download.

## Architecture Notes

- `extension/detectors/` & `extension/handlers/`: Detect Vimeo player configs and embedded iframe streams on any page.
- `extension/background-enhanced.js`: Coordinates segment requests and browser download handoff.
- `extension/modules/`: Client-side HLS/DASH to MP4 remuxing using MediaBunny.
- `extension/download-manager/`: Queue UI, transfer progress, and retry controls.

## Trial & Plans

New installs include 3 complimentary downloads per week so you can verify quality and embed support before upgrading at https://apps.serp.co/vimeo-video-downloader.

## Usage Notice

Use strictly for personal offline playback and backup of videos you already have permission to view. Do not share or redistribute copyrighted material.

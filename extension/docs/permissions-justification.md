# Vimeo Video Downloader - Permissions Justification

This document provides a detailed justification for each permission requested in the Vimeo Video Downloader extension manifest.

## Used Permissions

### 1. downloads
**Justification**: Required for downloading Vimeo videos to the user's computer.
**Usage**:
- `background-enhanced.js:273, 420, 3009` - Chrome downloads API calls to initiate file downloads
- `background-enhanced.js:309, 3098` - Cancel downloads when requested
- `background-enhanced.js:324` - Search downloads by ID for progress tracking
- `background-enhanced.js:2746` - Download progress monitoring with onChanged event listener

### 2. activeTab
**Justification**: Required to interact with the currently active tab for video detection and URL extraction.
**Usage**:
- `popup.js:33` - Gets current active tab to check if it's a Vimeo page
- `popup-enhanced.js:523` - Auto-detects Vimeo content from current tab
- `background-enhanced.js:1392, 2204, 2774` - Gets active tab for video extraction operations
- Used implicitly through `chrome.tabs.query({active: true, currentWindow: true})` calls

### 3. storage
**Justification**: Required to store user activation status, license information, and download state.
**Usage**:
- `auth.js:95, 113, 133` - Stores/retrieves license activation data and manages user authentication
- `popup.js:73, 239` - Checks and sets activation status
- `popup-enhanced.js:80, 111, 613` - Download progress state management
- `background-enhanced.js:2980` - License verification

### 4. tabs
**Justification**: Required for tab communication, management, and opening help documentation.
**Usage**:
- `popup.js:33, 45, 99, 260` - Tab queries, content script communication, opening new tabs
- `popup-enhanced.js:523` - Current tab detection for video extraction
- `background-enhanced.js:1392, 1410, 2204, 2774` - Tab management and content script messaging

### 5. scripting
**Justification**: Required to dynamically inject content scripts for video detection on Vimeo pages.
**Usage**:
- `background-enhanced.js:2209, 2785, 2898` - Dynamic content script injection for video extraction
- `popup.js:92` - Content script injection as fallback mechanism

### 6. offscreen
**Justification**: Required to create offscreen documents for video processing with ffmpeg.wasm.
**Usage**:
- `background-enhanced.js:21` - Checks existing offscreen contexts using chrome.runtime.getContexts()
- `background-enhanced.js:59, 79` - Creates and closes offscreen documents for video processing

### 7. cookies
**Justification**: Required to access Vimeo authentication cookies for downloading private/premium videos.
**Usage**:
- `background-enhanced.js:1328` - Gets specific authentication cookies
- `background-enhanced.js:2331, 2337` - Retrieves Vimeo domain cookies for authenticated video access

## Host Permissions

### Used Host Permissions
- `https://vimeo.com/*` - Primary Vimeo domain for video access
- `https://*.vimeo.com/*` - Vimeo subdomains including player and API endpoints
- `https://*.vimeocdn.com/*` - Vimeo CDN for video content delivery
- `https://player.vimeo.com/*` - Vimeo video player embedding
- `https://*.cloudfront.net/*` - AWS CloudFront CDN used by Vimeo
- `https://unpkg.com/*` - Package delivery network for dependencies
- `https://api.gumroad.com/*` - License verification API

## Recommended to Delete (Unused Permissions)

### notifications
**Status**: UNUSED
**Location**: `manifest.json:10`
**Reason**: The extension declares the notifications permission but does not implement any chrome.notifications API calls. No notification functionality exists in the codebase.
**Recommendation**: Remove this permission to follow the principle of least privilege.

### contextMenus
**Status**: UNUSED
**Location**: `manifest.json:11`
**Reason**: The extension declares the contextMenus permission but does not implement any chrome.contextMenus API calls. No context menu functionality exists in the codebase.
**Recommendation**: Remove this permission to follow the principle of least privilege.

### clipboardRead
**Status**: UNUSED
**Location**: `manifest.json:12`
**Reason**: The extension declares the clipboardRead permission but does not implement any navigator.clipboard API calls for reading clipboard content. No clipboard reading functionality is implemented.
**Recommendation**: Remove this permission to follow the principle of least privilege.

### webNavigation
**Status**: UNUSED
**Location**: `manifest.json:17`
**Reason**: The extension declares the webNavigation permission but does not implement any chrome.webNavigation API calls. No web navigation event listeners or related functionality exists in the codebase.
**Recommendation**: Remove this permission to follow the principle of least privilege.

## Summary

This is a comprehensive Vimeo video downloader extension that:
- **7 permissions are actively used** for legitimate video downloading functionality
- **4 permissions are unused** and should be removed (notifications, contextMenus, clipboardRead, webNavigation)
- Implements proper authentication through cookies, video processing with ffmpeg in offscreen documents, and dynamic content script injection for robust video extraction across different Vimeo page types
- Uses extensive Chrome extension APIs for download management, tab communication, and background processing
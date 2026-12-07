// popup-enhanced.js

document.addEventListener("DOMContentLoaded", () => {
  console.log("Popup script loaded and DOM ready");
  console.log("BUILD TAG: adaptive-quality-fix-2026-02-12-c");

  const statusDiv = document.getElementById("status");
  const videoInfoDiv = document.getElementById("videoInfo");
  const downloadBtn = document.getElementById("downloadBtn");
  // Removed URL input and process button elements
  const passwordSection = document.getElementById("passwordSection");
  const passwordInput = document.getElementById("passwordInput");
  const helpBtn = document.getElementById("helpBtn");
  const helpTextDisplay = document.getElementById("helpTextDisplay");
  const bootSplash = document.getElementById("bootSplash");
  const activationSection = document.getElementById("activationSection");
  const mainContent = document.getElementById("mainContent");
  const licenseKeyInput = document.getElementById("licenseKeyInput");
  const emailInput = document.getElementById("emailInput");
  const activateBtn = document.getElementById("activateBtn");
  const activationStatus = document.getElementById("activationStatus");
  const embedDetected = document.getElementById("embedDetected");
  const videoSelectionSection = document.getElementById(
    "videoSelectionSection"
  );
  const videoList = document.getElementById("videoList");
  const qualitySection = document.getElementById("qualitySection");
  const qualitySelect = document.getElementById("qualitySelect");
  const progressContainer = document.getElementById("progress");
  const progressFill = document.getElementById("progressFill");
  const progressText = document.getElementById("progressText");
  const progressSpeed = document.getElementById("progressSpeed");
  const cancelBtn = document.getElementById("cancelBtn");
  const getPlaylistBtn = document.getElementById("getPlaylistBtn");
  const updateNotice = document.getElementById("updateNotice");
  const updateNoticeText = document.getElementById("updateNoticeText");
  const updateNoticeLink = document.getElementById("updateNoticeLink");
  const updateNoticeDismiss = document.getElementById("updateNoticeDismiss");
  console.log("🔍 Cancel button element found:", cancelBtn);

  let currentVideoInfo = null;
  let selectedVideoIndex = null;
  let multipleVideos = [];
  let downloadInProgress = false;
  let lastDownloadId = null;
  let currentQualityOptions = [];
  let updateNoticeVersion = null;
  let hasDownloadAccess = false;
  let hasActiveDownload = false;

  const UPDATE_DISMISSED_VERSION_KEY = "update:dismissedVersion";

  function hideUpdateNotice() {
    if (!updateNotice) return;
    updateNotice.classList.add("hidden");
    updateNoticeVersion = null;
  }

  function showUpdateNotice({ currentVersion, latestVersion, releaseUrl }) {
    if (!updateNotice || !updateNoticeText || !updateNoticeLink) return;

    const safeCurrent = String(currentVersion || "").trim() || "current";
    const safeLatest = String(latestVersion || "").trim() || "latest";
    const safeUrl =
      String(releaseUrl || "").trim() ||
      "https://github.com/serpapps/vimeo-video-downloader/releases/latest";

    updateNoticeText.textContent = `Update available: v${safeLatest} (installed v${safeCurrent})`;
    updateNoticeLink.setAttribute("href", safeUrl);
    updateNotice.classList.remove("hidden");
    updateNoticeVersion = safeLatest;
  }

  async function getStorageValue(key) {
    if (!chrome?.storage?.local) return null;
    return await new Promise((resolve) => {
      try {
        chrome.storage.local.get([key], (data) => {
          if (chrome.runtime.lastError) {
            resolve(null);
            return;
          }
          resolve(data ? data[key] : null);
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  async function setStorageValue(key, value) {
    if (!chrome?.storage?.local) return;
    await new Promise((resolve) => {
      try {
        chrome.storage.local.set({ [key]: value }, () => resolve());
      } catch (_) {
        resolve();
      }
    });
  }

  async function checkForUpdateNotice() {
    if (!chrome?.runtime?.sendMessage) return;
    try {
      const response = await chrome.runtime.sendMessage({ action: "update/check" });
      if (!response || !response.success || !response.hasUpdate || !response.latestVersion) {
        hideUpdateNotice();
        return;
      }

      const latestVersion = String(response.latestVersion || "").trim();
      const dismissedVersion = String(
        (await getStorageValue(UPDATE_DISMISSED_VERSION_KEY)) || ""
      ).trim();

      if (latestVersion && dismissedVersion === latestVersion) {
        hideUpdateNotice();
        return;
      }

      showUpdateNotice({
        currentVersion: response.currentVersion,
        latestVersion,
        releaseUrl: response.releaseUrl
      });
    } catch (error) {
      console.warn("Update check failed:", error?.message || error);
      hideUpdateNotice();
    }
  }

  function showStatus(message, type = "info") {
    // Clear any previous content
    statusDiv.innerHTML = "";
    statusDiv.className = `status ${type}`;

    // Check if this is the "Navigate to a Vimeo video page to begin." message
    if (message === "Navigate to a Vimeo video page to begin.") {
      // Create text span
      const textSpan = document.createElement("span");
      textSpan.textContent = message;
      statusDiv.appendChild(textSpan);

      // Create refresh button
      const refreshBtn = document.createElement("button");
      refreshBtn.textContent = "Refresh";
      refreshBtn.className = "refresh-btn";
      refreshBtn.style.marginLeft = "10px";
      refreshBtn.style.padding = "4px 8px";
      refreshBtn.style.fontSize = "12px";
      refreshBtn.style.border = "1px solid #ccc";
      refreshBtn.style.borderRadius = "4px";
      refreshBtn.style.background = "#f5f5f5";
      refreshBtn.style.cursor = "pointer";
      refreshBtn.title = "Try to detect Vimeo video again";

      // Add click handler to refresh detection
      refreshBtn.addEventListener("click", () => {
        console.log("🔄 Refresh button clicked - retrying video detection");
        showStatus("Checking current page for Vimeo video...", "loading");
        checkCurrentTabForVideo();
      });

      statusDiv.appendChild(refreshBtn);
    } else {
      // For other messages, just set text content as before
      statusDiv.textContent = message;
    }

    console.log(`Status [${type}]: ${message}`);
  }

  function updateShellVisibility() {
    const shouldShowMain = hasDownloadAccess || hasActiveDownload;
    if (shouldShowMain) {
      activationSection.classList.add("hidden");
      mainContent.classList.remove("hidden");
      try {
        if (bootSplash) bootSplash.classList.add("hidden");
      } catch {}
      return;
    }

    activationSection.classList.remove("hidden");
    mainContent.classList.add("hidden");
    try {
      if (bootSplash) bootSplash.classList.add("hidden");
    } catch {}
  }

  function updateDownloadActionAvailability() {
    try { downloadBtn.classList.remove("hidden"); } catch {}
    downloadBtn.disabled = !hasDownloadAccess || downloadInProgress || !currentVideoInfo;
  }

  async function queryBackgroundDownloadState() {
    try {
      const response = await new Promise((resolve, reject) => {
        chrome.runtime.sendMessage({ action: "checkDownloadStatus" }, (reply) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          resolve(reply || null);
        });
      });

      return {
        inProgress: Boolean(response?.success && response?.inProgress),
        currentProgress: response?.currentProgress || null,
      };
    } catch (error) {
      console.log("Could not query background download state:", error);
      return { inProgress: false, currentProgress: null };
    }
  }

  function showProgress(percentage, status, speed = "") {
    // Progress UI now lives in the Download Manager. Keep popup minimal.
    console.log(`📊 [Popup minimized] ${percentage}% - ${status} ${speed || ''}`);
    downloadInProgress = true;
    try {
      chrome.storage.local.set({
        downloadInProgress: true,
        downloadPercentage: percentage,
        downloadStatus: status,
        downloadSpeed: speed,
      });
    } catch {}
    // Do not reveal or update the inline progress bar anymore.
    showStatus("Download in progress. Check the Downloads panel.", "loading");
  }

  function hideProgress() {
    console.log("🔲 Hiding progress");
    downloadInProgress = false;
    hasActiveDownload = false;

    // Clear download state from storage
    chrome.storage.local.remove([
      "downloadInProgress",
      "downloadPercentage",
      "downloadStatus",
      "downloadSpeed",
    ]);

    // Disable cancel button when hiding progress
    cancelBtn.disabled = true;

    progressContainer.classList.add("hidden");
    progressFill.style.width = "0%";
    progressText.textContent = "0%";
    progressSpeed.textContent = "";
    updateDownloadActionAvailability();
  }

  function parseQualityOptionIndex(value) {
    const parsed = Number.parseInt(value, 10);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
  }

  function getSelectedQualityOption() {
    if (!Array.isArray(currentQualityOptions) || currentQualityOptions.length === 0) {
      return null;
    }

    const selectedIndex = parseQualityOptionIndex(qualitySelect.value);
    if (selectedIndex === null) {
      return currentQualityOptions[0] || null;
    }

    return (
      currentQualityOptions.find((option) => option.index === selectedIndex) ||
      currentQualityOptions[0] ||
      null
    );
  }

  function updateDisplayedQuality() {
    const videoResolution = document.getElementById("videoResolution");
    if (!videoResolution) return;

    const selectedQuality = getSelectedQualityOption();
    if (selectedQuality && selectedQuality.width && selectedQuality.height) {
      videoResolution.textContent = `${selectedQuality.width}x${selectedQuality.height}`;
      return;
    }

    if (currentVideoInfo?.width && currentVideoInfo?.height) {
      videoResolution.textContent = `${currentVideoInfo.width}x${currentVideoInfo.height}`;
      return;
    }

    videoResolution.textContent = "";
  }

  function populateQualityDropdown(videoInfo) {
    console.log("🔍 populateQualityDropdown called with videoInfo:", videoInfo);
    console.log("🔍 qualitySection element:", qualitySection);
    console.log("🔍 qualitySelect element:", qualitySelect);
    console.log("🔍 progressiveUrls:", videoInfo.progressiveUrls);
    console.log("🔍 playlistQualities:", videoInfo.playlistQualities);
    console.log("🔍 files:", videoInfo.files);

    // Clear existing options
    qualitySelect.innerHTML = "";
    currentQualityOptions = [];

    // Get available qualities from files array OR progressiveUrls (HTML extraction)
    const availableQualities = [];

    // PRIORITY 1: Check progressiveUrls from HTML extraction
    if (videoInfo.progressiveUrls && Array.isArray(videoInfo.progressiveUrls)) {
      console.log(
        "✅ Found progressiveUrls from HTML extraction:",
        videoInfo.progressiveUrls
      );
      videoInfo.progressiveUrls.forEach((file, index) => {
        availableQualities.push({
          index: index,
          rendition: file.quality || `${file.width}x${file.height}`,
          quality: file.quality || `${file.width}x${file.height}`,
          width: file.width || 0,
          height: file.height || 0,
          size_short: "Direct MP4", // We don't have size info from HTML extraction
          fps: file.fps,
          link: file.url,
        });
      });
    }
    // PRIORITY 2: Adaptive qualities extracted from playlist.json (HLS/DASH)
    else if (
      videoInfo.playlistQualities &&
      Array.isArray(videoInfo.playlistQualities)
    ) {
      console.log(
        "✅ Found adaptive playlist qualities:",
        videoInfo.playlistQualities
      );
      videoInfo.playlistQualities.forEach((quality, index) => {
        availableQualities.push({
          index: Number.isInteger(quality.index) ? quality.index : index,
          rendition:
            quality.rendition ||
            quality.quality ||
            `${quality.width || 0}x${quality.height || 0}`,
          quality:
            quality.quality ||
            quality.rendition ||
            `${quality.width || 0}x${quality.height || 0}`,
          width: quality.width || 0,
          height: quality.height || 0,
          size_short: quality.size_short || "Adaptive stream",
          fps: quality.fps,
          link: quality.url || null,
        });
      });
    }
    // FALLBACK: Check files array from API extraction
    else if (videoInfo.files && Array.isArray(videoInfo.files)) {
      console.log("✅ Found files from API extraction:", videoInfo.files);
      videoInfo.files.forEach((file, index) => {
        // More flexible filtering - include files that have either:
        // 1. A rendition property that's not "adaptive"
        // 2. Width/height properties (progressive files)
        // 3. A link/url property (downloadable files)
        const hasRendition = file.rendition && file.rendition !== "adaptive";
        const hasResolution = file.width && file.height;
        const hasDownloadLink = file.link || file.url;

        if (hasRendition || hasResolution || hasDownloadLink) {
          // Determine quality label
          let qualityLabel = "Unknown";
          if (file.rendition) {
            qualityLabel = file.rendition;
          } else if (file.quality) {
            qualityLabel = file.quality;
          } else if (file.width && file.height) {
            qualityLabel = `${file.width}x${file.height}`;
          }

          // Determine size info
          let sizeInfo = "Unknown size";
          if (file.size_short) {
            sizeInfo = file.size_short;
          } else if (file.size) {
            // Convert bytes to MB if needed
            const sizeInMB = Math.round(file.size / (1024 * 1024));
            sizeInfo = `${sizeInMB} MB`;
          }

          availableQualities.push({
            index: index,
            rendition: qualityLabel,
            quality: file.quality || qualityLabel,
            width: file.width || 0,
            height: file.height || 0,
            size_short: sizeInfo,
            fps: file.fps,
            link: file.link || file.url,
          });
        }
      });
    }

    // Sort by resolution (width) in descending order
    availableQualities.sort((a, b) => (b.width || 0) - (a.width || 0));

    // Debug logging
    console.log("🔍 Video files found:", videoInfo.files);
    console.log("✅ Available qualities after processing:", availableQualities);

    currentQualityOptions = availableQualities
      .map((quality, index) => ({
        ...quality,
        index:
          parseQualityOptionIndex(quality.index) !== null
            ? parseQualityOptionIndex(quality.index)
            : index,
      }))
      .filter((quality) => quality.index !== null);

    if (currentQualityOptions.length === 0) {
      // Hide the quality section when no options are available
      qualitySection.classList.add("hidden");
      console.log("🔍 No quality options available - hiding quality selection");
      updateDisplayedQuality();
      return;
    }

    if (currentQualityOptions.length === 1) {
      // Hide the quality section when only one option is available (no choice)
      qualitySection.classList.add("hidden");
      console.log(
        "🔍 Only one quality option available - hiding quality selection"
      );
      qualitySelect.value = String(currentQualityOptions[0].index);
      updateDisplayedQuality();
      return;
    }

    // Add options to dropdown
    currentQualityOptions.forEach((quality) => {
      const option = document.createElement("option");
      option.value = String(quality.index);
      option.textContent = `${quality.rendition} (${quality.width}x${quality.height}) - ${quality.size_short}`;
      qualitySelect.appendChild(option);
    });

    // Select the highest quality by default
    if (currentQualityOptions.length > 0) {
      qualitySelect.value = String(currentQualityOptions[0].index);
    }

    qualitySection.classList.remove("hidden");
    updateDisplayedQuality();
  }

  function displayVideoInfo(videoInfo) {
    console.log("🎬 displayVideoInfo called with:", videoInfo);
    console.log("🎬 videoInfoDiv element:", videoInfoDiv);
    console.log("🎬 Current videoInfo structure:", {
      title: videoInfo.title,
      thumbnail: videoInfo.thumbnail,
      duration: videoInfo.duration,
      owner: videoInfo.owner,
      width: videoInfo.width,
      height: videoInfo.height,
      description: videoInfo.description,
    });

    currentVideoInfo = videoInfo;

    // Update thumbnail
    const thumbnailImg = document.getElementById("videoThumbnail");
    const thumbnailPlaceholder = document.getElementById(
      "thumbnailPlaceholder"
    );

    console.log("🎬 Thumbnail elements:", {
      thumbnailImg,
      thumbnailPlaceholder,
    });

    if (videoInfo.thumbnail) {
      thumbnailImg.src = videoInfo.thumbnail;
      thumbnailImg.onload = () => {
        thumbnailImg.classList.remove("hidden");
        thumbnailPlaceholder.style.display = "none";
      };
      thumbnailImg.onerror = () => {
        thumbnailImg.classList.add("hidden");
        thumbnailPlaceholder.style.display = "flex";
      };
    } else {
      thumbnailImg.classList.add("hidden");
      thumbnailPlaceholder.style.display = "flex";
    }

    // Update duration badge on thumbnail
    const durationBadge = document.getElementById("durationBadge");
    if (videoInfo.duration) {
      const minutes = Math.floor(videoInfo.duration / 60);
      const seconds = Math.floor(videoInfo.duration % 60);
      durationBadge.textContent = `${minutes}:${seconds
        .toString()
        .padStart(2, "0")}`;
    } else {
      durationBadge.textContent = "";
    }

    // Update video details
    const videoTitle = document.getElementById("videoTitle");
    const videoOwner = document.getElementById("videoOwner");
    const videoResolution = document.getElementById("videoResolution");
    const videoDescription = document.getElementById("videoDescription");

    console.log("🎬 Video detail elements:", {
      videoTitle,
      videoOwner,
      videoResolution,
      videoDescription,
    });

    videoTitle.textContent = videoInfo.title || "Untitled Video";

    // Display owner in metadata
    if (videoInfo.owner) {
      videoOwner.textContent = videoInfo.owner;
    } else {
      videoOwner.textContent = "";
    }

    // Display source max resolution first, then synchronize to selected dropdown quality.
    if (videoInfo.width && videoInfo.height) {
      videoResolution.textContent = `${videoInfo.width}x${videoInfo.height}`;
    } else {
      videoResolution.textContent = "";
    }

    // Display description
    if (videoInfo.description) {
      videoDescription.textContent = videoInfo.description;
      videoDescription.title = videoInfo.description; // Full text on hover
    } else {
      videoDescription.textContent = "";
    }

    console.log("🎬 Making videoInfoDiv visible...");
    videoInfoDiv.classList.remove("hidden");
    videoInfoDiv.style.display = "block";

    // Populate quality dropdown
    console.log("🎯 About to populate quality dropdown...");
    populateQualityDropdown(videoInfo);
    updateDisplayedQuality();
    // Ensure the download button is visible/enabled after a specific selection
    try { downloadBtn.classList.remove("hidden"); } catch {}
    updateDownloadActionAvailability();
    cancelBtn.disabled = true;
    showStatus("Video info extracted. Ready to download.", "success");
  }

  // Removed manual URL processing function - now handles auto-detection only

  async function handleDownload() {
    console.log("⬇️ handleDownload called");

    if (!hasDownloadAccess) {
      showStatus(
        "No access available. If you've used your free trial, please purchase access and try again.",
        "error"
      );
      updateDownloadActionAvailability();
      return;
    }

    if (!currentVideoInfo) {
      console.error("❌ No video info available for download");
      showStatus(
        "No video information available. Please process a URL first.",
        "error"
      );
      return;
    }

    const password = passwordInput ? passwordInput.value : null;
    // Prefer the actual Vimeo embed URL when available
    const url =
      currentVideoInfo?.embedUrl ||
      currentVideoInfo?.iframeSrc ||
      currentVideoInfo?.url ||
      currentVideoInfo?.pageUrl;
    const rawSelectedQualityIndex = qualitySelect.value;
    const parsedSelectedQualityIndex = Number.parseInt(rawSelectedQualityIndex, 10);
    const selectedQualityIndex =
      rawSelectedQualityIndex !== "" &&
      Number.isInteger(parsedSelectedQualityIndex) &&
      parsedSelectedQualityIndex >= 0
        ? parsedSelectedQualityIndex
        : null;
    const selectedQualityOption = getSelectedQualityOption();

    let normalizedUrl = url;
    try { if (normalizedUrl && normalizedUrl.startsWith('//')) normalizedUrl = 'https:' + normalizedUrl; } catch {}
    console.log("📤 Starting download with:", {
      url: normalizedUrl,
      password: password ? "***" : null,
      selectedQualityIndex,
      selectedQuality:
        selectedQualityOption && selectedQualityOption.width && selectedQualityOption.height
          ? `${selectedQualityOption.width}x${selectedQualityOption.height}`
          : null,
    });

    const selectedQualityLabel =
      selectedQualityOption && selectedQualityOption.width && selectedQualityOption.height
        ? `${selectedQualityOption.width}x${selectedQualityOption.height}`
        : null;
    showStatus(
      selectedQualityLabel
        ? `Initiating download (${selectedQualityLabel})...`
        : "Initiating download...",
      "loading"
    );
    downloadInProgress = true;
    downloadBtn.disabled = true;
    cancelBtn.disabled = false;

    try {
      console.log("📤 Sending downloadVideo message to background");
      let sourceTab = null;
      try {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        sourceTab = tabs && tabs[0] ? tabs[0] : null;
      } catch (_) {}
      // Build an embed hint to stabilize background selection and config resolution
      const embedHint = {
        iframeSrc: currentVideoInfo.embedUrl || currentVideoInfo.iframeSrc || null,
        videoId: currentVideoInfo.id || currentVideoInfo.videoId || null,
        pageUrl: currentVideoInfo.pageUrl || sourceTab?.url || null,
        configUrl: currentVideoInfo.config_url || currentVideoInfo.configUrl || null,
        tabId: sourceTab?.id || null,
      };
      const response = await chrome.runtime.sendMessage({
        action: "downloadVideo",
        url: normalizedUrl,
        password: password,
        videoInfo: currentVideoInfo,
        embedInfo: embedHint,
        targetTabId: sourceTab?.id || null,
        selectedQualityIndex: selectedQualityIndex,
      });

      console.log("📥 Received download response from background:", response);

      if (response && response.success) {
        console.log("✅ Download started successfully");
        try { lastDownloadId = response.downloadId || null; } catch {}
        hasActiveDownload = true;
        updateShellVisibility();
        showStatus(
          response.message || "Download started successfully!",
          "success"
        );
      } else {
        console.error("❌ Download failed:", response?.error);
        downloadInProgress = false;
        updateDownloadActionAvailability();
        showStatus(
          response?.error || "An unknown error occurred during download.",
          "error"
        );
      }
    } catch (error) {
      console.error("❌ Error in handleDownload:", error);
      downloadInProgress = false;
      updateDownloadActionAvailability();
      showStatus(`Download Error: ${error.message}`, "error");
    } finally {
      // Don't automatically re-enable the button - let the progress tracking handle it
      console.log(
        "🔄 Download request completed, waiting for progress updates"
      );
    }
  }

  async function handleCancelDownload() {
    console.log("❌ User requested download cancellation");

    try {
      // Use a promise wrapper for better error handling
      const response = await new Promise((resolve, reject) => {
        const payload = lastDownloadId ? { action: "cancelDownload", downloadId: String(lastDownloadId) } : { action: "cancelDownload" };
        chrome.runtime.sendMessage(payload, (response) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
          } else {
            resolve(response);
          }
        });
      });

      if (response && response.success) {
        console.log("✅ Cancel request sent to background");
        showStatus("Cancelling download...", "warning");
        // Don't hide progress here - let the background script send DOWNLOAD_CANCELLED message
      } else {
        console.error(
          "❌ Failed to cancel download:",
          response?.message || "No response"
        );
        showStatus(
          response?.message || "No active download to cancel",
          "warning"
        );
        // If there's nothing to cancel, disable the cancel button
        cancelBtn.disabled = true;
      }
    } catch (error) {
      console.error("❌ Error cancelling download:", error);
      showStatus("Error communicating with background script", "error");
      // If we can't communicate with background, assume no download and disable cancel button
      cancelBtn.disabled = true;
    }
  }

  // Event Listeners
  downloadBtn.addEventListener("click", handleDownload);
  qualitySelect.addEventListener("change", () => {
    updateDisplayedQuality();
  });
  cancelBtn.addEventListener("click", (event) => {
    console.log("🖱️ Cancel button clicked!");
    console.log("🖱️ Cancel button disabled state:", cancelBtn.disabled);
    console.log("🖱️ Download in progress:", downloadInProgress);
    if (!cancelBtn.disabled) {
      handleCancelDownload();
    } else {
      console.log("⚠️ Cancel button is disabled, ignoring click");
    }
  });
  let helpTimeout;
  helpBtn.addEventListener("click", () => {
    // Clear any existing timeout
    if (helpTimeout) {
      clearTimeout(helpTimeout);
    }

    // Show help text
    helpTextDisplay.classList.remove("hidden");

    // Hide help text after 5 seconds
    helpTimeout = setTimeout(() => {
      helpTextDisplay.classList.add("hidden");
    }, 5000);
  });
  if (activateBtn && licenseKeyInput && activationStatus) {
    activateBtn.addEventListener("click", handleActivation);
  }

  // Initialize button states on popup load
  async function initializeButtonStates() {
    try {
      const response = await queryBackgroundDownloadState();
      hasActiveDownload = Boolean(response?.inProgress);
      downloadInProgress = hasActiveDownload;

      if (hasActiveDownload) {
        // Minimal popup UI; actual progress in Download Manager
        cancelBtn.disabled = true;
        downloadBtn.disabled = true;
        showStatus("Download in progress. Check the Downloads panel.", "loading");
      } else {
        // No download active, disable cancel button
        cancelBtn.disabled = true;
        updateDownloadActionAvailability();
      }
    } catch (error) {
      console.log("Could not check download status:", error);
      cancelBtn.disabled = true;
      updateDownloadActionAvailability();
    }
  }

  // Initialize on DOM load
  initializeButtonStates();
  checkForUpdateNotice();

  if (updateNoticeDismiss) {
    updateNoticeDismiss.addEventListener("click", async () => {
      if (updateNoticeVersion) {
        await setStorageValue(UPDATE_DISMISSED_VERSION_KEY, updateNoticeVersion);
      }
      hideUpdateNotice();
    });
  }

  // Removed URL input event listener

  async function handleActivation() {
    const licenseKey = licenseKeyInput.value.trim();
    const email = emailInput.value.trim();

    if (!email) {
      activationStatus.textContent = "Please enter your email.";
      activationStatus.className = "status error";
      return;
    }

    if (!licenseKey) {
      activationStatus.textContent = "Please enter a license key.";
      activationStatus.className = "status error";
      return;
    }

    activationStatus.textContent = "Verifying license key...";
    activationStatus.className = "status loading";
    activateBtn.disabled = true;

    try {
      const result = await Auth.activateLicense(licenseKey, email);

      if (result.success) {
        // Show messages sequentially using status-banner blocks (exact Skool behavior)
        activationStatus.className = "activation-status";
        activationStatus.innerHTML = `<div class="status-banner success">Activation successful!</div>`;
        setTimeout(() => {
          activationStatus.innerHTML = `<div class="status-banner info">Loading extension...</div>`;
          setTimeout(() => {
            showActivationSuccess();
          }, 700);
        }, 700);
      } else {
        activationStatus.textContent =
          result.error || "License verification failed.";
        activationStatus.className = "status error";
      }
    } catch (error) {
      console.error("Error during activation:", error);
      activationStatus.textContent =
        "An error occurred during verification. Please try again.";
      activationStatus.className = "status error";
    } finally {
      activateBtn.disabled = false;
    }
  }

  async function checkCurrentTabForVideo() {
    // Don't run video detection if download is in progress
    if (downloadInProgress) {
      console.log("⚠️ Download in progress, skipping video detection");
      return;
    }

    // Auto-fill URL from current tab
    chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
      console.log("📋 Current tab:", tabs[0]?.url);
      try {
        const url = tabs[0]?.url || "";
        const isVimeo = /(^|\/\/)(?:[\w-]+\.)*vimeo\.com\//i.test(url);
        if (isVimeo) {
          getPlaylistBtn?.classList.add("hidden");
        } else {
          getPlaylistBtn?.classList.remove("hidden");
        }
      } catch (_) {}
      if (
        tabs[0] &&
        tabs[0].url &&
        (
          // Standard watch/unlisted URLs (including share links like /<id>/<hash>)
          /(^|\/\/)(?:www\.)?vimeo\.com\/\d{6,}(?:\/[0-9a-z]{6,})?/i.test(tabs[0].url) ||
          // Player iframe URL
          /(^|\/\/)(?:www\.)?player\.vimeo\.com\/video\/\d{6,}/i.test(tabs[0].url) ||
          /vimeo\.com\/video\//.test(tabs[0].url) ||
          /vimeo\.com\/event\//.test(tabs[0].url) ||
          // Private share links: vimeo.com/share/<token> (the clip id comes from the page)
          /(^|\/\/)(?:www\.)?vimeo\.com\/share\/[^/?#]+/i.test(tabs[0].url) ||
          /vimeo\.com\/ondemand\//.test(tabs[0].url) ||
          /vimeo\.com\/user[^/]+\/review\//.test(tabs[0].url) ||
          /vimeo\.com\/channels\//.test(tabs[0].url) ||
          /vimeo\.com\/groups\//.test(tabs[0].url) ||
          /vimeo\.com\/album\//.test(tabs[0].url)
        )
      ) {
        console.log("✅ Vimeo URL detected, auto-processing:", tabs[0].url);
        showStatus(
          "Vimeo video detected. Automatically extracting info...",
          "loading"
        );

        // Automatically process the detected video
        try {
          console.log(
            "📤 Sending getVideoInfo message to background with URL:",
            tabs[0].url
          );
          const response = await chrome.runtime.sendMessage({
            action: "getVideoInfo",
            url: tabs[0].url,
            password: null,
          });

          console.log("📥 Received response from background:", response);

          if (response && response.success && response.videoInfo) {
            console.log(
              "✅ Video info extracted successfully:",
              response.videoInfo
            );
            displayVideoInfo(response.videoInfo);
            passwordSection.classList.add("hidden");
            updateDownloadActionAvailability();
          } else {
            console.error("❌ Failed to extract video info:", response?.error);
            const errorMessage =
              response?.error || "Failed to extract video info.";
            showStatus(errorMessage, "error");
            if (errorMessage.includes("password-protected")) {
              passwordSection.classList.remove("hidden");
              passwordInput.focus();
              showStatus(
                "This video is password-protected. Please provide the password.",
                "error"
              );
            }
          }
        } catch (error) {
          console.error("❌ Error in auto-processing:", error);
          showStatus(`Error: ${error.message}`, "error");
        }
      } else {
        // Check for Vimeo embed on third-party sites
        showStatus("Checking for Vimeo embeds...", "loading");
        try {
          const response = await chrome.runtime.sendMessage({
            action: "findVimeoEmbed",
          });

          if (response && response.success) {
            // Check if multiple embeds were found
            if (response.multipleEmbeds && response.embeds) {
              // Multiple videos found – only show selection UI; do not render details yet
              multipleVideos = response.embeds;
              showVideoSelection(multipleVideos);
              showStatus(
                `Found ${multipleVideos.length} videos - choose one to download`,
                "success"
              );
            } else if (response.embedInfo) {
              // Single video found - use existing flow
              embedDetected.classList.remove("hidden");
              showStatus(`Ready to download embedded video`, "success");

              // If background did not include videoInfo for speed, fetch it now
              if (response.videoInfo) {
                displayVideoInfo(response.videoInfo);
                updateDownloadActionAvailability();
              } else {
                showStatus("Embedded video detected. Processing...", "loading");
                try { await getVideoInfoForEmbed(response.embedInfo); } catch (e) {}
              }
            }
          } else {
            console.log("ℹ️ No Vimeo video detected on current page");
            showStatus("Navigate to a Vimeo video page to begin.", "info");
            try { getPlaylistBtn?.classList.remove("hidden"); } catch {}
          }
        } catch (error) {
          console.error("❌ Error checking for embeds:", error);
          showStatus("Navigate to a Vimeo video page to begin.", "info");
          try { getPlaylistBtn?.classList.remove("hidden"); } catch {}
        }
      }
    });
  }

  function showVideoSelection(videos) {
    console.log(
      `🎬 Showing video selection for ${videos.length} videos:`,
      videos
    );

    // Hide other sections
    embedDetected.classList.add("hidden");
    videoInfoDiv.classList.add("hidden");
    qualitySection.classList.add("hidden");
    // Disable download until a video is explicitly selected
    downloadBtn.disabled = true;
    try { downloadBtn.classList.add("hidden"); } catch {}
    // Reset any prior selection/details
    currentVideoInfo = null;
    selectedVideoIndex = null;

    // Show video selection section
    videoSelectionSection.classList.remove("hidden");

    // Clear previous video list
    videoList.innerHTML = "";

    // Create video items
    videos.forEach((video, index) => {
      const videoItem = document.createElement("div");
      videoItem.className = "video-item";
      videoItem.dataset.index = index;

      const title = video.title || `Video ${index + 1}`;
      const videoId = video.videoId || "Unknown ID";
      const embedType = video.embedType || "iframe";

      videoItem.innerHTML = `
        <div class="video-item-content">
          <div class="video-item-icon">🎥</div>
          <div class="video-item-info">
            <div class="video-item-title">${title}</div>
            <div class="video-item-meta">ID: ${videoId} • Type: ${embedType}</div>
          </div>
          <div class="video-item-radio"></div>
        </div>
      `;

      // Add click handler
      videoItem.addEventListener("click", () => {
        // Remove selection from other items
        videoList.querySelectorAll(".video-item").forEach((item) => {
          item.classList.remove("selected");
        });

        // Select this item
        videoItem.classList.add("selected");
        selectedVideoIndex = index;

        // Process the selected video
        processSelectedVideo(video);
      });

      videoList.appendChild(videoItem);
    });
  }

  function processSelectedVideo(selectedVideo) {
    console.log("🎯 Processing selected video:", selectedVideo);

    // Hide video selection
    videoSelectionSection.classList.add("hidden");

    // Show that we're processing the selected video
    showStatus(
      `Processing selected video (ID: ${selectedVideo.videoId})...`,
      "loading"
    );

    // Process the video through the existing flow
    // We'll simulate the same structure as a single video response
    const simulatedResponse = {
      success: true,
      embedInfo: selectedVideo,
      // videoInfo will be fetched separately
    };

    // Re-show embed detected for consistency
    embedDetected.classList.remove("hidden");

    // Get video info for the selected video
    getVideoInfoForEmbed(selectedVideo);
  }

  async function getVideoInfoForEmbed(embedInfo) {
    try {
      const response = await chrome.runtime.sendMessage({
        action: "getVideoInfo",
        url: embedInfo.iframeSrc,
        videoId: embedInfo.videoId,
        embedInfo: embedInfo,
      });

      if (response && response.success && response.videoInfo) {
        displayVideoInfo(response.videoInfo);
        showStatus("Ready to download selected video", "success");
      } else {
        showStatus("Error getting video information", "error");
      }
    } catch (error) {
      console.error("❌ Error getting video info for embed:", error);
      showStatus(`Error: ${error.message}`, "error");
    }
  }

  function showActivationSuccess() {
    hasDownloadAccess = true;
    updateShellVisibility();
    showStatus("Vimeo Downloader activated!", "success");

    // Check download state first, then video detection if needed
    setTimeout(() => {
      void checkDownloadState();
    }, 1000); // Small delay to let the success message show briefly
  }

  async function checkDownloadState() {
    const backgroundState = await queryBackgroundDownloadState();
    hasActiveDownload = Boolean(backgroundState?.inProgress);
    downloadInProgress = hasActiveDownload;
    updateShellVisibility();

    if (hasActiveDownload) {
      cancelBtn.disabled = true;
      downloadBtn.disabled = true;
      showStatus("Download in progress. Check the Downloads panel.", "loading");
      return;
    }

    console.log("🧹 Clearing stale download state");
    hideProgress();

    if (hasDownloadAccess) {
      checkCurrentTabForVideo();
      return;
    }

    showStatus("Please sign in or purchase access to continue.", "info");
  }

  function showMainContent() {
    updateShellVisibility();
    void checkDownloadState();
  }

  // Check activation status on load
  // If we were previously activated, avoid a blank popup while a fresh entitlement
  // check runs (network).
  try {
    chrome.storage.local.get(["isActivated"], (data) => {
      if (data && data.isActivated) {
        showMainContent();
      }
    });
  } catch {}

  Promise.allSettled([
    Auth.checkActivationStatus(),
    queryBackgroundDownloadState(),
  ]).then((results) => {
    const status =
      results[0]?.status === "fulfilled" ? results[0].value : null;
    const backgroundState =
      results[1]?.status === "fulfilled" ? results[1].value : { inProgress: false };

    console.log("🔍 Checking activation status:", status);
    hasDownloadAccess = Boolean(status?.isActivated);
    hasActiveDownload = Boolean(backgroundState?.inProgress);
    downloadInProgress = hasActiveDownload;
    updateShellVisibility();

    if (hasDownloadAccess || hasActiveDownload) {
      showMainContent();
      return;
    }

    showStatus("Please sign in or purchase access to continue.", "info");
  }).catch((error) => {
    console.warn("Error checking activation status:", error);
    hasDownloadAccess = false;
    hasActiveDownload = false;
    downloadInProgress = false;
    updateShellVisibility();
    showStatus("Please sign in or purchase access to continue.", "info");
  });

  try {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local") return;
      const activationChange = changes?.isActivated;
      if (!activationChange) return;

      hasDownloadAccess = Boolean(activationChange.newValue);
      updateShellVisibility();

      if (!hasDownloadAccess && !hasActiveDownload) {
        showStatus("Please sign in or purchase access to continue.", "info");
        updateDownloadActionAvailability();
        return;
      }

      if (hasDownloadAccess && !downloadInProgress && currentVideoInfo) {
        updateDownloadActionAvailability();
      }
    });
  } catch {}

  // Listen for progress updates from background script
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    console.log("📩 Popup received message:", message);

    switch (message.type) {
      case "DOWNLOAD_PROGRESS":
        // Progress is handled by the in-page Download Manager
        hasActiveDownload = true;
        downloadInProgress = true;
        updateShellVisibility();
        showStatus("Download in progress. Check the Downloads panel.", "loading");
        break;
      case "DOWNLOAD_COMPLETE":
        downloadInProgress = false;
        hasActiveDownload = false;
        lastDownloadId = null;
        updateShellVisibility();
        showStatus(message.status || "Download completed!", "success");
        updateDownloadActionAvailability();
        cancelBtn.disabled = true;
        try { getPlaylistBtn?.classList.remove("hidden"); } catch {}
        setTimeout(() => {
          if (hasDownloadAccess) {
            checkCurrentTabForVideo();
          } else {
            showStatus("Please sign in or purchase access to continue.", "info");
          }
        }, 1500);
        break;
      case "DOWNLOAD_ERROR":
        downloadInProgress = false;
        hasActiveDownload = false;
        lastDownloadId = null;
        updateShellVisibility();
        showStatus(message.error || "Download failed", "error");
        // Reset to initial state after showing error briefly
        setTimeout(() => {
          if (hasDownloadAccess) {
            checkCurrentTabForVideo();
          } else {
            showStatus("Please sign in or purchase access to continue.", "info");
          }
        }, 3000);
        break;
      case "DOWNLOAD_CANCELLED":
        console.log("✅ Download cancelled, resetting UI");
        downloadInProgress = false;
        hasActiveDownload = false;
        lastDownloadId = null;
        updateShellVisibility();
        showStatus("Download cancelled", "warning");
        updateDownloadActionAvailability();
        cancelBtn.disabled = true;
        try { getPlaylistBtn?.classList.remove("hidden"); } catch {}
        // Reset to initial state after showing cancellation message briefly
        setTimeout(() => {
          if (hasDownloadAccess) {
            checkCurrentTabForVideo();
          } else {
            showStatus("Please sign in or purchase access to continue.", "info");
          }
        }, 2000);
        break;
    }
  });

  // Force re-scan for playlist and populate selection
  async function handleGetPlaylist() {
    if (downloadInProgress) return;
    showStatus("Scanning page for playlist...", "loading");
    try {
      const response = await chrome.runtime.sendMessage({ action: "findVimeoEmbed" });
      if (response && response.success) {
        if (response.multipleEmbeds && response.embeds) {
          multipleVideos = response.embeds;
          showVideoSelection(multipleVideos);
          showStatus(`Found ${multipleVideos.length} videos - choose one to download`, "success");
        } else if (response.embedInfo) {
          embedDetected.classList.remove("hidden");
          showStatus("Embedded video detected. Processing...", "loading");
          try { await getVideoInfoForEmbed(response.embedInfo); } catch (_) {}
        } else {
          showStatus("No Vimeo embeds detected. Try again after the page finishes loading.", "info");
        }
      } else {
        showStatus("No Vimeo embeds detected.", "info");
      }
    } catch (e) {
      console.error("❌ Error in handleGetPlaylist:", e);
      showStatus("Error scanning for playlist", "error");
    }
  }

  try { getPlaylistBtn?.addEventListener("click", handleGetPlaylist); } catch {}
});

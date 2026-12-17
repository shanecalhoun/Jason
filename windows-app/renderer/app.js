/* Calhoun File Mover — Renderer
   Monitors a drive, moves files, watermarks and uploads to Google Drive. */

const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const DRIVE_FULL_SCOPE = "https://www.googleapis.com/auth/drive";
const SETTINGS_KEY = "fileMoverSettings.v1";

const defaultSettings = {
  clientId: "",
  clientSecret: "",
  useExistingFolder: false,
  existingFolderId: "",
  ownedFolderName: "Watermarked Photos",
  ownedFolderId: "",
  logoEnabled: true,
  logoDataUrl: null,
  logoPosition: "bottom-right",
  logoScalePct: 20,
  logoOpacityPct: 85,
  logoMarginPx: 40,
  textEnabled: false,
  textContent: "© Calhoun Performance Photography",
  textPosition: "bottom-left",
  textScalePct: 3,
  textOpacityPct: 80,
  textColor: "#ffffff",
  textMarginPx: 40,
  outputFormat: "image/jpeg",
  outputQuality: 82,
  maxDimension: 2048,
  autoUpload: true,
  sourcePath: "",
  destPath: "",
  refreshToken: "",
};

let settings = loadSettings();
let accessToken = null;
let tokenExpiry = 0;
let defaultLogoImage = null;
let uploadQueue = [];
let isProcessingQueue = false;

const el = (id) => document.getElementById(id);

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...defaultSettings };
    return { ...defaultSettings, ...JSON.parse(raw) };
  } catch {
    return { ...defaultSettings };
  }
}

function saveSettings() {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

function log(message, kind = "") {
  const li = document.createElement("li");
  li.textContent = `${new Date().toLocaleTimeString()} — ${message}`;
  if (kind) li.classList.add(kind);
  el("logList").prepend(li);
}

/* ---- Auth (Desktop OAuth via Electron main process) ---- */

function currentScope() {
  return settings.useExistingFolder ? DRIVE_FULL_SCOPE : DRIVE_FILE_SCOPE;
}

async function getAccessToken({ interactive = true } = {}) {
  if (accessToken && Date.now() < tokenExpiry) return accessToken;

  // Try refresh token first
  if (settings.refreshToken && settings.clientId && settings.clientSecret) {
    try {
      const result = await window.electronAPI.googleRefreshToken({
        clientId: settings.clientId,
        clientSecret: settings.clientSecret,
        refreshToken: settings.refreshToken,
      });
      accessToken = result.access_token;
      tokenExpiry = Date.now() + (result.expires_in - 60) * 1000;
      setSignedIn(true);
      return accessToken;
    } catch (err) {
      log(`Token refresh failed, re-authenticating…`, "warn");
      settings.refreshToken = "";
      saveSettings();
    }
  }

  if (!interactive) throw new Error("Not signed in");

  if (!settings.clientId || !settings.clientSecret) {
    throw new Error("Set your OAuth Client ID and Client Secret in Settings first.");
  }

  const result = await window.electronAPI.googleOAuth({
    clientId: settings.clientId,
    clientSecret: settings.clientSecret,
    scope: currentScope(),
  });

  accessToken = result.access_token;
  tokenExpiry = Date.now() + (result.expires_in - 60) * 1000;
  if (result.refresh_token) {
    settings.refreshToken = result.refresh_token;
    saveSettings();
  }
  setSignedIn(true);
  return accessToken;
}

function setSignedIn(isSignedIn) {
  const pill = el("authStatus");
  if (isSignedIn) {
    pill.textContent = "Signed in";
    pill.className = "status-pill status-signed-in";
    el("signInBtn").textContent = "Switch Account";
  } else {
    pill.textContent = "Signed out";
    pill.className = "status-pill status-signed-out";
    el("signInBtn").textContent = "Sign in with Google";
  }
}

/* ---- Drive API ---- */

async function driveFetch(url, options = {}) {
  const token = await getAccessToken();
  const headers = { ...(options.headers || {}), Authorization: `Bearer ${token}` };
  const resp = await fetch(url, { ...options, headers });
  if (resp.status === 401) {
    accessToken = null;
    tokenExpiry = 0;
    const retryToken = await getAccessToken();
    const retryHeaders = { ...(options.headers || {}), Authorization: `Bearer ${retryToken}` };
    return fetch(url, { ...options, headers: retryHeaders });
  }
  return resp;
}

function extractFolderId(input) {
  const trimmed = input.trim();
  const match = trimmed.match(/[-\w]{25,}/);
  return match ? match[0] : trimmed;
}

async function findExistingAppFolder(name) {
  const q = encodeURIComponent(
    `name = '${name.replace(/'/g, "\\'")}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
  );
  const resp = await driveFetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&spaces=drive`
  );
  if (!resp.ok) throw new Error(`Folder lookup failed (${resp.status})`);
  const data = await resp.json();
  return data.files && data.files.length ? data.files[0].id : null;
}

async function createAppFolder(name) {
  const resp = await driveFetch("https://www.googleapis.com/drive/v3/files", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, mimeType: "application/vnd.google-apps.folder" }),
  });
  if (!resp.ok) throw new Error(`Folder creation failed (${resp.status})`);
  const data = await resp.json();
  return data.id;
}

async function ensureOwnedFolder() {
  if (settings.ownedFolderId) return settings.ownedFolderId;
  const name = settings.ownedFolderName || defaultSettings.ownedFolderName;
  let id = await findExistingAppFolder(name);
  if (!id) id = await createAppFolder(name);
  settings.ownedFolderId = id;
  saveSettings();
  return id;
}

async function getTargetFolderId() {
  if (settings.useExistingFolder) {
    if (!settings.existingFolderId) throw new Error("No existing folder ID set in Settings.");
    return settings.existingFolderId;
  }
  return ensureOwnedFolder();
}

async function initiateResumableUpload(filename, mimeType, folderId) {
  const token = await getAccessToken();
  const metadata = { name: filename, parents: [folderId] };
  const resp = await fetch(
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,webViewLink",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": mimeType,
      },
      body: JSON.stringify(metadata),
    }
  );
  if (resp.status === 401) {
    accessToken = null;
    tokenExpiry = 0;
    const retryToken = await getAccessToken();
    const retry = await fetch(
      "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,webViewLink",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${retryToken}`,
          "Content-Type": "application/json; charset=UTF-8",
          "X-Upload-Content-Type": mimeType,
        },
        body: JSON.stringify(metadata),
      }
    );
    if (!retry.ok) throw new Error(`Resumable init failed (${retry.status})`);
    return retry.headers.get("Location");
  }
  if (!resp.ok) throw new Error(`Resumable init failed (${resp.status})`);
  return resp.headers.get("Location");
}

async function uploadBlobToSession(sessionUri, blob) {
  const resp = await fetch(sessionUri, {
    method: "PUT",
    headers: {
      "Content-Length": blob.size,
      "Content-Type": blob.type,
    },
    body: blob,
  });
  if (resp.ok || resp.status === 200 || resp.status === 201) return resp.json();
  if (resp.status >= 500 || resp.status === 408) {
    throw Object.assign(new Error(`Upload interrupted (${resp.status})`), { retryable: true });
  }
  const text = await resp.text().catch(() => "");
  throw new Error(`Upload failed (${resp.status}): ${text.slice(0, 200)}`);
}

async function resumeUpload(sessionUri, blob) {
  const probe = await fetch(sessionUri, {
    method: "PUT",
    headers: { "Content-Range": `bytes */${blob.size}` },
  });
  if (probe.ok || probe.status === 200 || probe.status === 201) return probe.json();
  if (probe.status === 404) return null;
  if (probe.status === 308) {
    const range = probe.headers.get("Range");
    const sent = range ? parseInt(range.split("-")[1], 10) + 1 : 0;
    const remaining = blob.slice(sent);
    const resp = await fetch(sessionUri, {
      method: "PUT",
      headers: {
        "Content-Range": `bytes ${sent}-${blob.size - 1}/${blob.size}`,
        "Content-Type": blob.type,
      },
      body: remaining,
    });
    if (resp.ok || resp.status === 200 || resp.status === 201) return resp.json();
    throw Object.assign(new Error(`Resume failed (${resp.status})`), { retryable: true });
  }
  throw new Error(`Resume probe failed (${probe.status})`);
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function uploadFileToDrive(blob, filename, folderId) {
  const MAX_RETRIES = 5;
  let sessionUri = await initiateResumableUpload(filename, blob.type, folderId);
  let lastError;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      if (attempt === 0) {
        return await uploadBlobToSession(sessionUri, blob);
      } else {
        log(`Retrying upload "${filename}" (attempt ${attempt + 1}/${MAX_RETRIES + 1})…`, "warn");
        const resumed = await resumeUpload(sessionUri, blob);
        if (resumed) return resumed;
        sessionUri = await initiateResumableUpload(filename, blob.type, folderId);
        return await uploadBlobToSession(sessionUri, blob);
      }
    } catch (err) {
      lastError = err;
      if (!err.retryable && attempt > 0) throw err;
      const delay = Math.min(1000 * Math.pow(2, attempt) + Math.random() * 1000, 30000);
      if (!navigator.onLine) {
        log(`Offline — waiting for connection to retry "${filename}"…`, "warn");
        await new Promise((resolve) => window.addEventListener("online", resolve, { once: true }));
      } else {
        await wait(delay);
      }
    }
  }
  throw lastError;
}

/* ---- Watermark rendering ---- */

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

function positionFor(key, canvasW, canvasH, boxW, boxH, margin) {
  switch (key) {
    case "top-left": return { x: margin, y: margin };
    case "top-right": return { x: canvasW - boxW - margin, y: margin };
    case "bottom-left": return { x: margin, y: canvasH - boxH - margin };
    case "center": return { x: (canvasW - boxW) / 2, y: (canvasH - boxH) / 2 };
    case "bottom-right":
    default: return { x: canvasW - boxW - margin, y: canvasH - boxH - margin };
  }
}

async function getLogoImageElement() {
  if (settings.logoDataUrl) return loadImage(settings.logoDataUrl);
  if (!defaultLogoImage) {
    const logoPath = await window.electronAPI.getWatermarkLogoPath();
    defaultLogoImage = await loadImage(logoPath);
  }
  return defaultLogoImage;
}

function scaledDimensions(width, height, maxDimension) {
  if (!maxDimension || Math.max(width, height) <= maxDimension) {
    return { width, height };
  }
  const scale = maxDimension / Math.max(width, height);
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

async function renderWatermarkedCanvas(sourceImg) {
  const { width, height } = scaledDimensions(
    sourceImg.naturalWidth, sourceImg.naturalHeight, settings.maxDimension
  );
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(sourceImg, 0, 0, width, height);

  if (settings.logoEnabled) {
    try {
      const logoImg = await getLogoImageElement();
      const targetW = canvas.width * (settings.logoScalePct / 100);
      const ratio = logoImg.naturalHeight / logoImg.naturalWidth;
      const targetH = targetW * ratio;
      const pos = positionFor(settings.logoPosition, canvas.width, canvas.height, targetW, targetH, settings.logoMarginPx);
      ctx.save();
      ctx.globalAlpha = settings.logoOpacityPct / 100;
      ctx.drawImage(logoImg, pos.x, pos.y, targetW, targetH);
      ctx.restore();
    } catch (e) {
      console.error("Logo watermark failed", e);
    }
  }

  if (settings.textEnabled && settings.textContent) {
    const fontSize = Math.round(canvas.width * (settings.textScalePct / 100));
    ctx.save();
    ctx.globalAlpha = settings.textOpacityPct / 100;
    ctx.font = `600 ${fontSize}px -apple-system, "Segoe UI", Helvetica, Arial, sans-serif`;
    ctx.fillStyle = settings.textColor;
    ctx.textBaseline = "top";
    const metrics = ctx.measureText(settings.textContent);
    const pos = positionFor(settings.textPosition, canvas.width, canvas.height, metrics.width, fontSize * 1.2, settings.textMarginPx);
    ctx.shadowColor = "rgba(0,0,0,0.5)";
    ctx.shadowBlur = fontSize * 0.08;
    ctx.fillText(settings.textContent, pos.x, pos.y);
    ctx.restore();
  }

  return canvas;
}

function canvasToBlob(canvas, type, qualityPct) {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), type, qualityPct / 100);
  });
}

/* ---- Upload queue ---- */

function renderQueue() {
  const container = el("queueList");
  if (!uploadQueue.length) {
    container.innerHTML = '<p class="hint">Files that have been moved will appear here for watermarking and upload.</p>';
    el("queueCount").textContent = "";
    return;
  }
  el("queueCount").textContent = `(${uploadQueue.length})`;
  container.innerHTML = "";
  uploadQueue.forEach((item) => {
    const row = document.createElement("div");
    row.className = "queue-item";
    row.innerHTML = `
      <span class="filename">${item.filename}</span>
      <span class="badge ${item.status}">${statusLabel(item.status)}</span>
    `;
    container.appendChild(row);
  });
}

function statusLabel(status) {
  switch (status) {
    case "pending": return "Pending";
    case "uploading": return "Uploading…";
    case "done": return "Uploaded";
    case "error": return "Failed";
    case "waiting": return "Waiting for network…";
    default: return status;
  }
}

async function processQueue() {
  if (isProcessingQueue) return;
  isProcessingQueue = true;

  try {
    await getAccessToken({ interactive: true });
  } catch (err) {
    log(`Auth required: ${err.message}`, "error");
    isProcessingQueue = false;
    return;
  }

  let folderId;
  try {
    folderId = await getTargetFolderId();
  } catch (err) {
    log(`Could not resolve Drive folder: ${err.message}`, "error");
    isProcessingQueue = false;
    return;
  }

  for (const item of uploadQueue) {
    if (item.status === "done") continue;

    if (!navigator.onLine) {
      item.status = "waiting";
      renderQueue();
      log(`Offline — pausing queue, will resume when connection returns.`, "warn");
      await new Promise((resolve) => window.addEventListener("online", resolve, { once: true }));
      log(`Back online — resuming uploads.`, "success");
    }

    item.status = "uploading";
    renderQueue();

    try {
      const dataUrl = await window.electronAPI.readFileAsDataUrl(item.filePath);
      const sourceImg = await loadImage(dataUrl);
      const canvas = await renderWatermarkedCanvas(sourceImg);
      const blob = await canvasToBlob(canvas, settings.outputFormat, settings.outputQuality);
      const ext = settings.outputFormat === "image/png" ? "png" : "jpg";
      const baseName = item.filename.replace(/\.[^.]+$/, "");
      const uploadName = `${baseName}-watermarked.${ext}`;
      const result = await uploadFileToDrive(blob, uploadName, folderId);
      item.status = "done";
      item.retries = 0;
      const sizeKb = Math.round(blob.size / 1024);
      log(`Uploaded "${result.name}" (${sizeKb} KB)`, "success");
    } catch (err) {
      item.status = "error";
      item.retries = (item.retries || 0) + 1;
      log(`Upload failed "${item.filename}": ${err.message}`, "error");
    }
    renderQueue();
  }

  isProcessingQueue = false;
}

/* ---- Monitoring controls ---- */

function refreshStartButton() {
  el("startBtn").disabled = !(el("sourcePathInput").value && el("destPathInput").value);
}

async function startMonitoring() {
  const sourcePath = el("sourcePathInput").value;
  const destPath = el("destPathInput").value;
  if (!sourcePath || !destPath) return;

  settings.sourcePath = sourcePath;
  settings.destPath = destPath;
  saveSettings();

  const result = await window.electronAPI.startMonitoring({ sourcePath, destPath });
  if (!result.ok) {
    log(`Failed to start: ${result.error}`, "error");
    return;
  }

  el("startBtn").disabled = true;
  el("stopBtn").disabled = false;
  el("monitorStatus").textContent = "Monitoring";
  el("monitorStatus").className = "status-pill status-active";
  log(`Monitoring started: ${sourcePath}`, "success");
}

async function stopMonitoring() {
  await window.electronAPI.stopMonitoring();
  el("startBtn").disabled = false;
  el("stopBtn").disabled = true;
  el("monitorStatus").textContent = "Idle";
  el("monitorStatus").className = "status-pill status-idle";
  log("Monitoring stopped.", "warn");
}

/* ---- Settings UI ---- */

function populateSettingsForm() {
  el("clientIdInput").value = settings.clientId;
  el("clientSecretInput").value = settings.clientSecret;
  el("useExistingFolderChk").checked = settings.useExistingFolder;
  el("existingFolderInput").value = settings.existingFolderId;
  el("ownedFolderNameInput").value = settings.ownedFolderName;
  el("logoEnabledChk").checked = settings.logoEnabled;
  el("logoPositionSelect").value = settings.logoPosition;
  el("logoScaleInput").value = settings.logoScalePct;
  el("logoOpacityInput").value = settings.logoOpacityPct;
  el("logoMarginInput").value = settings.logoMarginPx;
  el("textEnabledChk").checked = settings.textEnabled;
  el("textContentInput").value = settings.textContent;
  el("textPositionSelect").value = settings.textPosition;
  el("textScaleInput").value = settings.textScalePct;
  el("textOpacityInput").value = settings.textOpacityPct;
  el("textColorInput").value = settings.textColor;
  el("textMarginInput").value = settings.textMarginPx;
  el("outputFormatSelect").value = settings.outputFormat;
  el("outputQualityInput").value = settings.outputQuality;
  el("maxDimensionSelect").value = String(settings.maxDimension);
  el("autoUploadChk").checked = settings.autoUpload;
  toggleFolderRows();
  updateRangeLabels();
}

function updateRangeLabels() {
  el("logoScaleValue").textContent = `${el("logoScaleInput").value}%`;
  el("logoOpacityValue").textContent = `${el("logoOpacityInput").value}%`;
  el("textScaleValue").textContent = `${el("textScaleInput").value}%`;
  el("textOpacityValue").textContent = `${el("textOpacityInput").value}%`;
  el("outputQualityValue").textContent = `${el("outputQualityInput").value}%`;
}

function toggleFolderRows() {
  const useExisting = el("useExistingFolderChk").checked;
  el("existingFolderRow").classList.toggle("hidden", !useExisting);
  el("ownedFolderRow").classList.toggle("hidden", useExisting);
}

function readSettingsFromForm() {
  settings.clientId = el("clientIdInput").value.trim();
  settings.clientSecret = el("clientSecretInput").value.trim();
  settings.useExistingFolder = el("useExistingFolderChk").checked;
  settings.existingFolderId = extractFolderId(el("existingFolderInput").value || "");
  settings.ownedFolderName = el("ownedFolderNameInput").value.trim() || defaultSettings.ownedFolderName;
  settings.logoEnabled = el("logoEnabledChk").checked;
  settings.logoPosition = el("logoPositionSelect").value;
  settings.logoScalePct = Number(el("logoScaleInput").value);
  settings.logoOpacityPct = Number(el("logoOpacityInput").value);
  settings.logoMarginPx = Number(el("logoMarginInput").value);
  settings.textEnabled = el("textEnabledChk").checked;
  settings.textContent = el("textContentInput").value;
  settings.textPosition = el("textPositionSelect").value;
  settings.textScalePct = Number(el("textScaleInput").value);
  settings.textOpacityPct = Number(el("textOpacityInput").value);
  settings.textColor = el("textColorInput").value;
  settings.textMarginPx = Number(el("textMarginInput").value);
  settings.outputFormat = el("outputFormatSelect").value;
  settings.outputQuality = Number(el("outputQualityInput").value);
  settings.maxDimension = Number(el("maxDimensionSelect").value);
  settings.autoUpload = el("autoUploadChk").checked;
}

/* ---- Event wiring ---- */

function wireEvents() {
  el("signInBtn").addEventListener("click", async () => {
    try {
      accessToken = null;
      tokenExpiry = 0;
      await getAccessToken({ interactive: true });
      log("Signed in to Google.");
    } catch (e) {
      log(`Sign-in failed: ${e.message}`, "error");
    }
  });

  el("settingsBtn").addEventListener("click", () => {
    populateSettingsForm();
    el("settingsModal").classList.remove("hidden");
  });

  el("closeSettingsBtn").addEventListener("click", () => {
    el("settingsModal").classList.add("hidden");
  });

  el("useExistingFolderChk").addEventListener("change", toggleFolderRows);

  ["logoScaleInput", "logoOpacityInput", "textScaleInput", "textOpacityInput", "outputQualityInput"]
    .forEach((id) => el(id).addEventListener("input", updateRangeLabels));

  el("logoFileInput").addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      settings.logoDataUrl = reader.result;
      saveSettings();
      log("Logo image updated.");
    };
    reader.readAsDataURL(file);
  });

  el("saveSettingsBtn").addEventListener("click", () => {
    // Only drop the saved Google login when something auth-related changed.
    // Folder names/IDs, watermark and output settings don't affect the token.
    const prevAuth = {
      clientId: settings.clientId,
      clientSecret: settings.clientSecret,
      scope: currentScope(),
    };
    readSettingsFromForm();
    const authChanged =
      prevAuth.clientId !== settings.clientId ||
      prevAuth.clientSecret !== settings.clientSecret ||
      prevAuth.scope !== currentScope();

    if (authChanged) {
      accessToken = null;
      tokenExpiry = 0;
      settings.refreshToken = "";
      setSignedIn(false);
    }
    saveSettings();
    el("settingsModal").classList.add("hidden");
    log(authChanged ? "Settings saved. Please sign in again." : "Settings saved.");
  });

  el("selectSourceBtn").addEventListener("click", async () => {
    const folder = await window.electronAPI.selectFolder("Select Source Folder");
    if (folder) {
      el("sourcePathInput").value = folder;
      refreshStartButton();
    }
  });

  el("selectDestBtn").addEventListener("click", async () => {
    const folder = await window.electronAPI.selectFolder("Select Destination Folder");
    if (folder) {
      el("destPathInput").value = folder;
      refreshStartButton();
    }
  });

  el("startBtn").addEventListener("click", startMonitoring);
  el("stopBtn").addEventListener("click", stopMonitoring);

  window.electronAPI.onLog((msg, kind) => log(msg, kind));
  window.electronAPI.onFileReady(({ filename, filePath }) => {
    uploadQueue.push({
      id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
      filename,
      filePath,
      status: "pending",
    });
    renderQueue();
    if (settings.autoUpload) {
      processQueue();
    }
  });
}

function updateConnectivityStatus() {
  const pill = el("connectivityStatus");
  if (!pill) return;
  if (navigator.onLine) {
    pill.textContent = "Online";
    pill.className = "status-pill status-online";
  } else {
    pill.textContent = "Offline";
    pill.className = "status-pill status-offline";
  }
}

function retryFailedUploads() {
  const hasFailedItems = uploadQueue.some((item) => item.status === "error");
  if (hasFailedItems && !isProcessingQueue) {
    log("Connection restored — retrying failed uploads…", "success");
    uploadQueue.forEach((item) => {
      if (item.status === "error") item.status = "pending";
    });
    renderQueue();
    processQueue();
  }
}

function init() {
  wireEvents();
  renderQueue();

  if (settings.sourcePath) el("sourcePathInput").value = settings.sourcePath;
  if (settings.destPath) el("destPathInput").value = settings.destPath;
  refreshStartButton();

  updateConnectivityStatus();
  window.addEventListener("online", () => {
    updateConnectivityStatus();
    retryFailedUploads();
  });
  window.addEventListener("offline", () => {
    updateConnectivityStatus();
    log("Network connection lost.", "warn");
  });

  // Auto sign-in if we have a refresh token
  if (settings.refreshToken) {
    getAccessToken({ interactive: false }).catch(() => {});
  }
}

window.addEventListener("load", init);

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("electronAPI", {
  selectFolder: (title) => ipcRenderer.invoke("select-folder", title),
  getWatermarkLogoPath: () => ipcRenderer.invoke("get-watermark-logo-path"),
  startMonitoring: (opts) => ipcRenderer.invoke("start-monitoring", opts),
  stopMonitoring: () => ipcRenderer.invoke("stop-monitoring"),
  readFileAsDataUrl: (filePath) => ipcRenderer.invoke("read-file-as-data-url", filePath),
  getVideoPreviewSize: (opts) => ipcRenderer.invoke("get-video-preview-size", opts),
  makeVideoPreview: (opts) => ipcRenderer.invoke("make-video-preview", opts),
  onVideoProgress: (callback) =>
    ipcRenderer.on("video-progress", (_event, data) => callback(data)),
  openFolder: (folderPath) => ipcRenderer.invoke("open-folder", folderPath),
  googleOAuth: (opts) => ipcRenderer.invoke("google-oauth", opts),
  googleRefreshToken: (opts) => ipcRenderer.invoke("google-refresh-token", opts),
  onLog: (callback) => ipcRenderer.on("log", (_event, msg, kind) => callback(msg, kind)),
  onFileReady: (callback) =>
    ipcRenderer.on("file-ready-for-upload", (_event, data) => callback(data)),
});

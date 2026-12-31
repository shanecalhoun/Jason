const { app, BrowserWindow, ipcMain, dialog, shell } = require("electron");
const path = require("path");
const fs = require("fs");
const fsp = fs.promises;
const http = require("http");
const crypto = require("crypto");
const chokidar = require("chokidar");
const video = require("./video");

let mainWindow;
let watcher = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1000,
    height: 750,
    minWidth: 800,
    minHeight: 600,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
    title: "Calhoun File Mover",
    autoHideMenuBar: true,
  });
  mainWindow.loadFile(path.join(__dirname, "renderer", "index.html"));
}

app.whenReady().then(createWindow);
app.on("window-all-closed", () => app.quit());
app.on("will-quit", () => video.stopAll());

// ---- IPC handlers ----

ipcMain.handle("select-folder", async (_event, title) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title,
    properties: ["openDirectory"],
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

ipcMain.handle("get-watermark-logo-path", () => {
  const devPath = path.join(__dirname, "assets", "watermark-logo.png");
  if (fs.existsSync(devPath)) return devPath;
  return path.join(process.resourcesPath, "assets", "watermark-logo.png");
});

ipcMain.handle("start-monitoring", async (_event, { sourcePath, destPath }) => {
  if (watcher) {
    await watcher.close();
    watcher = null;
  }

  if (!fs.existsSync(sourcePath)) {
    return { ok: false, error: "Source folder does not exist." };
  }
  if (!fs.existsSync(destPath)) {
    try {
      await fsp.mkdir(destPath, { recursive: true });
    } catch (err) {
      return { ok: false, error: `Cannot create destination folder: ${err.message}` };
    }
  }

  watcher = chokidar.watch(sourcePath, {
    ignoreInitial: false,
    depth: 0,
    awaitWriteFinish: {
      stabilityThreshold: 2000,
      pollInterval: 500,
    },
    ignored: /(^|[/\\])\./,
  });

  watcher.on("add", async (filePath) => {
    const filename = path.basename(filePath);
    const isVideo = isVideoFile(filename);
    if (!isVideo && !isImageFile(filename)) {
      mainWindow.webContents.send("log", `Skipped (not a photo or video): ${filename}`, "warn");
      return;
    }
    const destFile = path.join(destPath, filename);
    mainWindow.webContents.send("log", `Detected: ${filename}`, "info");

    try {
      // Large videos can take a long time to finish copying in.
      await waitForFileReady(filePath, isVideo ? 60 * 60 * 1000 : undefined);
      const movedPath = await moveFile(filePath, destFile);
      mainWindow.webContents.send("log", `Moved: ${filename}`, "success");
      mainWindow.webContents.send("file-ready-for-upload", {
        filename: path.basename(movedPath),
        filePath: movedPath,
        isVideo,
      });
    } catch (err) {
      mainWindow.webContents.send("log", `Move failed (${filename}): ${err.message}`, "error");
    }
  });

  watcher.on("error", (err) => {
    mainWindow.webContents.send("log", `Watcher error: ${err.message}`, "error");
  });

  return { ok: true };
});

ipcMain.handle("stop-monitoring", async () => {
  if (watcher) {
    await watcher.close();
    watcher = null;
  }
  return { ok: true };
});

ipcMain.handle("read-file-as-data-url", async (_event, filePath) => {
  const buf = await fsp.readFile(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const mime =
    ext === ".png" ? "image/png" :
    ext === ".gif" ? "image/gif" :
    ext === ".webp" ? "image/webp" :
    ext === ".bmp" ? "image/bmp" :
    "image/jpeg";
  return `data:${mime};base64,${buf.toString("base64")}`;
});

ipcMain.handle("get-video-preview-size", (_event, { filePath, presetName }) =>
  video.getPreviewSize(filePath, presetName)
);

ipcMain.handle("make-video-preview", (event, { id, filePath, presetName, overlayPng }) =>
  video.makePreview({
    filePath,
    presetName,
    overlayPng,
    onProgress: (pct) => {
      if (!event.sender.isDestroyed()) event.sender.send("video-progress", { id, pct });
    },
  })
);

ipcMain.handle("open-folder", (_event, folderPath) => {
  shell.openPath(folderPath);
});

// ---- Google OAuth for Desktop app (authorization code + loopback) ----

ipcMain.handle("google-oauth", async (_event, { clientId, clientSecret, scope }) => {
  return new Promise((resolve, reject) => {
    let resolved = false;
    const state = crypto.randomBytes(16).toString("hex");

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname !== "/") {
        res.writeHead(404);
        res.end();
        return;
      }

      const error = url.searchParams.get("error");
      if (error) {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<html><body><h2>Sign-in cancelled.</h2><p>You can close this tab.</p></body></html>");
        if (!resolved) { resolved = true; server.close(); reject(new Error(error)); }
        return;
      }

      const code = url.searchParams.get("code");
      const returnedState = url.searchParams.get("state");
      if (!code || returnedState !== state) {
        res.writeHead(400, { "Content-Type": "text/html" });
        res.end("<html><body><h2>Invalid response.</h2></body></html>");
        return;
      }

      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<html><body><h2>Signed in!</h2><p>You can close this tab and return to the app.</p></body></html>");

      if (resolved) return;
      resolved = true;
      const port = server.address().port;
      server.close();

      // Exchange code for token
      try {
        const body = new URLSearchParams({
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: `http://127.0.0.1:${port}`,
          grant_type: "authorization_code",
        });
        const tokenResp = await fetch("https://oauth2.googleapis.com/token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: body.toString(),
        });
        const data = await tokenResp.json();
        if (data.error) {
          reject(new Error(data.error_description || data.error));
        } else {
          resolve({
            access_token: data.access_token,
            refresh_token: data.refresh_token,
            expires_in: data.expires_in || 3600,
          });
        }
      } catch (err) {
        reject(err);
      }
    });

    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      const redirectUri = `http://127.0.0.1:${port}`;
      const authUrl =
        `https://accounts.google.com/o/oauth2/v2/auth?` +
        `client_id=${encodeURIComponent(clientId)}` +
        `&redirect_uri=${encodeURIComponent(redirectUri)}` +
        `&response_type=code` +
        `&scope=${encodeURIComponent(scope)}` +
        `&state=${state}` +
        `&access_type=offline` +
        `&prompt=consent`;
      shell.openExternal(authUrl);
    });

    setTimeout(() => {
      if (!resolved) {
        resolved = true;
        server.close();
        reject(new Error("OAuth timed out (2 min)"));
      }
    }, 120000);
  });
});

// Refresh token exchange
ipcMain.handle("google-refresh-token", async (_event, { clientId, clientSecret, refreshToken }) => {
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });
  const resp = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const data = await resp.json();
  if (data.error) throw new Error(data.error_description || data.error);
  return { access_token: data.access_token, expires_in: data.expires_in || 3600 };
});

// ---- Helpers ----

const IMAGE_EXTS = new Set([
  ".jpg", ".jpeg", ".png", ".gif", ".bmp", ".webp", ".tiff", ".tif",
]);

const VIDEO_EXTS = new Set([
  ".mp4", ".mov", ".m4v", ".avi", ".mts", ".m2ts", ".mkv", ".wmv", ".webm", ".mpg", ".mpeg", ".3gp",
]);

function isVideoFile(filename) {
  return VIDEO_EXTS.has(path.extname(filename).toLowerCase());
}

function isImageFile(filename) {
  return IMAGE_EXTS.has(path.extname(filename).toLowerCase());
}

async function waitForFileReady(filePath, maxWait = 30000) {
  const start = Date.now();
  let lastSize = -1;
  while (Date.now() - start < maxWait) {
    try {
      const stat = await fsp.stat(filePath);
      if (stat.size > 0 && stat.size === lastSize && !(await isLocked(filePath))) return;
      lastSize = stat.size;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
}

// Windows reports the full size as soon as a copy starts, so also check
// whether another program still has the file open for writing.
async function isLocked(filePath) {
  try {
    const handle = await fsp.open(filePath, "r+");
    await handle.close();
    return false;
  } catch (err) {
    return err.code === "EBUSY";
  }
}

async function moveFile(src, dest) {
  let destPath = dest;
  if (fs.existsSync(dest)) {
    const ext = path.extname(dest);
    const base = path.basename(dest, ext);
    const dir = path.dirname(dest);
    let i = 1;
    while (fs.existsSync(destPath)) {
      destPath = path.join(dir, `${base} (${i})${ext}`);
      i++;
    }
  }
  try {
    await fsp.rename(src, destPath);
  } catch {
    await fsp.copyFile(src, destPath);
    await fsp.unlink(src);
  }
  return destPath;
}

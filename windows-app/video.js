// Makes small watermarked MP4 previews with the bundled ffmpeg.
const { spawn } = require("child_process");
const path = require("path");
const os = require("os");
const fsp = require("fs").promises;

// Executables can't run from inside app.asar; electron-builder unpacks this one.
const ffmpegPath = (require("ffmpeg-static") || "").replace("app.asar" + path.sep, "app.asar.unpacked" + path.sep);

const PRESETS = {
  smallest: { maxSide: 854, crf: 32, audioKbps: 64 },
  balanced: { maxSide: 1280, crf: 29, audioKbps: 96 },
};

const running = new Set();

function runFfmpeg(args, { onStdout, onStderr } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, ["-hide_banner", "-nostdin", ...args], { windowsHide: true });
    running.add(child);
    // Keep the PC usable while encoding.
    try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
    let stderrTail = "";
    child.stdout.on("data", (d) => onStdout && onStdout(d));
    child.stderr.on("data", (d) => {
      const text = d.toString();
      stderrTail = (stderrTail + text).slice(-4000);
      if (onStderr) onStderr(text);
    });
    child.on("error", (err) => {
      running.delete(child);
      reject(new Error(`Could not start ffmpeg: ${err.message}`));
    });
    child.on("close", (code) => {
      running.delete(child);
      if (code === 0) return resolve();
      const lastLine = stderrTail.trim().split(/\r?\n/).pop();
      reject(new Error(`Video processing failed: ${lastLine || `ffmpeg exit ${code}`}`));
    });
  });
}

// Shrinks to fit (never enlarges), keeps shape, and gives H.264 even dimensions.
function baseFilter(maxSide) {
  return [
    "yadif=deint=interlaced",
    "scale=w='trunc(iw*if(sar,sar,1))':h=ih",
    "setsar=1",
    `scale=w='min(iw,${maxSide})':h='min(ih,${maxSide})':force_original_aspect_ratio=decrease:force_divisible_by=2`,
    "setsar=1",
  ].join(",");
}

function getPreset(name) {
  return PRESETS[name] || PRESETS.smallest;
}

// Renders one frame through the real filter, so rotation and odd pixel shapes
// are already accounted for in the size the watermark is drawn at.
async function getPreviewSize(filePath, presetName) {
  const chunks = [];
  await runFfmpeg(
    ["-v", "error", "-i", filePath, "-map", "0:v:0", "-vf", baseFilter(getPreset(presetName).maxSide),
      "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "pipe:1"],
    { onStdout: (d) => chunks.push(d) }
  );
  const png = Buffer.concat(chunks);
  if (png.length < 24) throw new Error("No video picture found in this file.");
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

async function makePreview({ filePath, presetName, overlayPng, onProgress }) {
  const preset = getPreset(presetName);
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "calhoun-video-"));
  const overlayPath = path.join(tmpDir, "overlay.png");
  const outPath = path.join(tmpDir, "preview.mp4");
  try {
    await fsp.writeFile(overlayPath, Buffer.from(overlayPng));

    let duration = 0;
    let header = "";
    let lastPct = -1;
    await runFfmpeg(
      ["-i", filePath, "-i", overlayPath,
        "-filter_complex",
        `[0:v:0]${baseFilter(preset.maxSide)}[v];[v][1:v]overlay=0:0,format=yuv420p[out]`,
        "-map", "[out]", "-map", "0:a:0?",
        "-c:v", "libx264", "-preset", "slow", "-crf", String(preset.crf), "-fpsmax", "30",
        "-c:a", "aac", "-b:a", `${preset.audioKbps}k`, "-ac", "2",
        "-map_metadata", "-1", // drop GPS/camera details from the public copy
        "-movflags", "+faststart",
        "-progress", "pipe:1", "-nostats", "-y", outPath],
      {
        onStderr: (text) => {
          if (duration) return;
          header += text;
          const m = header.match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/);
          if (m) duration = +m[1] * 3600 + +m[2] * 60 + +m[3];
        },
        onStdout: (d) => {
          const times = [...d.toString().matchAll(/out_time_us=(\d+)/g)];
          if (!duration || !times.length) return;
          const pct = Math.min(99, Math.floor(times.at(-1)[1] / 1e4 / duration));
          if (pct > lastPct) {
            lastPct = pct;
            onProgress(pct);
          }
        },
      }
    );
    return await fsp.readFile(outPath);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

function stopAll() {
  for (const child of running) child.kill();
}

module.exports = { getPreviewSize, makePreview, stopAll };

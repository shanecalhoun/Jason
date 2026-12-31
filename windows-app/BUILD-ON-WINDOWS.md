# Building the Windows Installer

Requires Node.js 22.12 or newer (the current LTS from https://nodejs.org is fine).
Check with `node -v`.

Run `build.bat`, or these commands in this folder:

```
npm install
npm run build
```

The installer will be created in the `dist/` folder as:
`Calhoun File Mover Setup 1.0.0.exe`

`npm install` also downloads ffmpeg, which the app uses to make video previews.
Build on Windows: ffmpeg is fetched for the computer you install on, so an
installer built on a Mac would contain the wrong version.

## Videos

Videos moved by the app get a small watermarked MP4 preview, and only that
preview is uploaded. The full-size original stays in the destination folder
under the same name, ready to send to customers who buy it.

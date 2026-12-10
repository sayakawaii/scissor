// Renders packages/desktop/build/icon.svg to the 1024px icon.png electron-builder
// turns into the Windows .ico and macOS .icns. Uses the dev Electron, no extra deps.
// Run: node_modules/electron/dist/electron scripts/render-icon.mjs
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { app, BrowserWindow } from "electron";

const dir = path.resolve("packages/desktop/build");
const svg = readFileSync(path.join(dir, "icon.svg"), "utf8");
const html = `<!doctype html><html><body style="margin:0;background:transparent;overflow:hidden">${svg}</body></html>`;

app.disableHardwareAcceleration();
// Otherwise the OS display scaling (e.g. 125%) zooms the render and crops it.
app.commandLine.appendSwitch("force-device-scale-factor", "1");
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1024,
    height: 1024,
    useContentSize: true,
    show: false,
    frame: false,
    transparent: true,
    webPreferences: { offscreen: true },
  });
  await win.loadURL(`data:text/html;base64,${Buffer.from(html).toString("base64")}`);
  await new Promise((r) => setTimeout(r, 300));
  const image = (await win.webContents.capturePage()).resize({ width: 1024, height: 1024, quality: "best" });
  writeFileSync(path.join(dir, "icon.png"), image.toPNG());
  console.log(`icon.png ${image.getSize().width}x${image.getSize().height}`);
  app.quit();
});

// electron-builder config for personal, unsigned builds (no auto-update).
// Everything the app runs is pre-bundled by tsup/vite, so no node_modules ship:
// main + preload + renderer go in the asar, the engine bundle in resources/engine.
const { existsSync } = require("node:fs");
const path = require("node:path");

// Locally, package the Electron already installed for development instead of
// downloading it (corporate networks often block GitHub release downloads).
// CI downloads per target arch (a macOS runner builds both arm64 and x64).
const localElectron = path.resolve(__dirname, "../../node_modules/electron/dist");

/** @type {import("electron-builder").Configuration} */
module.exports = {
  appId: "dev.scissor.desktop",
  productName: "scissor",
  executableName: "scissor",
  electronVersion: require("../../node_modules/electron/package.json").version,
  ...(process.env.CI || !existsSync(localElectron) ? {} : { electronDist: localElectron }),
  directories: { output: "release", buildResources: "build" },
  files: ["package.json", "dist/main/main.js", "dist/preload/preload.cjs", "dist/renderer/**"],
  extraResources: [{ from: "dist/engine", to: "engine", filter: ["scissor.mjs"] }],
  npmRebuild: false,
  publish: null,
  win: { target: [{ target: "nsis", arch: ["x64"] }] },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    artifactName: "scissor-setup-${version}-${arch}.${ext}",
  },
  mac: {
    target: [{ target: "dmg", arch: ["arm64", "x64"] }],
    category: "public.app-category.developer-tools",
    // Unsigned: afterPack applies an ad-hoc signature instead (see below).
    identity: null,
    extendInfo: {
      NSMicrophoneUsageDescription: "scissor uses the microphone for voice dictation.",
    },
  },
  dmg: { artifactName: "scissor-${version}-${arch}.${ext}" },
  // Apple Silicon refuses to launch unsigned arm64 code, and editing Info.plist
  // invalidates Electron's own ad-hoc signature, so re-sign ad hoc after packing.
  afterPack: async (ctx) => {
    // A development Electron (electronDist) carries the default "drop an app here" shell.
    const { rmSync } = require("node:fs");
    rmSync(path.join(ctx.appOutDir, "resources", "default_app.asar"), { force: true });
    if (ctx.electronPlatformName !== "darwin") return;
    const { execFileSync } = require("node:child_process");
    const appPath = path.join(ctx.appOutDir, `${ctx.packager.appInfo.productFilename}.app`);
    execFileSync("codesign", ["--force", "--deep", "--sign", "-", appPath], { stdio: "inherit" });
  },
};

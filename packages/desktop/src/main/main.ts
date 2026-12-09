import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from "electron";
import { listSessions, type ProviderId } from "@scissor/core";
import { IPC, type HostPromptReply, type SessionSummary, type StartSessionOptions } from "../shared/bridge.js";
import type { EngineSpawnSpec } from "./engine-host.js";
import { KeyStore } from "./key-store.js";
import { SessionManager } from "./session-manager.js";
import { resolveLoginPath } from "./shell-env.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, "../..");

let window: BrowserWindow | null = null;
const keys = new KeyStore(path.join(app.getPath("userData"), "keys.json"), safeStorage);

/**
 * The engine is the scissor CLI (`serve --stdio`), run by Electron's own
 * Node so the user needn't have Node installed. SCISSOR_ENGINE_ENTRY points
 * at a different build (e.g. a source checkout under development).
 */
function engineEntry(): string {
  const override = process.env.SCISSOR_ENGINE_ENTRY;
  const entry = override ? path.resolve(override) : path.resolve(appRoot, "../cli/dist/index.js");
  if (!existsSync(entry)) {
    throw new Error(`scissor engine not found at ${entry}. Run \`npm run build\` at the repo root first.`);
  }
  return entry;
}

async function spawnSpec(): Promise<EngineSpawnSpec> {
  return {
    command: process.execPath,
    // Trust the OS certificate store like the app's own Chromium does, so a
    // corporate TLS-inspecting proxy's root CA works without NODE_EXTRA_CA_CERTS.
    args: ["--use-system-ca", engineEntry(), "serve", "--stdio"],
    env: { ...process.env, ...(await keys.engineEnv()), ELECTRON_RUN_AS_NODE: "1" },
  };
}

const sessions = new SessionManager({
  spawnSpec,
  send: (update) => {
    if (window && !window.isDestroyed()) window.webContents.send(IPC.Update, update);
  },
});

function createWindow(): void {
  window = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 880,
    minHeight: 560,
    title: "scissor",
    backgroundColor: "#16181d",
    webPreferences: {
      preload: path.join(appRoot, "dist/preload/preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });

  const appUrl = pathToFileURL(path.join(appRoot, "dist/renderer/index.html")).href;
  void window.loadURL(appUrl);

  // Model output and repo contents are untrusted: links never open inside the
  // app, and the window can't be navigated away from the bundled UI.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (url !== appUrl) event.preventDefault();
  });
  window.webContents.on("render-process-gone", () => sessions.abandonPrompts());
  window.on("closed", () => {
    sessions.abandonPrompts();
    window = null;
  });
}

function registerIpc(): void {
  ipcMain.handle(IPC.PickWorkspace, async () => {
    const opts = { properties: ["openDirectory" as const, "createDirectory" as const] };
    const r = window ? await dialog.showOpenDialog(window, opts) : await dialog.showOpenDialog(opts);
    return r.canceled ? null : (r.filePaths[0] ?? null);
  });
  ipcMain.handle(IPC.ListSessions, async (): Promise<SessionSummary[]> =>
    (await listSessions()).slice(0, 100).map((s) => ({
      id: s.id,
      ...(s.goal ? { goal: s.goal } : {}),
      updatedAt: s.updatedAt,
      workspaceRoot: s.workspaceRoot,
      provider: s.provider,
      model: s.model,
      messageCount: s.messages.length,
    })),
  );
  ipcMain.handle(IPC.StartSession, (_e, opts: StartSessionOptions) => sessions.start(opts));
  ipcMain.handle(IPC.StopSession, (_e, id: string) => sessions.stop(id));
  ipcMain.handle(IPC.Run, (_e, id: string, prompt: string) => sessions.run(id, prompt));
  ipcMain.handle(IPC.Cancel, (_e, id: string) => sessions.cancel(id));
  ipcMain.handle(IPC.State, (_e, id: string) => sessions.state(id));
  ipcMain.handle(IPC.Transcript, (_e, id: string) => sessions.transcript(id));
  ipcMain.handle(IPC.Reset, (_e, id: string) => sessions.reset(id));
  ipcMain.handle(IPC.Compact, (_e, id: string) => sessions.compact(id));
  ipcMain.on(IPC.ReplyPrompt, (_e, promptId: string, reply: HostPromptReply) => sessions.reply(promptId, reply));
  ipcMain.handle(IPC.KeyStatus, () => keys.status());
  ipcMain.handle(IPC.SetKey, (_e, provider: ProviderId, key: string | null) => keys.set(provider, key));
  ipcMain.handle(IPC.OpenExternal, async (_e, url: string) => {
    if (/^https?:\/\//i.test(url)) await shell.openExternal(url);
  });
}

let quitting = false;
app.on("before-quit", (event) => {
  if (quitting || sessions.size === 0) return;
  // Let every engine persist its session and take its child processes down.
  event.preventDefault();
  quitting = true;
  void sessions.stopAll().finally(() => app.quit());
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

void app.whenReady().then(async () => {
  const loginPath = await resolveLoginPath();
  if (loginPath) process.env.PATH = loginPath;
  registerIpc();
  createWindow();
});

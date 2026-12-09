import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  Notification,
  safeStorage,
  shell,
  type MenuItemConstructorOptions,
} from "electron";
import { getConfigDir, listSessions, type ProviderId } from "@scissor/core";
import { dailyUsage, experienceReportFromDir, summarizeTraces, traceReport } from "@scissor/cli/insights";
import {
  IPC,
  type EngineUpdate,
  type EvalRunOptions,
  type FocusTarget,
  type HostPromptReply,
  type McpServerDraft,
  type SessionSummary,
  type StartSessionOptions,
  type UsageData,
} from "../shared/bridge.js";
import { promptNotice, runNotice, sessionLabel, type Notice } from "./attention.js";
import type { EngineSpawnSpec } from "./engine-host.js";
import { EvalRunner } from "./eval-runner.js";
import { KeyStore } from "./key-store.js";
import { McpAdmin } from "./mcp-admin.js";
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

/** Electron's Node running the scissor CLI; callers append the subcommand. */
async function cliSpec(): Promise<EngineSpawnSpec> {
  return {
    command: process.execPath,
    // Trust the OS certificate store like the app's own Chromium does, so a
    // corporate TLS-inspecting proxy's root CA works without NODE_EXTRA_CA_CERTS.
    args: ["--use-system-ca", engineEntry()],
    env: { ...process.env, ...(await keys.engineEnv()), ELECTRON_RUN_AS_NODE: "1" },
  };
}

async function spawnSpec(): Promise<EngineSpawnSpec> {
  const spec = await cliSpec();
  return { ...spec, args: [...spec.args, "serve", "--stdio"] };
}

const labels = new Map<string, string>();
let notificationsEnabled = true;

/** Tell the user about a background session, only when they're looking elsewhere. */
function attention(target: FocusTarget, notice: Notice): void {
  if (!notificationsEnabled || !window || window.isDestroyed() || window.isFocused()) return;
  if (process.platform === "darwin") app.dock?.bounce("informational");
  else window.flashFrame(true);
  if (!Notification.isSupported()) return;
  const n = new Notification({ title: notice.title, body: notice.body, silent: false });
  n.on("click", () => {
    if (!window || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    window.webContents.send(IPC.Focus, target);
  });
  n.show();
}

const sessions = new SessionManager({
  spawnSpec,
  send: (update: EngineUpdate) => {
    if (window && !window.isDestroyed()) window.webContents.send(IPC.Update, update);
    if (update.kind === "prompt") attention({ kind: "session", engineId: update.engineId }, promptNotice(update.prompt, labels.get(update.engineId) ?? "scissor"));
    if (update.kind === "exit") labels.delete(update.engineId);
  },
});

const mcp = new McpAdmin();
const tracesDir = () => path.join(getConfigDir(), "traces");
const evals = new EvalRunner({ cli: cliSpec, historyDir: path.join(app.getPath("userData"), "evals") });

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
  // A reload (DevTools, crash recovery) drops the renderer's tabs; stop their
  // engines so none run unseen. Sessions persist and can be resumed from history.
  let loaded = false;
  window.webContents.on("did-start-loading", () => {
    if (loaded) {
      sessions.abandonPrompts();
      void sessions.stopAll();
      evals.cancel();
    }
    loaded = true;
  });
  window.on("focus", () => window?.flashFrame(false));
  window.on("closed", () => {
    sessions.abandonPrompts();
    window = null;
  });
}

/**
 * The default menu binds Ctrl/Cmd+R (reload, which loses every open tab) and
 * Ctrl/Cmd+W (close the window); the renderer owns those keys instead.
 */
function installMenu(): void {
  const mac = process.platform === "darwin";
  const template: MenuItemConstructorOptions[] = [
    ...(mac ? [{ role: "appMenu" as const }] : []),
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    { label: "Window", submenu: [{ role: "minimize" }, ...(mac ? [{ role: "zoom" as const }] : [])] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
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
  ipcMain.handle(IPC.StartSession, async (_e, opts: StartSessionOptions) => {
    const handle = await sessions.start(opts);
    labels.set(handle.engineId, sessionLabel(handle.info.workspaceRoot));
    return handle;
  });
  ipcMain.handle(IPC.StopSession, (_e, id: string) => sessions.stop(id));
  ipcMain.handle(IPC.Run, async (_e, id: string, prompt: string) => {
    const label = labels.get(id) ?? "scissor";
    try {
      const result = await sessions.run(id, prompt);
      attention({ kind: "session", engineId: id }, runNotice(result, label));
      return result;
    } catch (err) {
      attention({ kind: "session", engineId: id }, runNotice({ error: err instanceof Error ? err.message : String(err) }, label));
      throw err;
    }
  });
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
  ipcMain.handle(IPC.SetNotifications, (_e, enabled: boolean) => {
    notificationsEnabled = enabled === true;
  });

  ipcMain.handle(IPC.Usage, async (): Promise<UsageData> => {
    const traces = await summarizeTraces(tracesDir(), 300);
    return { traceDir: tracesDir(), traces, daily: dailyUsage(traces, 14) };
  });
  ipcMain.handle(IPC.TraceDetail, async (_e, id: string) => (await traceReport(tracesDir(), id)) ?? null);
  ipcMain.handle(IPC.Experience, () => experienceReportFromDir(tracesDir()));

  ipcMain.handle(IPC.McpList, () => mcp.list());
  ipcMain.handle(IPC.McpSave, (_e, draft: McpServerDraft, previousName?: string) => mcp.save(draft, previousName));
  ipcMain.handle(IPC.McpRemove, (_e, name: string) => mcp.remove(name));
  ipcMain.handle(IPC.McpSetEnabled, (_e, name: string, enabled: boolean) => mcp.setEnabled(name, enabled));
  ipcMain.handle(IPC.McpTest, (_e, name: string) => mcp.test(name));

  const sendEval = (update: unknown) => {
    if (window && !window.isDestroyed()) window.webContents.send(IPC.EvalUpdate, update);
  };
  ipcMain.handle(IPC.EvalStart, (_e, opts: EvalRunOptions) =>
    evals.start(opts, {
      onLine: (line) => sendEval({ kind: "line", line }),
      onDone: (record) => {
        sendEval({ kind: "done", record });
        attention({ kind: "evals" }, {
          title: `${record.suite}: ${record.error ? "finished without results" : `${record.passed}/${record.total} passed`}`,
          body: record.error ?? `${record.provider} · ${record.model}`,
        });
      },
    }),
  );
  ipcMain.handle(IPC.EvalCancel, () => evals.cancel());
  ipcMain.handle(IPC.EvalHistory, () => evals.history());
}

let quitting = false;
app.on("before-quit", (event) => {
  evals.cancel();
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
  installMenu();
  registerIpc();
  createWindow();
});

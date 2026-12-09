/**
 * Manual smoke test for the desktop app: launches the built Electron app with
 * a remote-debugging port and drives the real UI over the Chrome DevTools
 * Protocol. Seeds a throwaway saved session (deleted afterwards), resumes it
 * from History, checks the rebuilt transcript, sends a prompt, and saves
 * screenshots to the OS temp dir. Needs `npm run desktop`'s build first and a
 * configured provider key; the prompt's outcome (answer or error) is shown,
 * not asserted, since it depends on the network.
 *
 * Run: node --import tsx scripts/smoke-desktop.mts [--fake-engine] [--proxy=URL] [--app=EXE]
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getSessionPath, saveSession } from "@scissor/core";

const PORT = 9333;
// --fake-engine: run against scripts/fixtures/fake-engine.mjs, which asks for
// approval on every prompt, to exercise the approval panel without a model.
const fakeEngine = process.argv.includes("--fake-engine");
// --proxy=http://host:port: route the run through Settings → Network (restored afterwards).
const smokeProxy = process.argv.find((a) => a.startsWith("--proxy="))?.slice("--proxy=".length);
let restoreProxy: (() => Promise<unknown>) | undefined;
const electron = path.resolve("node_modules/electron/dist", process.platform === "win32" ? "electron.exe" : "electron");
// --app=<executable>: drive a packaged build (e.g. release/win-unpacked/scissor.exe) instead of the repo.
const packagedApp = process.argv.find((a) => a.startsWith("--app="))?.slice("--app=".length);
const outDir = mkdtempSync(path.join(tmpdir(), "scissor-smoke-"));
const workspace = mkdtempSync(path.join(tmpdir(), "scissor-smoke-ws-"));
writeFileSync(path.join(workspace, "hello.txt"), "hi\n");
const mac = process.platform === "darwin";
const mcpConfig = path.join(outDir, "mcp.json");
writeFileSync(
  mcpConfig,
  JSON.stringify({
    mcpServers: {
      "smoke-echo": {
        command: process.execPath,
        args: ["--import", "tsx", path.resolve("scripts/fixtures/mcp-echo-server.mts")],
        cwd: process.cwd(),
        enabled: false,
      },
    },
  }),
);

const sessionId = `desktop-smoke-${Date.now()}`;
await saveSession({
  formatVersion: 1,
  id: sessionId,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  provider: "deepseek",
  model: "deepseek-chat",
  workspaceRoot: workspace,
  approvalPolicy: "confirm-each",
  generation: 0,
  goal: "desktop smoke: read hello.txt",
  messages: [
    { role: "user", content: "What is in hello.txt?" },
    {
      role: "assistant",
      content: "Let me **read** it.",
      toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "hello.txt" } }],
    },
    { role: "tool", content: "1| hi", toolCallId: "c1", name: "read_file" },
    { role: "assistant", content: "It contains `hi`." },
  ],
});

const launch = packagedApp
  ? { command: path.resolve(packagedApp), args: [`--remote-debugging-port=${PORT}`] }
  : { command: electron, args: [path.resolve("packages/desktop"), `--remote-debugging-port=${PORT}`] };
const app = spawn(launch.command, launch.args, {
  stdio: ["ignore", "inherit", "inherit"],
  env: {
    ...process.env,
    ELECTRON_ENABLE_LOGGING: "1",
    SCISSOR_MCP_CONFIG: mcpConfig,
    ...(fakeEngine ? { SCISSOR_ENGINE_ENTRY: path.resolve("scripts/fixtures/fake-engine.mjs") } : {}),
  },
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function pageSocket(): Promise<WebSocket> {
  for (let i = 0; i < 60; i++) {
    try {
      const targets = (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>;
      const page = targets.find((t) => t.type === "page");
      if (page) {
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
        return ws;
      }
    } catch {
      /* not up yet */
    }
    await sleep(500);
  }
  throw new Error("app did not expose a debuggable page");
}

let ws: WebSocket | undefined;
try {
  ws = await pageSocket();
  let nextId = 1;
  const pending = new Map<number, (v: unknown) => void>();
  ws.onmessage = (m) => {
    const msg = JSON.parse(String(m.data)) as { id?: number; result?: unknown };
    if (msg.id !== undefined) pending.get(msg.id)?.(msg.result);
  };
  const cdp = (method: string, params: object = {}) =>
    new Promise<any>((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      ws!.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expr: string) =>
    (await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })).result?.value;
  const waitFor = async (expr: string, label: string, ms = 20_000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await evaluate(expr)) return;
      await sleep(250);
    }
    throw new Error(`timed out: ${label}`);
  };
  const shot = async (name: string) => {
    const { data } = await cdp("Page.captureScreenshot", { format: "png" });
    const file = path.join(outDir, `${name}.png`);
    writeFileSync(file, Buffer.from(data, "base64"));
    console.log(`screenshot: ${file}`);
  };

  await waitFor(`document.querySelector(".welcome") !== null`, "welcome screen");
  if (smokeProxy) {
    const previous = String(await evaluate(`window.scissor.getAppSettings().then(s => s.proxy ?? "")`));
    restoreProxy = () => evaluate(`window.scissor.setAppSettings({ proxy: ${JSON.stringify(previous)} }).then(() => 1)`);
    await evaluate(`window.scissor.setAppSettings({ proxy: ${JSON.stringify(smokeProxy)} }).then(() => 1)`);
  }
  assert.equal(await evaluate(`typeof window.scissor?.startSession`), "function", "bridge exposed");
  assert.equal(await evaluate(`typeof window.require`), "undefined", "no Node in the renderer");
  await waitFor(`[...document.querySelectorAll(".history-item")].some(b => b.textContent.includes("desktop smoke"))`, "seeded session in history");
  await shot("1-welcome");

  await evaluate(`[...document.querySelectorAll(".history-item")].find(b => b.textContent.includes("desktop smoke")).click()`);
  if (fakeEngine) {
    await waitFor(`document.querySelector(".composer textarea") !== null`, "session opened");
  } else {
    await waitFor(`document.querySelectorAll(".msg-user").length === 1 && document.querySelector(".tool") !== null`, "transcript rebuilt");
    assert.match(await evaluate(`document.querySelector(".msg-assistant strong")?.textContent ?? ""`), /read/, "markdown rendered");
    await evaluate(`document.querySelector(".tool-head").click()`);
    await shot("2-resumed");
  }
  const userCount = Number(await evaluate(`document.querySelectorAll(".msg-user").length`));

  await evaluate(`(() => {
    const ta = document.querySelector(".composer textarea");
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    set.call(ta, "Reply with the single word: pong");
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await evaluate(`document.querySelector(".composer button.primary").click()`);
  await waitFor(`document.querySelectorAll(".msg-user").length === ${userCount + 1}`, "prompt echoed");
  if (fakeEngine) {
    await waitFor(`document.querySelector(".prompt") !== null`, "approval panel");
    assert.match(await evaluate(`document.querySelector(".prompt-title").textContent`), /write_file.*create a\.txt/);
    await shot("2-approval");
    await evaluate(`document.querySelector(".prompt button.primary").click()`);
    await waitFor(`document.querySelector(".prompt") === null`, "approval panel dismissed");
  }
  await waitFor(`!document.querySelector(".working")`, "run finished", 120_000);
  if (fakeEngine) {
    assert.equal(await evaluate(`document.querySelectorAll(".notice-error").length`), 0, "no errors with the fake engine");
  }
  const last = await evaluate(`[...document.querySelectorAll(".msg-assistant, .notice")].pop()?.textContent ?? ""`);
  console.log(`run outcome: ${String(last).slice(0, 300)}`);
  await shot("3-after-run");

  const key = (k: string, shift = false) =>
    evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(k)}, ctrlKey: ${!mac}, metaKey: ${mac}, shiftKey: ${shift} }))`);

  await key("U", true);
  await waitFor(`document.querySelector(".page h2")?.textContent === "Usage" && !document.querySelector(".page.muted")`, "usage page");
  await shot("4-usage");

  await evaluate(`[...document.querySelectorAll(".nav-item")].find(b => b.textContent.startsWith("Evals")).click()`);
  await waitFor(`document.querySelector(".page h2")?.textContent === "Evals"`, "evals page");
  await shot("5-evals");

  await key("M", true);
  await waitFor(`[...document.querySelectorAll(".mcp-card b")].some(b => b.textContent === "smoke-echo")`, "mcp page lists the temp config");
  await evaluate(`[...document.querySelectorAll(".mcp-card")].find(c => c.textContent.includes("smoke-echo")).querySelector("button").click()`);
  await waitFor(`document.querySelector(".mcp-test") !== null`, "mcp test finished", 60_000);
  const testText = String(await evaluate(`document.querySelector(".mcp-test").textContent`));
  assert.match(testText, /Connected/, `mcp test: ${testText}`);
  await shot("6-mcp");

  await evaluate(`document.querySelector(".tab").click()`);
  await waitFor(`document.querySelector(".composer") !== null`, "back to the session");
  assert.equal(await evaluate(`document.querySelector(".composer .mic") !== null`), true, "mic button in the composer");

  await evaluate(`document.querySelector(".settings-link").click()`);
  await waitFor(`[...document.querySelectorAll(".modal h3")].some(h => h.textContent === "Network")`, "settings: network section");
  assert.ok(
    await evaluate(`[...document.querySelectorAll(".modal h3")].some(h => h.textContent === "Voice")`),
    "settings: voice section",
  );
  await shot("7-settings");
  await evaluate(`document.querySelector(".modal-head button.link").click()`);
  await waitFor(`document.querySelector(".modal") === null`, "settings closed");
  await key("w");
  await waitFor(`document.querySelector(".welcome") !== null`, "tab closed by shortcut");
  console.log("smoke-desktop: UI checks passed");
} finally {
  await restoreProxy?.().catch(() => {});
  ws?.close();
  app.kill();
  await sleep(1000);
  rmSync(getSessionPath(sessionId), { force: true });
  rmSync(workspace, { recursive: true, force: true });
}

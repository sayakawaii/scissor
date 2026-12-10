/**
 * Deterministic test: the desktop app's Electron-free layers.
 * Covers: the renderer reducer (streamed text coalescing per turn, tool card
 * lifecycle incl. blocked tools, prompts, run end/abort, crash notices,
 * transcript rebuild, tab closing); login-shell PATH resolution (marker
 * parsing, fail-safe); the encrypted key store (never plaintext, refuses to
 * store without OS encryption); and SessionManager + EngineHost against a fake
 * engine process — prompt round-trips, cancel withdrawing a prompt, abandoned
 * prompts failing closed, crash reporting with stderr, and killing the whole
 * process tree of an engine that ignores shutdown.
 *
 * Run: node --import tsx scripts/test-desktop.mts
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentEvent, SessionInfo } from "@scissor/core";
import type { EngineUpdate } from "../packages/desktop/src/shared/bridge.js";
import { KeyStore, type Cipher } from "../packages/desktop/src/main/key-store.js";
import { SessionManager } from "../packages/desktop/src/main/session-manager.js";
import { parseShellEnv, resolveLoginPath } from "../packages/desktop/src/main/shell-env.js";
import {
  cleanIpcError,
  createView,
  describeCall,
  initialAppState,
  isUnifiedDiff,
  reduce,
  reduceApp,
  stripAnsi,
  type SessionView,
} from "../packages/desktop/src/renderer/state.js";

const info: SessionInfo = {
  sessionId: "s1",
  provider: "deepseek",
  model: "m",
  workspaceRoot: "/w",
  approvalPolicy: "plan-gate",
  generation: 0,
  sandbox: "none",
  resumed: false,
};
const ev = (v: SessionView, ...events: AgentEvent[]) => events.reduce((acc, e) => reduce(acc, { type: "event", event: e }), v);
const call = (id: string, name = "write_file") => ({ id, name, arguments: { path: "a.txt" } });

// 1. Reducer: deltas coalesce within a turn; a tool call or new turn starts a fresh bubble.
{
  let v = reduce(createView("e", info), { type: "user", text: "go" });
  assert.equal(v.running, true);
  v = ev(
    v,
    { type: "assistant_text", delta: "Hel" },
    { type: "assistant_text", delta: "lo" },
    { type: "tool_start", call: call("t1"), preview: { summary: "create a.txt" } },
    { type: "tool_end", call: call("t1"), result: { content: "ok" } },
    { type: "turn_start", turn: 2 },
    { type: "assistant_text", delta: "Done" },
  );
  assert.deepEqual(
    v.items.map((i) => (i.kind === "assistant" || i.kind === "user" ? `${i.kind}:${i.text}` : i.kind === "tool" ? `tool:${i.status}` : i.kind)),
    ["user:go", "assistant:Hello", "tool:ok", "assistant:Done"],
  );
  // Reasoning and text interleaved stay separate items.
  v = ev(v, { type: "reasoning", delta: "hmm" }, { type: "assistant_text", delta: "!" });
  assert.deepEqual(v.items.slice(-2).map((i) => i.kind), ["reasoning", "assistant"]);

  // A blocked tool fires start+end back to back -> one card, error status.
  v = ev(v, { type: "tool_start", call: call("t2") }, { type: "tool_end", call: call("t2"), result: { content: "Blocked", isError: true } });
  const t2 = v.items.filter((i) => i.kind === "tool" && i.call.id === "t2");
  assert.equal(t2.length, 1);
  assert.equal(t2[0]!.kind === "tool" && t2[0]!.status, "error");

  v = ev(v, { type: "usage", usage: { promptTokens: 10, completionTokens: 3 } }, { type: "usage", usage: { promptTokens: 5 } });
  assert.deepEqual(v.usage, { promptTokens: 15, completionTokens: 3 });
  v = ev(v, { type: "state", todos: [{ id: "1", content: "x", status: "pending" }], scratchpad: { goal: "g" } });
  assert.equal(v.todos.length, 1);
  assert.equal(v.scratchpad.goal, "g");

  // Prompts queue, resolve, and are cleared when a run ends.
  v = reduce(v, { type: "prompt", promptId: "p1", prompt: { kind: "askUser", params: { question: "?" } } });
  v = reduce(v, { type: "prompt", promptId: "p2", prompt: { kind: "askUser", params: { question: "?" } } });
  v = reduce(v, { type: "prompt_done", promptId: "p1" });
  assert.deepEqual(v.prompts.map((p) => p.promptId), ["p2"]);
  v = reduce(v, { type: "run_end", result: { finalText: "", turns: 1, aborted: true } });
  assert.equal(v.running, false);
  assert.equal(v.prompts.length, 0);
  assert.equal(v.items.at(-1)!.kind === "notice" && v.items.at(-1)!.text, "Stopped.");
  v = reduce(v, { type: "run_end", result: { finalText: "summary", turns: 25, aborted: false, turnLimit: true } });
  assert.match(v.items.at(-1)!.kind === "notice" ? v.items.at(-1)!.text : "", /Turn limit reached after 25 turns/);

  // A crash ends the session and surfaces the stderr reason; a clean exit is quiet.
  const crashed = reduce(v, { type: "exit", code: 3, reason: "boom" });
  assert.equal(crashed.ended, true);
  assert.match(crashed.items.at(-1)!.kind === "notice" ? crashed.items.at(-1)!.text : "", /code 3[\s\S]*boom/);
  const clean = reduce(v, { type: "exit", code: 0 });
  assert.equal(clean.items.length, v.items.length);

  // A huge error message (e.g. an HTML page) is clipped in the chat.
  const huge = reduce(v, { type: "run_error", message: "x".repeat(50_000) });
  const notice = huge.items.at(-1)!;
  assert.ok(notice.kind === "notice" && notice.text.length < 1600 && /more chars/.test(notice.text));
}

// 2. Transcript rebuild pairs tool calls with their results.
{
  const v = reduce(createView("e", info), {
    type: "transcript",
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "fix it" },
      { role: "assistant", content: "On it.", toolCalls: [call("c1")] },
      { role: "tool", content: "wrote a.txt", toolCallId: "c1", name: "write_file" },
      { role: "assistant", content: "Done." },
    ],
  });
  assert.deepEqual(v.items.map((i) => i.kind), ["user", "assistant", "tool", "assistant"]);
  const tool = v.items[2]!;
  assert.equal(tool.kind === "tool" && tool.result?.content, "wrote a.txt");
}

// 3. App state: closing the active tab activates its neighbor; late updates for closed tabs are dropped.
{
  let s = reduceApp(initialAppState, { type: "open", engineId: "a", info });
  s = reduceApp(s, { type: "open", engineId: "b", info });
  s = reduceApp(s, { type: "open", engineId: "c", info });
  s = reduceApp(s, { type: "activate", engineId: "b" });
  s = reduceApp(s, { type: "close", engineId: "b" });
  assert.deepEqual(s.order, ["a", "c"]);
  assert.equal(s.active, "c");
  const same = reduceApp(s, { type: "session", engineId: "b", action: { type: "exit", code: 1 } });
  assert.equal(same, s);
}

// 4. Small helpers.
{
  assert.equal(cleanIpcError(new Error("Error invoking remote method 'scissor:run': Error: no key")), "no key");
  assert.equal(describeCall({ id: "x", name: "run_shell", arguments: { command: "npm test" } }), "npm test");
  assert.equal(describeCall(call("x"), { summary: "create a.txt" }), "create a.txt");
  assert.equal(isUnifiedDiff("--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b"), true);
  assert.equal(isUnifiedDiff("npm test"), false);
  assert.equal(stripAnsi("\x1b[31mred\x1b[0m plain"), "red plain");
}

// 5. Login-shell PATH: markers bracket the env dump; failures and Windows yield undefined.
{
  const out = "motd banner\nPATH=nope\n__SCISSOR_ENV_START__\nHOME=/Users/me\nPATH=/opt/homebrew/bin:/usr/bin\n__SCISSOR_ENV_END__\nbye";
  assert.deepEqual(parseShellEnv(out), { HOME: "/Users/me", PATH: "/opt/homebrew/bin:/usr/bin" });
  assert.equal(parseShellEnv("no markers"), undefined);
  let argsSeen: string[] = [];
  const p = await resolveLoginPath({
    platform: "darwin",
    env: { SHELL: "/bin/zsh" },
    exec: async (file, args) => {
      argsSeen = [file, ...args];
      return out;
    },
  });
  assert.equal(p, "/opt/homebrew/bin:/usr/bin");
  assert.equal(argsSeen[0], "/bin/zsh");
  assert.equal(argsSeen[1], "-ilc", "login + interactive so rc files run");
  assert.equal(await resolveLoginPath({ platform: "darwin", env: {}, exec: async () => { throw new Error("rc broke"); } }), undefined);
  assert.equal(await resolveLoginPath({ platform: "win32", exec: async () => out }), undefined);
}

// 6. Key store: encrypted at rest, injected as env vars, refuses without OS encryption.
{
  const dir = mkdtempSync(path.join(tmpdir(), "scissor-keys-"));
  const file = path.join(dir, "keys.json");
  const fake = (available: boolean): Cipher => ({
    isAsyncEncryptionAvailable: async () => available,
    encryptStringAsync: async (s) => Buffer.from(`enc:${[...s].reverse().join("")}`),
    decryptStringAsync: async (b) => ({ result: [...b.toString().replace(/^enc:/, "")].reverse().join("") }),
  });
  const store = new KeyStore(file, fake(true));
  await store.set("deepseek", "  sk-secret-123  ");
  assert.ok(!readFileSync(file, "utf8").includes("sk-secret-123"), "no plaintext on disk");
  assert.deepEqual(await store.engineEnv(), { DEEPSEEK_API_KEY: "sk-secret-123" });
  const st = await store.status();
  assert.equal(st.providers.find((p) => p.provider === "deepseek")?.stored, true);
  assert.equal(st.providers.find((p) => p.provider === "claude")?.envVar, "ANTHROPIC_API_KEY");

  const locked = new KeyStore(file, fake(false));
  await assert.rejects(locked.set("claude", "k"), /encryption is unavailable/);
  assert.deepEqual(await locked.engineEnv(), {});

  await store.set("deepseek", null);
  assert.deepEqual(await store.engineEnv(), {});
  await assert.rejects(store.set("nope" as "claude", "k"), /unknown provider/);
  rmSync(dir, { recursive: true, force: true });
}

// 7. SessionManager + EngineHost against a fake engine process.
const fixture = path.resolve("scripts/fixtures/fake-engine.mjs");
const workspace = mkdtempSync(path.join(tmpdir(), "scissor-desk-"));

function manager(mode: string) {
  const updates: EngineUpdate[] = [];
  const waiters: Array<{ pred: (u: EngineUpdate) => boolean; resolve: (u: EngineUpdate) => void }> = [];
  const m = new SessionManager({
    spawnSpec: async () => ({ command: process.execPath, args: [fixture], env: { ...process.env, FAKE_MODE: mode } }),
    send: (u) => {
      updates.push(u);
      for (const w of waiters.splice(0)) (w.pred(u) ? w.resolve(u) : waiters.push(w));
    },
  });
  const next = (pred: (u: EngineUpdate) => boolean) =>
    new Promise<EngineUpdate>((resolve, reject) => {
      const hit = updates.find(pred);
      if (hit) return resolve(hit);
      const t = setTimeout(() => reject(new Error("timed out waiting for update")), 10_000);
      waiters.push({ pred, resolve: (u) => (clearTimeout(t), resolve(u)) });
    });
  return { m, updates, next };
}

{
  // Approve round-trip; events are tagged with the engine id.
  const { m, updates, next } = manager("default");
  const { engineId, info: si } = await m.start({ workspaceRoot: workspace });
  assert.equal(si.sessionId, "fake-session");
  const run = m.run(engineId, "hi");
  const prompt = await next((u) => u.kind === "prompt");
  assert.equal(prompt.engineId, engineId);
  assert.ok(prompt.kind === "prompt" && prompt.prompt.kind === "approval");
  m.reply(prompt.kind === "prompt" ? prompt.promptId : "", { decision: "approve" });
  assert.equal((await run).finalText, "approved");
  assert.ok(updates.some((u) => u.kind === "event" && u.event.type === "assistant_text" && u.engineId === engineId));

  // Cancel withdraws the pending prompt and the run ends aborted.
  const run2 = m.run(engineId, "again");
  const p2 = await next((u) => u.kind === "prompt" && u !== prompt);
  await m.cancel(engineId);
  const withdrawn = await next((u) => u.kind === "promptWithdrawn");
  assert.equal(withdrawn.kind === "promptWithdrawn" && p2.kind === "prompt" && withdrawn.promptId === p2.promptId, true);
  assert.equal((await run2).aborted, true);

  // Abandoned prompts (window closed) fail closed: the engine sees a rejection.
  const run3 = m.run(engineId, "third");
  await next((u) => u.kind === "prompt" && u !== prompt && u !== p2);
  m.abandonPrompts();
  assert.equal((await run3).finalText, "rejected");

  // Graceful stop: clean exit, no crash reason.
  await m.stopAll();
  const exit = await next((u) => u.kind === "exit");
  assert.ok(exit.kind === "exit" && exit.code === 0 && !exit.reason, JSON.stringify(exit));
  assert.equal(m.size, 0);
  await assert.rejects(m.run(engineId, "x"), /not running/);
}

{
  // A crash is reported with stderr context, and later calls explain why.
  const { m, next } = manager("crash");
  const { engineId } = await m.start({ workspaceRoot: workspace });
  await assert.rejects(m.run(engineId, "hi"), /boom: provider exploded/);
  const exit = await next((u) => u.kind === "exit");
  assert.ok(exit.kind === "exit" && exit.code === 3 && /boom/.test(exit.reason ?? ""), JSON.stringify(exit));
}

{
  // An engine that ignores shutdown is killed together with its children.
  const { m, next } = manager("stubborn");
  const { engineId } = await m.start({ workspaceRoot: workspace });
  const log = await next((u) => u.kind === "log" && u.message.startsWith("grandchild:"));
  const grandchild = Number(log.kind === "log" ? log.message.split(":")[1] : NaN);
  assert.ok(Number.isInteger(grandchild));
  const t0 = Date.now();
  await m.stop(engineId);
  assert.ok(Date.now() - t0 < 8000, "stop is bounded");
  await next((u) => u.kind === "exit");
  await new Promise((r) => setTimeout(r, 500));
  const alive = (() => {
    try {
      process.kill(grandchild, 0);
      return true;
    } catch {
      return false;
    }
  })();
  if (alive) process.kill(grandchild);
  assert.equal(alive, false, "grandchild process killed with the engine");
}

rmSync(workspace, { recursive: true, force: true });
console.log("test-desktop: all assertions passed");

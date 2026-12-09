/**
 * Deterministic tests for the desktop app's P2 surface: trace insights
 * (`@scissor/cli/insights`), MCP config admin, the eval runner (against a fake
 * CLI), notification text, and the renderer's pure state for pages, unread
 * markers, workspace conflicts, shortcuts, prefs and the MCP form.
 *
 * Run: node --import tsx scripts/test-desktop-pages.mts
 */
import assert from "node:assert/strict";
import { promises as fs, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { McpConfigFile, SessionInfo } from "@scissor/core";
import { dailyUsage, isTraceId, summarizeTraces, traceReport } from "../packages/cli/src/insights.js";
import type { EvalRecord, McpServerDraft } from "../packages/desktop/src/shared/bridge.js";
import { promptNotice, runNotice, sessionLabel } from "../packages/desktop/src/main/attention.js";
import { EvalRunner, recordsFromResult } from "../packages/desktop/src/main/eval-runner.js";
import { McpAdmin } from "../packages/desktop/src/main/mcp-admin.js";
import { barHeights, fmtDuration, fmtTokens, fmtUsd, formatArgs, parseArgs, splitList } from "../packages/desktop/src/renderer/format.js";
import { draftFromForm, formFromView } from "../packages/desktop/src/renderer/mcp-form.js";
import { parsePrefs } from "../packages/desktop/src/renderer/prefs.js";
import {
  EVAL_LOG_LIMIT,
  initialAppState,
  initialEvalState,
  liveSessionIn,
  passRateSeries,
  reduceApp,
  reduceEval,
  sameWorkspace,
  shortcutFor,
  type AppState,
} from "../packages/desktop/src/renderer/state.js";

const scratch = mkdtempSync(path.join(tmpdir(), "scissor-desktop-pages-"));

// 1. Trace insights: newest first, unreadable/empty skipped, priced, bucketed by day, ids can't escape the dir.
{
  const dir = path.join(scratch, "traces");
  await fs.mkdir(dir);
  const line = (o: object) => JSON.stringify(o);
  const trace = (ts: string, model: string, extra: object[] = []) =>
    [
      line({ ts, type: "session-start", sessionId: "s", provider: "deepseek", model, workspaceRoot: "/w/proj" }),
      line({ ts, type: "turn" }),
      line({ ts, type: "usage", promptTokens: 1_000_000, completionTokens: 0 }),
      ...extra.map(line),
      line({ ts: new Date(Date.parse(ts) + 65_000).toISOString(), type: "session-end" }),
    ].join("\n");
  writeFileSync(path.join(dir, "old.jsonl"), trace("2026-12-01T10:00:00.000Z", "deepseek-chat"));
  writeFileSync(
    path.join(dir, "new.jsonl"),
    trace("2026-12-08T10:00:00.000Z", "mystery-model", [{ ts: "2026-12-08T10:00:01.000Z", type: "tool", name: "edit_file", ok: false, ms: 5 }]),
  );
  writeFileSync(path.join(dir, "empty.jsonl"), "");
  writeFileSync(path.join(dir, "notes.txt"), "not a trace");
  utimesSync(path.join(dir, "old.jsonl"), new Date("2026-12-01"), new Date("2026-12-01"));
  utimesSync(path.join(dir, "new.jsonl"), new Date("2026-12-08"), new Date("2026-12-08"));

  const list = await summarizeTraces(dir);
  assert.deepEqual(list.map((t) => t.id), ["new", "old"], "newest first; empty and non-jsonl skipped");
  const [newer, older] = list;
  assert.equal(older!.costUsd.toFixed(2), "0.27", "1M deepseek-chat input tokens priced");
  assert.equal(older!.durationMs, 65_000);
  assert.equal(newer!.costPartial, true, "unknown model marks cost as a lower bound");
  assert.equal(newer!.toolErrors, 1);
  assert.equal((await summarizeTraces(dir, 1)).length, 1, "limit respected");
  assert.equal((await summarizeTraces(path.join(scratch, "missing"))).length, 0, "missing dir is empty, not an error");

  assert.equal((await traceReport(dir, "old"))?.turns, 1);
  assert.equal(await traceReport(dir, "../traces/old"), undefined, "path traversal refused");
  assert.equal(isTraceId("..hidden"), false);
  assert.equal(isTraceId("2026-12-08T10-00-00-abc"), true);

  const days = dailyUsage(list, 14, new Date(2026, 11, 9, 12));
  assert.equal(days.length, 14);
  assert.equal(days[days.length - 1]!.day, "2026-12-09", "ends today");
  const d8 = days.find((d) => d.day === "2026-12-08")!;
  const d1 = days.find((d) => d.day === "2026-12-01")!;
  assert.equal(d8.sessions + d1.sessions, 2, "both traces land in their (local) day");
  assert.equal(d1.tokens, 1_000_000);
  assert.equal(dailyUsage(list, 3, new Date(2026, 11, 9, 12)).reduce((n, d) => n + d.sessions, 0), 1, "older than the span is dropped");
}

// 2. MCP admin: env values never reach the renderer; null keeps, omission removes; rename and validation.
{
  let stored: McpConfigFile = {
    mcpServers: {
      gh: { command: "npx", args: ["-y", "gh-mcp"], env: { GITHUB_TOKEN: "secret-1", OTHER: "x" }, autoApprove: ["search"] },
    },
  };
  const admin = new McpAdmin({
    load: async () => structuredClone(stored),
    save: async (c) => {
      stored = structuredClone(c);
    },
    path: () => "/tmp/mcp.json",
  });

  const list = await admin.list();
  assert.equal(JSON.stringify(list).includes("secret-1"), false, "env values are not listed");
  assert.equal(list.path, "/tmp/mcp.json", "the edited file is reported");
  assert.deepEqual(list.servers[0]!.envKeys, ["GITHUB_TOKEN", "OTHER"]);

  const base: McpServerDraft = { name: "gh", transport: "stdio", command: "npx", args: ["-y", "gh-mcp"], env: {}, enabled: true, autoApprove: [] };
  await admin.save({ ...base, env: { GITHUB_TOKEN: null, NEW: "v" } }, "gh");
  assert.deepEqual(stored.mcpServers.gh!.env, { GITHUB_TOKEN: "secret-1", NEW: "v" }, "null kept the secret, OTHER removed");
  assert.equal(stored.mcpServers.gh!.autoApprove, undefined, "empty autoApprove dropped");

  await admin.save({ ...base, name: "github", env: { GITHUB_TOKEN: null } }, "gh");
  assert.deepEqual(Object.keys(stored.mcpServers), ["github"], "renamed in place");
  assert.equal(stored.mcpServers.github!.env!.GITHUB_TOKEN, "secret-1", "secret survives a rename");

  await admin.save({ ...base, name: "web", transport: "http", url: "https://example.com/mcp", env: {}, enabled: false });
  assert.deepEqual(stored.mcpServers.web, { url: "https://example.com/mcp", enabled: false });
  await assert.rejects(admin.save({ ...base, name: "web" }, "github"), /already exists/);
  await assert.rejects(admin.save({ ...base, name: "bad name" }), /Name must be/);
  await assert.rejects(admin.save({ ...base, name: "x", transport: "http", url: "file:///etc" }), /URL must start/);
  await assert.rejects(admin.save({ ...base, name: "x", command: " " }), /Command is required/);
  await assert.rejects(admin.save({ ...base, name: "x", env: { "A-B": "1" } }), /Invalid environment variable/);
  await assert.rejects(admin.save({ ...base, name: "x" }, "nope"), /No server named/);

  await admin.setEnabled("web", true);
  assert.equal(stored.mcpServers.web!.enabled, undefined, "enabled is the default, so the flag is removed");
  await admin.remove("web");
  await admin.remove("web");
  assert.deepEqual(Object.keys(stored.mcpServers), ["github"], "remove is idempotent");

  // Connection test against the real echo fixture (and a broken command).
  stored.mcpServers.echo = {
    command: process.execPath,
    args: ["--import", "tsx", path.resolve("scripts/fixtures/mcp-echo-server.mts")],
    cwd: process.cwd(),
    enabled: false,
  };
  stored.mcpServers.broken = { command: path.join(scratch, "does-not-exist") };
  const ok = await admin.test("echo", 30_000);
  assert.equal(ok.ok, true, `echo connects even while disabled: ${ok.error ?? ""}`);
  assert.ok(ok.tools.some((t) => t.name.endsWith("_echo")), "echo tool listed");
  const bad = await admin.test("broken", 15_000);
  assert.equal(bad.ok, false);
  assert.ok(bad.error, "failure carries a reason");
  assert.equal((await admin.test("ghost")).ok, false);
}

// 3. Eval runner: streams cleaned lines, passes options through, saves history, refuses overlap, cancels the tree.
{
  const fake = path.resolve("scripts/fixtures/fake-eval-cli.mjs");
  const historyDir = path.join(scratch, "evals");
  let mode = "ok";
  const runner = new EvalRunner({
    historyDir,
    cli: async () => ({ command: process.execPath, args: [fake], env: { ...process.env, FAKE_EVAL_MODE: mode } }),
  });
  const run = (opts: Parameters<EvalRunner["start"]>[0]) =>
    new Promise<{ lines: string[]; record: EvalRecord }>((resolve, reject) => {
      const lines: string[] = [];
      runner.start(opts, { onLine: (l) => lines.push(l), onDone: (record) => resolve({ lines, record }) }).catch(reject);
    });

  await assert.rejects(runner.start({ suite: "eval", tasks: ["ok", "../x"] }, { onLine() {}, onDone() {} }), /Invalid task id/);
  await assert.rejects(runner.start({ suite: "eval", provider: "deepseek; rm" }, { onLine() {}, onDone() {} }), /Invalid provider/);

  const pending = run({ suite: "bench", provider: "glm", tasks: ["edit-file", "fix-test"] });
  assert.equal(runner.running, true);
  await assert.rejects(runner.start({ suite: "eval" }, { onLine() {}, onDone() {} }), /already running/);
  const { lines, record } = await pending;
  assert.ok(lines.includes('args: ["-p","glm","-t","edit-file,fix-test"]'), `options passed through: ${lines[0]}`);
  assert.ok(lines.includes("[1/2] edit-file…") && lines.includes("[1/2] edit-file ✓"), "ANSI stripped, \\r splits progress");
  assert.equal(record.suite, "bench");
  assert.equal(record.provider, "glm");
  assert.equal(record.passed, 1);
  assert.equal(record.exitCode, 1, "a failing task still yields results");
  assert.equal(record.results[1]!.detail, "test still fails");
  assert.equal(record.error, undefined);

  const history = await runner.history();
  assert.equal(history.length, 1, "saved to history");
  assert.equal(history[0]!.id, record.id);

  mode = "crash";
  const crashed = await run({ suite: "eval" });
  assert.match(crashed.record.error ?? "", /exited with code 2/);
  assert.ok(crashed.lines.some((l) => l.includes("boom")), "stderr streamed");
  assert.equal((await runner.history()).length, 1, "a run without results isn't saved");

  mode = "hang";
  let grandchild = 0;
  const hung = new Promise<EvalRecord>((resolve) => {
    void runner.start(
      { suite: "eval" },
      {
        onLine: (l) => {
          const m = /^grandchild (\d+)/.exec(l);
          if (m) {
            grandchild = Number(m[1]);
            runner.cancel();
          }
        },
        onDone: resolve,
      },
    );
  });
  const cancelled = await hung;
  assert.equal(cancelled.error, "Cancelled.");
  assert.equal(runner.running, false);
  assert.equal(runner.cancel(), false, "nothing to cancel");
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
  assert.equal(alive, false, "eval's grandchild killed on cancel");

  const parsed = recordsFromResult(
    { runs: [{ provider: "a", results: [{ taskId: "t", pass: true }] }, { model: "m" }] },
    { suite: "eval", startedAt: "x", durationMs: 1, exitCode: 0 },
  );
  assert.equal(parsed.length, 2, "one record per provider run");
  assert.equal(parsed[0]!.passed, 1, "missing counts derived from results");
  assert.equal(parsed[1]!.provider, "?");
}

// 4. Notification text.
{
  assert.equal(sessionLabel("C:\\work\\proj\\"), "proj");
  assert.equal(sessionLabel("/home/me/app"), "app");
  const approval = promptNotice(
    { kind: "approval", params: { call: { id: "1", name: "run_command", arguments: {} }, preview: { summary: "run: npm   test" } } },
    "proj",
  );
  assert.deepEqual(approval, { title: "proj: approval needed", body: "run_command — run: npm test" });
  assert.equal(promptNotice({ kind: "askUser", params: { question: "x".repeat(300) } }, "p").body.length, 140, "long text clipped");
  assert.equal(runNotice({ finalText: "", turns: 4, aborted: false }, "p").body, "Finished in 4 turn(s).");
  assert.equal(runNotice({ finalText: "", turns: 2, aborted: true }, "p").title, "p: run stopped");
  assert.equal(runNotice({ error: "HTTP 401" }, "p").title, "p: run failed");
}

// 5. App state: pages and unread markers.
{
  const info = (root: string): SessionInfo => ({
    sessionId: root,
    provider: "deepseek",
    model: "deepseek-chat",
    workspaceRoot: root,
    approvalPolicy: "plan-gate",
    generation: 0,
    sandbox: "none",
    resumed: false,
  });
  let s: AppState = reduceApp(initialAppState, { type: "open", engineId: "a", info: info("C:\\Work\\A") });
  s = reduceApp(s, { type: "open", engineId: "b", info: info("C:\\Work\\B") });
  assert.equal(s.active, "b");
  const done = { type: "run_end" as const, result: { finalText: "ok", turns: 1, aborted: false } };

  s = reduceApp(s, { type: "session", engineId: "b", action: done });
  assert.deepEqual(s.unread, [], "the visible session doesn't go unread");
  s = reduceApp(s, { type: "session", engineId: "a", action: done });
  s = reduceApp(s, { type: "session", engineId: "a", action: { type: "event", event: { type: "turn_start", turn: 2 } } });
  assert.deepEqual(s.unread, ["a"], "background completion marks unread once; streaming doesn't");
  s = reduceApp(s, { type: "page", page: "usage" });
  s = reduceApp(s, { type: "session", engineId: "b", action: { type: "run_error", message: "x" } });
  assert.deepEqual(s.unread, ["a", "b"], "the active session goes unread while another page is shown");
  s = reduceApp(s, { type: "page", page: "sessions" });
  assert.deepEqual(s.unread, ["a"], "returning to sessions reads the active tab");
  s = reduceApp(s, { type: "activate", engineId: "a" });
  assert.deepEqual(s.unread, [], "activating reads it");
  s = reduceApp(s, { type: "page", page: "mcp" });
  s = reduceApp(s, { type: "activate", engineId: "b" });
  assert.equal(s.page, "sessions", "activating a tab shows the sessions page");
  s = reduceApp(s, { type: "session", engineId: "a", action: { type: "exit", code: 1 } });
  s = reduceApp(s, { type: "close", engineId: "a" });
  assert.deepEqual(s.unread, [], "closing drops its unread marker");

  // Workspace conflicts: OS-style path comparison, ended sessions don't count.
  assert.equal(sameWorkspace("C:\\Work\\B\\", "c:/work/b", "win32"), true);
  assert.equal(sameWorkspace("/Users/me/B", "/users/me/b", "darwin"), true);
  assert.equal(sameWorkspace("/home/me/B", "/home/me/b", "linux"), false);
  assert.equal(liveSessionIn(s, "c:\\work\\b", "win32"), "b");
  assert.equal(liveSessionIn(s, "c:\\work\\a", "win32"), undefined);
  const ended = reduceApp(s, { type: "session", engineId: "b", action: { type: "exit", code: 0 } });
  assert.equal(liveSessionIn(ended, "c:\\work\\b", "win32"), undefined, "an ended tab is no conflict");
}

// 6. Shortcuts: Cmd on macOS, Ctrl elsewhere; the other modifier doesn't trigger.
{
  const k = (key: string, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) => ({
    key,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    ...mods,
  });
  assert.deepEqual(shortcutFor(k("o", { ctrlKey: true }), "win32"), { type: "open" });
  assert.equal(shortcutFor(k("o", { metaKey: true }), "win32"), undefined);
  assert.deepEqual(shortcutFor(k("W", { metaKey: true }), "darwin"), { type: "closeTab" });
  assert.equal(shortcutFor(k("w", { ctrlKey: true }), "darwin"), undefined, "Ctrl+W on macOS is left alone");
  assert.deepEqual(shortcutFor(k("3", { ctrlKey: true }), "linux"), { type: "tab", index: 2 });
  assert.equal(shortcutFor(k("0", { ctrlKey: true }), "linux"), undefined);
  assert.deepEqual(shortcutFor(k(",", { ctrlKey: true }), "win32"), { type: "settings" });
  assert.deepEqual(shortcutFor(k("E", { ctrlKey: true, shiftKey: true }), "win32"), { type: "page", page: "evals" });
  assert.equal(shortcutFor(k("o", { ctrlKey: true, altKey: true }), "win32"), undefined);
  assert.equal(shortcutFor(k("o"), "win32"), undefined, "plain typing is never a shortcut");
}

// 7. Eval view state and history chart.
{
  let e = reduceEval(initialEvalState, { type: "start" });
  for (let i = 0; i < EVAL_LOG_LIMIT + 5; i++) e = reduceEval(e, { type: "line", line: `l${i}` });
  assert.equal(e.lines.length, EVAL_LOG_LIMIT, "log capped");
  assert.equal(e.lines[e.lines.length - 1], `l${EVAL_LOG_LIMIT + 4}`, "newest kept");
  const rec = (id: string, passed: number, extra: Partial<EvalRecord> = {}): EvalRecord => ({
    id,
    suite: "eval",
    startedAt: "2026-12-0" + id + "T00:00:00Z",
    durationMs: 1,
    exitCode: 0,
    provider: "p",
    model: "m",
    passed,
    total: 4,
    results: [],
    ...extra,
  });
  e = reduceEval(e, { type: "done", record: rec("1", 4) });
  assert.equal(e.running, false);
  e = reduceEval(e, { type: "start" });
  assert.equal(e.last?.id, "1", "previous result kept while the next runs");
  assert.equal(reduceEval(e, { type: "failed" }).running, false, "a start that never happened unsticks the UI");

  // History is newest first; the chart is oldest first and skips failed/other-suite runs.
  const series = passRateSeries([rec("3", 2), rec("2", 0, { error: "Cancelled.", total: 0 }), rec("1", 4), rec("0", 1, { suite: "bench" })], "eval");
  assert.deepEqual(series.map((p) => [p.id, p.rate]), [["1", 1], ["3", 0.5]]);
}

// 8. Formatting, args parsing, MCP form, prefs.
{
  assert.equal(fmtUsd(0), "$0");
  assert.equal(fmtUsd(0.004), "<$0.01");
  assert.equal(fmtUsd(1.234, true), "≥$1.23");
  assert.equal(fmtTokens(950), "950");
  assert.equal(fmtTokens(12_345), "12k");
  assert.equal(fmtTokens(2_500_000), "2.5M");
  assert.equal(fmtDuration(65_000), "1m 5s");
  assert.equal(fmtDuration(undefined), "—");
  assert.deepEqual(barHeights([0, 1, 4]), [0, 25, 100]);
  assert.deepEqual(barHeights([0, 0]), [0, 0]);
  assert.deepEqual(barHeights([0.001, 100]), [3, 100], "tiny nonzero values stay visible");
  assert.deepEqual(splitList(" a, b  c,,"), ["a", "b", "c"]);

  assert.deepEqual(parseArgs(`-y "C:\\My Dir\\srv.js" --name 'it''s' ""`), ["-y", "C:\\My Dir\\srv.js", "--name", "its", ""]);
  assert.throws(() => parseArgs(`--x "open`), /Unterminated/);
  const tricky = ["-y", "C:\\My Dir", "", `say "hi"`];
  assert.deepEqual(parseArgs(formatArgs(tricky)), tricky, "formatArgs round-trips");

  const form = formFromView({
    name: "gh",
    transport: "stdio",
    command: "npx",
    args: ["-y", "a b"],
    envKeys: ["TOKEN"],
    enabled: true,
    autoApprove: ["search", "get"],
  });
  assert.equal(form.args, `-y "a b"`);
  assert.equal(form.autoApprove, "search, get");
  form.env.push({ key: "NEW", value: "", stored: false });
  const draft = draftFromForm(form);
  assert.deepEqual(draft.env, { TOKEN: null, NEW: "" }, "blank stored value keeps; blank new value is empty");
  assert.deepEqual(draft.args, ["-y", "a b"]);
  form.env.push({ key: "NEW", value: "v", stored: false });
  assert.throws(() => draftFromForm(form), /listed twice/);
  const http = draftFromForm({ ...formFromView(), name: "w", transport: "http", url: " https://x/mcp ", command: "ignored" });
  assert.equal(http.url, "https://x/mcp");
  assert.equal(http.command, undefined);

  const voiceDefaults = { voiceStt: "auto", voiceLocale: "", speakReplies: false, voiceAutoSend: false };
  assert.deepEqual(parsePrefs(null), { approvalPolicy: "plan-gate", trace: true, notifications: true, ...voiceDefaults }, "defaults on");
  assert.deepEqual(parsePrefs('{"approvalPolicy":"auto","trace":false}'), {
    approvalPolicy: "auto",
    trace: false,
    notifications: true,
    ...voiceDefaults,
  });
  assert.deepEqual(parsePrefs("not json"), parsePrefs(null));
  assert.deepEqual(parsePrefs('{"approvalPolicy":"yolo"}').approvalPolicy, "plan-gate");
}

rmSync(scratch, { recursive: true, force: true });
console.log("test-desktop-pages: all assertions passed");

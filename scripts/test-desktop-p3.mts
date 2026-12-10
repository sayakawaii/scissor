/**
 * Deterministic test: desktop self-edit, network proxy and voice layers.
 * Covers: locating the scissor checkout the engine runs from; SessionManager
 * detach/relaunch (no exit leaks to the renderer, same engine id); the
 * SelfEditController driving cli's real supervisor against a fake engine and a
 * temp git repo — a verified reload checkpoints and resumes the session in the
 * same tab, a failed one rolls the change back, closing the tab ends the loop;
 * proxy settings (validation, env injection + restore, Chromium rules,
 * persistence); VoiceService (Whisper multipart upload, error mapping, size
 * cap, OS recognizer cancel, speech replacement); microphone-only permissions;
 * and the renderer's voice choices, dictation merging, self-update reducer and
 * voice prefs.
 *
 * Run: node --import tsx scripts/test-desktop-p3.mts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SessionInfo } from "@scissor/core";
import {
  BUILD_VERIFY_DESCRIPTION,
  FULL_VERIFY_DESCRIPTION,
  runSupervisor,
  type SttProvider,
  type TtsProvider,
  type VerifyResult,
} from "../packages/cli/src/host.js";
import type { EngineUpdate, SelfUpdate, VoiceStatus } from "../packages/desktop/src/shared/bridge.js";
import {
  applyProxyEnv,
  chromiumProxyRules,
  normalizeProxy,
  parseSettings,
  SettingsStore,
  snapshotProxyEnv,
} from "../packages/desktop/src/main/app-settings.js";
import { allowPermission } from "../packages/desktop/src/main/permissions.js";
import { SelfEditController, selfEditRepo } from "../packages/desktop/src/main/self-edit.js";
import { SessionManager } from "../packages/desktop/src/main/session-manager.js";
import { audioFileName, MAX_AUDIO_BYTES, VoiceService, whisperLanguage } from "../packages/desktop/src/main/voice-service.js";
import { parsePrefs } from "../packages/desktop/src/renderer/prefs.js";
import { createView, initialAppState, reduce, reduceApp } from "../packages/desktop/src/renderer/state.js";
import { appendTranscript, effectiveStt, pickRecorderMime } from "../packages/desktop/src/renderer/voice.js";

const tmp = mkdtempSync(path.join(tmpdir(), "scissor-p3-"));
const fixture = path.resolve("scripts/fixtures/fake-engine.mjs");

function manager(mode: string) {
  const updates: EngineUpdate[] = [];
  const waiters: Array<{ pred: (u: EngineUpdate) => boolean; resolve: (u: EngineUpdate) => void }> = [];
  const send = (u: EngineUpdate) => {
    updates.push(u);
    for (const w of waiters.splice(0)) (w.pred(u) ? w.resolve(u) : waiters.push(w));
  };
  const m = new SessionManager({
    spawnSpec: async () => ({ command: process.execPath, args: [fixture], env: { ...process.env, FAKE_MODE: mode } }),
    send,
  });
  const next = (pred: (u: EngineUpdate) => boolean, after = 0) =>
    new Promise<EngineUpdate>((resolve, reject) => {
      const hit = updates.slice(after).find(pred);
      if (hit) return resolve(hit);
      const t = setTimeout(() => reject(new Error("timed out waiting for update; saw: " + JSON.stringify(updates.slice(after).map((u) => (u.kind === "selfUpdate" ? u.update : u.kind === "event" ? u.kind : u))).slice(0, 3000))), 20_000);
      waiters.push({ pred: (u) => pred(u), resolve: (u) => (clearTimeout(t), resolve(u)) });
    });
  return { m, updates, send, next };
}
const phase = (p: SelfUpdate["phase"]) => (u: EngineUpdate) => u.kind === "selfUpdate" && u.update.phase === p;

// 1. selfEditRepo: only a source checkout's own cli entry qualifies.
{
  const root = path.resolve("/r/scissor");
  const entry = path.join(root, "packages", "cli", "dist", "index.js");
  const all = () => true;
  assert.equal(selfEditRepo(entry, all), root);
  assert.equal(selfEditRepo(path.join(root, "other", "cli", "dist", "index.js"), all), undefined);
  assert.equal(selfEditRepo(entry, (p) => !p.endsWith(".git")), undefined, "not a git work tree");
  assert.equal(selfEditRepo(entry, (p) => !p.endsWith("index.ts")), undefined, "no sources (packaged)");
  assert.equal(selfEditRepo(path.resolve("packages/cli/dist/index.js")), path.resolve("."), "this repo qualifies");
}

// 2. SessionManager detach/relaunch: the tab's engine id survives, no exit is forwarded.
{
  const { m, updates } = manager("restart");
  const { engineId } = await m.start({ workspaceRoot: tmp });
  await m.detach(engineId);
  assert.equal(m.size, 0);
  await assert.rejects(m.run(engineId, "x"), /not running/);
  const again = await m.relaunch(engineId, { workspaceRoot: tmp, resume: "fake-session" });
  assert.equal(again.engineId, engineId);
  assert.equal(again.info.resumed, true);
  await assert.rejects(m.relaunch(engineId, { workspaceRoot: tmp }), /running/, "can't relaunch a live engine");
  const r = await m.run(engineId, "reload please");
  assert.deepEqual(r.restartRequested, { reason: "reload please" });
  assert.ok(!updates.some((u) => u.kind === "exit"), "detach must not end the tab");
  await m.stopAll();
}

// 3. SelfEditController + cli's real supervisor on a temp git repo.
{
  const repo = path.join(tmp, "repo");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", repo]);
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  git("config", "commit.gpgsign", "false");
  writeFileSync(path.join(repo, "a.txt"), "v0\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");

  const { m, updates, send, next } = manager("restart");
  const verdicts: VerifyResult[] = [
    { ok: true, step: "build", detail: "built" },
    { ok: false, step: "typecheck", detail: "TS2322: nope" },
  ];
  const ctl = new SelfEditController({
    sessions: m,
    repo,
    sessionPath: (id) => path.join(tmp, "no-such-dir", `${id}.json`),
    supervise: runSupervisor,
    verify: async () => verdicts.shift() ?? { ok: true, step: "build", detail: "" },
    describeVerify: () => describe,
    send,
  });
  let describe = BUILD_VERIFY_DESCRIPTION;
  const verifyLogs = () =>
    updates.flatMap((u) => (u.kind === "selfUpdate" && u.update.phase === "log" && u.update.message.includes("verifying") ? [u.update.message] : []));
  const { engineId, info } = await ctl.start({ approvalPolicy: "auto" });
  assert.equal(info.workspaceRoot, repo);
  assert.ok(ctl.has(engineId));

  // A good edit: checkpointed, verified, resumed in the same tab.
  writeFileSync(path.join(repo, "a.txt"), "v1\n");
  let mark = updates.length;
  const r1 = await m.run(engineId, "reload v1");
  await ctl.onRunResult(engineId, r1);
  const restarting = await next(phase("restarting"), mark);
  assert.ok(restarting.kind === "selfUpdate" && restarting.update.phase === "restarting" && restarting.update.reason === "reload v1");
  await next(phase("verified"), mark);
  const restarted = await next(phase("restarted"), mark);
  assert.equal(restarted.engineId, engineId);
  assert.ok(restarted.kind === "selfUpdate" && restarted.update.phase === "restarted" && restarted.update.info.resumed);
  assert.match(git("log", "-1", "--format=%s"), /self-update \(gen 1\)/);
  assert.equal(readFileSync(path.join(repo, "a.txt"), "utf8"), "v1\n");

  // The progress log describes the checks actually configured, re-read per reload.
  assert.deepEqual(verifyLogs(), ["[supervisor] verifying new version (type-check + build)..."]);
  describe = FULL_VERIFY_DESCRIPTION;

  // A bad edit: rolled back to the last good checkpoint, then resumed again.
  writeFileSync(path.join(repo, "a.txt"), "broken\n");
  writeFileSync(path.join(repo, "junk.txt"), "new file\n");
  mark = updates.length;
  const r2 = await m.run(engineId, "reload broken");
  await ctl.onRunResult(engineId, r2);
  const rolled = await next(phase("rolledBack"), mark);
  assert.ok(rolled.kind === "selfUpdate" && rolled.update.phase === "rolledBack" && rolled.update.step === "typecheck");
  await next(phase("restarted"), mark);
  assert.equal(readFileSync(path.join(repo, "a.txt"), "utf8"), "v1\n", "tracked change reverted");
  assert.match(verifyLogs()[1] ?? "", /eval suite/);
  assert.equal(existsSync(path.join(repo, "junk.txt")), false, "new file removed");
  assert.ok(updates.some((u) => phase("log")(u) && u.kind === "selfUpdate" && u.update.phase === "log" && !u.update.message.includes("\x1b")), "logs are ANSI-free");

  // A normal result never triggers a reload; closing the tab ends the supervisor.
  const restarts = updates.filter(phase("restarting")).length;
  await ctl.onRunResult(engineId, { finalText: "hi", turns: 1, aborted: false });
  assert.equal(updates.filter(phase("restarting")).length, restarts);
  ctl.onClosed(engineId);
  await m.stop(engineId);
  for (let i = 0; i < 50 && ctl.has(engineId); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(ctl.has(engineId), false, "supervisor loop ended");
  assert.ok(!updates.some((u) => u.kind === "exit" && u.reason), "no crash surfaced across reloads");
  await m.stopAll();
}

// 4. Proxy settings.
{
  assert.equal(normalizeProxy(" http://127.0.0.1:8899 "), "http://127.0.0.1:8899");
  assert.equal(normalizeProxy("http://u:p@proxy:3128/"), "http://u:p@proxy:3128");
  assert.equal(normalizeProxy(""), undefined);
  assert.throws(() => normalizeProxy("socks5://127.0.0.1:1080"), /SOCKS/);
  assert.throws(() => normalizeProxy("http://127.0.0.1"), /port/);
  assert.throws(() => normalizeProxy("http://h:1/path"), /path/);
  assert.throws(() => normalizeProxy("127.0.0.1:8899"), /./);

  const env: NodeJS.ProcessEnv = { NO_PROXY: "corp.local", HTTP_PROXY: "http://corp:8080", PATH: "x" };
  const original = snapshotProxyEnv(env);
  applyProxyEnv(env, "http://127.0.0.1:8899", original);
  assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:8899");
  assert.equal(env.HTTP_PROXY, "http://127.0.0.1:8899");
  assert.equal(env.NODE_USE_ENV_PROXY, "1");
  assert.deepEqual(env.NO_PROXY?.split(",").sort(), ["127.0.0.1", "::1", "corp.local", "localhost"]);
  applyProxyEnv(env, undefined, original);
  assert.deepEqual(env, { NO_PROXY: "corp.local", HTTP_PROXY: "http://corp:8080", PATH: "x" }, "clearing restores the startup env");

  assert.deepEqual(chromiumProxyRules(undefined), { mode: "system" });
  assert.deepEqual(chromiumProxyRules("http://u:p@127.0.0.1:8899"), {
    mode: "fixed_servers",
    proxyRules: "http://127.0.0.1:8899",
    proxyBypassRules: "<local>",
  });

  assert.deepEqual(parseSettings(null), { selfEditEval: true });
  assert.deepEqual(parseSettings({ proxy: "socks5://x:1", selfEditEval: false }), { selfEditEval: false });
  const file = path.join(tmp, "cfg", "settings.json");
  const store = new SettingsStore(file);
  assert.deepEqual(await store.load(), { selfEditEval: true });
  await assert.rejects(store.update({ proxy: "ftp://x:1" }), /scheme/);
  assert.equal(existsSync(file), false, "a rejected update writes nothing");
  await store.update({ proxy: "http://127.0.0.1:8899/" });
  await store.update({ selfEditEval: false });
  assert.deepEqual(await new SettingsStore(file).load(), { proxy: "http://127.0.0.1:8899", selfEditEval: false });
  assert.deepEqual(await store.update({ proxy: "" }), { selfEditEval: false });
}

// 5. VoiceService.
{
  assert.equal(audioFileName("audio/webm;codecs=opus"), "speech.webm");
  assert.equal(audioFileName("audio/mp4"), "speech.m4a");
  assert.equal(audioFileName("audio/ogg;codecs=opus"), "speech.ogg");
  assert.throws(() => audioFileName("video/x-unknown"), /Unsupported/);
  assert.equal(whisperLanguage("zh-CN"), "zh");
  assert.equal(whisperLanguage("en_US"), "en");
  assert.equal(whisperLanguage(""), undefined);
  assert.equal(whisperLanguage("1234"), undefined);

  type Req = { url: string; auth: string | null; form: FormData };
  const requests: Req[] = [];
  let reply: { status: number; body: string } = { status: 200, body: JSON.stringify({ text: "  你好 world " }) };
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), auth: new Headers(init?.headers).get("authorization"), form: init?.body as FormData });
    return new Response(reply.body, { status: reply.status });
  }) as typeof fetch;

  let partialSeen = "";
  const stt: SttProvider = {
    name: "fake-stt",
    available: async () => true,
    unavailableReason: () => "",
    listenOnce: (opts) =>
      new Promise((resolve, reject) => {
        opts.onPartial?.("hel");
        opts.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        if (opts.locale === "en-US") resolve({ text: "hello" });
      }),
  } as SttProvider;
  const spoken: string[] = [];
  let stops = 0;
  const tts: TtsProvider = {
    name: "fake-tts",
    available: async () => true,
    unavailableReason: () => "",
    speak: (text, opts) =>
      new Promise<void>((resolve) => {
        spoken.push(text);
        opts?.signal?.addEventListener("abort", () => (stops++, resolve()));
      }),
  } as TtsProvider;

  let key: { apiKey: string; baseURL: string } | undefined = { apiKey: "sk-test", baseURL: "https://api.example/v1/" };
  const voice = new VoiceService({ stt, tts, speakable: (t) => t.replace(/`/g, ""), fetch: fakeFetch, openai: async () => key });

  const status: VoiceStatus = await voice.status();
  assert.deepEqual(status, { systemStt: true, whisper: true, tts: true, ttsName: "fake-tts" });

  // Whisper upload: multipart with file + model + language, bearer auth, trimmed text.
  const text = await voice.transcribe(new Uint8Array([1, 2, 3]), "audio/webm;codecs=opus", "zh-CN");
  assert.equal(text, "你好 world");
  const req = requests[0]!;
  assert.equal(req.url, "https://api.example/v1/audio/transcriptions");
  assert.equal(req.auth, "Bearer sk-test");
  assert.equal(req.form.get("model"), "whisper-1");
  assert.equal(req.form.get("language"), "zh");
  const file = req.form.get("file") as File;
  assert.equal(file.name, "speech.webm");
  assert.equal(file.size, 3);

  assert.equal(await voice.transcribe(new Uint8Array(), "audio/webm"), "", "empty recording → no request");
  assert.equal(requests.length, 1);
  await assert.rejects(voice.transcribe(new Uint8Array(MAX_AUDIO_BYTES + 1), "audio/webm"), /too long/);
  reply = { status: 401, body: JSON.stringify({ error: { message: "Incorrect API key" } }) };
  await assert.rejects(voice.transcribe(new Uint8Array([1]), "audio/webm"), /HTTP 401\): Incorrect API key/);
  reply = { status: 403, body: "<html><body>Blocked by Zscaler</body></html>" };
  await assert.rejects(voice.transcribe(new Uint8Array([1]), "audio/webm"), /HTML page/);
  key = undefined;
  await assert.rejects(voice.transcribe(new Uint8Array([1]), "audio/webm"), /OpenAI API key/);
  assert.equal((await voice.status()).whisper, false);

  // OS recognizer: partials stream, one listen at a time, cancel resolves empty.
  assert.equal(await voice.listen({ locale: "en-US" }, (p) => (partialSeen = p)), "hello");
  assert.equal(partialSeen, "hel");
  const pending = voice.listen({ locale: "fr-FR" }, () => {});
  await assert.rejects(voice.listen({}, () => {}), /Already listening/);
  voice.cancelListen();
  assert.equal(await pending, "");

  // Speech: markdown cleaned, a new reply replaces the current one, listening stops speech.
  const first = voice.speak("`one`");
  await new Promise((r) => setTimeout(r, 0));
  const second = voice.speak("two");
  await first;
  assert.equal(stops, 1);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(spoken, ["one", "two"]);
  void voice.listen({ locale: "en-US" }, () => {});
  await second;
  assert.equal(stops, 2, "dictation interrupts speech");
  await voice.dispose();

  const bare = new VoiceService({ speakable: (t) => t, fetch: fakeFetch, openai: async () => undefined });
  const s = await bare.status();
  assert.equal(s.systemStt, false);
  assert.match(s.systemSttReason ?? "", /no OS speech recognizer/);
  await assert.rejects(bare.listen({}, () => {}), /no OS speech recognizer/);
  await assert.rejects(bare.speak("x"), /no text-to-speech/);
}

// 6. Permissions: microphone only, only for the app's own page.
{
  const app = "file:///C:/app/index.html";
  assert.equal(allowPermission("media", app, app, ["audio"]), true);
  assert.equal(allowPermission("media", `${app}#/settings`, app, ["audio"]), true);
  assert.equal(allowPermission("media", app, app, ["audio", "video"]), false, "no camera");
  assert.equal(allowPermission("media", app, app, []), false);
  assert.equal(allowPermission("media", "https://evil.example/", app, ["audio"]), false);
  assert.equal(allowPermission("geolocation", app, app), false);
  assert.equal(allowPermission("notifications", app, app), false);
}

// 7. Renderer: voice choices, dictation merge, recorder format, self-update reducer, prefs.
{
  const st = (o: Partial<VoiceStatus>): VoiceStatus => ({ systemStt: false, whisper: false, tts: false, ...o });
  assert.equal(effectiveStt("auto", null).mode, "none");
  assert.deepEqual(effectiveStt("auto", st({ systemStt: true, whisper: true })), { mode: "system" });
  assert.deepEqual(effectiveStt("auto", st({ whisper: true })), { mode: "whisper" });
  assert.deepEqual(effectiveStt("whisper", st({ systemStt: true, whisper: true })), { mode: "whisper" });
  const none = effectiveStt("system", st({ whisper: true, systemSttReason: "System.Speech missing" }));
  assert.ok(none.mode === "none" && none.reason === "System.Speech missing");
  const neither = effectiveStt("auto", st({}));
  assert.ok(neither.mode === "none" && /OpenAI API key/.test(neither.reason));

  assert.equal(appendTranscript("", " hi "), "hi");
  assert.equal(appendTranscript("fix", "the bug"), "fix the bug");
  assert.equal(appendTranscript("fix\n", "the bug"), "fix\nthe bug");
  assert.equal(appendTranscript("keep", "  "), "keep");

  assert.equal(pickRecorderMime(() => true), "audio/webm;codecs=opus");
  assert.equal(pickRecorderMime((m) => m === "audio/mp4"), "audio/mp4");
  assert.equal(pickRecorderMime(() => false), "");

  const info: SessionInfo = {
    sessionId: "s",
    provider: "deepseek",
    model: "m",
    workspaceRoot: "/repo",
    approvalPolicy: "auto",
    generation: 0,
    sandbox: "none",
    resumed: false,
  };
  const su = (update: SelfUpdate) => ({ type: "self_update" as const, update });
  let v = createView("e", info, true);
  assert.equal(v.selfEdit, true);
  v = reduce(v, su({ phase: "restarting", generation: 1, reason: "r" }));
  assert.equal(v.selfUpdating, true);
  v = reduce(v, su({ phase: "verifying", generation: 1 }));
  v = reduce(v, su({ phase: "log", message: "[supervisor] checkpoint" }));
  assert.ok(v.logs.some((l) => l.includes("checkpoint")));
  v = reduce(v, su({ phase: "verified", generation: 1, detail: "ok" }));
  assert.equal(v.selfUpdating, true, "still updating until the new engine is up");
  v = reduce(v, su({ phase: "restarted", generation: 1, info: { ...info, generation: 1, resumed: true } }));
  assert.equal(v.selfUpdating, false);
  assert.equal(v.ended, false);
  assert.equal(v.info.generation, 1);
  v = reduce(v, su({ phase: "rolledBack", generation: 2, step: "typecheck", detail: "x".repeat(5000) }));
  const last = v.items.at(-1);
  assert.ok(last && last.kind === "notice" && last.tone === "error" && last.text.length < 2000, "rollback notice is clipped");
  v = reduce(reduce(v, su({ phase: "restarting", generation: 3, reason: "r" })), { type: "exit", code: 1, reason: "restart failed: x" });
  assert.equal(v.selfUpdating, false, "a failed relaunch unblocks the composer");
  // A background self-edit tab is flagged unread when a reload lands or rolls back, not for progress.
  let app = reduceApp(initialAppState, { type: "open", engineId: "bg", info, selfEdit: true });
  app = reduceApp(app, { type: "open", engineId: "fg", info });
  assert.equal(app.views.bg?.selfEdit, true);
  app = reduceApp(app, { type: "session", engineId: "bg", action: su({ phase: "verifying", generation: 1 }) });
  assert.deepEqual(app.unread, []);
  app = reduceApp(app, { type: "session", engineId: "bg", action: su({ phase: "rolledBack", generation: 1, step: "build", detail: "" }) });
  assert.deepEqual(app.unread, ["bg"]);
  assert.equal(createView("e", info).selfEdit, false);

  assert.deepEqual(
    (({ voiceStt, voiceLocale, speakReplies, voiceAutoSend }) => ({ voiceStt, voiceLocale, speakReplies, voiceAutoSend }))(parsePrefs(null)),
    { voiceStt: "auto", voiceLocale: "", speakReplies: false, voiceAutoSend: false },
  );
  const p = parsePrefs(JSON.stringify({ voiceStt: "whisper", voiceLocale: "zh-CN", speakReplies: true, voiceAutoSend: true }));
  assert.equal(p.voiceStt, "whisper");
  assert.equal(p.voiceLocale, "zh-CN");
  assert.equal(p.speakReplies && p.voiceAutoSend, true);
  assert.equal(parsePrefs(JSON.stringify({ voiceStt: "cloud", voiceLocale: "zh'; rm -rf" })).voiceLocale, "");
  assert.equal(parsePrefs(JSON.stringify({ voiceStt: "cloud" })).voiceStt, "auto");
}

rmSync(tmp, { recursive: true, force: true });
console.log("test-desktop-p3: ALL PASS");

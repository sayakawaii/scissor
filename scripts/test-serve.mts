/**
 * Deterministic test: the `scissor serve --stdio` engine protocol.
 * Covers: the initialize handshake (required, version-checked); parameter
 * validation; a run that streams coalesced text, asks the host to approve a
 * write and applies it; fail-closed handling when the host rejects, answers
 * garbage, or errors; busy/cancel semantics (cancel withdraws the pending host
 * request); todo state events; trace recording through the shared
 * traceCallbacks; shutdown persisting + disposing the session; and the real
 * stdio process keeping stdout protocol-only. Scripted provider, no network.
 *
 * Run: node --import tsx scripts/test-serve.mts
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  Agent,
  CANCEL_REQUEST_METHOD,
  createLineSplitter,
  defaultTools,
  EngineMethod,
  HostMethod,
  JsonRpcError,
  JsonRpcPeer,
  PROTOCOL_VERSION,
  RpcErrorCode,
  type AgentEvent,
  type ChatParams,
  type ChatResult,
  type LLMProvider,
  type SessionInfo,
  type SessionRunResult,
  type SessionStateResult,
} from "@scissor/core";
import {
  createEngineServer,
  NO_ANSWER_TEXT,
  type ServeSession,
} from "../packages/cli/src/serve/server.js";
import { friendlyError } from "../packages/cli/src/session.js";
import { createTracer, type Tracer } from "../packages/cli/src/trace.js";

type Step = ChatResult & { stream?: string[]; wait?: boolean };

class ScriptProvider implements LLMProvider {
  id = "deepseek" as const;
  model = "script";
  constructor(private readonly queue: Step[]) {}
  async chat(p: ChatParams): Promise<ChatResult> {
    const step = this.queue.shift() ?? { text: "done", toolCalls: [] };
    for (const d of step.stream ?? []) p.callbacks?.onText?.(d);
    return { text: step.text, toolCalls: step.toolCalls };
  }
}

interface Harness {
  client: JsonRpcPeer;
  /** Every event and host request, in arrival order. */
  log: Array<{ kind: "event"; event: AgentEvent } | { kind: "host"; method: string; id?: number }>;
  rawFromServer: string[];
  server: ReturnType<typeof createEngineServer>;
  sendRaw(line: string): void;
  lifecycle: { persisted: number; disposed: number; shutdown: boolean };
  workspace: string;
}

function harness(steps: Step[], opts: { tracer?: Tracer; createDelayMs?: number } = {}): Harness {
  const workspace = mkdtempSync(path.join(tmpdir(), "scissor-serve-"));
  const lifecycle = { persisted: 0, disposed: 0, shutdown: false };
  const log: Harness["log"] = [];
  const rawFromServer: string[] = [];
  // Deliver asynchronously in both directions, like a real pipe.
  let client!: JsonRpcPeer;
  const server = createEngineServer({
    send: (line) => {
      rawFromServer.push(line);
      setImmediate(() => client.receive(line));
    },
    // Large window: only forced flushes (another event, a host request, run
    // end) may emit text, which makes coalescing deterministic.
    flushMs: 60_000,
    onShutdown: () => {
      lifecycle.shutdown = true;
    },
    sessionFactory: async (params): Promise<ServeSession> => {
      if (opts.createDelayMs) await new Promise((r) => setTimeout(r, opts.createDelayMs));
      const agent = new Agent({
        provider: new ScriptProvider(steps),
        tools: defaultTools({ selfEdit: params.selfEdit ?? false }),
        workspaceRoot: params.workspaceRoot,
        approvalPolicy: params.approvalPolicy ?? "confirm-each",
        systemPrompt: "s",
      });
      const info: SessionInfo = {
        sessionId: "test-session",
        provider: "deepseek",
        model: "script",
        workspaceRoot: params.workspaceRoot,
        approvalPolicy: params.approvalPolicy ?? "confirm-each",
        generation: 0,
        sandbox: "none",
        resumed: false,
      };
      return {
        agent,
        info,
        data: {},
        tracer: opts.tracer,
        persist: async () => {
          lifecycle.persisted++;
        },
        dispose: async () => {
          lifecycle.disposed++;
        },
      };
    },
  });
  client = new JsonRpcPeer((line) => setImmediate(() => server.receive(line)));
  client.onNotification("event", (e) => log.push({ kind: "event", event: e as AgentEvent }));
  return {
    client,
    log,
    rawFromServer,
    server,
    sendRaw: (line) => server.receive(line),
    lifecycle,
    workspace,
  };
}

async function rejects(p: Promise<unknown>, code: number, msg?: RegExp): Promise<void> {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof JsonRpcError, `expected JsonRpcError, got ${String(err)}`);
    assert.equal(err.code, code, `error code (${err.message})`);
    if (msg) assert.match(err.message, msg);
    return true;
  });
}

async function ready(h: Harness, extra: Record<string, unknown> = {}): Promise<void> {
  await h.client.request(EngineMethod.Initialize, { protocolVersion: PROTOCOL_VERSION });
  await h.client.request(EngineMethod.SessionCreate, { workspaceRoot: h.workspace, ...extra });
}

const writeCall = (id: string, file: string) => ({
  id,
  name: "write_file",
  arguments: { path: file, content: "hello\n" },
});

const cleanup: string[] = [];

// 1. Handshake: required before anything else, and version-checked.
{
  const h = harness([]);
  cleanup.push(h.workspace);
  await rejects(h.client.request(EngineMethod.SessionCreate, { workspaceRoot: h.workspace }), RpcErrorCode.InvalidRequest, /initialize/);
  await rejects(h.client.request(EngineMethod.Initialize, { protocolVersion: 999 }), RpcErrorCode.InvalidRequest, /version mismatch/);
  const init = await h.client.request<{ protocolVersion: number; pid: number }>(EngineMethod.Initialize, {
    protocolVersion: PROTOCOL_VERSION,
  });
  assert.equal(init.protocolVersion, PROTOCOL_VERSION);
  assert.equal(init.pid, process.pid);
  await rejects(h.client.request("no.such.method"), RpcErrorCode.MethodNotFound);
  await rejects(h.client.request(EngineMethod.SessionRun, { prompt: "x" }), RpcErrorCode.InvalidRequest, /session\.create/);

  // A garbage frame gets a parse error and does not kill the server.
  h.sendRaw("{not json");
  await new Promise((r) => setImmediate(r));
  const parseErr = JSON.parse(h.rawFromServer.at(-1)!);
  assert.equal(parseErr.error.code, RpcErrorCode.ParseError);
}

// 2. session.create validates its params and allows one session per process.
{
  const h = harness([]);
  cleanup.push(h.workspace);
  await h.client.request(EngineMethod.Initialize, { protocolVersion: PROTOCOL_VERSION });
  await rejects(h.client.request(EngineMethod.SessionCreate, { workspaceRoot: "relative/dir" }), RpcErrorCode.InvalidParams, /absolute/);
  await rejects(
    h.client.request(EngineMethod.SessionCreate, { workspaceRoot: path.join(h.workspace, "missing") }),
    RpcErrorCode.InvalidParams,
    /not a directory/,
  );
  await rejects(h.client.request(EngineMethod.SessionCreate, { workspaceRoot: h.workspace, provider: "nope" }), RpcErrorCode.InvalidParams, /provider/);
  await rejects(h.client.request(EngineMethod.SessionCreate, { workspaceRoot: h.workspace, tdd: "yes" }), RpcErrorCode.InvalidParams, /tdd/);
  const info = await h.client.request<SessionInfo>(EngineMethod.SessionCreate, { workspaceRoot: h.workspace });
  assert.equal(info.sessionId, "test-session");
  await rejects(h.client.request(EngineMethod.SessionCreate, { workspaceRoot: h.workspace }), RpcErrorCode.Busy);
}

// 3. Approved write: text streams (coalesced, flushed before the host prompt),
//    the host approves, the file is written, events arrive in order.
{
  const tracesDir = mkdtempSync(path.join(tmpdir(), "scissor-serve-trace-"));
  cleanup.push(tracesDir);
  const tracer = createTracer(path.join(tracesDir, "t.jsonl"));
  const h = harness(
    [
      { text: "Hello", toolCalls: [writeCall("w1", "a.txt")], stream: ["Hel", "lo"] },
      { text: "Wrote it.", toolCalls: [], stream: ["Wrote ", "it."] },
    ],
    { tracer },
  );
  cleanup.push(h.workspace);
  let approvalParams: { call?: { name: string }; preview?: { summary: string } } = {};
  h.client.onRequest(HostMethod.Approval, (params) => {
    h.log.push({ kind: "host", method: HostMethod.Approval });
    approvalParams = params as typeof approvalParams;
    return { decision: "approve" };
  });
  await ready(h);
  const res = await h.client.request<SessionRunResult>(EngineMethod.SessionRun, { prompt: "write a.txt" });
  await new Promise((r) => setImmediate(r));
  tracer.close();

  assert.equal(res.aborted, false);
  assert.equal(res.finalText, "Wrote it.");
  assert.equal(readFileSync(path.join(h.workspace, "a.txt"), "utf8"), "hello\n");
  assert.equal(approvalParams.call?.name, "write_file");
  assert.match(approvalParams.preview?.summary ?? "", /a\.txt/);

  const seq = h.log.map((x) => (x.kind === "host" ? `host:${x.method}` : x.event.type));
  const texts = h.log.flatMap((x) => (x.kind === "event" && x.event.type === "assistant_text" ? [x.event.delta] : []));
  assert.deepEqual(texts, ["Hello", "Wrote it."], "deltas coalesced per stretch of text");
  const iText = seq.indexOf("assistant_text");
  const iHost = seq.indexOf(`host:${HostMethod.Approval}`);
  const iStart = seq.indexOf("tool_start");
  const iEnd = seq.indexOf("tool_end");
  assert.ok(iText < iHost && iHost < iStart && iStart < iEnd, `order: ${seq.join(",")}`);
  assert.equal(h.lifecycle.persisted, 1, "persisted after the run");

  const trace = readFileSync(path.join(tracesDir, "t.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { type: string; name?: string; decision?: string; ok?: boolean });
  assert.ok(trace.some((e) => e.type === "approval" && e.decision === "approve"), "approval traced");
  assert.ok(trace.some((e) => e.type === "tool" && e.name === "write_file" && e.ok), "tool traced");
  assert.ok(trace.some((e) => e.type === "user"), "prompt traced");
}

// 4. Fail closed: a rejection, a malformed decision, and a host error all
//    leave the file unwritten; a failed ask_user yields the no-answer text.
for (const reply of [{ decision: "reject" }, { decision: "yes please" }, new Error("host crashed")]) {
  const h = harness([
    { text: "", toolCalls: [writeCall("w", "b.txt")] },
    { text: "ok", toolCalls: [] },
  ]);
  cleanup.push(h.workspace);
  h.client.onRequest(HostMethod.Approval, () => {
    if (reply instanceof Error) throw reply;
    return reply;
  });
  await ready(h);
  await h.client.request(EngineMethod.SessionRun, { prompt: "write b.txt" });
  assert.equal(existsSync(path.join(h.workspace, "b.txt")), false, `not written for ${JSON.stringify(reply)}`);
}
{
  const h = harness([
    { text: "", toolCalls: [{ id: "q", name: "ask_user", arguments: { question: "Which?", options: ["A", "B"] } }] },
    { text: "ok", toolCalls: [] },
  ]);
  cleanup.push(h.workspace);
  h.client.onRequest(HostMethod.AskUser, () => {
    throw new Error("window closed");
  });
  await ready(h);
  await h.client.request(EngineMethod.SessionRun, { prompt: "ask" });
  const transcript = await h.client.request<{ messages: Array<{ role: string; toolCallId?: string; content: string }> }>(
    EngineMethod.SessionTranscript,
  );
  const answer = transcript.messages.find((m) => m.role === "tool" && m.toolCallId === "q");
  assert.ok(answer?.content.includes(NO_ANSWER_TEXT), "no-answer text fed back");
}

// 5. Busy + cancel: a second run is refused while one waits on the host;
//    cancel withdraws the host request and the run ends aborted.
{
  const h = harness([
    { text: "", toolCalls: [writeCall("w", "c.txt")] },
    { text: "should not get here", toolCalls: [] },
  ]);
  cleanup.push(h.workspace);
  let approvalAsked!: () => void;
  const asked = new Promise<void>((r) => (approvalAsked = r));
  const withdrawn: unknown[] = [];
  h.client.onNotification(CANCEL_REQUEST_METHOD, (p) => withdrawn.push(p));
  h.client.onRequest(HostMethod.Approval, () => {
    approvalAsked();
    return new Promise(() => {}); // the user never answers
  });
  await ready(h);
  const run = h.client.request<SessionRunResult>(EngineMethod.SessionRun, { prompt: "write c.txt" });
  await asked;
  await rejects(h.client.request(EngineMethod.SessionRun, { prompt: "again" }), RpcErrorCode.Busy);
  await rejects(h.client.request(EngineMethod.SessionReset), RpcErrorCode.Busy);
  const st = await h.client.request<SessionStateResult>(EngineMethod.SessionState);
  assert.equal(st.running, true);
  const c = await h.client.request<{ cancelled: boolean }>(EngineMethod.SessionCancel);
  assert.equal(c.cancelled, true);
  const res = await run;
  assert.equal(res.aborted, true);
  assert.equal(withdrawn.length, 1, "pending approval withdrawn from the host");
  assert.equal(existsSync(path.join(h.workspace, "c.txt")), false);
  const idle = await h.client.request<SessionStateResult>(EngineMethod.SessionState);
  assert.equal(idle.running, false);
  const again = await h.client.request<{ cancelled: boolean }>(EngineMethod.SessionCancel);
  assert.equal(again.cancelled, false, "nothing left to cancel");
}

// 6. todo_write (a control tool without onToolEnd) still produces a state event.
{
  const h = harness([
    {
      text: "",
      toolCalls: [
        {
          id: "t",
          name: "todo_write",
          arguments: { todos: [{ id: "1", content: "do it", status: "in_progress" }] },
        },
      ],
    },
    { text: "done", toolCalls: [] },
  ]);
  cleanup.push(h.workspace);
  await ready(h);
  await h.client.request(EngineMethod.SessionRun, { prompt: "plan" });
  await new Promise((r) => setImmediate(r));
  const states = h.log.flatMap((x) => (x.kind === "event" && x.event.type === "state" ? [x.event] : []));
  assert.equal(states.length, 1, "exactly one state change");
  assert.deepEqual(states[0]!.todos, [{ id: "1", content: "do it", status: "in_progress" }]);
}

// 6b. selfEdit: restart_self exists only when asked for, and ends the run with
//     restartRequested so the host can verify and respawn.
{
  const restart = { id: "r", name: "restart_self", arguments: { reason: "reload my edit" } };
  const h = harness([{ text: "", toolCalls: [restart] }]);
  cleanup.push(h.workspace);
  await h.client.request(EngineMethod.Initialize, { protocolVersion: PROTOCOL_VERSION });
  await rejects(h.client.request(EngineMethod.SessionCreate, { workspaceRoot: h.workspace, selfEdit: 1 }), RpcErrorCode.InvalidParams, /selfEdit/);
  await h.client.request(EngineMethod.SessionCreate, { workspaceRoot: h.workspace, selfEdit: true });
  const r = await h.client.request<SessionRunResult>(EngineMethod.SessionRun, { prompt: "edit yourself" });
  assert.deepEqual(r.restartRequested, { reason: "reload my edit" });

  const plain = harness([{ text: "", toolCalls: [restart] }, { text: "done", toolCalls: [] }]);
  cleanup.push(plain.workspace);
  await ready(plain);
  const r2 = await plain.client.request<SessionRunResult>(EngineMethod.SessionRun, { prompt: "edit yourself" });
  assert.equal(r2.restartRequested, undefined, "no restart without selfEdit");
}

// 7. shutdown answers, then persists + disposes and signals the process to exit.
{
  const h = harness([]);
  cleanup.push(h.workspace);
  await ready(h);
  await h.client.request(EngineMethod.Shutdown);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.lifecycle.shutdown, true);
  assert.equal(h.lifecycle.disposed, 1);
  assert.ok(h.lifecycle.persisted >= 1);
  await h.server.close();
  assert.equal(h.lifecycle.disposed, 1, "close is idempotent");
}

// 7b. shutdown racing an in-flight session.create still disposes the late
//     session (it may own MCP server processes), and the create is refused.
{
  const h = harness([], { createDelayMs: 50 });
  cleanup.push(h.workspace);
  await h.client.request(EngineMethod.Initialize, { protocolVersion: PROTOCOL_VERSION });
  const create = h.client.request(EngineMethod.SessionCreate, { workspaceRoot: h.workspace });
  await h.client.request(EngineMethod.Shutdown);
  await rejects(create, RpcErrorCode.PeerClosed);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(h.lifecycle.disposed, 1, "late session disposed");
  assert.equal(h.lifecycle.shutdown, true);
}

// 8. The real stdio process: stdout carries only protocol frames, and the
//    process exits 0 after answering shutdown. Uses the built CLI.
{
  const cli = path.resolve("packages/cli/dist/index.js");
  const child = spawn(process.execPath, [cli, "serve", "--stdio"], { stdio: ["pipe", "pipe", "pipe"] });
  const lines: string[] = [];
  const feed = createLineSplitter((l) => lines.push(l));
  child.stdout.on("data", (c: Buffer) => feed(c));
  const send = (id: number, method: string, params?: unknown) =>
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  send(1, EngineMethod.Initialize, { protocolVersion: PROTOCOL_VERSION });
  send(2, EngineMethod.SessionCreate, { workspaceRoot: "not/absolute" });
  send(3, EngineMethod.Shutdown);
  const code = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("serve --stdio did not exit after shutdown"));
    }, 30_000);
    child.on("exit", (c) => {
      clearTimeout(timer);
      resolve(c);
    });
  });
  assert.equal(code, 0, "clean exit");
  const frames = lines.filter((l) => l.trim()).map((l) => JSON.parse(l) as { id?: number; result?: unknown; error?: { code: number } });
  // Requests are handled concurrently, so replies may arrive in any order.
  const byId = new Map(frames.map((f) => [f.id, f]));
  assert.equal(frames.length, 3, "one reply per request, nothing else on stdout");
  assert.deepEqual([...byId.keys()].sort(), [1, 2, 3]);
  assert.equal(byId.get(2)!.error?.code, RpcErrorCode.InvalidParams);
  assert.ok(byId.get(3)!.result !== undefined, "shutdown answered before exit");
}

// 9. Network errors name their cause instead of a bare "Connection error.".
{
  const err = Object.assign(new Error("Connection error."), {
    cause: Object.assign(new Error("unable to get local issuer certificate"), { code: "UNABLE_TO_GET_ISSUER_CERT_LOCALLY" }),
  });
  assert.equal(friendlyError(err), "Connection error. (UNABLE_TO_GET_ISSUER_CERT_LOCALLY)");
  assert.equal(friendlyError(Object.assign(new Error("boom"), { cause: { message: "socket hang up" } })), "boom (socket hang up)");
  assert.equal(friendlyError(new Error("plain")), "plain");
  const blockPage = Object.assign(
    new Error("403 <html><head><title>Internet Security by Zscaler</title></head><body>…huge page…</body></html>"),
    { status: 403 },
  );
  assert.equal(
    friendlyError(blockPage),
    'HTTP 403: the provider endpoint returned an HTML page instead of an API response — usually a proxy or firewall block page ("Internet Security by Zscaler").',
  );
}

for (const dir of cleanup) rmSync(dir, { recursive: true, force: true });
console.log("test-serve: all assertions passed");

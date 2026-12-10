/**
 * Renderer state: a pure reducer from engine updates to what the chat shows.
 * No React or Electron here, so it is unit-tested directly.
 */
import type {
  AgentEvent,
  Message,
  Scratchpad,
  SessionInfo,
  SessionRunResult,
  TodoItem,
  ToolCall,
  ToolPreview,
  ToolResult,
} from "@scissor/core";
import type { DistributiveOmit, EvalRecord, HostPrompt, SelfUpdate } from "../shared/bridge.js";

export type ChatItem =
  | { kind: "user"; id: string; text: string }
  | { kind: "assistant"; id: string; text: string }
  | { kind: "reasoning"; id: string; text: string }
  | {
      kind: "tool";
      id: string;
      call: ToolCall;
      preview?: ToolPreview;
      result?: ToolResult;
      status: "running" | "ok" | "error";
    }
  | { kind: "notice"; id: string; tone: "info" | "warn" | "error" | "ok"; text: string };

export interface PendingPrompt {
  promptId: string;
  prompt: HostPrompt;
}

export interface SessionView {
  engineId: string;
  info: SessionInfo;
  items: ChatItem[];
  running: boolean;
  /** The engine process is gone; the view is read-only history. */
  ended: boolean;
  todos: TodoItem[];
  scratchpad: Scratchpad;
  usage: { promptTokens: number; completionTokens: number };
  prompts: PendingPrompt[];
  logs: string[];
  /** A self-edit session: the agent may modify scissor and reload into it. */
  selfEdit: boolean;
  /** A self-update is being verified; the engine is down until it reloads. */
  selfUpdating: boolean;
  /** Id of the assistant/reasoning item still receiving deltas, if any. */
  openText: string | null;
  seq: number;
}

export type Action =
  | { type: "event"; event: AgentEvent }
  | { type: "user"; text: string }
  | { type: "run_end"; result: SessionRunResult }
  | { type: "run_error"; message: string }
  | { type: "prompt"; promptId: string; prompt: HostPrompt }
  | { type: "prompt_done"; promptId: string }
  | { type: "log"; level: "info" | "warn"; message: string }
  | { type: "exit"; code: number | null; reason?: string }
  | { type: "transcript"; messages: Message[] }
  | { type: "notice"; tone: "info" | "warn" | "error" | "ok"; text: string }
  | { type: "self_update"; update: SelfUpdate };

const MAX_LOGS = 200;
const MAX_NOTICE_CHARS = 1500;

function clip(text: string): string {
  return text.length > MAX_NOTICE_CHARS ? `${text.slice(0, MAX_NOTICE_CHARS)}… (${text.length - MAX_NOTICE_CHARS} more chars)` : text;
}

export function createView(engineId: string, info: SessionInfo, selfEdit = false): SessionView {
  return {
    engineId,
    info,
    selfEdit,
    selfUpdating: false,
    items: [],
    running: false,
    ended: false,
    todos: [],
    scratchpad: {},
    usage: { promptTokens: 0, completionTokens: 0 },
    prompts: [],
    logs: [],
    openText: null,
    seq: 0,
  };
}

function nextId(v: SessionView): [string, number] {
  return [`${v.engineId}:${v.seq}`, v.seq + 1];
}

function push(v: SessionView, item: DistributiveOmit<ChatItem, "id">, keepOpen = false): SessionView {
  const [id, seq] = nextId(v);
  return { ...v, seq, items: [...v.items, { ...item, id }], openText: keepOpen ? id : null };
}

function appendText(v: SessionView, kind: "assistant" | "reasoning", delta: string): SessionView {
  const last = v.items.at(-1);
  if (v.openText !== null && last && last.id === v.openText && last.kind === kind) {
    const items = v.items.slice(0, -1);
    items.push({ ...last, text: last.text + delta });
    return { ...v, items };
  }
  return push(v, { kind, text: delta }, true);
}

function updateTool(v: SessionView, callId: string, patch: (t: Extract<ChatItem, { kind: "tool" }>) => ChatItem): SessionView {
  // Search from the end: the same call id can only be running once.
  for (let i = v.items.length - 1; i >= 0; i--) {
    const it = v.items[i]!;
    if (it.kind === "tool" && it.call.id === callId) {
      const items = v.items.slice();
      items[i] = patch(it);
      return { ...v, items };
    }
  }
  return v;
}

function applyEvent(v: SessionView, e: AgentEvent): SessionView {
  switch (e.type) {
    case "assistant_text":
      return appendText(v, "assistant", e.delta);
    case "reasoning":
      return appendText(v, "reasoning", e.delta);
    case "turn_start":
      return { ...v, openText: null };
    case "tool_start": {
      const existing = v.items.some((it) => it.kind === "tool" && it.call.id === e.call.id && it.status === "running");
      if (existing) return v;
      return push(v, { kind: "tool", call: e.call, ...(e.preview ? { preview: e.preview } : {}), status: "running" });
    }
    case "tool_end":
      return {
        ...updateTool(v, e.call.id, (t) => ({ ...t, result: e.result, status: e.result.isError ? "error" : "ok" })),
        openText: null,
      };
    case "usage":
      return {
        ...v,
        usage: {
          promptTokens: v.usage.promptTokens + (e.usage.promptTokens ?? 0),
          completionTokens: v.usage.completionTokens + (e.usage.completionTokens ?? 0),
        },
      };
    case "verify_start":
      return push(v, { kind: "notice", tone: "info", text: "Verifying changes…" });
    case "verify_result":
      return push(v, {
        kind: "notice",
        tone: e.result.skipped ? "info" : e.result.ok ? "ok" : "error",
        text: e.result.summary,
      });
    case "compact": {
      const saved = Math.max(0, e.info.beforeChars - e.info.afterChars);
      return push(v, {
        kind: "notice",
        tone: "info",
        text: `Compacted ${e.info.summarizedMessages} messages into a summary (~${saved} chars saved)`,
      });
    }
    case "subagent_start":
      return push(v, { kind: "notice", tone: "info", text: `Sub-agent started: ${e.task.slice(0, 160)}` });
    case "subagent_end":
      return push(v, { kind: "notice", tone: "info", text: "Sub-agent finished" });
    case "state":
      return { ...v, todos: e.todos, scratchpad: e.scratchpad };
    case "estimate":
      return v;
  }
}

/** Rebuild chat items from a saved transcript (resuming a session). */
export function itemsFromTranscript(v: SessionView, messages: Message[]): SessionView {
  let view: SessionView = { ...v, items: [], openText: null };
  const results = new Map<string, Message>();
  for (const m of messages) if (m.role === "tool" && m.toolCallId) results.set(m.toolCallId, m);
  for (const m of messages) {
    if (m.role === "user") {
      view = push(view, { kind: "user", text: m.content });
    } else if (m.role === "assistant") {
      if (m.content.trim()) view = push(view, { kind: "assistant", text: m.content });
      for (const call of m.toolCalls ?? []) {
        const r = results.get(call.id);
        // The transcript stores only the text fed back to the model; whether it
        // was an error isn't recorded, so resumed tool results show neutral.
        view = push(view, {
          kind: "tool",
          call,
          ...(r ? { result: { content: r.content } } : {}),
          status: "ok",
        });
      }
    }
  }
  return view;
}

export function reduce(v: SessionView, a: Action): SessionView {
  switch (a.type) {
    case "event":
      return applyEvent(v, a.event);
    case "user":
      return { ...push(v, { kind: "user", text: a.text }), running: true };
    case "run_end": {
      const done = { ...v, running: false, openText: null, prompts: [] };
      if (a.result.aborted) return push(done, { kind: "notice", tone: "warn", text: "Stopped." });
      if (a.result.restartRequested) {
        return push(done, {
          kind: "notice",
          tone: "info",
          text: `Restart requested: ${a.result.restartRequested.reason}`,
        });
      }
      if (a.result.turnLimit) {
        return push(done, {
          kind: "notice",
          tone: "info",
          text: `Turn limit reached after ${a.result.turns} turns. Say "continue" to keep going.`,
        });
      }
      return done;
    }
    case "run_error":
      return push({ ...v, running: false, prompts: [] }, { kind: "notice", tone: "error", text: clip(a.message) });
    case "prompt":
      return { ...v, prompts: [...v.prompts, { promptId: a.promptId, prompt: a.prompt }], openText: null };
    case "prompt_done":
      return { ...v, prompts: v.prompts.filter((p) => p.promptId !== a.promptId) };
    case "log":
      return { ...v, logs: [...v.logs, `${a.level === "warn" ? "⚠ " : ""}${a.message}`].slice(-MAX_LOGS) };
    case "exit": {
      const ended = { ...v, running: false, ended: true, selfUpdating: false, prompts: [] };
      return a.code === 0 && !a.reason
        ? ended
        : push(ended, {
            kind: "notice",
            tone: "error",
            text: `Engine exited (code ${a.code ?? "?"})${a.reason ? `:\n${a.reason}` : ""}`,
          });
    }
    case "transcript":
      return itemsFromTranscript(v, a.messages);
    case "notice":
      return push(v, { kind: "notice", tone: a.tone, text: a.text });
    case "self_update":
      return applySelfUpdate(v, a.update);
  }
}

function applySelfUpdate(v: SessionView, u: SelfUpdate): SessionView {
  switch (u.phase) {
    case "restarting":
      // run_end already showed "Restart requested: <reason>".
      return { ...v, selfUpdating: true };
    case "verifying":
      return push({ ...v, selfUpdating: true }, { kind: "notice", tone: "info", text: `Verifying the new version (generation ${u.generation})…` });
    case "verified":
      return push(v, { kind: "notice", tone: "ok", text: `Verification passed: ${u.detail}` });
    case "rolledBack":
      return push(v, {
        kind: "notice",
        tone: "error",
        text: clip(`Self-update failed at "${u.step}" and was rolled back; the agent is told on its next turn.
${u.detail}`),
      });
    case "restarted":
      return push(
        { ...v, info: u.info, selfUpdating: false, ended: false },
        { kind: "notice", tone: "ok", text: `Reloaded scissor (generation ${u.generation}). Continue the conversation.` },
      );
    case "log":
      return u.message ? { ...v, logs: [...v.logs, u.message].slice(-MAX_LOGS) } : v;
    case "error":
      return push({ ...v, selfUpdating: false }, { kind: "notice", tone: "error", text: clip(`Self-update supervisor failed: ${u.message}`) });
  }
}

export type Page = "sessions" | "usage" | "evals" | "mcp";

export interface AppState {
  views: Record<string, SessionView>;
  /** Open sessions in tab order. */
  order: string[];
  active: string | null;
  page: Page;
  /** Sessions with something new the user hasn't looked at (finished, failed, waiting). */
  unread: string[];
}

export type AppAction =
  | { type: "open"; engineId: string; info: SessionInfo; selfEdit?: boolean }
  | { type: "close"; engineId: string }
  | { type: "activate"; engineId: string }
  | { type: "page"; page: Page }
  | { type: "session"; engineId: string; action: Action };

export const initialAppState: AppState = { views: {}, order: [], active: null, page: "sessions", unread: [] };

/** Actions that mean a background session wants the user's attention. */
function needsAttention(a: Action): boolean {
  if (a.type === "self_update") return a.update.phase === "restarted" || a.update.phase === "rolledBack" || a.update.phase === "error";
  return a.type === "run_end" || a.type === "run_error" || a.type === "prompt" || a.type === "exit";
}

function markRead(unread: string[], engineId: string | null): string[] {
  return engineId && unread.includes(engineId) ? unread.filter((id) => id !== engineId) : unread;
}

export function reduceApp(s: AppState, a: AppAction): AppState {
  switch (a.type) {
    case "open":
      return {
        ...s,
        views: { ...s.views, [a.engineId]: createView(a.engineId, a.info, a.selfEdit === true) },
        order: [...s.order, a.engineId],
        active: a.engineId,
        page: "sessions",
      };
    case "close": {
      const { [a.engineId]: _closed, ...views } = s.views;
      const idx = s.order.indexOf(a.engineId);
      const order = s.order.filter((id) => id !== a.engineId);
      const active = s.active === a.engineId ? (order[Math.min(idx, order.length - 1)] ?? null) : s.active;
      return { ...s, views, order, active, unread: markRead(markRead(s.unread, a.engineId), active) };
    }
    case "activate":
      return s.views[a.engineId]
        ? { ...s, active: a.engineId, page: "sessions", unread: markRead(s.unread, a.engineId) }
        : s;
    case "page":
      return {
        ...s,
        page: a.page,
        unread: a.page === "sessions" ? markRead(s.unread, s.active) : s.unread,
      };
    case "session": {
      const view = s.views[a.engineId];
      // Updates for a closed tab (e.g. its exit notice) are dropped.
      if (!view) return s;
      const visible = s.page === "sessions" && s.active === a.engineId;
      const unread =
        !visible && needsAttention(a.action) && !s.unread.includes(a.engineId) ? [...s.unread, a.engineId] : s.unread;
      return { ...s, views: { ...s.views, [a.engineId]: reduce(view, a.action) }, unread };
    }
  }
}

export interface EvalState {
  running: boolean;
  /** Live output of the current (or last) run, newest last, capped. */
  lines: string[];
  last?: EvalRecord;
}

export type EvalAction =
  | { type: "start" }
  /** The run never started (validation error, one already running). */
  | { type: "failed" }
  | { type: "line"; line: string }
  | { type: "done"; record: EvalRecord };

export const EVAL_LOG_LIMIT = 500;
export const initialEvalState: EvalState = { running: false, lines: [] };

export function reduceEval(s: EvalState, a: EvalAction): EvalState {
  switch (a.type) {
    case "start":
      return { running: true, lines: [], ...(s.last ? { last: s.last } : {}) };
    case "failed":
      return { ...s, running: false };
    case "line": {
      const lines = s.lines.length >= EVAL_LOG_LIMIT ? s.lines.slice(-(EVAL_LOG_LIMIT - 1)) : s.lines.slice();
      lines.push(a.line);
      return { ...s, lines };
    }
    case "done":
      return { ...s, running: false, last: a.record };
  }
}

/** Pass rate per run for a history chart, oldest first, runs without results skipped. */
export function passRateSeries(history: EvalRecord[], suite: EvalRecord["suite"], limit = 30): { id: string; rate: number; label: string }[] {
  return history
    .filter((r) => r.suite === suite && r.total > 0 && !r.error)
    .slice(0, limit)
    .reverse()
    .map((r) => ({
      id: r.id,
      rate: r.passed / r.total,
      label: `${new Date(r.startedAt).toLocaleString()} · ${r.provider}/${r.model} · ${r.passed}/${r.total}`,
    }));
}

/** Compare workspace paths the way the OS does (case-insensitive on Windows and macOS). */
export function sameWorkspace(a: string, b: string, platform: string): boolean {
  const norm = (p: string) => {
    let n = p.replace(/\\/g, "/").replace(/\/+$/, "");
    if (platform === "win32" || platform === "darwin") n = n.toLowerCase();
    return n;
  };
  return norm(a) === norm(b);
}

/** A live (not ended) open session already working in `workspaceRoot`, if any. */
export function liveSessionIn(app: AppState, workspaceRoot: string, platform: string): string | undefined {
  return app.order.find((id) => {
    const v = app.views[id];
    return v !== undefined && !v.ended && sameWorkspace(v.info.workspaceRoot, workspaceRoot, platform);
  });
}

export type Shortcut =
  | { type: "open" }
  | { type: "closeTab" }
  | { type: "tab"; index: number }
  | { type: "settings" }
  | { type: "page"; page: Page };

export interface KeyLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

/** Map a keydown to an app shortcut. The modifier is Cmd on macOS and Ctrl elsewhere. */
export function shortcutFor(e: KeyLike, platform: string): Shortcut | undefined {
  const mod = platform === "darwin" ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (!mod || e.altKey) return undefined;
  const key = e.key.toLowerCase();
  if (e.shiftKey) {
    const pages: Record<string, Page> = { s: "sessions", u: "usage", e: "evals", m: "mcp" };
    const page = pages[key];
    return page ? { type: "page", page } : undefined;
  }
  if (key === "o") return { type: "open" };
  if (key === "w") return { type: "closeTab" };
  if (key === ",") return { type: "settings" };
  if (/^[1-9]$/.test(key)) return { type: "tab", index: Number(key) - 1 };
  return undefined;
}

/** Electron prefixes errors thrown across IPC; show only the engine's message. */
export function cleanIpcError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, "");
}

/** A one-line description of a tool call for its card header. */
export function describeCall(call: ToolCall, preview?: ToolPreview): string {
  if (preview?.summary) return preview.summary;
  const args = call.arguments ?? {};
  for (const key of ["command", "path", "query", "pattern", "url", "fact", "task"]) {
    const v = args[key];
    if (typeof v === "string" && v.trim()) return v.length > 120 ? `${v.slice(0, 120)}…` : v;
  }
  return "";
}

/** Strip ANSI escape sequences from tool output for display. */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g, "");
}

/** Does a preview body look like a unified diff? */
export function isUnifiedDiff(text: string | undefined): boolean {
  if (!text) return false;
  return /^(---|\+\+\+|@@) /m.test(text) && /^@@ /m.test(text);
}

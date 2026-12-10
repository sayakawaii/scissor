import { promises as fs } from "node:fs";
import path from "node:path";
import {
  EngineMethod,
  EngineNotification,
  HostMethod,
  JsonRpcError,
  JsonRpcPeer,
  loadSession,
  MissingApiKeyError,
  PROTOCOL_VERSION,
  PROVIDER_IDS,
  RpcErrorCode,
  type Agent,
  type AgentCallbacks,
  type AgentEvent,
  type ApprovalDecision,
  type ApprovalResult,
  type AskUserResult,
  type InitializeResult,
  type PlanDecision,
  type PresentPlanResult,
  type SessionCreateParams,
  type SessionInfo,
  type SessionRunResult,
  type SessionStateResult,
} from "@scissor/core";
import {
  createSession,
  friendlyError,
  persistSession,
  traceCallbacks,
  type SessionLogger,
} from "../session.js";
import type { Tracer } from "../trace.js";
import { VERSION } from "../version.js";

/** What the server needs from a session; the seam tests use to inject a scripted agent. */
export interface ServeSession {
  agent: Agent;
  info: SessionInfo;
  /** Persisted session metadata; the first prompt becomes the goal. */
  data: { goal?: string };
  tracer?: Tracer;
  persist(): Promise<void>;
  dispose(): Promise<void>;
}

export type SessionFactory = (params: SessionCreateParams, log: SessionLogger) => Promise<ServeSession>;

export interface EngineServerOptions {
  /** Write one protocol frame (no trailing newline). */
  send(line: string): void;
  sessionFactory?: SessionFactory;
  /** Coalescing window for streamed text deltas, in ms. */
  flushMs?: number;
  /** Called after `shutdown` has been answered and cleanup finished. */
  onShutdown?(): void;
}

export interface EngineServer {
  receive(line: string): void;
  /** Cancel any run, persist, dispose the session, close the peer. Idempotent. */
  close(): Promise<void>;
}

/** Fed back to the agent when a question could not be put to the user. */
export const NO_ANSWER_TEXT =
  "The user did not answer (the question was withdrawn or the UI was unavailable). " +
  "Do not assume an answer: stop and summarize what you need from the user.";

const DEFAULT_FLUSH_MS = 30;
const APPROVAL_POLICIES = ["plan-gate", "confirm-each", "auto"] as const;
const APPROVAL_DECISIONS: readonly ApprovalDecision[] = ["approve", "reject", "always"];
const PLAN_ACTIONS: readonly PlanDecision["action"][] = ["approve", "revise", "reject"];

export const defaultSessionFactory: SessionFactory = async (params, log) => {
  const resume = params.resume ? await loadSession(params.resume) : undefined;
  const session = await createSession({
    workspaceRoot: params.workspaceRoot,
    provider: params.provider,
    model: params.model,
    approvalPolicy: params.approvalPolicy,
    chatOnly: params.chatOnly,
    resume,
    noVerify: params.noVerify,
    tdd: params.tdd,
    clarify: params.clarify,
    mcp: params.mcp !== false,
    router: params.router,
    trace: params.trace,
    selfEdit: params.selfEdit,
    log,
  });
  return {
    agent: session.agent,
    data: session.data,
    tracer: session.tracer,
    info: {
      sessionId: session.data.id,
      provider: session.providerId,
      model: session.model,
      workspaceRoot: session.workspaceRoot,
      approvalPolicy: session.data.approvalPolicy,
      generation: session.data.generation,
      sandbox: session.sandbox.backend,
      resumed: resume !== undefined,
      ...(session.tracer ? { tracePath: session.tracer.filePath } : {}),
    },
    persist: () => persistSession(session),
    dispose: async () => {
      await session.mcp?.dispose().catch(() => {});
      session.tracer?.close();
    },
  };
};

/**
 * Coalesces streamed text/reasoning deltas so a fast model doesn't flood the
 * host with one frame per token, while keeping every other event in order.
 */
class EventStream {
  private kind: "assistant_text" | "reasoning" | null = null;
  private buffer = "";
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly emit: (e: AgentEvent) => void,
    private readonly flushMs: number,
  ) {}

  delta(kind: "assistant_text" | "reasoning", text: string): void {
    if (this.kind !== null && this.kind !== kind) this.flush();
    this.kind = kind;
    this.buffer += text;
    this.timer ??= setTimeout(() => this.flush(), this.flushMs);
  }

  event(e: AgentEvent): void {
    this.flush();
    this.emit(e);
  }

  flush(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.kind !== null && this.buffer.length > 0) {
      this.emit({ type: this.kind, delta: this.buffer });
    }
    this.kind = null;
    this.buffer = "";
  }
}

function invalid(message: string): JsonRpcError {
  return new JsonRpcError(RpcErrorCode.InvalidParams, message);
}

function asObject(params: unknown): Record<string, unknown> {
  if (params === undefined || params === null) return {};
  if (typeof params !== "object" || Array.isArray(params)) throw invalid("params must be an object");
  return params as Record<string, unknown>;
}

function optBool(p: Record<string, unknown>, key: string): boolean | undefined {
  const v = p[key];
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") throw invalid(`${key} must be a boolean`);
  return v;
}

function optString(p: Record<string, unknown>, key: string): string | undefined {
  const v = p[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw invalid(`${key} must be a string`);
  return v;
}

async function parseCreateParams(params: unknown): Promise<SessionCreateParams> {
  const p = asObject(params);
  const workspaceRoot = optString(p, "workspaceRoot");
  if (!workspaceRoot || !path.isAbsolute(workspaceRoot)) {
    throw invalid("workspaceRoot must be an absolute path");
  }
  const stat = await fs.stat(workspaceRoot).catch(() => undefined);
  if (!stat?.isDirectory()) throw invalid(`workspaceRoot is not a directory: ${workspaceRoot}`);

  const provider = optString(p, "provider");
  if (provider !== undefined && !(PROVIDER_IDS as string[]).includes(provider)) {
    throw invalid(`unknown provider "${provider}" (valid: ${PROVIDER_IDS.join(", ")})`);
  }
  const approvalPolicy = optString(p, "approvalPolicy");
  if (approvalPolicy !== undefined && !(APPROVAL_POLICIES as readonly string[]).includes(approvalPolicy)) {
    throw invalid(`unknown approvalPolicy "${approvalPolicy}" (valid: ${APPROVAL_POLICIES.join(", ")})`);
  }
  return {
    workspaceRoot,
    provider: provider as SessionCreateParams["provider"],
    model: optString(p, "model"),
    approvalPolicy: approvalPolicy as SessionCreateParams["approvalPolicy"],
    chatOnly: optBool(p, "chatOnly"),
    resume: optString(p, "resume"),
    noVerify: optBool(p, "noVerify"),
    tdd: optBool(p, "tdd"),
    clarify: optBool(p, "clarify"),
    mcp: optBool(p, "mcp"),
    router: optBool(p, "router"),
    trace: optBool(p, "trace"),
    selfEdit: optBool(p, "selfEdit"),
  };
}

export function createEngineServer(opts: EngineServerOptions): EngineServer {
  const factory = opts.sessionFactory ?? defaultSessionFactory;
  const peer = new JsonRpcPeer(opts.send);
  const events = new EventStream(
    (e) => peer.notify(EngineNotification.Event, e),
    opts.flushMs ?? DEFAULT_FLUSH_MS,
  );
  const log: SessionLogger = (level, message) => peer.notify(EngineNotification.Log, { level, message });

  let initialized = false;
  /** In flight while session.create runs; close() waits on it so a late session is still disposed. */
  let creating: Promise<ServeSession> | undefined;
  let session: ServeSession | undefined;
  /** Set while a run or compaction holds the agent. */
  let active: { controller: AbortController; done: Promise<unknown> } | undefined;
  let lastState = "";
  let closing: Promise<void> | undefined;

  const requireInit = () => {
    if (!initialized) throw new JsonRpcError(RpcErrorCode.InvalidRequest, "call initialize first");
  };
  const requireSession = (): ServeSession => {
    requireInit();
    if (!session) throw new JsonRpcError(RpcErrorCode.InvalidRequest, "no session: call session.create first");
    return session;
  };
  const requireIdle = (): ServeSession => {
    const s = requireSession();
    if (active) throw new JsonRpcError(RpcErrorCode.Busy, "the agent is busy; cancel or wait for the current run");
    return s;
  };

  const snapshot = (s: ServeSession) => ({ todos: s.agent.getTodos(), scratchpad: s.agent.getScratchpad() });
  const emitStateIfChanged = () => {
    if (!session) return;
    const state = snapshot(session);
    const key = JSON.stringify(state);
    if (key === lastState) return;
    lastState = key;
    events.event({ type: "state", ...state });
  };

  /** Hold the agent exclusively for `work`, cancellable via session.cancel. */
  const hold = async <T>(work: (signal: AbortSignal) => Promise<T>, external?: AbortSignal): Promise<T> => {
    const controller = new AbortController();
    const onExternal = () => controller.abort();
    external?.addEventListener("abort", onExternal, { once: true });
    const done = work(controller.signal);
    active = { controller, done: done.catch(() => {}) };
    try {
      return await done;
    } finally {
      external?.removeEventListener("abort", onExternal);
      active = undefined;
    }
  };

  const protocolCallbacks = (signal: AbortSignal): AgentCallbacks => ({
    onAssistantText: (delta) => events.delta("assistant_text", delta),
    onReasoning: (delta) => events.delta("reasoning", delta),
    // Control tools (todo_write, update_scratchpad) don't fire onToolEnd, so
    // their state changes surface at the next turn boundary.
    onTurnStart: (turn) => {
      emitStateIfChanged();
      events.event({ type: "turn_start", turn });
    },
    onToolStart: (call, preview) => events.event({ type: "tool_start", call, ...(preview ? { preview } : {}) }),
    onToolEnd: (call, result) => {
      events.event({ type: "tool_end", call, result });
      emitStateIfChanged();
    },
    // Every host answer is validated and any failure (host gone, request
    // withdrawn, malformed reply) resolves to the safe outcome.
    onRequestApproval: async (call, preview) => {
      events.flush();
      try {
        const r = await peer.request<ApprovalResult>(HostMethod.Approval, { call, preview }, { signal });
        return APPROVAL_DECISIONS.includes(r?.decision) ? r.decision : "reject";
      } catch {
        return "reject";
      }
    },
    onAskUser: async (question, options, allowMultiple) => {
      events.flush();
      try {
        const r = await peer.request<AskUserResult>(
          HostMethod.AskUser,
          { question, ...(options ? { options } : {}), ...(allowMultiple ? { allowMultiple } : {}) },
          { signal },
        );
        return typeof r?.answer === "string" && r.answer.trim().length > 0 ? r.answer : NO_ANSWER_TEXT;
      } catch {
        return NO_ANSWER_TEXT;
      }
    },
    onPresentPlan: async (summary, steps) => {
      events.flush();
      try {
        const r = await peer.request<PresentPlanResult>(HostMethod.PresentPlan, { summary, steps }, { signal });
        if (!PLAN_ACTIONS.includes(r?.action)) return { action: "reject", feedback: "Invalid plan decision from UI." };
        return typeof r.feedback === "string" ? { action: r.action, feedback: r.feedback } : { action: r.action };
      } catch {
        return { action: "reject", feedback: "The plan could not be reviewed (UI unavailable)." };
      }
    },
    onUsage: (usage) => events.event({ type: "usage", usage }),
    onVerifyStart: () => events.event({ type: "verify_start" }),
    onVerifyResult: (result) => events.event({ type: "verify_result", result }),
    onCompact: (info) => events.event({ type: "compact", info }),
    onSubagentStart: (task, depth) => events.event({ type: "subagent_start", task, depth }),
    onSubagentEnd: (summary, depth) => events.event({ type: "subagent_end", summary, depth }),
    onEstimate: (estimate) => events.event({ type: "estimate", estimate }),
  });

  peer.onRequest(EngineMethod.Initialize, (params): InitializeResult => {
    const v = asObject(params).protocolVersion;
    if (v !== PROTOCOL_VERSION) {
      throw new JsonRpcError(
        RpcErrorCode.InvalidRequest,
        `protocol version mismatch: engine speaks ${PROTOCOL_VERSION}, host sent ${String(v)}`,
      );
    }
    initialized = true;
    return { protocolVersion: PROTOCOL_VERSION, engineVersion: VERSION, platform: process.platform, pid: process.pid };
  });

  peer.onRequest(EngineMethod.SessionCreate, async (params): Promise<SessionInfo> => {
    requireInit();
    if (closing) throw new JsonRpcError(RpcErrorCode.PeerClosed, "engine is shutting down");
    if (session || creating) {
      throw new JsonRpcError(RpcErrorCode.Busy, "this engine process already hosts a session");
    }
    const pending = (async () => {
      const parsed = await parseCreateParams(params);
      const created = await factory(parsed, log);
      session = created;
      lastState = JSON.stringify(snapshot(created));
      return created;
    })();
    creating = pending;
    try {
      const created = await pending;
      if (closing) throw new JsonRpcError(RpcErrorCode.PeerClosed, "engine is shutting down");
      return created.info;
    } catch (err) {
      if (err instanceof JsonRpcError) throw err;
      throw new JsonRpcError(
        RpcErrorCode.InternalError,
        friendlyError(err),
        err instanceof MissingApiKeyError ? { kind: "missing_api_key" } : undefined,
      );
    } finally {
      if (creating === pending) creating = undefined;
    }
  });

  peer.onRequest(EngineMethod.SessionRun, async (params, ctx): Promise<SessionRunResult> => {
    const s = requireIdle();
    const prompt = optString(asObject(params), "prompt")?.trim();
    if (!prompt) throw invalid("prompt must be a non-empty string");
    s.tracer?.record("user", { prompt });
    if (!s.data.goal) s.data.goal = prompt;
    try {
      const result = await hold(
        (signal) => s.agent.run(prompt, traceCallbacks(protocolCallbacks(signal), s.tracer), signal),
        ctx.signal,
      );
      return {
        finalText: result.finalText,
        turns: result.turns,
        aborted: result.aborted,
        ...(result.restartRequested ? { restartRequested: result.restartRequested } : {}),
        ...(result.turnLimit ? { turnLimit: true } : {}),
      };
    } catch (err) {
      throw new JsonRpcError(RpcErrorCode.InternalError, friendlyError(err));
    } finally {
      events.flush();
      emitStateIfChanged();
      await s.persist().catch(() => {});
    }
  });

  peer.onRequest(EngineMethod.SessionCancel, () => {
    requireSession();
    const cancelled = active !== undefined && !active.controller.signal.aborted;
    active?.controller.abort();
    return { cancelled };
  });

  peer.onRequest(EngineMethod.SessionState, (): SessionStateResult => {
    const s = requireSession();
    return { running: active !== undefined, messageCount: s.agent.getMessages().length, ...snapshot(s) };
  });

  peer.onRequest(EngineMethod.SessionTranscript, () => ({ messages: requireSession().agent.getTranscript() }));

  peer.onRequest(EngineMethod.SessionReset, async () => {
    const s = requireIdle();
    s.agent.reset();
    emitStateIfChanged();
    await s.persist().catch(() => {});
    return {};
  });

  peer.onRequest(EngineMethod.SessionCompact, async (_params, ctx) => {
    const s = requireIdle();
    const compacted = await hold(
      (signal) => s.agent.compact({ onCompact: (info) => events.event({ type: "compact", info }) }, signal),
      ctx.signal,
    );
    await s.persist().catch(() => {});
    return { compacted };
  });

  const close = (): Promise<void> => {
    closing ??= (async () => {
      await creating?.catch(() => {});
      if (active) {
        active.controller.abort();
        await active.done;
      }
      events.flush();
      if (session) {
        await session.persist().catch(() => {});
        await session.dispose().catch(() => {});
      }
      peer.close("engine shut down");
    })();
    return closing;
  };

  peer.onRequest(EngineMethod.Shutdown, async () => {
    // Answer first, then tear down: closing the peer would swallow the reply.
    setTimeout(() => {
      void close().then(() => opts.onShutdown?.());
    }, 0);
    return {};
  });

  return { receive: (line) => peer.receive(line), close };
}

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  createLineSplitter,
  EngineMethod,
  EngineNotification,
  HostMethod,
  JsonRpcError,
  JsonRpcPeer,
  PROTOCOL_VERSION,
  RpcErrorCode,
  type AgentEvent,
  type InitializeResult,
  type LogParams,
  type SessionCreateParams,
  type SessionInfo,
} from "@scissor/core/protocol";
import type { HostPrompt, HostPromptReply } from "../shared/bridge.js";

export interface EngineSpawnSpec {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd?: string;
}

export interface EngineHostCallbacks {
  onEvent(event: AgentEvent): void;
  onLog(level: LogParams["level"], message: string): void;
  /**
   * Put a decision to the user. `signal` fires if the engine withdraws the
   * request (the run was cancelled). Rejecting makes the engine fail closed.
   */
  onPrompt(prompt: HostPrompt, signal: AbortSignal): Promise<HostPromptReply>;
  /** The process ended, whether asked to or not. */
  onExit(code: number | null, reason?: string): void;
}

const STDERR_TAIL_LINES = 40;

/**
 * Kill a process and everything it spawned (shell commands, MCP servers).
 * Windows has no process groups to signal, so taskkill walks the tree; on
 * POSIX the engine is its own group leader (spawned detached).
 */
export function killTree(pid: number, platform: NodeJS.Platform = process.platform): void {
  if (platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

/** One engine process (`scissor serve --stdio`) hosting one session. */
export class EngineHost {
  private readonly peer: JsonRpcPeer;
  private readonly stderrTail: string[] = [];
  private exited = false;
  private stopping = false;
  private readonly exitPromise: Promise<void>;

  private constructor(
    private readonly child: ChildProcess,
    private readonly callbacks: EngineHostCallbacks,
  ) {
    this.peer = new JsonRpcPeer((line) => {
      if (!this.exited) child.stdin?.write(line + "\n");
    });

    const feedOut = createLineSplitter((line) => this.peer.receive(line));
    child.stdout?.on("data", (c: Buffer) => feedOut(c));
    const feedErr = createLineSplitter((line) => {
      this.stderrTail.push(line);
      if (this.stderrTail.length > STDERR_TAIL_LINES) this.stderrTail.shift();
    });
    child.stderr?.on("data", (c: Buffer) => feedErr(c));
    // A write to a dead pipe surfaces here; the exit handler reports it.
    child.stdin?.on("error", () => {});

    this.peer.onNotification(EngineNotification.Event, (e) => callbacks.onEvent(e as AgentEvent));
    this.peer.onNotification(EngineNotification.Log, (p) => {
      const { level, message } = p as LogParams;
      callbacks.onLog(level === "warn" ? "warn" : "info", String(message));
    });
    const prompt = (kind: HostPrompt["kind"]) => (params: unknown, ctx: { signal: AbortSignal }) =>
      callbacks.onPrompt({ kind, params } as HostPrompt, ctx.signal);
    this.peer.onRequest(HostMethod.Approval, prompt("approval"));
    this.peer.onRequest(HostMethod.AskUser, prompt("askUser"));
    this.peer.onRequest(HostMethod.PresentPlan, prompt("plan"));

    this.exitPromise = new Promise((resolve) => {
      const done = (code: number | null, error?: Error) => {
        if (this.exited) return;
        this.exited = true;
        feedErr();
        this.peer.close("engine exited");
        const crashed = !this.stopping && code !== 0;
        const reason = error
          ? error.message
          : crashed && this.stderrTail.length > 0
            ? this.stderrTail.join("\n")
            : undefined;
        callbacks.onExit(code, reason);
        resolve();
      };
      child.on("exit", (code) => done(code));
      child.on("error", (err) => done(null, err));
    });
  }

  /** Spawn the engine and complete the protocol handshake. */
  static async start(spec: EngineSpawnSpec, callbacks: EngineHostCallbacks): Promise<EngineHost> {
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    const host = new EngineHost(child, callbacks);
    try {
      const init = await host.request<InitializeResult>(EngineMethod.Initialize, {
        protocolVersion: PROTOCOL_VERSION,
      });
      if (init.protocolVersion !== PROTOCOL_VERSION) {
        throw new Error(`engine speaks protocol ${init.protocolVersion}, expected ${PROTOCOL_VERSION}`);
      }
    } catch (err) {
      await host.stop(0);
      throw err;
    }
    return host;
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get alive(): boolean {
    return !this.exited;
  }

  createSession(params: SessionCreateParams): Promise<SessionInfo> {
    return this.request<SessionInfo>(EngineMethod.SessionCreate, params);
  }

  request<R>(method: string, params?: unknown): Promise<R> {
    if (this.exited) {
      return Promise.reject(new JsonRpcError(RpcErrorCode.PeerClosed, this.exitMessage()));
    }
    return this.peer.request<R>(method, params).catch((err: unknown) => {
      if (err instanceof JsonRpcError && err.code === RpcErrorCode.PeerClosed) {
        throw new JsonRpcError(RpcErrorCode.PeerClosed, this.exitMessage());
      }
      throw err;
    });
  }

  /**
   * Ask the engine to shut down (it persists the session), then kill the whole
   * process tree if it hasn't exited within `graceMs`.
   */
  async stop(graceMs = 3000): Promise<void> {
    if (this.exited) return;
    this.stopping = true;
    if (graceMs > 0) {
      this.peer.request(EngineMethod.Shutdown).catch(() => {});
      const timedOut = await Promise.race([
        this.exitPromise.then(() => false),
        new Promise<boolean>((r) => setTimeout(() => r(true), graceMs)),
      ]);
      if (!timedOut) return;
    }
    if (this.child.pid !== undefined) killTree(this.child.pid);
    await this.exitPromise;
  }

  private exitMessage(): string {
    const tail = this.stderrTail.slice(-5).join("\n");
    return tail ? `engine exited:\n${tail}` : "engine exited";
  }
}

import { randomUUID } from "node:crypto";
import {
  EngineMethod,
  type Message,
  type SessionRunResult,
  type SessionStateResult,
} from "@scissor/core";
import type {
  DistributiveOmit,
  EngineHandle,
  EngineUpdate,
  HostPromptReply,
  StartSessionOptions,
} from "../shared/bridge.js";
import { EngineHost, type EngineSpawnSpec } from "./engine-host.js";

export interface SessionManagerOptions {
  /** Build the command that launches one engine process. */
  spawnSpec(): Promise<EngineSpawnSpec>;
  /** Push an update to the renderer. */
  send(update: EngineUpdate): void;
}

interface PendingPrompt {
  engineId: string;
  resolve(reply: HostPromptReply): void;
  reject(err: Error): void;
}

/**
 * Owns every engine process and every decision the agents are waiting on.
 * Electron-free: main.ts binds it to IPC, tests drive it directly.
 */
export class SessionManager {
  private readonly engines = new Map<string, EngineHost>();
  private readonly prompts = new Map<string, PendingPrompt>();
  /** Hosts stopped on purpose whose exit must not reach the renderer. */
  private readonly detached = new Set<EngineHost>();

  constructor(private readonly opts: SessionManagerOptions) {}

  async start(options: StartSessionOptions): Promise<EngineHandle> {
    return this.launch(randomUUID(), options);
  }

  /**
   * Stop a session's engine without telling the renderer it ended: the tab
   * stays open for `relaunch` (a self-update swaps the process underneath it).
   * The engine persists the session on the way down, as with `stop`.
   */
  async detach(engineId: string): Promise<void> {
    const host = this.engines.get(engineId);
    if (!host) return;
    this.detached.add(host);
    this.engines.delete(engineId);
    await host.stop();
  }

  /** Start a new engine under an existing tab's id (after `detach`). */
  async relaunch(engineId: string, options: StartSessionOptions): Promise<EngineHandle> {
    if (this.engines.has(engineId)) throw new Error("session is still running");
    try {
      return await this.launch(engineId, options);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.opts.send({ engineId, kind: "exit", code: null, reason: `restart failed: ${reason}` });
      throw err;
    }
  }

  private async launch(engineId: string, options: StartSessionOptions): Promise<EngineHandle> {
    const send = (u: DistributiveOmit<EngineUpdate, "engineId">) => this.opts.send({ engineId, ...u });
    const host: EngineHost = await EngineHost.start(await this.opts.spawnSpec(), {
      onEvent: (event) => send({ kind: "event", event }),
      onLog: (level, message) => send({ kind: "log", level, message }),
      onPrompt: (prompt, signal) =>
        new Promise<HostPromptReply>((resolve, reject) => {
          const promptId = randomUUID();
          this.prompts.set(promptId, { engineId, resolve, reject });
          signal.addEventListener(
            "abort",
            () => {
              if (!this.prompts.delete(promptId)) return;
              send({ kind: "promptWithdrawn", promptId });
              reject(new Error("withdrawn"));
            },
            { once: true },
          );
          send({ kind: "prompt", promptId, prompt });
        }),
      onExit: (code, reason) => {
        if (this.detached.delete(host)) return;
        if (this.engines.get(engineId) === host) this.engines.delete(engineId);
        this.rejectPrompts((p) => p.engineId === engineId, "engine exited");
        send({ kind: "exit", code, ...(reason ? { reason } : {}) });
      },
    });
    this.engines.set(engineId, host);
    try {
      const info = await host.createSession({
        workspaceRoot: options.workspaceRoot,
        ...(options.resume ? { resume: options.resume } : {}),
        ...(options.approvalPolicy ? { approvalPolicy: options.approvalPolicy } : {}),
        ...(options.provider ? { provider: options.provider } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.trace !== undefined ? { trace: options.trace } : {}),
        ...(options.selfEdit ? { selfEdit: true } : {}),
      });
      return { engineId, info };
    } catch (err) {
      this.detached.add(host);
      this.engines.delete(engineId);
      await host.stop();
      throw err;
    }
  }

  /** Answer a prompt. Unknown ids (already withdrawn or answered) are ignored. */
  reply(promptId: string, reply: HostPromptReply): void {
    const p = this.prompts.get(promptId);
    if (!p) return;
    this.prompts.delete(promptId);
    p.resolve(reply);
  }

  /**
   * Fail every pending prompt (e.g. the window closed): the engine treats a
   * failed prompt as a rejection, so nothing proceeds without the user.
   */
  abandonPrompts(): void {
    this.rejectPrompts(() => true, "UI closed");
  }

  async run(engineId: string, prompt: string): Promise<SessionRunResult> {
    return this.engine(engineId).request(EngineMethod.SessionRun, { prompt });
  }

  async cancel(engineId: string): Promise<void> {
    await this.engine(engineId).request(EngineMethod.SessionCancel);
  }

  async state(engineId: string): Promise<SessionStateResult> {
    return this.engine(engineId).request(EngineMethod.SessionState);
  }

  async transcript(engineId: string): Promise<Message[]> {
    const r = await this.engine(engineId).request<{ messages: Message[] }>(EngineMethod.SessionTranscript);
    return r.messages;
  }

  async reset(engineId: string): Promise<void> {
    await this.engine(engineId).request(EngineMethod.SessionReset);
  }

  async compact(engineId: string): Promise<boolean> {
    const r = await this.engine(engineId).request<{ compacted: boolean }>(EngineMethod.SessionCompact);
    return r.compacted;
  }

  async stop(engineId: string): Promise<void> {
    await this.engines.get(engineId)?.stop();
  }

  async stopAll(): Promise<void> {
    this.abandonPrompts();
    await Promise.all([...this.engines.values()].map((e) => e.stop()));
  }

  get size(): number {
    return this.engines.size;
  }

  private engine(engineId: string): EngineHost {
    const e = this.engines.get(engineId);
    if (!e) throw new Error("session is not running");
    return e;
  }

  private rejectPrompts(match: (p: PendingPrompt) => boolean, reason: string): void {
    for (const [id, p] of this.prompts) {
      if (!match(p)) continue;
      this.prompts.delete(id);
      p.reject(new Error(reason));
    }
  }
}

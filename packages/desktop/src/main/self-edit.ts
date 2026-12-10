import { existsSync } from "node:fs";
import path from "node:path";
import type { SessionRunResult } from "@scissor/core";
import type { ChildRunInfo, SupervisorOptions, VerifyResult } from "@scissor/cli/host";
import type { EngineHandle, EngineUpdate, SelfUpdate, StartSessionOptions } from "../shared/bridge.js";
import type { SessionManager } from "./session-manager.js";

/** Exit code the supervisor loop reads as "verify and reload" (cli's RESTART_EXIT_CODE). */
const RESTART = 75;

/**
 * The scissor checkout the engine runs from, when it is one: the entry must be
 * `<repo>/packages/cli/dist/index.js` in a git work tree with sources. A
 * packaged app (or an engine override pointing elsewhere) can't edit itself.
 */
export function selfEditRepo(entry: string, exists: (p: string) => boolean = existsSync): string | undefined {
  const root = path.resolve(entry, "..", "..", "..", "..");
  const expected = path.join(root, "packages", "cli", "dist", "index.js");
  if (path.resolve(entry) !== expected) return undefined;
  if (!exists(path.join(root, ".git")) || !exists(path.join(root, "packages", "cli", "src", "index.ts"))) return undefined;
  return root;
}

function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

export interface SelfEditDeps {
  sessions: Pick<SessionManager, "start" | "detach" | "relaunch">;
  repo: string;
  /** Saved-session file for an id (the supervisor patches it between generations). */
  sessionPath(sessionId: string): string;
  /** The cli supervisor loop (`runSupervisor`), injectable for tests. */
  supervise(opts: SupervisorOptions): Promise<number>;
  /** The self-update gate, read on every restart so a settings change applies. */
  verify(repo: string): Promise<VerifyResult>;
  /** What `verify` currently checks, for the progress log. */
  describeVerify?(): string;
  send(update: EngineUpdate): void;
  maxRestarts?: number;
}

interface Run {
  sessionId: string;
  options: StartSessionOptions;
  /** Resolves the supervisor's current "child" (one engine lifetime) with an exit code. */
  settle?: (code: number) => void;
  closed: boolean;
  generation: number;
  /** A reload asked for before the supervisor was waiting on this engine. */
  pendingRestart?: string;
}

/**
 * Runs self-edit sessions under cli's supervisor loop. To the supervisor, one
 * engine lifetime is a "child": it ends with 75 when a run comes back with
 * `restartRequested` (the engine is detached so the tab stays open), or with 0
 * when the tab closes or the engine dies. The supervisor then checkpoints,
 * verifies, rolls back on failure, and asks for the next child, which
 * relaunches the engine resuming the same session in the same tab.
 */
export class SelfEditController {
  private readonly runs = new Map<string, Run>();

  constructor(private readonly deps: SelfEditDeps) {}

  has(engineId: string): boolean {
    return this.runs.has(engineId);
  }

  async start(options: Omit<StartSessionOptions, "workspaceRoot" | "selfEdit">): Promise<EngineHandle> {
    const base: StartSessionOptions = { ...options, workspaceRoot: this.deps.repo, selfEdit: true };
    const handle = await this.deps.sessions.start(base);
    const { engineId } = handle;
    const run: Run = { sessionId: handle.info.sessionId, options: base, closed: false, generation: handle.info.generation };
    this.runs.set(engineId, run);
    const emit = (update: SelfUpdate) => this.deps.send({ engineId, kind: "selfUpdate", update });

    const runChild = async (info: ChildRunInfo): Promise<number> => {
      if (run.closed) return 0;
      if (info.generation > 0) {
        try {
          const next = await this.deps.sessions.relaunch(engineId, { ...base, resume: run.sessionId });
          run.generation = next.info.generation;
          emit({ phase: "restarted", generation: next.info.generation, info: next.info });
        } catch {
          return 0;
        }
      }
      if (run.closed) return 0;
      if (run.pendingRestart !== undefined) {
        const reason = run.pendingRestart;
        run.pendingRestart = undefined;
        await this.detachForRestart(engineId, run, reason);
        return RESTART;
      }
      return new Promise<number>((resolve) => (run.settle = resolve));
    };

    const verify = async (repo: string): Promise<VerifyResult> => {
      const generation = run.generation + 1;
      emit({ phase: "verifying", generation });
      const v = await this.deps.verify(repo);
      emit(v.ok ? { phase: "verified", generation, detail: v.detail } : { phase: "rolledBack", generation, step: v.step, detail: v.detail });
      return v;
    };

    void this.deps
      .supervise({
        repo: this.deps.repo,
        sessionPath: this.deps.sessionPath(run.sessionId),
        runChild,
        verify,
        ...(this.deps.describeVerify ? { describeVerify: this.deps.describeVerify } : {}),
        log: (m) => emit({ phase: "log", message: stripAnsi(m).trim() }),
        ...(this.deps.maxRestarts !== undefined ? { maxRestarts: this.deps.maxRestarts } : {}),
      })
      .catch((err: unknown) => emit({ phase: "error", message: err instanceof Error ? err.message : String(err) }))
      .finally(() => this.runs.delete(engineId));
    return handle;
  }

  /** Called with every run result; a restart request hands control to the supervisor. */
  async onRunResult(engineId: string, result: SessionRunResult): Promise<void> {
    const run = this.runs.get(engineId);
    if (!run || run.closed || !result.restartRequested) return;
    const settle = run.settle;
    if (!settle) {
      run.pendingRestart = result.restartRequested.reason;
      return;
    }
    run.settle = undefined;
    await this.detachForRestart(engineId, run, result.restartRequested.reason);
    settle(RESTART);
  }

  private async detachForRestart(engineId: string, run: Run, reason: string): Promise<void> {
    this.deps.send({ engineId, kind: "selfUpdate", update: { phase: "restarting", generation: run.generation + 1, reason } });
    await this.deps.sessions.detach(engineId);
  }

  /** The tab closed or its engine died: end the supervisor loop for it. */
  onClosed(engineId: string): void {
    const run = this.runs.get(engineId);
    if (!run) return;
    run.closed = true;
    const settle = run.settle;
    run.settle = undefined;
    settle?.(0);
  }
}

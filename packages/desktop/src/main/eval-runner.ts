import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLineSplitter } from "@scissor/core/protocol";
import type { EvalRecord, EvalRunOptions, EvalTaskResult } from "../shared/bridge.js";
import { killTree } from "./engine-host.js";

export interface EvalRunnerDeps {
  /** Command + leading args that run the scissor CLI (args are appended). */
  cli(): Promise<{ command: string; args: string[]; env: NodeJS.ProcessEnv }>;
  /** Where finished runs are kept. */
  historyDir: string;
}

export interface EvalRunCallbacks {
  onLine(line: string): void;
  onDone(record: EvalRecord): void;
}

interface ResultFile {
  generatedAt?: string;
  runs?: Array<{
    provider?: string;
    model?: string;
    passed?: number;
    total?: number;
    results?: Array<Partial<EvalTaskResult>>;
  }>;
}

const MAX_LOG_LINES = 2000;
const TASK_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

/** Turn the CLI's `--json` output into history records (one per provider). */
export function recordsFromResult(
  file: ResultFile,
  base: Pick<EvalRecord, "suite" | "startedAt" | "durationMs" | "exitCode">,
): EvalRecord[] {
  return (file.runs ?? []).map((r) => {
    const results = (r.results ?? []).map((t) => ({
      taskId: String(t.taskId ?? "?"),
      title: String(t.title ?? ""),
      pass: t.pass === true,
      detail: String(t.detail ?? ""),
      turns: typeof t.turns === "number" ? t.turns : 0,
      elapsedMs: typeof t.elapsedMs === "number" ? t.elapsedMs : 0,
      timedOut: t.timedOut === true,
    }));
    return {
      id: randomUUID(),
      ...base,
      provider: r.provider ?? "?",
      model: r.model ?? "?",
      passed: typeof r.passed === "number" ? r.passed : results.filter((t) => t.pass).length,
      total: typeof r.total === "number" ? r.total : results.length,
      results,
    };
  });
}

/** Runs one eval/bench at a time as a CLI subprocess and keeps a history of results. */
export class EvalRunner {
  private child: ChildProcess | undefined;
  /** Set synchronously on start so overlapping calls are refused before any await. */
  private busy = false;
  private cancelled = false;

  constructor(private readonly deps: EvalRunnerDeps) {}

  get running(): boolean {
    return this.busy;
  }

  async start(opts: EvalRunOptions, cb: EvalRunCallbacks): Promise<void> {
    if (this.busy) throw new Error("An eval is already running.");
    const tasks = (opts.tasks ?? []).map((t) => t.trim()).filter(Boolean);
    for (const t of tasks) if (!TASK_RE.test(t)) throw new Error(`Invalid task id: ${t}`);
    if (opts.provider !== undefined && !/^[a-z,]+$/.test(opts.provider)) throw new Error("Invalid provider.");

    this.busy = true;
    const out = path.join(os.tmpdir(), `scissor-eval-${randomUUID()}.json`);
    let spec: Awaited<ReturnType<EvalRunnerDeps["cli"]>>;
    try {
      spec = await this.deps.cli();
    } catch (err) {
      this.busy = false;
      throw err;
    }
    const { command, args, env } = spec;
    const fullArgs = [
      ...args,
      opts.suite,
      "--json",
      out,
      ...(opts.provider ? ["-p", opts.provider] : []),
      ...(tasks.length > 0 ? ["-t", tasks.join(",")] : []),
    ];
    const startedAt = new Date().toISOString();
    const t0 = Date.now();
    this.cancelled = false;
    const child = spawn(command, fullArgs, {
      env: { ...env, NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    this.child = child;

    let lines = 0;
    // Progress lines end in "\r" (overwritten in a terminal); treat them as lines.
    const feed = createLineSplitter((raw) => {
      for (const part of stripAnsi(raw).split("\r")) {
        const line = part.trimEnd();
        if (line && lines++ < MAX_LOG_LINES) cb.onLine(line);
      }
    });
    child.stdout?.on("data", (c: Buffer) => feed(c));
    child.stderr?.on("data", (c: Buffer) => feed(c));

    let finished = false;
    const finish = async (exitCode: number | null, spawnError?: string) => {
      if (finished) return;
      finished = true;
      feed();
      this.child = undefined;
      const base = { suite: opts.suite, startedAt, durationMs: Date.now() - t0, exitCode };
      let records: EvalRecord[] = [];
      try {
        records = recordsFromResult(JSON.parse(await fs.readFile(out, "utf8")) as ResultFile, base);
      } catch {
        /* no results file: cancelled, crashed, or bad arguments */
      }
      await fs.rm(out, { force: true }).catch(() => {});
      if (records.length > 0) {
        await fs.mkdir(this.deps.historyDir, { recursive: true });
        for (const r of records) {
          await fs.writeFile(path.join(this.deps.historyDir, `${r.startedAt.replace(/[:.]/g, "-")}-${r.id}.json`), JSON.stringify(r, null, 2));
        }
      }
      const summary: EvalRecord = records[0] ?? {
        id: randomUUID(),
        ...base,
        provider: opts.provider ?? "default",
        model: "?",
        passed: 0,
        total: 0,
        results: [],
        error: this.cancelled ? "Cancelled." : (spawnError ?? `The eval exited with code ${exitCode} before writing results.`),
      };
      this.busy = false;
      cb.onDone(summary);
    };
    child.on("exit", (code) => void finish(code));
    child.on("error", (err) => void finish(null, err.message));
  }

  cancel(): boolean {
    if (!this.child?.pid) return false;
    this.cancelled = true;
    killTree(this.child.pid);
    return true;
  }

  /** Saved runs, newest first. */
  async history(limit = 100): Promise<EvalRecord[]> {
    const files = (await fs.readdir(this.deps.historyDir).catch(() => [] as string[]))
      .filter((f) => f.endsWith(".json"))
      .sort()
      .reverse()
      .slice(0, limit);
    const out: EvalRecord[] = [];
    for (const f of files) {
      try {
        out.push(JSON.parse(await fs.readFile(path.join(this.deps.historyDir, f), "utf8")) as EvalRecord);
      } catch {
        /* skip corrupt record */
      }
    }
    return out;
  }
}

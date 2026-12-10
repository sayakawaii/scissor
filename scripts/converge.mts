/**
 * Convergence study: run hard tasks N times per arm and report how runs
 * converge, not just whether they pass — first-solved turn, turns wasted after
 * solving, solved→broken regressions, cap hits, redundant/failed calls. The
 * workspace is snapshotted after every successful mutation and the hidden
 * probe is run on each snapshot afterwards. Uses the real configured provider.
 *
 *   node --import tsx scripts/converge.mts --task semver-range,lru-ttl-cache \
 *     --runs 3 --arms baseline,chat --out evals/converge
 *
 * Arms: baseline (default config), chat (router off), reasoner (pinned), or
 * custom `name:ENV=1;ENV2=x`.
 */
import { promises as fs, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createSession } from "../packages/cli/src/session.js";
import { resolveTasks } from "../packages/cli/src/eval/bench-tasks.js";
import type { EvalTask } from "../packages/cli/src/eval/tasks.js";
import {
  aggregateConvergence,
  computeConvergence,
  formatConvergence,
  type CallRecord,
  type ConvergenceMetrics,
  type ProbeRecord,
} from "../packages/cli/src/eval/convergence.js";

function arg(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i === -1 ? undefined : process.argv[i + 1];
}

interface Arm {
  name: string;
  env: Record<string, string>;
  model?: string;
}

function parseArm(spec: string): Arm {
  if (spec === "baseline") return { name: spec, env: {} };
  if (spec === "chat") return { name: spec, env: { SCISSOR_NO_ROUTER: "1" } };
  if (spec === "reasoner") return { name: spec, env: { SCISSOR_NO_ROUTER: "1" }, model: "deepseek-reasoner" };
  const [name, rest = ""] = spec.split(":");
  const env: Record<string, string> = {};
  for (const kv of rest.split(";").filter(Boolean)) {
    const [k, v = "1"] = kv.split("=");
    env[k!] = v;
  }
  return { name: name!, env };
}

const taskIds = (arg("--task") ?? "semver-range,lru-ttl-cache,sync-to-async-migration,async-pool").split(",");
const runs = Number(arg("--runs") ?? 2);
const arms = (arg("--arms") ?? "baseline").split(",").map(parseArm);
const outDir = path.resolve(arg("--out") ?? "evals/converge");
const parallel = Number(arg("--parallel") ?? 3);
const noProbe = process.argv.includes("--no-probe");
const tasks = resolveTasks(taskIds);
if (tasks.length !== taskIds.length) {
  console.error(`unknown task in ${taskIds.join(",")}`);
  process.exit(2);
}

const SKIP_DIRS = new Set(["node_modules", ".git"]);

function snapshot(dir: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const walk = (rel: string) => {
    for (const name of readdirSync(path.join(dir, rel))) {
      if (SKIP_DIRS.has(name)) continue;
      const r = rel ? `${rel}/${name}` : name;
      const st = statSync(path.join(dir, r));
      if (st.isDirectory()) walk(r);
      else if (st.size < 2_000_000) files.set(r, readFileSync(path.join(dir, r)));
    }
  };
  walk("");
  return files;
}

function digest(files: Map<string, Buffer>): string {
  const h = createHash("sha1");
  for (const [k, v] of [...files].sort(([a], [b]) => a.localeCompare(b))) h.update(k).update(v);
  return h.digest("hex");
}

async function probe(task: EvalTask, files: Map<string, Buffer>): Promise<boolean> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "scissor-probe-"));
  try {
    for (const [rel, buf] of files) {
      await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await fs.writeFile(path.join(dir, rel), buf);
    }
    const timeout = new Promise<boolean>((r) => setTimeout(() => r(false), 120_000));
    return await Promise.race([task.check(dir, "").then((c) => c.pass), timeout]);
  } catch {
    return false;
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

type RunResult = ConvergenceMetrics & { elapsedMs: number; task: string; arm: string; i: number; model: string };

async function runOne(arm: Arm, task: EvalTask, i: number): Promise<RunResult> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "scissor-conv-"));
  const started = Date.now();
  try {
    if (task.setup) await task.setup(dir);
    const session = await createSession({
      workspaceRoot: dir,
      approvalPolicy: "auto",
      ...(arm.model ? { model: arm.model } : {}),
    });
    const maxTurns = (session.agent as unknown as { maxTurns: number }).maxTurns;
    const calls: CallRecord[] = [];
    const snaps = new Map<number, Map<string, Buffer>>();
    let turn = 0;
    let lastDigest = digest(snapshot(dir));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), task.timeoutMs ?? 900_000);
    let res: { turns: number; aborted: boolean; finalText: string; turnLimit?: boolean };
    try {
      res = await session.agent.run(
        task.prompt,
        {
          onRequestApproval: async () => "approve" as const,
          onPresentPlan: async () => ({ action: "approve" as const }),
          onAskUser: async () => "proceed",
          onTurnStart: (t: number) => {
            turn = t;
            session.tracer?.record("turn", { turn: t });
          },
          onToolEnd: (call, result) => {
            calls.push({ turn, name: call.name, args: call.arguments ?? {}, isError: result.isError === true });
            if (result.isError || noProbe) return;
            if (!["write_file", "edit_file", "run_shell"].includes(call.name)) return;
            const files = snapshot(dir);
            const d = digest(files);
            if (d !== lastDigest) {
              lastDigest = d;
              snaps.set(turn, files);
            }
          },
        },
        controller.signal,
      );
    } finally {
      clearTimeout(timer);
      session.tracer?.close();
    }
    const messages = session.agent.getMessages();
    const last = [...messages].reverse().find((m) => m.role === "assistant");
    const finished = !res.aborted && !res.turnLimit && !!last && !last.toolCalls?.length;
    const finalPass = (await task.check(dir, res.finalText).catch(() => ({ pass: false }))).pass;
    const probes: ProbeRecord[] = [];
    for (const [t, files] of [...snaps].sort(([a], [b]) => a - b)) {
      probes.push({ turn: t, pass: await probe(task, files) });
    }
    const metrics = computeConvergence({ calls, probes, turns: res.turns, maxTurns, finished, finalPass });
    const out: RunResult = { ...metrics, elapsedMs: Date.now() - started, task: task.id, arm: arm.name, i, model: session.model };
    await fs.mkdir(path.join(outDir, arm.name), { recursive: true });
    await fs.writeFile(
      path.join(outDir, arm.name, `${task.id}-${i}.json`),
      JSON.stringify({ ...out, probes, calls, messages }, null, 1),
    );
    return out;
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function pool<T>(jobs: (() => Promise<T>)[], n: number): Promise<T[]> {
  const out: T[] = new Array(jobs.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, jobs.length) }, async () => {
      while (next < jobs.length) {
        const k = next++;
        out[k] = await jobs[k]!();
      }
    }),
  );
  return out;
}

const all: RunResult[] = [];
for (const arm of arms) {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(arm.env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  const jobs = tasks.flatMap((t) =>
    Array.from({ length: runs }, (_, i) => async () => {
      const r = await runOne(arm, t, i);
      console.log(
        `[${arm.name}] ${t.id}#${i} ${r.pass ? "PASS" : "FAIL"} turns=${r.turns} ${r.finished ? "finished" : r.capped ? "CAPPED" : "aborted"} solved@${r.firstSolvedTurn ?? "-"} regress=${r.regressions} redund=${r.redundantCalls} rewrite=${r.rewrites} ${Math.round(r.elapsedMs / 1000)}s`,
      );
      return r;
    }),
  );
  all.push(...(await pool(jobs, parallel)));
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

console.log("");
console.log(formatConvergence(arms.map((a) => aggregateConvergence(a.name, all.filter((r) => r.arm === a.name)))));
for (const t of tasks) {
  console.log(`\n${t.id}`);
  console.log(
    formatConvergence(
      arms.map((a) => aggregateConvergence(a.name, all.filter((r) => r.arm === a.name && r.task === t.id))),
    ),
  );
}
await fs.mkdir(outDir, { recursive: true });
await fs.writeFile(path.join(outDir, `summary-${Date.now()}.json`), JSON.stringify(all, null, 1));

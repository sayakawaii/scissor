/**
 * Convergence metrics for long agent runs. Pass/fail alone hides how a run got
 * there: a task can "pass" because the turn cap stopped the agent while the
 * files happened to be right, or after the solution was reached, broken, and
 * reached again. These metrics come from a per-call log plus hidden-probe
 * results on workspace snapshots taken during the run. Pure/deterministic.
 */

/** One tool call as observed by the harness. */
export interface CallRecord {
  turn: number;
  name: string;
  args: Record<string, unknown>;
  isError: boolean;
}

/** Hidden-probe verdict for the workspace state at the end of a turn. */
export interface ProbeRecord {
  turn: number;
  pass: boolean;
}

export interface ConvergenceInput {
  calls: CallRecord[];
  /** Probes in turn order (only turns where the workspace changed). */
  probes: ProbeRecord[];
  turns: number;
  maxTurns: number;
  /** The model ended with a tool-free reply (vs. hitting the cap / aborting). */
  finished: boolean;
  finalPass: boolean;
}

export interface ConvergenceMetrics {
  pass: boolean;
  finished: boolean;
  /** Stopped by the turn cap rather than by the model. */
  capped: boolean;
  turns: number;
  /** First turn whose end state passes the hidden probe (stays undefined if never). */
  firstSolvedTurn?: number;
  /** Turns spent after the first solved state. */
  turnsAfterSolved?: number;
  /** Solved → unsolved transitions (the agent broke a working solution). */
  regressions: number;
  toolCalls: number;
  failedCalls: number;
  /** Calls identical (name + args) to an earlier one with no successful mutation between. */
  redundantCalls: number;
  /** `write_file` to a path the run had already read or written (whole-file rewrite). */
  rewrites: number;
  edits: number;
}

const FILE_TOOLS = new Set(["read_file", "write_file", "edit_file"]);

function stableKey(name: string, args: Record<string, unknown>): string {
  const sorted = Object.keys(args)
    .sort()
    .map((k) => [k, args[k]]);
  return `${name}:${JSON.stringify(sorted)}`;
}

function normPath(p: unknown): string | undefined {
  return typeof p === "string" ? p.replace(/\\/g, "/").replace(/^\.\//, "") : undefined;
}

export function computeConvergence(input: ConvergenceInput): ConvergenceMetrics {
  let failedCalls = 0;
  let redundantCalls = 0;
  let rewrites = 0;
  let edits = 0;
  const seen = new Set<string>();
  const touched = new Set<string>();
  for (const c of input.calls) {
    if (c.isError) failedCalls++;
    const key = stableKey(c.name, c.args);
    if (seen.has(key)) redundantCalls++;
    seen.add(key);
    const p = FILE_TOOLS.has(c.name) ? normPath(c.args.path) : undefined;
    if (!c.isError && c.name === "write_file" && p && touched.has(p)) rewrites++;
    if (p) touched.add(p);
    if (!c.isError && (c.name === "write_file" || c.name === "edit_file")) {
      edits++;
      // A successful edit makes re-running the same check meaningful again.
      seen.clear();
    }
  }

  let firstSolvedTurn: number | undefined;
  let regressions = 0;
  let prev: boolean | undefined;
  for (const p of input.probes) {
    if (p.pass && firstSolvedTurn === undefined) firstSolvedTurn = p.turn;
    if (prev === true && !p.pass) regressions++;
    prev = p.pass;
  }

  const capped = !input.finished && input.turns >= input.maxTurns;
  return {
    pass: input.finalPass,
    finished: input.finished,
    capped,
    turns: input.turns,
    ...(firstSolvedTurn !== undefined
      ? { firstSolvedTurn, turnsAfterSolved: input.turns - firstSolvedTurn }
      : {}),
    regressions,
    toolCalls: input.calls.length,
    failedCalls,
    redundantCalls,
    rewrites,
    edits,
  };
}

export interface ConvergenceAggregate {
  label: string;
  runs: number;
  passRate: number;
  finishRate: number;
  cappedRate: number;
  meanTurns: number;
  /** Mean first-solved turn over runs that ever solved. */
  meanFirstSolved?: number;
  meanTurnsAfterSolved?: number;
  regressionRuns: number;
  meanFailed: number;
  meanRedundant: number;
  meanRewrites: number;
  meanElapsedS?: number;
}

function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}

export function aggregateConvergence(
  label: string,
  runs: (ConvergenceMetrics & { elapsedMs?: number })[],
): ConvergenceAggregate {
  const solved = runs.filter((r) => r.firstSolvedTurn !== undefined);
  const timed = runs.filter((r) => r.elapsedMs !== undefined);
  return {
    label,
    runs: runs.length,
    passRate: mean(runs.map((r) => (r.pass ? 1 : 0))),
    finishRate: mean(runs.map((r) => (r.finished ? 1 : 0))),
    cappedRate: mean(runs.map((r) => (r.capped ? 1 : 0))),
    meanTurns: mean(runs.map((r) => r.turns)),
    ...(solved.length
      ? {
          meanFirstSolved: mean(solved.map((r) => r.firstSolvedTurn!)),
          meanTurnsAfterSolved: mean(solved.map((r) => r.turnsAfterSolved!)),
        }
      : {}),
    regressionRuns: runs.filter((r) => r.regressions > 0).length,
    meanFailed: mean(runs.map((r) => r.failedCalls)),
    meanRedundant: mean(runs.map((r) => r.redundantCalls)),
    meanRewrites: mean(runs.map((r) => r.rewrites)),
    ...(timed.length ? { meanElapsedS: mean(timed.map((r) => r.elapsedMs! / 1000)) } : {}),
  };
}

export function formatConvergence(aggs: ConvergenceAggregate[]): string {
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  const f1 = (x?: number) => (x === undefined ? "-" : x.toFixed(1));
  const header = [
    "arm".padEnd(18),
    "runs",
    "pass",
    "finish",
    "capped",
    "turns",
    "solved@",
    "after",
    "regress",
    "failed",
    "redund",
    "rewrite",
    "secs",
  ].join("  ");
  const rows = aggs.map((a) =>
    [
      a.label.padEnd(18),
      String(a.runs).padStart(4),
      pct(a.passRate).padStart(4),
      pct(a.finishRate).padStart(6),
      pct(a.cappedRate).padStart(6),
      f1(a.meanTurns).padStart(5),
      f1(a.meanFirstSolved).padStart(7),
      f1(a.meanTurnsAfterSolved).padStart(5),
      `${a.regressionRuns}/${a.runs}`.padStart(7),
      f1(a.meanFailed).padStart(6),
      f1(a.meanRedundant).padStart(6),
      f1(a.meanRewrites).padStart(7),
      f1(a.meanElapsedS).padStart(4),
    ].join("  "),
  );
  return [header, ...rows].join("\n");
}

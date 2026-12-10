/**
 * Deterministic test: convergence metrics (packages/cli/src/eval/convergence.ts)
 * computed from a synthetic call log + probe series.
 *
 * Run: node --import tsx scripts/test-convergence.mts
 */
import assert from "node:assert/strict";
import {
  aggregateConvergence,
  computeConvergence,
  formatConvergence,
  type CallRecord,
} from "../packages/cli/src/eval/convergence.js";

const call = (turn: number, name: string, args: Record<string, unknown>, isError = false): CallRecord => ({
  turn,
  name,
  args,
  isError,
});

// Solved at turn 3, broken at 5, re-solved at 6, then capped at 8.
const capped = computeConvergence({
  calls: [
    call(1, "read_file", { path: "src/a.js" }),
    call(2, "write_file", { path: "src/a.js", content: "v1" }),
    call(2, "run_shell", { command: "node test.js" }, true),
    call(3, "edit_file", { path: "./src/a.js", old_string: "x", new_string: "y" }),
    call(3, "run_shell", { command: "node test.js" }),
    call(4, "run_shell", { command: "node test.js" }),
    call(5, "write_file", { path: "src\\a.js", content: "v2" }),
    call(6, "edit_file", { path: "src/a.js", old_string: "a", new_string: "b" }),
    call(7, "run_shell", { command: "node test.js" }),
    call(8, "run_shell", { command: "node test.js" }),
  ],
  probes: [
    { turn: 2, pass: false },
    { turn: 3, pass: true },
    { turn: 5, pass: false },
    { turn: 6, pass: true },
  ],
  turns: 8,
  maxTurns: 8,
  finished: false,
  finalPass: true,
});
assert.equal(capped.capped, true);
assert.equal(capped.finished, false);
assert.equal(capped.firstSolvedTurn, 3);
assert.equal(capped.turnsAfterSolved, 5);
assert.equal(capped.regressions, 1);
assert.equal(capped.failedCalls, 1);
// Re-running the test at turn 4 (no edit since turn 3) and turn 8 (none since 7) is redundant.
assert.equal(capped.redundantCalls, 2);
// Both write_file calls hit a path already read; path spellings are normalized.
assert.equal(capped.rewrites, 2);
assert.equal(capped.edits, 4);

const clean = computeConvergence({
  calls: [call(1, "write_file", { path: "new.js", content: "x" })],
  probes: [{ turn: 1, pass: true }],
  turns: 2,
  maxTurns: 25,
  finished: true,
  finalPass: true,
});
assert.equal(clean.capped, false);
assert.equal(clean.rewrites, 0, "creating a new file is not a rewrite");
assert.equal(clean.turnsAfterSolved, 1);

const never = computeConvergence({ calls: [], probes: [{ turn: 1, pass: false }], turns: 3, maxTurns: 25, finished: true, finalPass: false });
assert.equal(never.firstSolvedTurn, undefined);
assert.equal(never.turnsAfterSolved, undefined);

const agg = aggregateConvergence("arm", [
  { ...capped, elapsedMs: 10_000 },
  { ...clean, elapsedMs: 2_000 },
  never,
]);
assert.equal(agg.runs, 3);
assert.equal(agg.cappedRate, 1 / 3);
assert.equal(agg.meanFirstSolved, 2, "mean over runs that solved");
assert.equal(agg.regressionRuns, 1);
assert.equal(agg.meanElapsedS, 6);
assert.match(formatConvergence([agg]), /arm\s+3\s+67%/);

console.log("convergence metrics: ok");

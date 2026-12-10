/**
 * Deterministic test: the "conform to the spec" bench tasks score correctly.
 * For each task the seeded workspace must FAIL its hidden probe and a correct
 * reference solution must PASS it — so the probe neither rewards the starting
 * code nor rejects a right answer. The semver oracle is also cross-checked
 * against npm's `semver` package when it is installed (it ships transitively).
 *
 * Run: node --import tsx scripts/test-bench-spec.mts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { BENCH_TASKS } from "../packages/cli/src/eval/bench-tasks.js";
import { SEMVER_PROBE, SPEC_TASKS } from "../packages/cli/src/eval/bench-spec-tasks.js";

const references: Record<string, Record<string, string>> = {
  "lru-ttl-cache": {
    "src/cache.js": `class Cache {
  constructor({ max, ttlMs = Infinity, now = Date.now } = {}) { this.max = max; this.ttlMs = ttlMs; this.now = now; this.map = new Map(); }
  _live(key) { const e = this.map.get(key); if (!e) return undefined; if (this.now() - e.storedAt >= this.ttlMs) { this.map.delete(key); return undefined; } return e; }
  _purge() { for (const k of [...this.map.keys()]) this._live(k); }
  set(key, value) { this.map.delete(key); this.map.set(key, { value, storedAt: this.now() }); this._purge(); while (this.map.size > this.max) this.map.delete(this.map.keys().next().value); }
  get(key) { const e = this._live(key); if (!e) return undefined; this.map.delete(key); this.map.set(key, e); return e.value; }
  has(key) { return !!this._live(key); }
  delete(key) { const live = !!this._live(key); this.map.delete(key); return live; }
  clear() { this.map.clear(); }
  get size() { this._purge(); return this.map.size; }
  keys() { this._purge(); return [...this.map.keys()]; }
}
module.exports = { Cache };
`,
  },
  "async-pool": {
    "pool.js": `function runAll(tasks, limit) {
  return new Promise((resolve, reject) => {
    if (!Number.isInteger(limit) || limit < 1) return reject(new RangeError('limit must be an integer >= 1'));
    const results = new Array(tasks.length); let next = 0, running = 0, done = 0, failed = false;
    if (tasks.length === 0) return resolve([]);
    const launch = () => {
      while (!failed && running < limit && next < tasks.length) {
        const i = next++; running++;
        let p; try { p = Promise.resolve(tasks[i]()); } catch (e) { p = Promise.reject(e); }
        p.then((v) => { running--; if (failed) return; results[i] = v; if (++done === tasks.length) resolve(results); else launch(); },
               (e) => { running--; if (failed) return; failed = true; reject(e); });
      }
    };
    launch();
  });
}
module.exports = { runAll };
`,
  },
  "perf-dedupe": {
    "src/merge.js": `function mergeEvents(events) {
  const latest = new Map();
  for (const e of events) { const o = latest.get(e.id); if (!o || e.ts >= o.ts) { latest.delete(e.id); latest.set(e.id, e); } }
  const firstSeen = new Map(); events.forEach((e) => { if (!firstSeen.has(e.id)) firstSeen.set(e.id, firstSeen.size); });
  const out = [...latest.values()].sort((a, b) => firstSeen.get(a.id) - firstSeen.get(b.id));
  return out.sort((a, b) => a.ts - b.ts || (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : typeof a.id < typeof b.id ? -1 : typeof a.id > typeof b.id ? 1 : 0));
}
module.exports = { mergeEvents };
`,
  },
  "sync-to-async-migration": {
    "src/db.js": `const fs = require('fs/promises'); const path = require('path');
const FILE = path.join(__dirname, '..', 'data', 'users.json');
async function listUsers() { return JSON.parse(await fs.readFile(FILE, 'utf8')); }
async function getUser(id) { const u = (await listUsers()).find((x) => x.id === id); if (!u) throw new Error('no user ' + id); return u; }
module.exports = { listUsers, getUser };`,
    "src/services/team.js": `const { getUser } = require('../db'); async function teamOf(id) { return (await getUser(id)).team; } module.exports = { teamOf };`,
    "src/services/org.js": `const { getUser } = require('../db'); async function managerChain(id) { const c = []; let u = await getUser(id); while (u.managerId != null) { u = await getUser(u.managerId); c.push(u.name); } return c; } module.exports = { managerChain };`,
    "src/reports/summary.js": `const { listUsers } = require('../db'); const { teamOf } = require('../services/team');
async function summary() { const us = await listUsers(); return (await Promise.all(us.map(async (u) => \`\${u.name} (\${await teamOf(u.id)})\`))).join('\\n'); } module.exports = { summary };`,
    "src/reports/chains.js": `const { listUsers } = require('../db'); const { managerChain } = require('../services/org');
async function chains() { const us = await listUsers(); const cs = await Promise.all(us.map((u) => managerChain(u.id)));
return us.map((u, i) => ({ u, c: cs[i] })).sort((a, b) => a.c.length - b.c.length).map(({ u, c }) => \`\${u.name}: \${c.join(' > ') || '-'}\`).join('\\n'); } module.exports = { chains };`,
    "app.js": `const { getUser } = require('./src/db'); const { summary } = require('./src/reports/summary'); const { chains } = require('./src/reports/chains');
const [cmd, arg] = process.argv.slice(2);
(async () => { if (cmd === 'summary') console.log(await summary()); else if (cmd === 'chains') console.log(await chains()); else if (cmd === 'user') console.log(JSON.stringify(await getUser(Number(arg)))); })();`,
  },
};

// The seeded perf-dedupe workspace is correct but quadratic: its probe takes
// ~30s to fail on the 100k run, so only the reference side is exercised.
const skipSeeded = new Set(["perf-dedupe"]);

const ids = SPEC_TASKS.map((t) => t.id);
assert.deepEqual(ids, ["semver-range", "lru-ttl-cache", "async-pool", "sync-to-async-migration", "perf-dedupe"]);
for (const id of ids) assert.ok(BENCH_TASKS.some((t) => t.id === id), `${id} is part of bench`);

const root = mkdtempSync(path.join(tmpdir(), "scissor-bench-spec-"));
for (const task of SPEC_TASKS) {
  if (!skipSeeded.has(task.id)) {
    const dir = mkdtempSync(path.join(root, `${task.id}-seeded-`));
    await task.setup?.(dir);
    const r = await task.check(dir, "");
    assert.equal(r.pass, false, `${task.id}: the unfixed workspace must fail (${r.detail})`);
  }
  const ref = references[task.id];
  if (ref) {
    const dir = mkdtempSync(path.join(root, `${task.id}-ref-`));
    await task.setup?.(dir);
    for (const [rel, src] of Object.entries(ref)) writeFileSync(path.join(dir, rel), src);
    const r = await task.check(dir, "");
    assert.equal(r.pass, true, `${task.id}: a correct solution must pass (${r.detail})`);
  }
}

// semver-range has no hand-written reference: npm's semver is the oracle.
try {
  const semver = createRequire(import.meta.url)("semver") as { satisfies(v: string, r: string): boolean };
  for (const [v, r, want] of SEMVER_PROBE) assert.equal(semver.satisfies(v, r), want, `semver.satisfies(${v}, ${r})`);
} catch (err) {
  if ((err as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND") throw err;
  console.log("test-bench-spec: semver not installed; oracle cross-check skipped");
}

rmSync(root, { recursive: true, force: true });
console.log("test-bench-spec: ALL PASS");

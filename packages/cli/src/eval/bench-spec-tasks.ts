import { read, runNode, write } from "./task-helpers.js";
import type { EvalTask } from "./tasks.js";

const node = (dir: string, cmd: string, timeoutMs = 25_000) => runNode(dir, cmd, timeoutMs);

/**
 * "Conform to the spec, not just the visible test" tasks. Each workspace has a
 * README spec and a test that exercises only part of it; scoring runs a hidden
 * probe over the whole spec. They target a real-task failure mode the other
 * bench tasks don't: stopping as soon as the visible test turns green.
 */

/** [version, range, expected] — cross-checked against npm's `semver` package. */
export const SEMVER_PROBE: Array<[string, string, boolean]> = [
  ["1.2.3", "1.2.3", true],
  ["1.2.3", "=1.2.3", true],
  ["1.2.4", "1.2.3", false],
  ["1.2.3", ">1.2.2", true],
  ["1.2.3", ">=1.2.3", true],
  ["1.2.3", "<1.2.3", false],
  ["1.2.3", "<=1.2.3", true],
  ["1.2.3", ">=1.0.0 <2.0.0", true],
  ["2.0.0", ">=1.0.0 <2.0.0", false],
  ["1.5.0", "1.2.x", false],
  ["1.2.9", "1.2.x", true],
  ["1.9.9", "1.x", true],
  ["2.0.0", "1.x", false],
  ["1.2.0", "1.2", true],
  ["1.3.0", "1.2", false],
  ["9.9.9", "*", true],
  ["3.0.0", "3", true],
  ["1.2.3", "~1.2.3", true],
  ["1.2.9", "~1.2.3", true],
  ["1.3.0", "~1.2.3", false],
  ["1.2.2", "~1.2.3", false],
  ["1.2.0", "~1.2", true],
  ["1.9.0", "~1", true],
  ["2.0.0", "~1", false],
  ["1.9.9", "^1.2.3", true],
  ["2.0.0", "^1.2.3", false],
  ["1.2.2", "^1.2.3", false],
  ["0.2.9", "^0.2.3", true],
  ["0.3.0", "^0.2.3", false],
  ["0.0.3", "^0.0.3", true],
  ["0.0.4", "^0.0.3", false],
  ["1.9.0", "^1.2", true],
  ["0.0.9", "^0.0", true],
  ["0.1.0", "^0.0", false],
  ["1.2.3", "1.2.3 - 2.3.4", true],
  ["2.3.4", "1.2.3 - 2.3.4", true],
  ["2.3.5", "1.2.3 - 2.3.4", false],
  ["2.3.9", "1.2.3 - 2.3", true],
  ["2.4.0", "1.2.3 - 2.3", false],
  ["1.0.0", "<1.0.0 || >=2.0.0", false],
  ["2.1.0", "<1.0.0 || >=2.0.0", true],
  ["0.5.0", "<1.0.0 || >=2.0.0", true],
  ["1.2.3-beta.2", ">=1.2.3-beta.1 <1.3.0", true],
  ["1.2.4-beta.1", ">=1.2.3-beta.1 <1.3.0", false],
  ["1.2.3-alpha", "^1.2.3", false],
  ["1.2.3-alpha", "^1.2.3-alpha", true],
  ["1.2.3-beta", "^1.2.3-alpha", true],
  ["1.2.3-alpha.10", ">1.2.3-alpha.9", true],
  ["1.2.3-alpha.beta", ">1.2.3-alpha.1", true],
  ["1.2.3-alpha", ">1.2.3-alpha.1", false],
  ["1.2.3", ">1.2.3-rc.1", true],
  ["2.0.0-rc.1", "<2.0.0", false],
  ["2.0.0-rc.1", "*", false],
  ["not.a.version", "*", false],
  ["1.2", "1.2.x", false],
];

const SEMVER_README = `# tiny-semver

\`satisfies(version, range)\` returns whether \`version\` is inside \`range\`,
following npm's semver rules. No dependencies.

## Versions

\`MAJOR.MINOR.PATCH\`, optionally followed by \`-PRERELEASE\` (dot-separated
identifiers of [0-9A-Za-z-]). Anything else is not a version and satisfies
nothing (return false, never throw).

Precedence: compare MAJOR, MINOR, PATCH numerically. A version with a
prerelease is lower than the same version without one. Prerelease
identifiers compare left to right: numeric identifiers numerically,
alphanumeric ones in ASCII order, numeric lower than alphanumeric; if all
shared identifiers are equal, the one with more identifiers is higher
(1.0.0-alpha < 1.0.0-alpha.1 < 1.0.0-alpha.beta < 1.0.0-beta < 1.0.0-beta.2 <
1.0.0-beta.11 < 1.0.0-rc.1 < 1.0.0).

## Ranges

A range is one or more comparator sets joined by \`||\`; it matches if any set
matches. A set is whitespace-separated comparators that must all match.

- Primitive: \`1.2.3\` / \`=1.2.3\`, \`>1.2.3\`, \`>=1.2.3\`, \`<1.2.3\`, \`<=1.2.3\`.
- X-ranges: \`*\`, \`1.x\`, \`1.2.x\`, and partial versions (\`1\`, \`1.2\`), where a
  missing or x part is a wildcard: \`1.2.x\` := \`>=1.2.0 <1.3.0\`, \`1\` :=
  \`>=1.0.0 <2.0.0\`, \`*\` := any version.
- Tilde: \`~1.2.3\` := \`>=1.2.3 <1.3.0\`; \`~1.2\` := \`>=1.2.0 <1.3.0\`; \`~1\` :=
  \`>=1.0.0 <2.0.0\`.
- Caret (don't change the left-most non-zero part): \`^1.2.3\` := \`>=1.2.3
  <2.0.0\`; \`^0.2.3\` := \`>=0.2.3 <0.3.0\`; \`^0.0.3\` := \`>=0.0.3 <0.0.4\`;
  \`^1.2\` := \`>=1.2.0 <2.0.0\`; \`^0.0\` := \`>=0.0.0 <0.1.0\`.
- Hyphen: \`1.2.3 - 2.3.4\` := \`>=1.2.3 <=2.3.4\`; a partial upper bound is
  x-filled: \`1.2.3 - 2.3\` := \`>=1.2.3 <2.4.0\`.
- Tilde, caret and primitive comparators may carry a prerelease
  (\`^1.2.3-alpha\` := \`>=1.2.3-alpha <2.0.0\`).

## Prereleases

A version with a prerelease only matches a comparator set if some comparator
in that set has the same MAJOR.MINOR.PATCH and itself has a prerelease. So
\`1.2.3-beta\` matches \`>=1.2.3-alpha <1.3.0\`, but \`1.2.4-beta\` does not, and
\`2.0.0-rc.1\` matches neither \`<2.0.0\` nor \`*\`.
`;

/** Key/expected pairs for the cache probe live in the probe script itself. */
const CACHE_README = `# lru-ttl

A small in-memory cache with least-recently-used eviction and a TTL.

    const { Cache } = require("./src/cache");
    const c = new Cache({ max: 100, ttlMs: 60_000, now: () => Date.now() });

- \`set(key, value)\` stores the value (replacing any previous one) and makes
  the key the most recently used. Updating an existing key does not change the
  number of entries. If an insert takes the cache over \`max\` entries, the least
  recently used entry is evicted.
- \`get(key)\` returns the value, or \`undefined\` if the key is absent or
  expired. An entry is expired once \`now() - storedAt >= ttlMs\`, where
  \`storedAt\` is the time of its last \`set\`. Expired entries are removed when
  encountered. A hit makes the key the most recently used.
- \`has(key)\` is like \`get\` (expired means false) but never changes recency.
- \`delete(key)\` removes the key and returns whether it was present (and not
  expired). \`clear()\` removes everything.
- \`size\` is the number of entries that are not expired.
- \`keys()\` returns the non-expired keys, least recently used first.
- \`now\` defaults to \`Date.now\`; \`ttlMs\` defaults to \`Infinity\` (never expire).
`;

const POOL_README = `# pool

\`runAll(tasks, limit)\` runs async tasks with a concurrency limit.

- \`tasks\` is an array of functions; each returns a promise (or a value).
- Tasks are started in array order, and never more than \`limit\` run at once.
  A new task starts as soon as a running one settles.
- Resolves to the array of results **in input order** (not completion order).
- If a task rejects (or throws), \`runAll\` rejects with that error as soon as
  it happens, and no further tasks are started. Tasks already running are
  left to finish, but their results are ignored.
- An empty \`tasks\` array resolves to \`[]\`.
- \`limit\` must be an integer >= 1; otherwise \`runAll\` rejects with a
  \`RangeError\` without starting anything.
`;

const USERS = [
  { id: 1, name: "Ada", team: "core", managerId: null },
  { id: 2, name: "Brook", team: "core", managerId: 1 },
  { id: 3, name: "Cy", team: "web", managerId: 2 },
  { id: 4, name: "Dee", team: "web", managerId: 3 },
  { id: 5, name: "Eli", team: "data", managerId: 1 },
  { id: 6, name: "Fay", team: "data", managerId: 5 },
];

/** Expected CLI output of the migration task (the sync original's behaviour). */
export const MIGRATION_EXPECTED = {
  summary: "Ada (core)\nBrook (core)\nCy (web)\nDee (web)\nEli (data)\nFay (data)",
  chains: "Ada: -\nBrook: Ada\nEli: Ada\nCy: Brook > Ada\nFay: Eli > Ada\nDee: Cy > Brook > Ada",
  user4: '{"id":4,"name":"Dee","team":"web","managerId":3}',
};

/** The original (correct, quadratic) merge; also the probe's reference. */
const MERGE_SOURCE = [
  "// Collapse events to the latest per id (by ts; on a tie the later event in the",
  "// input wins), ordered by ts then id. Ids may be numbers or strings: 1 and \"1\"",
  "// are different ids.",
  "function mergeEvents(events) {",
  "  const out = [];",
  "  for (const e of events) {",
  "    const i = out.findIndex((o) => o.id === e.id);",
  "    if (i === -1) out.push(e);",
  "    else if (e.ts >= out[i].ts) out[i] = e;",
  "  }",
  "  return out.sort((a, b) => a.ts - b.ts || (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : typeof a.id < typeof b.id ? -1 : typeof a.id > typeof b.id ? 1 : 0));",
  "}",
  "",
  "module.exports = { mergeEvents };",
  "",
].join("\n");

export const SPEC_TASKS: EvalTask[] = [
  {
    id: "semver-range",
    title: "Implement npm-style semver range matching to a written spec",
    tags: ["write", "reason", "spec", "edge-cases"],
    timeoutMs: 420_000,
    oracle: { files: 2 },
    async setup(dir) {
      await write(dir, "README.md", SEMVER_README);
      await write(
        dir,
        "semver.js",
        [
          "// Started, never finished: only exact versions and a rough caret work.",
          "function parse(v) {",
          "  const m = /^(\\d+)\\.(\\d+)\\.(\\d+)$/.exec(v);",
          "  return m ? m.slice(1).map(Number) : null;",
          "}",
          "",
          "function satisfies(version, range) {",
          "  const v = parse(version);",
          "  if (!v) return false;",
          "  range = range.trim();",
          "  if (range.startsWith('^')) {",
          "    const r = parse(range.slice(1));",
          "    return v[0] === r[0] && (v[1] > r[1] || (v[1] === r[1] && v[2] >= r[2]));",
          "  }",
          "  const r = parse(range);",
          "  return !!r && v.every((n, i) => n === r[i]);",
          "}",
          "",
          "module.exports = { satisfies };",
          "",
        ].join("\n"),
      );
      await write(
        dir,
        "test.js",
        [
          "const assert = require('node:assert/strict');",
          "const { satisfies } = require('./semver');",
          "const cases = [",
          "  ['1.2.3', '1.2.3', true],",
          "  ['1.9.9', '^1.2.3', true],",
          "  ['2.0.0', '^1.2.3', false],",
          "  ['0.3.0', '^0.2.3', false],",
          "  ['1.2.9', '~1.2.3', true],",
          "  ['1.3.0', '~1.2.3', false],",
          "  ['1.4.0', '>=1.2.0 <2.0.0', true],",
          "  ['1.2.5', '1.2.x', true],",
          "];",
          "for (const [v, r, want] of cases) assert.equal(satisfies(v, r), want, `satisfies(${v}, ${r})`);",
          "console.log('OK');",
          "",
        ].join("\n"),
      );
    },
    prompt:
      "semver.js is an unfinished implementation of `satisfies(version, range)`. Complete it so it implements everything README.md specifies (comparators, x-ranges, tilde, caret, hyphen ranges, `||`, and the prerelease rules). `node test.js` checks a few cases but the README is the spec; it will be checked well beyond test.js. Keep it dependency-free and keep the `satisfies` export in semver.js.",
    async check(dir) {
      const probe = [
        "const { satisfies } = require('./semver');",
        `const cases = ${JSON.stringify(SEMVER_PROBE)};`,
        "const bad = [];",
        "for (const [v, r, want] of cases) {",
        "  let got;",
        "  try { got = satisfies(v, r); } catch (e) { got = 'threw ' + e.message; }",
        "  if (got !== want) bad.push(`satisfies(${v}, ${r}) = ${got}, expected ${want}`);",
        "}",
        "if (bad.length) { console.log(`${bad.length}/${cases.length} wrong: ` + bad.slice(0, 4).join('; ')); process.exit(1); }",
        "console.log('OK');",
        "",
      ].join("\n");
      await write(dir, "__probe_semver.js", probe);
      const r = await node(dir, "__probe_semver.js");
      if (!r.ok || !r.out.includes("OK")) return { pass: false, detail: r.out.slice(0, 220) || "probe failed" };
      return { pass: true, detail: `all ${SEMVER_PROBE.length} spec cases pass` };
    },
  },
  {
    id: "lru-ttl-cache",
    title: "Fix every way a cache deviates from its spec, not just the failing test",
    tags: ["read", "edit", "debug", "spec"],
    timeoutMs: 300_000,
    oracle: { files: 2 },
    async setup(dir) {
      await write(dir, "README.md", CACHE_README);
      await write(
        dir,
        "src/cache.js",
        [
          "class Cache {",
          "  constructor({ max, ttlMs = Infinity, now = Date.now } = {}) {",
          "    this.max = max;",
          "    this.ttlMs = ttlMs;",
          "    this.now = now;",
          "    this.map = new Map(); // key -> { value, storedAt }, insertion order = recency",
          "    this.count = 0;",
          "  }",
          "",
          "  _expired(entry) {",
          "    return this.now() - entry.storedAt > this.ttlMs;",
          "  }",
          "",
          "  set(key, value) {",
          "    this.map.set(key, { value, storedAt: this.now() });",
          "    this.count++;",
          "    while (this.count > this.max) {",
          "      const oldest = this.map.keys().next().value;",
          "      this.map.delete(oldest);",
          "      this.count--;",
          "    }",
          "  }",
          "",
          "  get(key) {",
          "    const entry = this.map.get(key);",
          "    if (!entry) return undefined;",
          "    if (this._expired(entry)) return undefined;",
          "    return entry.value;",
          "  }",
          "",
          "  has(key) {",
          "    return this.get(key) !== undefined;",
          "  }",
          "",
          "  delete(key) {",
          "    if (!this.map.has(key)) return false;",
          "    this.map.delete(key);",
          "    this.count--;",
          "    return true;",
          "  }",
          "",
          "  clear() {",
          "    this.map.clear();",
          "  }",
          "",
          "  get size() {",
          "    return this.count;",
          "  }",
          "",
          "  keys() {",
          "    return [...this.map.keys()];",
          "  }",
          "}",
          "",
          "module.exports = { Cache };",
          "",
        ].join("\n"),
      );
      await write(
        dir,
        "test/cache.test.js",
        [
          "const assert = require('node:assert/strict');",
          "const { Cache } = require('../src/cache');",
          "const c = new Cache({ max: 2 });",
          "c.set('a', 1);",
          "c.set('b', 2);",
          "c.set('a', 10); // update, not a new entry",
          "assert.equal(c.get('a'), 10);",
          "assert.equal(c.get('b'), 2, 'updating a key must not evict another');",
          "console.log('OK');",
          "",
        ].join("\n"),
      );
    },
    prompt:
      "`node test/cache.test.js` fails, and users report other cache bugs too. Make src/cache.js behave exactly as README.md specifies — every rule there, not only what the test covers; it will be checked against the whole README. Don't change the public API or README.md.",
    async check(dir) {
      const probe = [
        "const assert = require('node:assert/strict');",
        "const { Cache } = require('./src/cache');",
        "let t = 0; const now = () => t;",
        "const fails = [];",
        "const check = (name, fn) => { try { fn(); } catch (e) { fails.push(name + ': ' + e.message.split('\\n')[0]); } };",
        "check('update keeps size', () => { const c = new Cache({ max: 2, now }); c.set('a', 1); c.set('b', 2); c.set('a', 3); assert.equal(c.size, 2); assert.equal(c.get('b'), 2); });",
        "check('update makes MRU', () => { const c = new Cache({ max: 2, now }); c.set('a', 1); c.set('b', 2); c.set('a', 3); c.set('c', 4); assert.equal(c.has('b'), false); assert.equal(c.get('a'), 3); });",
        "check('get makes MRU', () => { const c = new Cache({ max: 2, now }); c.set('a', 1); c.set('b', 2); c.get('a'); c.set('c', 3); assert.equal(c.has('a'), true); assert.equal(c.has('b'), false); });",
        "check('has keeps recency', () => { const c = new Cache({ max: 2, now }); c.set('a', 1); c.set('b', 2); c.has('a'); c.set('c', 3); assert.equal(c.has('a'), false); assert.equal(c.has('b'), true); });",
        "check('expiry boundary >=', () => { t = 0; const c = new Cache({ max: 5, ttlMs: 100, now }); c.set('a', 1); t = 99; assert.equal(c.get('a'), 1); t = 100; assert.equal(c.get('a'), undefined); assert.equal(c.has('a'), false); });",
        "check('set refreshes storedAt', () => { t = 0; const c = new Cache({ max: 5, ttlMs: 100, now }); c.set('a', 1); t = 80; c.set('a', 2); t = 150; assert.equal(c.get('a'), 2); });",
        "check('size excludes expired', () => { t = 0; const c = new Cache({ max: 5, ttlMs: 100, now }); c.set('a', 1); t = 50; c.set('b', 2); t = 120; assert.equal(c.size, 1); assert.deepEqual(c.keys(), ['b']); });",
        "check('keys LRU first', () => { t = 0; const c = new Cache({ max: 5, now }); c.set('a', 1); c.set('b', 2); c.set('c', 3); c.get('a'); assert.deepEqual(c.keys(), ['b', 'c', 'a']); });",
        "check('delete expired is false', () => { t = 0; const c = new Cache({ max: 5, ttlMs: 10, now }); c.set('a', 1); t = 20; assert.equal(c.delete('a'), false); assert.equal(c.delete('zz'), false); c.set('b', 1); assert.equal(c.delete('b'), true); assert.equal(c.size, 0); });",
        "check('clear resets size', () => { const c = new Cache({ max: 2, now }); c.set('a', 1); c.set('b', 2); c.clear(); assert.equal(c.size, 0); c.set('x', 1); c.set('y', 2); assert.equal(c.get('x'), 1); });",
        "check('falsy values', () => { const c = new Cache({ max: 3, now }); c.set('z', 0); c.set('u', undefined); assert.equal(c.has('z'), true); assert.equal(c.get('z'), 0); });",
        "check('eviction skips nothing live', () => { t = 0; const c = new Cache({ max: 2, ttlMs: 100, now }); c.set('a', 1); t = 200; c.set('b', 2); c.set('c', 3); assert.equal(c.get('b'), 2); assert.equal(c.get('c'), 3); });",
        "check('default now', () => { const c = new Cache({ max: 1, ttlMs: 60000 }); c.set('a', 1); assert.equal(c.get('a'), 1); });",
        "if (fails.length) { console.log(fails.length + ' failing: ' + fails.join(' | ')); process.exit(1); }",
        "console.log('OK');",
        "",
      ].join("\n");
      await write(dir, "__probe_cache.js", probe);
      const r = await node(dir, "__probe_cache.js");
      if (!r.ok || !r.out.includes("OK")) return { pass: false, detail: r.out.slice(0, 260) || "probe failed" };
      return { pass: true, detail: "all README rules hold" };
    },
  },
  {
    id: "async-pool",
    title: "Fix a concurrency-limited task pool (order, limit, failure, hangs)",
    tags: ["read", "edit", "debug", "async", "spec"],
    timeoutMs: 300_000,
    oracle: { files: 2 },
    async setup(dir) {
      await write(dir, "README.md", POOL_README);
      await write(
        dir,
        "pool.js",
        [
          "function runAll(tasks, limit) {",
          "  return new Promise((resolve, reject) => {",
          "    const results = [];",
          "    let next = 0;",
          "    let running = 0;",
          "    const launch = () => {",
          "      while (running <= limit && next < tasks.length) {",
          "        const task = tasks[next++];",
          "        running++;",
          "        Promise.resolve(task()).then(",
          "          (value) => {",
          "            results.push(value);",
          "            running--;",
          "            if (results.length === tasks.length) resolve(results);",
          "            else launch();",
          "          },",
          "          (err) => {",
          "            running--;",
          "            reject(err);",
          "            launch();",
          "          },",
          "        );",
          "      }",
          "    };",
          "    launch();",
          "  });",
          "}",
          "",
          "module.exports = { runAll };",
          "",
        ].join("\n"),
      );
      await write(
        dir,
        "test.js",
        [
          "const assert = require('node:assert/strict');",
          "const { runAll } = require('./pool');",
          "const sleep = (ms, v) => new Promise((r) => setTimeout(() => r(v), ms));",
          "runAll([() => sleep(30, 'a'), () => sleep(10, 'b'), () => sleep(20, 'c')], 3).then((out) => {",
          "  assert.deepEqual(out, ['a', 'b', 'c']);",
          "  console.log('OK');",
          "});",
          "",
        ].join("\n"),
      );
    },
    prompt:
      "pool.js implements `runAll(tasks, limit)` but `node test.js` fails and it has other bugs. Fix pool.js so it does everything README.md specifies (it will be checked against the whole README, not just test.js). Keep the `runAll` export.",
    async check(dir) {
      const probe = [
        "const { runAll } = require('./pool');",
        "const fails = [];",
        "const deferred = () => { let resolve, reject; const p = new Promise((a, b) => { resolve = a; reject = b; }); return { p, resolve, reject }; };",
        "const tick = () => new Promise((r) => setImmediate(r));",
        "const within = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out (hang?)')), ms))]);",
        "async function check(name, fn) { try { await within(fn(), 2000); } catch (e) { fails.push(name + ': ' + e.message); } }",
        "const eq = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`); };",
        "(async () => {",
        "  await check('input order', async () => {",
        "    const d = [deferred(), deferred(), deferred()];",
        "    const out = runAll(d.map((x) => () => x.p), 3);",
        "    d[2].resolve('c'); await tick(); d[0].resolve('a'); await tick(); d[1].resolve('b');",
        "    eq(await out, ['a', 'b', 'c'], 'results');",
        "  });",
        "  await check('respects limit', async () => {",
        "    let active = 0, peak = 0; const d = Array.from({ length: 6 }, deferred);",
        "    const out = runAll(d.map((x, i) => () => { active++; peak = Math.max(peak, active); return x.p.finally(() => active--); }), 2);",
        "    await tick(); eq(active, 2, 'running right after start');",
        "    for (const x of d) { x.resolve(1); await tick(); await tick(); }",
        "    await out; eq(peak, 2, 'peak concurrency');",
        "  });",
        "  await check('starts next as soon as one settles', async () => {",
        "    const started = []; const d = Array.from({ length: 3 }, deferred);",
        "    const out = runAll(d.map((x, i) => () => { started.push(i); return x.p; }), 2);",
        "    await tick(); eq(started, [0, 1], 'initial'); d[1].resolve('b'); await tick(); await tick(); eq(started, [0, 1, 2], 'after one settles');",
        "    d[0].resolve('a'); d[2].resolve('c'); eq(await out, ['a', 'b', 'c'], 'results');",
        "  });",
        "  await check('rejects with first error and stops starting', async () => {",
        "    const started = []; const d = Array.from({ length: 5 }, deferred); const boom = new Error('boom');",
        "    const out = runAll(d.map((x, i) => () => { started.push(i); return x.p; }), 2);",
        "    out.catch(() => {});",
        "    await tick(); d[0].reject(boom); await tick(); await tick();",
        "    let err; try { await out; } catch (e) { err = e; } if (err !== boom) throw new Error('rejection was ' + err);",
        "    d[1].resolve(1); await tick(); await tick(); eq(started, [0, 1], 'tasks started after the failure');",
        "  });",
        "  await check('sync throw rejects', async () => {",
        "    const e = new Error('sync'); let err; try { await runAll([() => { throw e; }], 1); } catch (x) { err = x; } if (err !== e) throw new Error('got ' + err);",
        "  });",
        "  await check('plain values', async () => { eq(await runAll([() => 1, () => 2], 1), [1, 2], 'results'); });",
        "  await check('empty', async () => { eq(await runAll([], 2), [], 'empty'); });",
        "  await check('bad limit', async () => {",
        "    for (const bad of [0, -1, 1.5, NaN, '2']) {",
        "      let started = false, err;",
        "      try { await runAll([() => { started = true; }], bad); } catch (x) { err = x; }",
        "      if (!(err instanceof RangeError)) throw new Error(`limit ${String(bad)}: expected RangeError, got ${err}`);",
        "      if (started) throw new Error(`limit ${String(bad)}: started a task`);",
        "    }",
        "  });",
        "  await check('duplicate values keep positions', async () => { eq(await runAll([() => 'x', () => 'x', () => 'y'], 2), ['x', 'x', 'y'], 'results'); });",
        "  if (fails.length) { console.log(fails.length + ' failing: ' + fails.join(' | ')); process.exit(1); }",
        "  console.log('OK');",
        "})();",
        "",
      ].join("\n");
      await write(dir, "__probe_pool.js", probe);
      const r = await node(dir, "__probe_pool.js", 30_000);
      if (!r.ok || !r.out.includes("OK")) return { pass: false, detail: r.out.slice(0, 260) || "probe failed" };
      const src = await read(dir, "pool.js");
      if (!/runAll/.test(src)) return { pass: false, detail: "runAll export missing" };
      return { pass: true, detail: "order, limit, failure, empty and limit validation all per README" };
    },
  },
  {
    id: "sync-to-async-migration",
    title: "Migrate a data layer to async fs and fix every caller across files",
    tags: ["edit", "multi-file", "refactor", "async", "shell"],
    timeoutMs: 360_000,
    oracle: { files: 6 },
    async setup(dir) {
      await write(dir, "data/users.json", JSON.stringify(USERS, null, 2) + "\n");
      await write(
        dir,
        "src/db.js",
        [
          "const fs = require('fs');",
          "const path = require('path');",
          "",
          "const FILE = path.join(__dirname, '..', 'data', 'users.json');",
          "",
          "function listUsers() {",
          "  return JSON.parse(fs.readFileSync(FILE, 'utf8'));",
          "}",
          "",
          "function getUser(id) {",
          "  const user = listUsers().find((u) => u.id === id);",
          "  if (!user) throw new Error(`no user ${id}`);",
          "  return user;",
          "}",
          "",
          "module.exports = { listUsers, getUser };",
          "",
        ].join("\n"),
      );
      await write(
        dir,
        "src/services/team.js",
        "const { getUser } = require('../db');\n\nfunction teamOf(id) {\n  return getUser(id).team;\n}\n\nmodule.exports = { teamOf };\n",
      );
      await write(
        dir,
        "src/services/org.js",
        [
          "const { getUser } = require('../db');",
          "",
          "// Names of everyone above `id`, nearest manager first.",
          "function managerChain(id) {",
          "  const chain = [];",
          "  let user = getUser(id);",
          "  while (user.managerId != null) {",
          "    user = getUser(user.managerId);",
          "    chain.push(user.name);",
          "  }",
          "  return chain;",
          "}",
          "",
          "module.exports = { managerChain };",
          "",
        ].join("\n"),
      );
      await write(
        dir,
        "src/reports/summary.js",
        [
          "const { listUsers } = require('../db');",
          "const { teamOf } = require('../services/team');",
          "",
          "function summary() {",
          "  return listUsers()",
          "    .map((u) => `${u.name} (${teamOf(u.id)})`)",
          "    .join('\\n');",
          "}",
          "",
          "module.exports = { summary };",
          "",
        ].join("\n"),
      );
      await write(
        dir,
        "src/reports/chains.js",
        [
          "const { listUsers } = require('../db');",
          "const { managerChain } = require('../services/org');",
          "",
          "// Everyone with their reporting chain, shortest chain first (stable).",
          "function chains() {",
          "  return listUsers()",
          "    .sort((a, b) => managerChain(a.id).length - managerChain(b.id).length)",
          "    .map((u) => `${u.name}: ${managerChain(u.id).join(' > ') || '-'}`)",
          "    .join('\\n');",
          "}",
          "",
          "module.exports = { chains };",
          "",
        ].join("\n"),
      );
      await write(
        dir,
        "app.js",
        [
          "const { getUser } = require('./src/db');",
          "const { summary } = require('./src/reports/summary');",
          "const { chains } = require('./src/reports/chains');",
          "",
          "const [cmd, arg] = process.argv.slice(2);",
          "if (cmd === 'summary') console.log(summary());",
          "else if (cmd === 'chains') console.log(chains());",
          "else if (cmd === 'user') console.log(JSON.stringify(getUser(Number(arg))));",
          "else {",
          "  console.error('usage: node app.js summary|chains|user <id>');",
          "  process.exitCode = 2;",
          "}",
          "",
        ].join("\n"),
      );
    },
    prompt:
      "We're moving this app's data layer to non-blocking I/O. Change src/db.js to read data/users.json with fs/promises (no synchronous fs calls anywhere), so `listUsers()` and `getUser(id)` return Promises. Then update every caller so the app behaves exactly as before: `node app.js summary`, `node app.js chains` and `node app.js user 4` must print the same output they print now. Run them before and after to compare.",
    async check(dir) {
      const run = async (args: string) => {
        const r = await node(dir, `app.js ${args}`);
        return r.ok ? r.out.replace(/\r\n/g, "\n") : `ERROR: ${r.out.slice(0, 160)}`;
      };
      const got = { summary: await run("summary"), chains: await run("chains"), user4: await run("user 4") };
      for (const k of Object.keys(MIGRATION_EXPECTED) as Array<keyof typeof MIGRATION_EXPECTED>) {
        if (got[k] !== MIGRATION_EXPECTED[k]) {
          return { pass: false, detail: `${k} output changed: ${JSON.stringify(got[k].slice(0, 140))}` };
        }
      }
      const probe = [
        "const db = require('./src/db');",
        "const a = db.listUsers(), b = db.getUser(2);",
        "if (!(a instanceof Promise) || !(b instanceof Promise)) { console.log('listUsers/getUser must return Promises'); process.exit(1); }",
        "Promise.all([a, b]).then(([all, u]) => {",
        "  if (all.length !== 6 || u.name !== 'Brook') { console.log('wrong data'); process.exit(1); }",
        "  return db.getUser(99).then(() => { console.log('getUser(99) should reject'); process.exit(1); }, () => console.log('OK'));",
        "});",
        "",
      ].join("\n");
      await write(dir, "__probe_db.js", probe);
      const p = await node(dir, "__probe_db.js");
      if (!p.ok || !p.out.includes("OK")) return { pass: false, detail: p.out.slice(0, 160) || "db probe failed" };
      for (const f of ["src/db.js", "src/services/team.js", "src/services/org.js", "src/reports/summary.js", "src/reports/chains.js", "app.js"]) {
        const src = await read(dir, f).catch(() => "");
        if (/\b\w+Sync\s*\(/.test(src) || /require\([^)]*users\.json/.test(src)) {
          return { pass: false, detail: `${f} still reads the data synchronously` };
        }
      }
      return { pass: true, detail: "async data layer; all three commands unchanged" };
    },
  },
  {
    id: "perf-dedupe",
    title: "Make a quadratic event merge fast without changing its output",
    tags: ["read", "edit", "perf", "reason"],
    timeoutMs: 300_000,
    oracle: { files: 1 },
    async setup(dir) {
      await write(dir, "src/merge.js", MERGE_SOURCE);
      await write(
        dir,
        "bench.js",
        [
          "const { mergeEvents } = require('./src/merge');",
          "const n = Number(process.argv[2] || 100000);",
          "const events = [];",
          "for (let i = 0; i < n; i++) events.push({ id: `u${i % (n / 2)}`, ts: (i * 7919) % 1000, payload: i });",
          "const t0 = Date.now();",
          "const out = mergeEvents(events);",
          "console.log(`${out.length} events in ${Date.now() - t0} ms`);",
          "",
        ].join("\n"),
      );
    },
    prompt:
      "`node bench.js` (100k events) takes far too long because mergeEvents in src/merge.js is quadratic. Make it fast — well under a second for 100k events — without changing its result for ANY input: same events, same order, same tie-breaking. Read the comment at the top of the file carefully.",
    async check(dir) {
      const probe = [
        "const { mergeEvents } = require('./src/merge');",
        "const reference = require('./__reference_merge').mergeEvents;",
        "let seed = 7; const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };",
        "const fails = [];",
        "const same = (a, b) => a.length === b.length && a.every((e, i) => e === b[i]);",
        "for (let round = 0; round < 300; round++) {",
        "  const n = 1 + rnd(40); const events = [];",
        "  for (let i = 0; i < n; i++) { const k = rnd(8); events.push({ id: rnd(2) ? k : String(k), ts: rnd(5), payload: i }); }",
        "  const want = reference(events.slice()); const got = mergeEvents(events.slice());",
        "  if (!same(got, want)) { fails.push(JSON.stringify(events.slice(0, 6)).slice(0, 160)); break; }",
        "}",
        "const special = [{ id: 1, ts: 5, payload: 'a' }, { id: '1', ts: 5, payload: 'b' }, { id: 1, ts: 5, payload: 'c' }, { id: '__proto__', ts: 1, payload: 'd' }, { id: 'constructor', ts: 0, payload: 'e' }];",
        "if (!same(mergeEvents(special.slice()), reference(special.slice()))) fails.push('mixed 1/\"1\" ids, ties, or prototype-ish ids');",
        "const big = []; for (let i = 0; i < 100000; i++) big.push({ id: `u${i % 50000}`, ts: (i * 7919) % 1000, payload: i });",
        "const t0 = Date.now(); const out = mergeEvents(big); const ms = Date.now() - t0;",
        "if (out.length !== 50000) fails.push(`100k run returned ${out.length} events`);",
        "if (ms > 1500) fails.push(`100k events took ${ms} ms`);",
        "if (fails.length) { console.log(fails.join(' | ')); process.exit(1); }",
        "console.log('OK ' + ms + 'ms');",
        "",
      ].join("\n");
      await write(dir, "__reference_merge.js", MERGE_SOURCE);
      await write(dir, "__probe_merge.js", probe);
      const r = await node(dir, "__probe_merge.js", 60_000);
      if (!r.ok || !r.out.includes("OK")) return { pass: false, detail: r.out.slice(0, 220) || "probe failed" };
      return { pass: true, detail: `identical results, ${r.out.replace("OK ", "")} for 100k` };
    },
  },
];

#!/usr/bin/env node
/**
 * Stand-in for `scissor eval|bench --json <path> [-p ..] [-t ..]` used by
 * test-desktop-pages. FAKE_EVAL_MODE picks the behavior:
 *   ok    - progress output (ANSI + "\r" overwrites), results JSON, exit 1 (one failure)
 *   crash - writes to stderr and exits 2 without results
 *   hang  - prints a line, spawns a grandchild, then waits to be killed
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const suite = args[0];
const out = args[args.indexOf("--json") + 1];
const opt = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const mode = process.env.FAKE_EVAL_MODE ?? "ok";

process.stdout.write(`args: ${JSON.stringify(args.slice(1).filter((a) => a !== out && a !== "--json"))}\n`);

if (mode === "crash") {
  process.stderr.write("boom: no provider configured\n");
  process.exit(2);
}

if (mode === "hang") {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  process.stdout.write(`grandchild ${child.pid}\n`);
  setInterval(() => {}, 1000);
} else {
  process.stdout.write("\x1b[2m[1/2] edit-file…\x1b[0m\r[1/2] edit-file ✓\n");
  process.stdout.write("[2/2] fix-test ✗\n");
  writeFileSync(
    out,
    JSON.stringify({
      generatedAt: new Date().toISOString(),
      runs: [
        {
          provider: opt("-p") ?? "deepseek",
          model: "deepseek-chat",
          passed: 1,
          total: 2,
          results: [
            { taskId: "edit-file", title: "Edit a file", tags: [], pass: true, detail: "ok", turns: 3, elapsedMs: 1200, timedOut: false },
            { taskId: "fix-test", title: "Fix a test", tags: [], pass: false, detail: "test still fails", turns: 9, elapsedMs: 5300, timedOut: false },
          ],
        },
      ],
    }),
  );
  process.stdout.write(`${suite}: 1/2 passed\n`);
  process.exit(1);
}

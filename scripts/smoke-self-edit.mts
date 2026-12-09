/**
 * Manual live smoke for the desktop self-edit loop: the real engine
 * (`scissor serve --stdio`) and a real model drive SelfEditController + cli's
 * supervisor against a throwaway git repo (this checkout is never touched).
 * The model edits a file and calls restart_self; the run must come back with
 * restartRequested, the change must be checkpointed, and the relaunched engine
 * must resume the same session and remember the edit. Verification is a stub
 * (the temp repo has nothing to build). Needs a provider key and network
 * (set HTTPS_PROXY + NODE_USE_ENV_PROXY=1 to go through a tunnel).
 *
 * Run: node --import tsx scripts/smoke-self-edit.mts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getSessionPath } from "@scissor/core";
import { runSupervisor } from "../packages/cli/src/host.js";
import type { EngineUpdate } from "../packages/desktop/src/shared/bridge.js";
import { SelfEditController } from "../packages/desktop/src/main/self-edit.js";
import { SessionManager } from "../packages/desktop/src/main/session-manager.js";

const repo = mkdtempSync(path.join(tmpdir(), "scissor-selfedit-live-"));
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
git("init", "-q");
git("config", "user.email", "t@t");
git("config", "user.name", "t");
writeFileSync(path.join(repo, "notes.txt"), "first line\n");
git("add", "-A");
git("commit", "-q", "-m", "init");

const updates: EngineUpdate[] = [];
const send = (u: EngineUpdate) => {
  updates.push(u);
  if (u.kind === "selfUpdate") console.log(`[selfUpdate] ${JSON.stringify(u.update).slice(0, 200)}`);
};
const sessions = new SessionManager({
  spawnSpec: async () => ({
    command: process.execPath,
    args: ["--use-system-ca", path.resolve("packages/cli/dist/index.js"), "serve", "--stdio"],
    env: process.env,
  }),
  send,
});
const ctl = new SelfEditController({
  sessions,
  repo,
  sessionPath: getSessionPath,
  supervise: runSupervisor,
  verify: async () => ({ ok: true, step: "build", detail: "stub verify" }),
  send,
});

let sessionId = "";
try {
  const { engineId, info } = await ctl.start({ approvalPolicy: "auto" });
  sessionId = info.sessionId;
  console.log(`engine up: ${info.provider}/${info.model}, session ${sessionId}`);

  const r1 = await sessions.run(
    engineId,
    'Append the line "second line" to notes.txt, then call restart_self with reason "added second line". Do nothing else.',
  );
  console.log(`run 1: restartRequested=${JSON.stringify(r1.restartRequested)} text=${r1.finalText.slice(0, 120)}`);
  assert.ok(r1.restartRequested, "the model called restart_self and the run asked for a reload");
  await ctl.onRunResult(engineId, r1);

  for (let i = 0; i < 200 && !updates.some((u) => u.kind === "selfUpdate" && u.update.phase === "restarted"); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  const restarted = updates.find((u) => u.kind === "selfUpdate" && u.update.phase === "restarted");
  assert.ok(restarted && restarted.kind === "selfUpdate" && restarted.update.phase === "restarted", "engine relaunched");
  assert.equal(restarted.engineId, engineId);
  assert.equal(restarted.update.info.sessionId, sessionId, "same session resumed");
  assert.equal(restarted.update.info.generation, 1, "generation advanced");
  assert.match(readFileSync(path.join(repo, "notes.txt"), "utf8"), /second line/);
  assert.match(git("log", "-1", "--format=%s"), /self-update \(gen 1\)/, "edit checkpointed");

  const r2 = await sessions.run(engineId, "In one short sentence: what line did you add to notes.txt before the reload?");
  console.log(`run 2 (after reload): ${r2.finalText.slice(0, 200)}`);
  assert.match(r2.finalText, /second line/i, "conversation continued across the reload");
  assert.ok(!updates.some((u) => u.kind === "exit"), "the tab never saw an exit");

  ctl.onClosed(engineId);
  await sessions.stop(engineId);
  console.log("smoke-self-edit: live self-edit loop passed");
} finally {
  await sessions.stopAll();
  rmSync(repo, { recursive: true, force: true });
  if (sessionId) rmSync(getSessionPath(sessionId), { force: true });
}

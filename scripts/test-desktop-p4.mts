/**
 * Deterministic test: desktop packaging.
 * Covers: where the app finds its engine (packaged resources vs the repo's cli
 * build vs an override, with clear errors); the self-contained engine bundle —
 * built with the app's own tsup options, copied alone into an empty directory,
 * it must answer --version and a `serve --stdio` initialize handshake, and may
 * only import Node built-ins (so lazily loaded commands can't hit a missing
 * package at runtime); and the electron-builder config agreeing with what main
 * loads (engine location, preload, renderer) while shipping no node_modules.
 *
 * Run: node --import tsx scripts/test-desktop-p4.mts
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "tsup";
import { PROTOCOL_VERSION } from "@scissor/core/protocol";
import { engineBundle } from "../packages/desktop/engine-bundle.js";
import { resolveEngineEntry } from "../packages/desktop/src/main/engine-path.js";
import { selfEditRepo } from "../packages/desktop/src/main/self-edit.js";

const tmp = mkdtempSync(path.join(tmpdir(), "scissor-p4-"));

// 1. Engine location.
{
  const resources = path.resolve("/inst/scissor/resources");
  const appRoot = path.resolve("/repo/packages/desktop");
  const packaged = path.join(resources, "engine", "scissor.mjs");
  const all = () => true;
  assert.equal(resolveEngineEntry({ isPackaged: true, resourcesPath: resources, appRoot }, all), packaged);
  assert.equal(
    resolveEngineEntry({ isPackaged: false, resourcesPath: resources, appRoot }, all),
    path.resolve("/repo/packages/cli/dist/index.js"),
  );
  assert.equal(
    resolveEngineEntry({ override: "/dev/cli/dist/index.js", isPackaged: true, resourcesPath: resources, appRoot }, all),
    path.resolve("/dev/cli/dist/index.js"),
  );
  assert.throws(() => resolveEngineEntry({ isPackaged: true, resourcesPath: resources, appRoot }, () => false), /reinstall/);
  assert.throws(() => resolveEngineEntry({ isPackaged: false, resourcesPath: resources, appRoot }, () => false), /npm run build/);
  assert.equal(selfEditRepo(packaged, all), undefined, "a packaged engine never offers self-edit");
}

// 2. The engine bundle runs alone.
{
  const out = path.join(tmp, "out");
  await build({ ...engineBundle(out), metafile: true, silent: true });
  const lonely = path.join(tmp, "lonely");
  mkdirSync(lonely);
  const entry = path.join(lonely, "scissor.mjs");
  copyFileSync(path.join(out, "scissor.mjs"), entry);

  // esbuild's metafile lists the imports left in the output (text scans trip on
  // fixture strings and doc comments that merely look like imports).
  const meta = JSON.parse(readFileSync(path.join(out, "metafile-esm.json"), "utf8")) as {
    outputs: Record<string, { imports: Array<{ path: string; external?: boolean }> }>;
  };
  const builtins = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);
  const imports = Object.values(meta.outputs).flatMap((o) => o.imports.filter((i) => i.external).map((i) => i.path));
  // node-fetch (under the openai SDK) requires its optional "encoding" peer inside a try/catch.
  const optional = new Set(["encoding"]);
  const foreign = [...new Set(imports)].filter((p) => !builtins.has(p) && !optional.has(p));
  assert.deepEqual(foreign, [], `engine bundle imports non-builtin modules: ${foreign.join(", ")}`);
  assert.ok(imports.length > 0, "the metafile lists the bundle's imports");

  const run = (args: string[], input?: string) =>
    new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [entry, ...args], { cwd: lonely, env: { ...process.env, NODE_PATH: "" } });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c: Buffer) => {
        stdout += c.toString();
        if (input && /"id":1[,}]/.test(stdout) && stdout.endsWith("\n")) child.stdin.end();
      });
      child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
      const t = setTimeout(() => (child.kill(), reject(new Error(`timed out; stderr: ${stderr}`))), 30_000);
      child.on("exit", (code) => {
        clearTimeout(t);
        if (code === 0) resolve(stdout);
        else reject(new Error(`exit ${code}: ${stderr}`));
      });
      if (input) child.stdin.write(input);
      else child.stdin.end();
    });

  const version = (await run(["--version"])).trim();
  assert.equal(version, JSON.parse(readFileSync("packages/cli/package.json", "utf8")).version);
  const reply = await run(["serve", "--stdio"], JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION } }) + "\n");
  const init = reply
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { id?: number; result?: { protocolVersion: number } })
    .find((m) => m.id === 1);
  assert.ok(init, reply);
  assert.equal(init.result?.protocolVersion, PROTOCOL_VERSION, reply);
}

// 3. electron-builder config matches what main loads.
{
  const require = createRequire(import.meta.url);
  const cfg = require("../packages/desktop/electron-builder.config.cjs") as {
    files: string[];
    extraResources: Array<{ from: string; to: string; filter: string[] }>;
    mac: { identity: null; extendInfo: Record<string, string> };
  };
  const res = cfg.extraResources.find((r) => r.to === "engine");
  assert.ok(res && res.from === "dist/engine" && res.filter.includes("scissor.mjs"), "engine lands where resolveEngineEntry looks");
  for (const f of ["dist/main/main.js", "dist/preload/preload.cjs", "dist/renderer/**", "package.json"]) {
    assert.ok(cfg.files.includes(f), `packs ${f}`);
  }
  const main = readFileSync("packages/desktop/src/main/main.ts", "utf8");
  assert.match(main, /dist\/preload\/preload\.cjs/);
  assert.match(main, /dist\/renderer\/index\.html/);
  assert.ok(cfg.mac.extendInfo.NSMicrophoneUsageDescription, "macOS needs a mic usage string or dictation is denied");

  // electron-builder derives the .ico/.icns from build/icon.png, which must be at least 512px (1024 for Retina).
  const png = readFileSync("packages/desktop/build/icon.png");
  assert.equal(png.subarray(1, 4).toString("latin1"), "PNG");
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1024, 1024], "icon.png is 1024x1024");
  assert.equal((cfg as { directories?: { buildResources?: string } }).directories?.buildResources, "build");

  const pkg = JSON.parse(readFileSync("packages/desktop/package.json", "utf8")) as { dependencies?: object; main: string };
  assert.equal(pkg.dependencies, undefined, "runtime deps are bundled; listing any would pack workspace symlinks");
  assert.equal(pkg.main, "dist/main/main.js");
}

rmSync(tmp, { recursive: true, force: true });
console.log("test-desktop-p4: ALL PASS");

import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Options } from "tsup";

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * ESM bundles that inline CommonJS dependencies need a real `require` (for
 * Node built-ins those dependencies load dynamically).
 */
export const requireShim = 'import { createRequire as __scissorCreateRequire } from "node:module"; const require = __scissorCreateRequire(import.meta.url);';

/**
 * The scissor CLI as one self-contained file for the packaged app: every
 * dependency (core, SDKs, CLI libs) is inlined, so it runs from the app's
 * resources with Electron's Node and no node_modules beside it.
 */
export function engineBundle(outDir = path.join(here, "dist/engine")): Options {
  return {
    entry: { scissor: path.join(here, "../cli/src/index.ts") },
    outDir,
    outExtension: () => ({ js: ".mjs" }),
    format: ["esm"],
    platform: "node",
    target: "node20",
    tsconfig: path.join(here, "../cli/tsconfig.json"),
    noExternal: [/.*/],
    splitting: false,
    banner: { js: requireShim },
    sourcemap: false,
    clean: true,
    silent: true,
  };
}

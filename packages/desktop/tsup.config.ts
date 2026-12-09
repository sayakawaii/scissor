import { defineConfig } from "tsup";
import { engineBundle, requireShim } from "./engine-bundle.js";

export default defineConfig([
  {
    entry: { main: "src/main/main.ts" },
    outDir: "dist/main",
    format: ["esm"],
    platform: "node",
    target: "node20",
    sourcemap: true,
    clean: true,
    // Inline the engine libraries too: the packaged app ships no node_modules.
    external: ["electron"],
    noExternal: [/^(?!electron$).*/],
    splitting: false,
    banner: { js: requireShim },
  },
  {
    // Sandboxed preload scripts must be CommonJS.
    entry: { preload: "src/preload/preload.ts" },
    outDir: "dist/preload",
    format: ["cjs"],
    outExtension: () => ({ js: ".cjs" }),
    platform: "node",
    target: "node20",
    sourcemap: true,
    clean: true,
    external: ["electron"],
  },
  engineBundle(),
]);

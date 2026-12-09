import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: { main: "src/main/main.ts" },
    outDir: "dist/main",
    format: ["esm"],
    platform: "node",
    target: "node20",
    sourcemap: true,
    clean: true,
    external: ["electron", "@scissor/core", "@scissor/core/protocol", "@scissor/cli/insights", "@scissor/cli/host"],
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
]);

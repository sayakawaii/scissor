import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/protocol/index.ts"],
  format: ["esm"],
  dts: true,
  clean: true,
  sourcemap: true,
  target: "node18",
  tsconfig: "tsconfig.build.json",
});

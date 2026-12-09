import { existsSync } from "node:fs";
import path from "node:path";

export interface EngineLocation {
  /** SCISSOR_ENGINE_ENTRY: run a different build (e.g. a checkout under development). */
  override?: string | undefined;
  isPackaged: boolean;
  /** Electron's process.resourcesPath (the packaged app's `resources` dir). */
  resourcesPath: string;
  /** packages/desktop when running from the repo. */
  appRoot: string;
}

/**
 * The scissor CLI the app runs as its engine. A packaged app ships a
 * self-contained bundle in `resources/engine` (outside the asar, so Electron's
 * Node loads it as a plain file); from the repo it is the cli workspace's
 * build, which is also what makes self-edit possible.
 */
export function resolveEngineEntry(loc: EngineLocation, exists: (p: string) => boolean = existsSync): string {
  const entry = loc.override
    ? path.resolve(loc.override)
    : loc.isPackaged
      ? path.join(loc.resourcesPath, "engine", "scissor.mjs")
      : path.resolve(loc.appRoot, "../cli/dist/index.js");
  if (!exists(entry)) {
    throw new Error(
      loc.isPackaged && !loc.override
        ? `scissor engine missing from the app bundle (${entry}); reinstall the app.`
        : `scissor engine not found at ${entry}. Run \`npm run build\` at the repo root first.`,
    );
  }
  return entry;
}

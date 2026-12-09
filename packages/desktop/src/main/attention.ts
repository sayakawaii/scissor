import type { SessionRunResult } from "@scissor/core";
import type { HostPrompt } from "../shared/bridge.js";

/** What to tell the user when a background session needs them. */
export interface Notice {
  title: string;
  body: string;
}

function oneLine(s: string, max = 140): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function sessionLabel(workspaceRoot: string): string {
  const parts = workspaceRoot.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? workspaceRoot;
}

export function promptNotice(prompt: HostPrompt, label: string): Notice {
  switch (prompt.kind) {
    case "approval":
      return { title: `${label}: approval needed`, body: oneLine(`${prompt.params.call.name} — ${prompt.params.preview.summary}`) };
    case "askUser":
      return { title: `${label}: question`, body: oneLine(prompt.params.question) };
    case "plan":
      return { title: `${label}: plan ready for review`, body: oneLine(prompt.params.summary) };
  }
}

export function runNotice(result: SessionRunResult | { error: string }, label: string): Notice {
  if ("error" in result) return { title: `${label}: run failed`, body: oneLine(result.error) };
  if (result.aborted) return { title: `${label}: run stopped`, body: `After ${result.turns} turn(s).` };
  return { title: `${label}: done`, body: oneLine(result.finalText || `Finished in ${result.turns} turn(s).`) };
}

/** MCP server edit form <-> draft conversion. Pure, unit-tested. */
import type { McpServerDraft, McpServerView } from "../shared/bridge.js";
import { formatArgs, parseArgs, splitList } from "./format.js";

export interface EnvRow {
  key: string;
  value: string;
  /** The variable already has a stored value; a blank field keeps it. */
  stored: boolean;
}

export interface McpForm {
  name: string;
  transport: "stdio" | "http";
  command: string;
  args: string;
  cwd: string;
  url: string;
  env: EnvRow[];
  enabled: boolean;
  autoApprove: string;
}

export function formFromView(view?: McpServerView): McpForm {
  return {
    name: view?.name ?? "",
    transport: view?.transport ?? "stdio",
    command: view?.command ?? "",
    args: formatArgs(view?.args ?? []),
    cwd: view?.cwd ?? "",
    url: view?.url ?? "",
    env: (view?.envKeys ?? []).map((key) => ({ key, value: "", stored: true })),
    enabled: view?.enabled ?? true,
    autoApprove: (view?.autoApprove ?? []).join(", "),
  };
}

/** Throws a user-facing message on input that can't be interpreted unambiguously. */
export function draftFromForm(form: McpForm): McpServerDraft {
  const env: Record<string, string | null> = {};
  for (const row of form.env) {
    const key = row.key.trim();
    if (!key) continue;
    if (key in env) throw new Error(`Environment variable ${key} is listed twice.`);
    env[key] = row.stored && row.value === "" ? null : row.value;
  }
  const base = {
    name: form.name.trim(),
    transport: form.transport,
    env,
    enabled: form.enabled,
    autoApprove: splitList(form.autoApprove),
  };
  if (form.transport === "http") return { ...base, url: form.url.trim(), args: [] };
  return {
    ...base,
    command: form.command.trim(),
    args: parseArgs(form.args),
    ...(form.cwd.trim() ? { cwd: form.cwd.trim() } : {}),
  };
}

import os from "node:os";
import {
  getMcpConfigPath,
  loadMcpConfig,
  McpManager,
  saveMcpConfig,
  type McpConfigFile,
  type McpServerConfig,
} from "@scissor/core";
import type { McpListResult, McpServerDraft, McpServerView, McpTestResult } from "../shared/bridge.js";

/**
 * Edits `~/.scissor/mcp.json` on behalf of the renderer. Environment values
 * often hold secrets, so they never leave the main process: the renderer sees
 * variable names only, and a `null` value in a draft means "keep what's there".
 */
export interface McpAdminDeps {
  load(): Promise<McpConfigFile>;
  save(config: McpConfigFile): Promise<void>;
  /** Shown to the user so they know which file is being edited. */
  path(): string;
}

const defaultDeps: McpAdminDeps = { load: loadMcpConfig, save: saveMcpConfig, path: getMcpConfigPath };

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

function toView(name: string, c: McpServerConfig): McpServerView {
  return {
    name,
    transport: c.url ? "http" : "stdio",
    ...(c.command ? { command: c.command } : {}),
    args: c.args ?? [],
    ...(c.url ? { url: c.url } : {}),
    ...(c.cwd ? { cwd: c.cwd } : {}),
    envKeys: Object.keys(c.env ?? {}),
    enabled: c.enabled !== false,
    autoApprove: c.autoApprove ?? [],
  };
}

export class McpAdmin {
  constructor(private readonly deps: McpAdminDeps = defaultDeps) {}

  async list(): Promise<McpListResult> {
    const config = await this.deps.load();
    const servers = Object.entries(config.mcpServers)
      .map(([name, c]) => toView(name, c))
      .sort((a, b) => a.name.localeCompare(b.name));
    return { path: this.deps.path(), servers };
  }

  /** Create or update a server. `previousName` renames an existing entry. */
  async save(draft: McpServerDraft, previousName?: string): Promise<McpServerView> {
    const name = draft.name.trim();
    if (!NAME_RE.test(name)) throw new Error("Name must be 1-64 letters, digits, '.', '_' or '-'.");
    const config = await this.deps.load();
    const servers = { ...config.mcpServers };
    const existing = servers[previousName ?? name];
    if (name !== (previousName ?? name) && servers[name]) throw new Error(`A server named "${name}" already exists.`);
    if (previousName && !existing) throw new Error(`No server named "${previousName}".`);

    const next: McpServerConfig = {};
    if (draft.transport === "http") {
      const url = draft.url?.trim() ?? "";
      if (!/^https?:\/\//i.test(url)) throw new Error("URL must start with http:// or https://.");
      next.url = url;
    } else {
      const command = draft.command?.trim() ?? "";
      if (!command) throw new Error("Command is required for a local (stdio) server.");
      next.command = command;
      const args = draft.args.map((a) => a.trim()).filter(Boolean);
      if (args.length > 0) next.args = args;
      if (draft.cwd?.trim()) next.cwd = draft.cwd.trim();
    }

    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(draft.env)) {
      const k = key.trim();
      if (!k) continue;
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`Invalid environment variable name: ${k}`);
      if (value === null) {
        const kept = existing?.env?.[k];
        if (kept !== undefined) env[k] = kept;
      } else {
        env[k] = value;
      }
    }
    if (Object.keys(env).length > 0) next.env = env;
    if (!draft.enabled) next.enabled = false;
    const autoApprove = draft.autoApprove.map((t) => t.trim()).filter(Boolean);
    if (autoApprove.length > 0) next.autoApprove = autoApprove;

    if (previousName && previousName !== name) delete servers[previousName];
    servers[name] = next;
    await this.deps.save({ ...config, mcpServers: servers });
    return toView(name, next);
  }

  async remove(name: string): Promise<void> {
    const config = await this.deps.load();
    if (!config.mcpServers[name]) return;
    const { [name]: _removed, ...rest } = config.mcpServers;
    await this.deps.save({ ...config, mcpServers: rest });
  }

  async setEnabled(name: string, enabled: boolean): Promise<void> {
    const config = await this.deps.load();
    const c = config.mcpServers[name];
    if (!c) throw new Error(`No server named "${name}".`);
    const next = { ...c };
    if (enabled) delete next.enabled;
    else next.enabled = false;
    await this.deps.save({ ...config, mcpServers: { ...config.mcpServers, [name]: next } });
  }

  /** Connect to one server, list its tools, disconnect. Works on disabled entries too. */
  async test(name: string, timeoutMs = 60_000): Promise<McpTestResult> {
    const config = await this.deps.load();
    const c = config.mcpServers[name];
    if (!c) return { ok: false, error: `No server named "${name}".`, tools: [], log: [] };
    const log: string[] = [];
    const t0 = Date.now();
    const mgr = await McpManager.connect({
      config: { mcpServers: { [name]: { ...c, enabled: true } } },
      workspaceRoot: c.cwd ?? os.homedir(),
      timeoutMs,
      onLog: (line) => {
        if (log.length < 200) log.push(line);
      },
    });
    try {
      const status = mgr.statuses[0];
      return {
        ok: status?.connected === true,
        ...(status?.error ? { error: status.error } : {}),
        tools: mgr.tools.map((t) => ({ name: t.name, description: t.description })),
        log,
        ms: Date.now() - t0,
      };
    } finally {
      await mgr.dispose().catch(() => {});
    }
  }
}

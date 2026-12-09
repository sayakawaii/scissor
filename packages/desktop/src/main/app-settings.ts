import { promises as fs } from "node:fs";
import path from "node:path";
import type { AppSettings } from "../shared/bridge.js";

/** Env vars the proxy setting owns; their pre-app values are restored when it's cleared. */
const PROXY_VARS = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY"] as const;
const LOCAL = ["localhost", "127.0.0.1", "::1"];

/**
 * Accept `http://host:port` (an HTTP CONNECT proxy, e.g. a local SSH tunnel).
 * Anything else is refused rather than guessed: Node's env proxy speaks
 * neither SOCKS nor proxy URLs with paths.
 */
export function normalizeProxy(raw: string | undefined): string | undefined {
  const s = raw?.trim();
  if (!s) return undefined;
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    throw new Error(`Not a URL: ${s} (expected http://host:port)`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Unsupported proxy scheme "${url.protocol}" — use an HTTP proxy (http://host:port); SOCKS isn't supported.`);
  }
  if (!url.port) throw new Error("The proxy URL needs a port, e.g. http://127.0.0.1:8899");
  if (url.pathname !== "/" || url.search || url.hash) throw new Error("The proxy URL must not have a path.");
  return `${url.protocol}//${url.username ? `${url.username}:${url.password}@` : ""}${url.host}`;
}

export type ProxyEnvSnapshot = Partial<Record<(typeof PROXY_VARS)[number], string>>;

export function snapshotProxyEnv(env: NodeJS.ProcessEnv): ProxyEnvSnapshot {
  const snap: ProxyEnvSnapshot = {};
  for (const k of PROXY_VARS) if (env[k] !== undefined) snap[k] = env[k];
  return snap;
}

/**
 * Point every child the app spawns (engines, evals, the self-update gate) at
 * `proxy`, or restore the environment the app started with when it's unset.
 * Node only honors HTTPS_PROXY with NODE_USE_ENV_PROXY=1 (see core's proxy.ts).
 */
export function applyProxyEnv(env: NodeJS.ProcessEnv, proxy: string | undefined, original: ProxyEnvSnapshot): void {
  for (const k of PROXY_VARS) {
    if (original[k] === undefined) delete env[k];
    else env[k] = original[k];
  }
  if (!proxy) return;
  env.HTTPS_PROXY = proxy;
  env.HTTP_PROXY = proxy;
  env.NODE_USE_ENV_PROXY = "1";
  const noProxy = new Set((original.NO_PROXY ?? "").split(",").map((s) => s.trim()).filter(Boolean));
  for (const h of LOCAL) noProxy.add(h);
  env.NO_PROXY = [...noProxy].join(",");
}

/** Chromium proxy rules (for `session.setProxy`) equivalent to the env proxy. */
export function chromiumProxyRules(proxy: string | undefined): { mode: "system" } | { mode: "fixed_servers"; proxyRules: string; proxyBypassRules: string } {
  if (!proxy) return { mode: "system" };
  const url = new URL(proxy);
  return { mode: "fixed_servers", proxyRules: `${url.protocol}//${url.host}`, proxyBypassRules: "<local>" };
}

export function parseSettings(raw: unknown): AppSettings {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  let proxy: string | undefined;
  try {
    proxy = typeof o.proxy === "string" ? normalizeProxy(o.proxy) : undefined;
  } catch {
    proxy = undefined;
  }
  return {
    ...(proxy ? { proxy } : {}),
    selfEditEval: o.selfEditEval !== false,
  };
}

/** Main-process settings in userData/settings.json (things the renderer must not decide alone). */
export class SettingsStore {
  private current: AppSettings = parseSettings({});

  constructor(private readonly file: string) {}

  async load(): Promise<AppSettings> {
    try {
      this.current = parseSettings(JSON.parse(await fs.readFile(this.file, "utf8")));
    } catch {
      this.current = parseSettings({});
    }
    return this.current;
  }

  get(): AppSettings {
    return this.current;
  }

  /** Validate and persist; throws a user-facing message on a bad proxy. */
  async update(patch: Partial<AppSettings>): Promise<AppSettings> {
    const next: AppSettings = { ...this.current, ...patch };
    const proxy = normalizeProxy(next.proxy);
    const clean: AppSettings = { ...(proxy ? { proxy } : {}), selfEditEval: next.selfEditEval !== false };
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(this.file, JSON.stringify(clean, null, 2) + "\n", "utf8");
    this.current = clean;
    return clean;
  }
}

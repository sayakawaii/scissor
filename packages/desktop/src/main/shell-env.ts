import { execFile } from "node:child_process";

/**
 * Apps launched from Finder/Dock inherit launchd's minimal environment, not the
 * user's login shell, so `npm`, `git`, `go`... installed via Homebrew/nvm are
 * missing from PATH and every agent command fails. Ask the login shell for its
 * environment once at startup and adopt its PATH.
 */

const START = "__SCISSOR_ENV_START__";
const END = "__SCISSOR_ENV_END__";

export type ExecFn = (
  file: string,
  args: string[],
  opts: { timeout: number; env: NodeJS.ProcessEnv },
) => Promise<string>;

const defaultExec: ExecFn = (file, args, opts) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { ...opts, maxBuffer: 1024 * 1024 }, (err, stdout) =>
      err ? reject(err) : resolve(stdout),
    );
  });

/**
 * Parse `env` output bracketed by markers, so whatever an rc file prints
 * (motd, nvm banners) before or after is ignored. Continuation lines of
 * multi-line values are dropped; only PATH-like variables matter here.
 */
export function parseShellEnv(output: string): Record<string, string> | undefined {
  const start = output.indexOf(START);
  const end = output.indexOf(END, start + START.length);
  if (start === -1 || end === -1) return undefined;
  const env: Record<string, string> = {};
  for (const line of output.slice(start + START.length, end).split(/\r?\n/)) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (m) env[m[1]!] = m[2]!;
  }
  return env;
}

export interface ShellEnvOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exec?: ExecFn;
  timeoutMs?: number;
}

/**
 * Return the login shell's PATH, or undefined when not applicable (Windows,
 * where GUI apps already get the user's PATH) or when the shell misbehaves —
 * a broken rc file must never stop the app from starting.
 */
export async function resolveLoginPath(opts: ShellEnvOptions = {}): Promise<string | undefined> {
  const platform = opts.platform ?? process.platform;
  if (platform === "win32") return undefined;
  const env = opts.env ?? process.env;
  const shell = env.SHELL || (platform === "darwin" ? "/bin/zsh" : "/bin/sh");
  try {
    const out = await (opts.exec ?? defaultExec)(
      shell,
      ["-ilc", `echo ${START}; /usr/bin/env; echo ${END}`],
      { timeout: opts.timeoutMs ?? 5000, env: { ...env, DISABLE_AUTO_UPDATE: "true" } },
    );
    const parsed = parseShellEnv(out);
    return parsed?.PATH && parsed.PATH.length > 0 ? parsed.PATH : undefined;
  } catch {
    return undefined;
  }
}

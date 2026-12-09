/**
 * macOS text-to-speech via the built-in `say` command. The text goes in on
 * stdin (never argv), so replies can't be mistaken for flags and length isn't
 * limited by the command line.
 */
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import type { SpeakOptions, TtsProvider } from "./types.js";

export interface SayVoice {
  name: string;
  /** Locale as `say` prints it, normalized to BCP-47 (e.g. "zh-CN"). */
  locale: string;
}

/**
 * Parse `say -v '?'` output: `Name<spaces>xx_YY<spaces># sample`. Voice names
 * can contain spaces ("Good News"), so the locale column anchors the split.
 */
export function parseSayVoices(stdout: string): SayVoice[] {
  const out: SayVoice[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const m = /^(.+?)\s+([a-z]{2,3}[_-][A-Za-z0-9]+)\s+#/.exec(raw.trimEnd());
    if (m) out.push({ name: m[1]!.trim(), locale: m[2]!.replace("_", "-") });
  }
  return out;
}

/** The voice for a locale: exact match first, then same language; undefined keeps the system default. */
export function voiceForLocale(voices: SayVoice[], locale: string | undefined): string | undefined {
  if (!locale) return undefined;
  const want = locale.toLowerCase();
  const exact = voices.find((v) => v.locale.toLowerCase() === want);
  if (exact) return exact.name;
  const lang = want.split("-")[0];
  return voices.find((v) => v.locale.toLowerCase().split("-")[0] === lang)?.name;
}

type Spawn = (cmd: string, args: string[]) => ChildProcess;

export class MacSayTtsProvider implements TtsProvider {
  readonly name = "say";
  private voices: Promise<SayVoice[]> | undefined;

  constructor(
    private readonly platform: string = process.platform,
    private readonly spawn: Spawn = (cmd, args) => nodeSpawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] }),
  ) {}

  async available(): Promise<boolean> {
    return this.platform === "darwin";
  }

  unavailableReason(): string {
    return "the `say` text-to-speech command only exists on macOS";
  }

  private listVoices(): Promise<SayVoice[]> {
    this.voices ??= new Promise((resolve) => {
      const child = this.spawn("say", ["-v", "?"]);
      let out = "";
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (d: string) => (out += d));
      child.on("error", () => resolve([]));
      child.on("close", () => resolve(parseSayVoices(out)));
      child.stdin?.end();
    });
    return this.voices;
  }

  async speak(text: string, opts: SpeakOptions = {}): Promise<void> {
    const clean = text.trim();
    if (!clean || opts.signal?.aborted) return;
    const voice = voiceForLocale(await this.listVoices(), opts.locale);
    await new Promise<void>((resolve, reject) => {
      const child = this.spawn("say", voice ? ["-v", voice] : []);
      let stderr = "";
      const onAbort = () => child.kill();
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (d: string) => (stderr += d));
      child.on("error", (err) => {
        opts.signal?.removeEventListener("abort", onAbort);
        reject(new Error(`speech synthesis failed: ${err.message}`));
      });
      child.on("close", (code) => {
        opts.signal?.removeEventListener("abort", onAbort);
        if (code === 0 || opts.signal?.aborted) resolve();
        else reject(new Error(`speech synthesis failed: ${stderr.trim() || `say exited with ${code}`}`));
      });
      child.stdin?.end(clean, "utf8");
    });
  }
}

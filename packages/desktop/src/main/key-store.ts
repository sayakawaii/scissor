import { promises as fs } from "node:fs";
import path from "node:path";
import { PROVIDER_ENV_VARS, PROVIDER_IDS, type ProviderId } from "@scissor/core";
import type { KeyStoreStatus } from "../shared/bridge.js";

/** The subset of Electron's `safeStorage` the store needs (injectable for tests). */
export interface Cipher {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(plain: string): Promise<Buffer>;
  decryptStringAsync(encrypted: Buffer): Promise<{ result: string }>;
}

/**
 * Provider API keys encrypted with the OS keychain (macOS Keychain, Windows
 * DPAPI) instead of plaintext config.json. Keys reach the engine only as
 * environment variables of its process, never over IPC to the renderer.
 */
export class KeyStore {
  constructor(
    private readonly file: string,
    private readonly cipher: Cipher,
  ) {}

  async status(): Promise<KeyStoreStatus> {
    const data = await this.read();
    return {
      encryptionAvailable: await this.cipher.isAsyncEncryptionAvailable(),
      providers: PROVIDER_IDS.map((provider) => ({
        provider,
        stored: typeof data[provider] === "string",
        envVar: PROVIDER_ENV_VARS[provider],
      })),
    };
  }

  async set(provider: ProviderId, key: string | null): Promise<void> {
    if (!PROVIDER_IDS.includes(provider)) throw new Error(`unknown provider: ${provider}`);
    const data = await this.read();
    const trimmed = key?.trim();
    if (!trimmed) {
      delete data[provider];
    } else {
      if (!(await this.cipher.isAsyncEncryptionAvailable())) {
        throw new Error(
          "OS encryption is unavailable, so the key was not stored. " +
            `Set ${PROVIDER_ENV_VARS[provider]} or use \`scissor config\` instead.`,
        );
      }
      data[provider] = (await this.cipher.encryptStringAsync(trimmed)).toString("base64");
    }
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(this.file, JSON.stringify(data, null, 2), { mode: 0o600 });
  }

  /** Decrypted keys as engine environment variables; undecryptable entries are skipped. */
  async engineEnv(): Promise<Record<string, string>> {
    if (!(await this.cipher.isAsyncEncryptionAvailable())) return {};
    const data = await this.read();
    const env: Record<string, string> = {};
    for (const provider of PROVIDER_IDS) {
      const enc = data[provider];
      if (typeof enc !== "string") continue;
      try {
        env[PROVIDER_ENV_VARS[provider]] = (await this.cipher.decryptStringAsync(Buffer.from(enc, "base64"))).result;
      } catch {
        /* encrypted under another OS user or machine; treat as absent */
      }
    }
    return env;
  }

  private async read(): Promise<Partial<Record<ProviderId, string>>> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.file, "utf8")) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Partial<Record<ProviderId, string>>)
        : {};
    } catch {
      return {};
    }
  }
}

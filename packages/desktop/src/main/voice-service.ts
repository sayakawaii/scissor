import type { SttProvider, TtsProvider } from "@scissor/cli/host";
import type { VoiceStatus } from "../shared/bridge.js";

/** Whisper's upload limit. */
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

export interface VoiceServiceDeps {
  /** OS recognizer (Windows System.Speech); absent or unavailable elsewhere. */
  stt?: SttProvider;
  tts?: TtsProvider;
  /** Strip markdown/code before speaking (cli's speakableText). */
  speakable(text: string): string;
  fetch: typeof globalThis.fetch;
  /** OpenAI credentials for Whisper; undefined when no key is configured. */
  openai(): Promise<{ apiKey: string; baseURL: string } | undefined>;
}

/** File name with an extension Whisper uses to detect the container format. */
export function audioFileName(mime: string): string {
  const m = mime.toLowerCase();
  if (m.includes("webm")) return "speech.webm";
  if (m.includes("ogg")) return "speech.ogg";
  if (m.includes("mp4") || m.includes("aac") || m.includes("m4a")) return "speech.m4a";
  if (m.includes("mpeg") || m.includes("mp3")) return "speech.mp3";
  if (m.includes("wav")) return "speech.wav";
  throw new Error(`Unsupported audio format: ${mime || "(none)"}`);
}

/** ISO-639-1 language hint for Whisper from a BCP-47 locale ("zh-CN" → "zh"). */
export function whisperLanguage(locale: string | undefined): string | undefined {
  const lang = locale?.trim().split(/[-_]/)[0]?.toLowerCase();
  return lang && /^[a-z]{2}$/.test(lang) ? lang : undefined;
}

/**
 * Voice I/O for the desktop app. Listening with the OS recognizer and speaking
 * happen here in main; Whisper transcribes audio the renderer recorded (the
 * renderer has the microphone via getUserMedia, main has the API key).
 */
export class VoiceService {
  private listening: AbortController | undefined;
  private speaking: AbortController | undefined;

  constructor(private readonly deps: VoiceServiceDeps) {}

  async status(): Promise<VoiceStatus> {
    const [systemStt, tts, openai] = await Promise.all([
      this.deps.stt ? this.deps.stt.available().catch(() => false) : Promise.resolve(false),
      this.deps.tts ? this.deps.tts.available().catch(() => false) : Promise.resolve(false),
      this.deps.openai().catch(() => undefined),
    ]);
    return {
      systemStt,
      ...(!systemStt ? { systemSttReason: this.deps.stt?.unavailableReason() ?? "no OS speech recognizer on this platform" } : {}),
      whisper: openai !== undefined,
      tts,
      ...(tts && this.deps.tts ? { ttsName: this.deps.tts.name } : {}),
    };
  }

  /** One utterance through the OS recognizer. Empty string = nothing heard (or cancelled). */
  async listen(opts: { locale?: string; timeoutSec?: number }, onPartial: (text: string) => void): Promise<string> {
    const stt = this.deps.stt;
    if (!stt || !(await stt.available())) throw new Error(stt?.unavailableReason() ?? "no OS speech recognizer on this platform");
    if (this.listening) throw new Error("Already listening.");
    const ac = new AbortController();
    this.listening = ac;
    await this.stopSpeaking();
    try {
      const r = await stt.listenOnce({
        ...(opts.locale ? { locale: opts.locale } : {}),
        timeoutSec: opts.timeoutSec ?? 15,
        signal: ac.signal,
        onPartial,
      });
      return ac.signal.aborted ? "" : r.text;
    } catch (err) {
      if (ac.signal.aborted) return "";
      throw err;
    } finally {
      if (this.listening === ac) this.listening = undefined;
    }
  }

  cancelListen(): void {
    this.listening?.abort();
  }

  async transcribe(audio: Uint8Array, mime: string, locale?: string): Promise<string> {
    if (audio.byteLength === 0) return "";
    if (audio.byteLength > MAX_AUDIO_BYTES) throw new Error("Recording is too long (over 25 MB).");
    const openai = await this.deps.openai();
    if (!openai) throw new Error("Whisper needs an OpenAI API key (Settings → API keys → gpt).");
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(audio)], { type: mime }), audioFileName(mime));
    form.append("model", "whisper-1");
    form.append("response_format", "json");
    const lang = whisperLanguage(locale);
    if (lang) form.append("language", lang);
    const res = await this.deps.fetch(`${openai.baseURL.replace(/\/+$/, "")}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${openai.apiKey}` },
      body: form,
    });
    const body = await res.text();
    if (!res.ok) {
      let msg = body.slice(0, 300);
      try {
        msg = (JSON.parse(body) as { error?: { message?: string } }).error?.message ?? msg;
      } catch {
        if (/<html/i.test(body)) msg = "the endpoint returned an HTML page (a proxy or firewall block?)";
      }
      throw new Error(`Transcription failed (HTTP ${res.status}): ${msg}`);
    }
    const text = (JSON.parse(body) as { text?: unknown }).text;
    return typeof text === "string" ? text.trim() : "";
  }

  /** Speak a reply, replacing anything still being spoken. Resolves when done or stopped. */
  async speak(text: string, locale?: string): Promise<void> {
    const tts = this.deps.tts;
    if (!tts || !(await tts.available())) throw new Error(tts?.unavailableReason() ?? "no text-to-speech on this platform");
    await this.stopSpeaking();
    const clean = this.deps.speakable(text);
    if (!clean) return;
    const ac = new AbortController();
    this.speaking = ac;
    try {
      await tts.speak(clean, { ...(locale ? { locale } : {}), signal: ac.signal });
    } catch (err) {
      if (!ac.signal.aborted) throw err;
    } finally {
      if (this.speaking === ac) this.speaking = undefined;
    }
  }

  async stopSpeaking(): Promise<void> {
    this.speaking?.abort();
    this.speaking = undefined;
  }

  async dispose(): Promise<void> {
    this.cancelListen();
    await this.stopSpeaking();
    await this.deps.stt?.dispose?.().catch(() => {});
  }
}

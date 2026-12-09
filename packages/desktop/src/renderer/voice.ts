/** Voice input decisions for the renderer. Pure, unit-tested. */
import type { VoiceStatus } from "../shared/bridge.js";

/** "system" = the OS recognizer in main (Windows); "whisper" = record here, transcribe in main. */
export type SttPref = "auto" | "system" | "whisper";

export type SttChoice = { mode: "system" | "whisper" } | { mode: "none"; reason: string };

export function effectiveStt(pref: SttPref, status: VoiceStatus | null): SttChoice {
  if (!status) return { mode: "none", reason: "Checking voice support…" };
  const noWhisper = "Whisper needs an OpenAI API key (Settings → API keys → gpt).";
  const noSystem = status.systemSttReason ?? "The OS speech recognizer isn't available here.";
  if (pref === "system") return status.systemStt ? { mode: "system" } : { mode: "none", reason: noSystem };
  if (pref === "whisper") return status.whisper ? { mode: "whisper" } : { mode: "none", reason: noWhisper };
  if (status.systemStt) return { mode: "system" };
  if (status.whisper) return { mode: "whisper" };
  return { mode: "none", reason: `${noSystem} ${noWhisper}` };
}

/** Add dictated text to what's already typed, with one space between. */
export function appendTranscript(current: string, transcript: string): string {
  const t = transcript.trim();
  if (!t) return current;
  if (!current.trim()) return t;
  return /\s$/.test(current) ? current + t : `${current} ${t}`;
}

/** A MediaRecorder format Whisper accepts; "" lets the browser pick its default. */
export function pickRecorderMime(isTypeSupported: (mime: string) => boolean): string {
  for (const m of ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"]) {
    if (isTypeSupported(m)) return m;
  }
  return "";
}

import type { ApprovalPolicy } from "@scissor/core";
import type { SttPref } from "./voice.js";

/** Renderer preferences, kept in localStorage. */
export interface Preferences {
  approvalPolicy: ApprovalPolicy;
  /** Record a trace for each new session (feeds the Usage page). */
  trace: boolean;
  /** Desktop notifications when a background session needs you or finishes. */
  notifications: boolean;
  /** Dictation engine for the mic button. */
  voiceStt: SttPref;
  /** BCP-47 locale for dictation and speech ("" = system default). */
  voiceLocale: string;
  /** Read each finished reply aloud. */
  speakReplies: boolean;
  /** Send dictated text immediately instead of leaving it in the composer. */
  voiceAutoSend: boolean;
}

const PREFS_KEY = "scissor.prefs";

export function parsePrefs(raw: string | null): Preferences {
  let p: Partial<Preferences> = {};
  try {
    const parsed: unknown = JSON.parse(raw ?? "{}");
    if (parsed && typeof parsed === "object") p = parsed as Partial<Preferences>;
  } catch {
    /* fall back to defaults */
  }
  const policy = p.approvalPolicy;
  const locale = typeof p.voiceLocale === "string" && /^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})*$/.test(p.voiceLocale) ? p.voiceLocale : "";
  return {
    approvalPolicy: policy === "confirm-each" || policy === "auto" ? policy : "plan-gate",
    trace: p.trace !== false,
    notifications: p.notifications !== false,
    voiceStt: p.voiceStt === "system" || p.voiceStt === "whisper" ? p.voiceStt : "auto",
    voiceLocale: locale,
    speakReplies: p.speakReplies === true,
    voiceAutoSend: p.voiceAutoSend === true,
  };
}

export function loadPrefs(): Preferences {
  return parsePrefs(localStorage.getItem(PREFS_KEY));
}

export function savePrefs(p: Preferences): void {
  localStorage.setItem(PREFS_KEY, JSON.stringify(p));
}

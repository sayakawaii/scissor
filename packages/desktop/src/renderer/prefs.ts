import type { ApprovalPolicy } from "@scissor/core";

/** Renderer preferences, kept in localStorage. */
export interface Preferences {
  approvalPolicy: ApprovalPolicy;
  /** Record a trace for each new session (feeds the Usage page). */
  trace: boolean;
  /** Desktop notifications when a background session needs you or finishes. */
  notifications: boolean;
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
  return {
    approvalPolicy: policy === "confirm-each" || policy === "auto" ? policy : "plan-gate",
    trace: p.trace !== false,
    notifications: p.notifications !== false,
  };
}

export function loadPrefs(): Preferences {
  return parsePrefs(localStorage.getItem(PREFS_KEY));
}

export function savePrefs(p: Preferences): void {
  localStorage.setItem(PREFS_KEY, JSON.stringify(p));
}

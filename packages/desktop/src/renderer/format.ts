/** Display formatting shared by the insight pages. Pure, unit-tested. */

export function fmtUsd(usd: number, partial = false): string {
  const s = usd === 0 ? "$0" : usd < 0.01 ? "<$0.01" : `$${usd.toFixed(usd < 10 ? 2 : 0)}`;
  return partial ? `≥${s}` : s;
}

export function fmtTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function fmtDuration(ms: number | undefined): string {
  if (ms === undefined) return "—";
  if (ms < 1000) return `${ms}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function fmtPercent(rate: number): string {
  return `${Math.round(rate * 100)}%`;
}

export function baseName(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() ?? p;
}

/** Bar heights (0-100) relative to the largest value; all zero stays zero. */
export function barHeights(values: number[]): number[] {
  const max = Math.max(0, ...values);
  return values.map((v) => (max > 0 ? Math.max(v > 0 ? 3 : 0, Math.round((v / max) * 100)) : 0));
}

/** Parse "a, b c" style lists from a text field. */
export function splitList(s: string): string[] {
  return s
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

/**
 * Split a command-line args field into argv. Supports double/single quotes so
 * paths with spaces survive; refuses an unterminated quote rather than guessing.
 */
export function parseArgs(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let has = false;
  for (const ch of s) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) out.push(cur);
      cur = "";
      has = false;
    } else {
      cur += ch;
    }
  }
  if (quote) throw new Error("Unterminated quote in arguments.");
  if (has || cur) out.push(cur);
  return out;
}

/** Inverse of parseArgs for showing stored args in the edit field. */
export function formatArgs(args: string[]): string {
  return args.map((a) => (a === "" || /[\s"']/.test(a) ? (a.includes('"') ? `'${a}'` : `"${a}"`) : a)).join(" ");
}

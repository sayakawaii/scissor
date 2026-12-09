/**
 * Library entry (`@scissor/cli/insights`) for reading session traces outside
 * the terminal, e.g. the desktop app's usage page. The trace format stays a
 * CLI concern; this module only re-exports and summarizes it.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { aggregateTrace, readTraceFile, type TraceReport } from "./trace-report.js";

export { aggregateTrace, priceFor, readTraceFile } from "./trace-report.js";
export type { ModelTokens, ToolStat, TraceReport } from "./trace-report.js";
export { experienceReportFromDir, experienceReportFromFile } from "./experience-report.js";
export type { ExperienceReport, OptionStat } from "@scissor/core";

/** One trace, reduced to what a list row needs. */
export interface TraceSummary {
  /** Trace file name without `.jsonl`; also the session id for new traces. */
  id: string;
  startedAt?: string;
  durationMs?: number;
  workspaceRoot?: string;
  model?: string;
  turns: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  costPartial: boolean;
  toolCalls: number;
  toolErrors: number;
  verifyFailures: number;
}

export function summarizeReport(id: string, r: TraceReport): TraceSummary {
  return {
    id,
    ...(r.startedAt ? { startedAt: r.startedAt } : {}),
    ...(r.durationMs !== undefined ? { durationMs: r.durationMs } : {}),
    ...(r.workspaceRoot ? { workspaceRoot: r.workspaceRoot } : {}),
    ...(r.model ? { model: r.model } : {}),
    turns: r.turns,
    promptTokens: r.promptTokens,
    completionTokens: r.completionTokens,
    costUsd: r.costUsd,
    costPartial: r.costPartial,
    toolCalls: r.toolCalls,
    toolErrors: r.toolErrors,
    verifyFailures: r.verifyFailures,
  };
}

/** Accept only bare trace ids, so a caller can't read files outside `dir`. */
export function isTraceId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) && !id.includes("..");
}

/** Summaries of the newest `limit` traces in `dir`, newest first. Unreadable files are skipped. */
export async function summarizeTraces(dir: string, limit = 200): Promise<TraceSummary[]> {
  const entries = await fs.readdir(dir).catch(() => [] as string[]);
  const ids = entries
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => f.slice(0, -".jsonl".length))
    .filter(isTraceId);
  const withTime = await Promise.all(
    ids.map(async (id) => ({ id, mtime: (await fs.stat(path.join(dir, `${id}.jsonl`)).catch(() => undefined))?.mtimeMs ?? 0 })),
  );
  withTime.sort((a, b) => b.mtime - a.mtime);
  const out: TraceSummary[] = [];
  for (const { id } of withTime) {
    if (out.length >= limit) break;
    try {
      const events = await readTraceFile(path.join(dir, `${id}.jsonl`));
      if (events.length > 0) out.push(summarizeReport(id, aggregateTrace(events)));
    } catch {
      /* skip unreadable trace */
    }
  }
  return out;
}

/** Full report for one trace id, or undefined if it doesn't exist. */
export async function traceReport(dir: string, id: string): Promise<TraceReport | undefined> {
  if (!isTraceId(id)) return undefined;
  try {
    const events = await readTraceFile(path.join(dir, `${id}.jsonl`));
    return events.length > 0 ? aggregateTrace(events) : undefined;
  } catch {
    return undefined;
  }
}

export interface DailyUsage {
  /** Local calendar day, YYYY-MM-DD. */
  day: string;
  sessions: number;
  costUsd: number;
  tokens: number;
}

/** Bucket summaries by local day, oldest first, filling empty days in the span. */
export function dailyUsage(summaries: TraceSummary[], days = 14, now = new Date()): DailyUsage[] {
  const key = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const buckets = new Map<string, DailyUsage>();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    buckets.set(key(d), { day: key(d), sessions: 0, costUsd: 0, tokens: 0 });
  }
  for (const s of summaries) {
    if (!s.startedAt) continue;
    const b = buckets.get(key(new Date(s.startedAt)));
    if (!b) continue;
    b.sessions += 1;
    b.costUsd += s.costUsd;
    b.tokens += s.promptTokens + s.completionTokens;
  }
  return [...buckets.values()];
}

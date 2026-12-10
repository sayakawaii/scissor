import type { TodoItem } from "./types.js";

/**
 * System reminders: short, situational nudges appended to the last tool result
 * of a turn.
 *
 * Some failure modes are invisible from inside a single tool call. An agent that
 * has failed the same operation four different ways cannot see the pattern; one
 * that has edited nine files without running a check does not notice; one that
 * built a task list and then stopped touching it has quietly lost the thread.
 * Each of those is obvious from a handful of per-run counters.
 *
 * They ride along on the last tool result rather than arriving as a new message:
 * that keeps the transcript's tool_call/tool_result pairing valid, costs no
 * extra round trip, and lands the nudge exactly where the model is already
 * reading.
 */

export interface ReminderContext {
  /** Name of the tool whose result the reminders will be attached to. */
  tool: string;
  /** Whether that call failed. */
  failed: boolean;
  /** Total tool calls so far this run. */
  totalCalls: number;
  /** Calls per tool name so far this run. */
  toolCounts: ReadonlyMap<string, number>;
  /**
   * Consecutive failed calls of `tool`, counting the one that just finished. A
   * success resets it, so this measures a live streak rather than a total.
   */
  consecutiveFailures: number;
  /** Current task list. */
  todos: readonly TodoItem[];
  /** Tool calls since the task list was last written. */
  callsSinceTodoWrite: number;
  /** Files edited since verification last ran. */
  unverifiedEdits: number;
  /** Current turn and the run's turn cap (absent outside a run). */
  turn?: number;
  maxTurns?: number;
  /** Turns since the project's tests last passed after an edit, while still green. */
  turnsSinceGreen?: number;
  /** The test command that passed. */
  greenCommand?: string;
  /** A file this run created that the last (failed) shell command ran. */
  scratchFile?: string;
}

export interface Reminder {
  name: string;
  /** Cheap gate so `generate` only runs when the situation applies. */
  shouldTrigger(ctx: ReminderContext): boolean;
  generate(ctx: ReminderContext): string | undefined;
}

/** Failed attempts at one tool before we suggest changing approach. */
const FAILURE_STREAK = 3;

/** Tool calls with an untouched task list before we mention it. */
const STALE_TODO_CALLS = 15;

/** Unverified edits before we suggest running the project's checks. */
const UNVERIFIED_EDITS = 5;

/**
 * Repeated failures of the same tool, however the arguments differ. This is the
 * complement to the oscillation guard, which only blocks byte-identical repeats
 * and so never sees an agent failing the same operation four different ways.
 */
const consecutiveFailuresReminder: Reminder = {
  name: "consecutive-failures",
  shouldTrigger(ctx) {
    return ctx.failed && ctx.consecutiveFailures >= FAILURE_STREAK;
  },
  generate(ctx) {
    return (
      `${ctx.consecutiveFailures} consecutive ${ctx.tool} calls have failed. ` +
      `Stop varying the arguments and change approach: re-read the error text, ` +
      `verify your assumptions about the file or command, or use a different tool. ` +
      `If you are stuck, say so and ask rather than continuing to retry.`
    );
  },
};

/** A task list with pending work but nothing marked as being worked on. */
const idleTodoReminder: Reminder = {
  name: "todo-idle",
  shouldTrigger(ctx) {
    return (
      ctx.todos.some((t) => t.status === "pending") &&
      !ctx.todos.some((t) => t.status === "in_progress")
    );
  },
  generate(ctx) {
    const pending = ctx.todos.filter((t) => t.status === "pending").length;
    return (
      `Your task list has ${pending} pending task(s) and none in progress. ` +
      `Mark the one you are working on as in_progress with todo_write.`
    );
  },
};

/** Unfinished tasks that have not been updated in a long while. */
const staleTodoReminder: Reminder = {
  name: "todo-stale",
  shouldTrigger(ctx) {
    return (
      ctx.callsSinceTodoWrite >= STALE_TODO_CALLS &&
      ctx.todos.some((t) => t.status === "pending" || t.status === "in_progress")
    );
  },
  generate(ctx) {
    return (
      `You have not updated your task list in ${ctx.callsSinceTodoWrite} tool calls, ` +
      `and tasks remain unfinished. Mark what you have completed and set the current ` +
      `task in_progress so the list reflects reality.`
    );
  },
};

/** Edits piling up without the project's own checks having run. */
const unverifiedEditsReminder: Reminder = {
  name: "unverified-edits",
  shouldTrigger(ctx) {
    return ctx.unverifiedEdits >= UNVERIFIED_EDITS;
  },
  generate(ctx) {
    return (
      `You have edited ${ctx.unverifiedEdits} file(s) without verifying them. ` +
      `Run the project's checks now (the diagnostics tool, or its test command via ` +
      `run_shell) instead of stacking more edits on unverified ones.`
    );
  },
};

/** Turns after a green test run before we ask whether the work is done. */
const POST_GREEN_TURNS = [4, 8];

/**
 * The run's turn budget is invisible to the model, so at the cap it is cut off
 * mid-action with no summary and scratch files left behind. Warn once with room
 * to wrap up, and again when only the final turn remains.
 */
const turnBudgetReminder: Reminder = {
  name: "turn-budget",
  shouldTrigger(ctx) {
    if (ctx.turn === undefined || ctx.maxTurns === undefined) return false;
    const left = ctx.maxTurns - ctx.turn;
    return left === 1 || left === wrapUpTurns(ctx.maxTurns);
  },
  generate(ctx) {
    const left = ctx.maxTurns! - ctx.turn!;
    if (left === 1) {
      return (
        `Your next turn is the last one in this run. Reply with your final summary ` +
        `(what is done, what is not, how it was verified) instead of calling more tools.`
      );
    }
    return (
      `${left} turns remain in this run (turn ${ctx.turn} of ${ctx.maxTurns}). Wrap up: ` +
      `get the work into a correct, tested state, remove scratch files you created, ` +
      `and finish with a summary. Unfinished work can continue in a follow-up.`
    );
  },
};

function wrapUpTurns(maxTurns: number): number {
  return Math.max(2, Math.round(maxTurns * 0.2));
}

/**
 * Past the point where the project's tests went green, models tend to keep
 * inventing verification — bespoke stress scripts, differential runs against a
 * third-party implementation — and can "fix" correct code toward the wrong
 * oracle. Ask, a few turns in, whether the request is already met.
 */
const postGreenReminder: Reminder = {
  name: "post-green",
  shouldTrigger(ctx) {
    return ctx.turnsSinceGreen !== undefined && POST_GREEN_TURNS.includes(ctx.turnsSinceGreen);
  },
  generate(ctx) {
    return (
      `The project's tests passed ${ctx.turnsSinceGreen} turns ago (\`${ctx.greenCommand}\`) ` +
      `and you are still working. If the request is satisfied, stop and give your final ` +
      `summary now. Keep any further checking brief, treat the task's own spec as the ` +
      `authority (don't change specified behavior to match another implementation), ` +
      `and remove scratch files you created.`
    );
  },
};

/** Failures of a self-written check before we point at the check itself. */
const SCRATCH_FAILURES = 2;

function scratchLoop(ctx: ReminderContext): boolean {
  return (
    ctx.tool === "run_shell" &&
    ctx.failed &&
    ctx.consecutiveFailures >= SCRATCH_FAILURES &&
    ctx.scratchFile !== undefined &&
    ctx.turnsSinceGreen !== undefined
  );
}

/**
 * A check script the agent wrote this run keeps failing while the project's own
 * tests pass. The generic "change approach" advice keeps it debugging the check;
 * name the likelier culprit and offer the exit.
 */
const scratchLoopReminder: Reminder = {
  name: "scratch-loop",
  shouldTrigger: scratchLoop,
  generate(ctx) {
    return (
      `${ctx.consecutiveFailures} runs of your own scratch check (\`${ctx.scratchFile}\`) have ` +
      `failed while the project's tests pass (\`${ctx.greenCommand}\`). A check you wrote ` +
      `this run is as likely to be wrong as the code. Unless you can name the spec rule the ` +
      `code breaks, delete the check and finish.`
    );
  },
};

/** Reminders that steer a run toward finishing; `SCISSOR_NO_CONVERGE=1` drops them. */
export const CONVERGENCE_REMINDERS: readonly string[] = ["turn-budget", "post-green", "scratch-loop"];

/** The reminders enabled by default, in the order they are reported. */
export function defaultReminders(): Reminder[] {
  return [
    consecutiveFailuresReminder,
    idleTodoReminder,
    staleTodoReminder,
    unverifiedEditsReminder,
    turnBudgetReminder,
    postGreenReminder,
    scratchLoopReminder,
  ];
}

/** Commands that run a project's tests (as opposed to ad-hoc scripts). */
const TEST_COMMAND =
  /(\btest\b|\btests\b|\.test\.|\.spec\.|\bjest\b|\bvitest\b|\bmocha\b|\bpytest\b|\bunittest\b|\bgo\s+test\b|\bcargo\s+test\b)/i;

export function isTestCommand(command: string): boolean {
  return TEST_COMMAND.test(command);
}

/**
 * Evaluate reminders and render the ones that fire as a single block, or an
 * empty string when none apply. A misbehaving reminder is skipped rather than
 * allowed to break the turn.
 */
export function renderReminders(reminders: readonly Reminder[], ctx: ReminderContext): string {
  const fired: string[] = [];
  for (const reminder of reminders) {
    try {
      if (!reminder.shouldTrigger(ctx)) continue;
      const text = reminder.generate(ctx);
      if (text?.trim()) fired.push(text.trim());
    } catch {
      /* a reminder is advisory; never let it break the run */
    }
  }
  if (fired.length === 0) return "";
  const body = fired.map((t) => `- ${t}`).join("\n");
  return `\n\n[system-reminder]\n${body}`;
}

/** Per-run counters the reminder context is built from. */
export class ReminderTracker {
  private readonly counts = new Map<string, number>();
  private readonly streaks = new Map<string, number>();
  private total = 0;
  private sinceTodoWrite = 0;
  private unverifiedAnon = 0;
  private readonly unverifiedFiles = new Set<string>();
  private turn?: number;
  private maxTurns?: number;
  private edited = false;
  private green?: { turn: number; command: string };
  private readonly created = new Set<string>();
  private scratchFile?: string;

  /** A new run (user request) began: turn, green and created-file state are per-run. */
  startRun(): void {
    this.turn = undefined;
    this.maxTurns = undefined;
    this.edited = false;
    this.green = undefined;
    this.created.clear();
    this.scratchFile = undefined;
  }

  /** The agent created a new file this run. */
  noteCreated(file: string): void {
    const base = file.replace(/\\/g, "/").split("/").pop();
    if (base) this.created.add(base);
  }

  /** A new turn of a run with the given cap started. */
  noteTurn(turn: number, maxTurns: number): void {
    this.turn = turn;
    this.maxTurns = maxTurns;
  }

  /**
   * A shell command finished. A passing test run after this run's edits starts
   * a green streak; a failing one ends it. Other commands don't affect it.
   */
  noteCommand(command: string, ok: boolean): void {
    this.scratchFile = ok ? undefined : [...this.created].find((f) => command.includes(f));
    if (!isTestCommand(command)) return;
    if (!ok) {
      this.green = undefined;
      return;
    }
    this.noteVerified();
    if (this.edited && !this.green && this.turn !== undefined) {
      this.green = { turn: this.turn, command: command.length > 80 ? `${command.slice(0, 77)}...` : command };
    }
  }

  /** Record a finished tool call. */
  record(tool: string, failed: boolean): void {
    this.total += 1;
    this.sinceTodoWrite += 1;
    this.counts.set(tool, (this.counts.get(tool) ?? 0) + 1);
    this.streaks.set(tool, failed ? (this.streaks.get(tool) ?? 0) + 1 : 0);
  }

  /** The task list was written, so the staleness clock restarts. */
  noteTodoWrite(): void {
    this.sinceTodoWrite = 0;
  }

  /** A file was edited; repeated edits to one file count once. */
  noteEdit(file?: string): void {
    if (file) this.unverifiedFiles.add(file.replace(/\\/g, "/").replace(/^\.\//, ""));
    else this.unverifiedAnon += 1;
    this.edited = true;
  }

  noteVerified(): void {
    this.unverifiedAnon = 0;
    this.unverifiedFiles.clear();
  }

  context(tool: string, failed: boolean, todos: readonly TodoItem[]): ReminderContext {
    return {
      tool,
      failed,
      totalCalls: this.total,
      toolCounts: this.counts,
      consecutiveFailures: this.streaks.get(tool) ?? 0,
      todos,
      callsSinceTodoWrite: this.sinceTodoWrite,
      unverifiedEdits: this.unverifiedAnon + this.unverifiedFiles.size,
      ...(this.turn !== undefined && this.maxTurns !== undefined
        ? { turn: this.turn, maxTurns: this.maxTurns }
        : {}),
      ...(this.green && this.turn !== undefined
        ? { turnsSinceGreen: this.turn - this.green.turn, greenCommand: this.green.command }
        : {}),
      ...(this.scratchFile ? { scratchFile: this.scratchFile } : {}),
    };
  }

  reset(): void {
    this.counts.clear();
    this.streaks.clear();
    this.total = 0;
    this.sinceTodoWrite = 0;
    this.unverifiedAnon = 0;
    this.unverifiedFiles.clear();
    this.startRun();
  }
}

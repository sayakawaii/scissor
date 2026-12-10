import { input } from "@inquirer/prompts";
import {
  loadSession,
  probeDocker,
  probeWsl,
  type ApprovalPolicy,
  type ProviderId,
  type RunResult,
  type SessionData,
} from "@scissor/core";
import {
  banner,
  createSession,
  friendlyError,
  makeCallbacks,
  persistSession,
  TurnRenderer,
  type Session,
} from "../session.js";
import { RESTART_EXIT_CODE } from "../self/repo.js";
import { theme } from "../ui/render.js";
import { resolveVoiceEngine } from "../voice/index.js";
import { VoiceController } from "../voice/controller.js";

export interface ChatOptions {
  provider?: ProviderId;
  /** Pin a specific model for this session, overriding config defaults. */
  model?: string;
  approvalPolicy?: ApprovalPolicy;
  chatOnly?: boolean;
  /** Resume a saved session by id or file path. */
  resume?: string;
  /** Disable the automated verification closed-loop. */
  noVerify?: boolean;
  /** Enforce test-first (TDD) coding. */
  tdd?: boolean;
  /** Lead clearly ambiguous requests with a clarifying question. */
  clarify?: boolean;
  /** Connect configured MCP servers. */
  mcp?: boolean;
  /** Enable the heuristic model router (cheap/strong tiers). */
  router?: boolean;
  /** Write a structured JSONL trace of the session. */
  trace?: boolean;
}

/**
 * Interactive prompts (plan approval, ask_user) can only work with a real TTY.
 * Skip them under --auto or when stdin isn't a TTY (piped/headless), so those
 * runs never hang waiting for input that can't arrive.
 */
function isNonInteractive(policy?: ApprovalPolicy): boolean {
  return policy === "auto" || !process.stdin.isTTY;
}

async function resolveResume(resume?: string): Promise<SessionData | undefined> {
  if (!resume) return undefined;
  try {
    return await loadSession(resume);
  } catch (err) {
    process.stderr.write(theme.warn(`Could not load session "${resume}": ${(err as Error).message}\n`));
    return undefined;
  }
}

/** One-shot: run a single prompt and exit. */
export async function runOneShot(prompt: string, opts: ChatOptions): Promise<number> {
  let session: Session;
  try {
    session = await createSession({ ...opts, resume: await resolveResume(opts.resume) });
  } catch (err) {
    process.stderr.write(theme.err(friendlyError(err)) + "\n");
    return 1;
  }
  if (!session.data.goal) session.data.goal = prompt;

  const renderer = new TurnRenderer();
  const controller = new AbortController();
  const onSigint = () => controller.abort();
  process.on("SIGINT", onSigint);
  try {
    session.tracer?.record("user", { prompt });
    const cbOpts = { nonInteractive: isNonInteractive(session.data.approvalPolicy) };
    const result = await session.agent.run(
      prompt,
      makeCallbacks(renderer, session.tracer, cbOpts),
      controller.signal,
    );
    renderer.finish();
    await persistSession(session).catch(() => {});
    if (result.aborted) {
      process.stdout.write(theme.warn("\nAborted.\n"));
      return 130;
    }
    return 0;
  } catch (err) {
    renderer.finish();
    process.stderr.write("\n" + theme.err(friendlyError(err)) + "\n");
    return 1;
  } finally {
    process.off("SIGINT", onSigint);
    await session.mcp?.dispose().catch(() => {});
    session.tracer?.close();
  }
}

/** Interactive REPL loop. */
export async function runRepl(opts: ChatOptions): Promise<number> {
  let session: Session;
  try {
    session = await createSession({ ...opts, resume: await resolveResume(opts.resume) });
  } catch (err) {
    process.stderr.write(theme.err(friendlyError(err)) + "\n");
    process.stderr.write(theme.dim("Run `scissor config` to set up an API key.\n"));
    return 1;
  }

  printHeader(session, false);
  return replLoop(session, { persist: true });
}

/**
 * Hidden supervised-agent mode: resume a session, run self-edit REPL, persist
 * after every turn, and exit with code 75 when a restart is requested so the
 * supervisor can verify + reload.
 */
export async function runAgentChild(sessionPath: string): Promise<number> {
  let resume: SessionData | undefined;
  try {
    resume = await loadSession(sessionPath);
  } catch {
    resume = undefined;
  }

  let session: Session;
  try {
    session = await createSession({ selfEdit: true, resume });
  } catch (err) {
    process.stderr.write(theme.err(friendlyError(err)) + "\n");
    return 1;
  }
  // Ensure the session id/path stays stable across restarts.
  if (resume) session.data = resume;

  printHeader(session, true);
  return replLoop(session, { persist: true, selfEdit: true });
}

interface LoopOptions {
  persist: boolean;
  selfEdit?: boolean;
}

async function replLoop(session: Session, loopOpts: LoopOptions): Promise<number> {
  try {
    return await replLoopInner(session, loopOpts);
  } finally {
    await session.mcp?.dispose().catch(() => {});
    session.tracer?.close();
  }
}

function createVoiceController(session: Session): VoiceController {
  const v = session.config.voice ?? {};
  return new VoiceController({
    engine: resolveVoiceEngine(v),
    locale: v.locale,
    speakReplies: v.speakReplies ?? true,
    timeoutSec: v.listenTimeoutSec ?? 10,
  });
}

/** Run one agent turn for `prompt`. Returns an exit code to break the loop, or the result. */
async function runAgentTurn(
  session: Session,
  prompt: string,
  loopOpts: LoopOptions,
): Promise<{ exitCode?: number; result?: RunResult }> {
  const renderer = new TurnRenderer();
  const controller = new AbortController();
  const onSigint = () => controller.abort();
  process.on("SIGINT", onSigint);
  try {
    session.tracer?.record("user", { prompt });
    const result = await session.agent.run(
      prompt,
      makeCallbacks(renderer, session.tracer, {
        nonInteractive: isNonInteractive(session.data.approvalPolicy),
      }),
      controller.signal,
    );
    renderer.finish();
    if (loopOpts.persist) await persistSession(session).catch(() => {});

    if (result.restartRequested) {
      process.stdout.write(
        theme.brand(`\n[scissor] restart requested: ${result.restartRequested.reason}\n`),
      );
      process.stdout.write(theme.dim("Handing off to supervisor for verification...\n"));
      return { exitCode: RESTART_EXIT_CODE };
    }
    if (result.aborted) process.stdout.write(theme.warn("(interrupted)\n"));
    if (result.turnLimit) {
      process.stdout.write(theme.dim(`(turn limit reached after ${result.turns} turns; say "continue" to keep going)\n`));
    }
    return { result };
  } catch (err) {
    renderer.finish();
    process.stderr.write("\n" + theme.err(friendlyError(err)) + "\n");
    return {};
  } finally {
    process.off("SIGINT", onSigint);
  }
}

async function replLoopInner(session: Session, loopOpts: LoopOptions): Promise<number> {
  const voiceEnabled = session.config.voice?.enabled !== false;
  const voice = createVoiceController(session);
  try {
    return await voiceAwareLoop(session, loopOpts, voice, voiceEnabled);
  } finally {
    // Tear down any long-lived recognition process on every exit path.
    await voice.dispose();
  }
}

async function voiceAwareLoop(
  session: Session,
  loopOpts: LoopOptions,
  voice: VoiceController,
  voiceEnabled: boolean,
): Promise<number> {
  for (;;) {
    let prompt: string;

    if (voice.continuous) {
      // Spoken conversation: the next turn's prompt comes from the microphone.
      const heard = await voice.listen();
      if (!heard) continue;
      if (voice.shouldStop(heard)) {
        voice.setContinuous(false);
        process.stdout.write(theme.ok("Voice mode OFF.\n"));
        continue;
      }
      prompt = heard;
    } else {
      let line: string;
      try {
        line = await input({ message: theme.user("you ›") });
      } catch {
        process.stdout.write("\n" + theme.dim("Bye.\n"));
        if (loopOpts.persist) await persistSession(session).catch(() => {});
        return 0;
      }
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;

      if (trimmed.startsWith("/")) {
        const [name] = trimmed.slice(1).split(/\s+/);
        if (name === "voice") {
          if (!voiceEnabled) {
            process.stdout.write(theme.warn("Voice is disabled in config (voice.enabled=false).\n"));
            continue;
          }
          const listenNow = await voice.handleCommand(trimmed);
          if (!listenNow) continue;
          const heard = await voice.listen();
          if (!heard) continue;
          if (voice.shouldStop(heard)) {
            voice.setContinuous(false);
            process.stdout.write(theme.ok("Voice mode OFF.\n"));
            continue;
          }
          prompt = heard;
        } else {
          const done = await handleSlash(trimmed, session);
          if (done === "exit") {
            if (loopOpts.persist) await persistSession(session).catch(() => {});
            process.stdout.write(theme.dim("Bye.\n"));
            return 0;
          }
          continue;
        }
      } else {
        prompt = trimmed;
      }
    }

    const { exitCode, result } = await runAgentTurn(session, prompt, loopOpts);
    if (exitCode !== undefined) return exitCode;
    if (result && !result.aborted) await voice.speak(result.finalText);
  }
}

function printHeader(session: Session, selfEdit: boolean): void {
  process.stdout.write(banner() + "\n");
  const modeTag = selfEdit
    ? theme.brand(` · self-edit (gen ${session.data.generation})`)
    : "";
  process.stdout.write(
    theme.dim(
      `provider: ${session.providerId} · model: ${session.model} · cwd: ${session.workspaceRoot}`,
    ) + modeTag + "\n",
  );
  process.stdout.write(theme.dim("Type your request. /help for commands, /exit to quit.\n"));
  void announceSandbox(session);
}

/**
 * Report the sandbox at startup, and probe the backend so an unusable one is
 * discovered here rather than on the agent's first command. Deliberately loud:
 * a user who asked for isolation must never be left believing they have it.
 */
async function announceSandbox(session: Session): Promise<void> {
  const backend = session.sandbox.backend;
  if (backend === "none") return;
  const status = backend === "docker"
    ? await probeDocker()
    : await probeWsl(session.sandbox.wslDistro);
  if (status.ok) {
    process.stdout.write(
      theme.ok(`sandbox: ${backend} active`) +
        theme.dim(status.detail ? ` (${status.detail})` : "") + "\n",
    );
    return;
  }
  process.stderr.write(
    theme.err(`sandbox: ${backend} was requested but is NOT usable`) +
      theme.dim(` — ${status.detail}`) + "\n" +
      theme.warn(
        `Shell commands will be refused rather than run unsandboxed. ` +
          `Fix the backend or unset SCISSOR_SANDBOX to run on the host.`,
      ) + "\n",
  );
}

async function handleSlash(cmd: string, session: Session): Promise<"exit" | "continue"> {
  const [name] = cmd.slice(1).split(/\s+/);
  switch (name) {
    case "exit":
    case "quit":
    case "q":
      return "exit";
    case "reset":
      session.agent.reset();
      process.stdout.write(theme.ok("Conversation reset.\n"));
      return "continue";
    case "compact": {
      const renderer = new TurnRenderer();
      const did = await session.agent.compact({ onCompact: renderer.onCompact });
      renderer.finish();
      if (!did) process.stdout.write(theme.dim("Nothing to compact yet.\n"));
      await persistSession(session).catch(() => {});
      return "continue";
    }
    case "scratchpad":
    case "sp": {
      const s = session.agent.getScratchpad();
      const lines: string[] = [];
      if (s.goal) lines.push(`  goal:      ${s.goal}`);
      if (s.nextStep) lines.push(`  next step: ${s.nextStep}`);
      if (s.lastError) lines.push(`  last error:${s.lastError}`);
      if (s.files?.length) lines.push(`  files:     ${s.files.join(", ")}`);
      if (s.notes?.length) {
        lines.push("  notes:");
        for (const n of s.notes) lines.push(`    - ${n}`);
      }
      process.stdout.write(
        lines.length > 0
          ? theme.bold("Working memory:\n") + theme.dim(lines.join("\n")) + "\n"
          : theme.dim("Scratchpad is empty.\n"),
      );
      return "continue";
    }
    case "todos":
    case "todo": {
      const marks = { pending: "[ ]", in_progress: "[~]", completed: "[x]", cancelled: "[-]" };
      const todos = session.agent.getTodos();
      process.stdout.write(
        todos.length > 0
          ? theme.bold("Task list:\n") +
              theme.dim(todos.map((t) => `  ${marks[t.status]} ${t.content}`).join("\n")) +
              "\n"
          : theme.dim("Task list is empty.\n"),
      );
      return "continue";
    }
    case "remember": {
      const fact = cmd.slice(1).replace(/^remember\s*/, "").trim();
      if (!fact) {
        process.stdout.write(theme.warn("Usage: /remember <fact to save>\n"));
        return "continue";
      }
      const renderer = new TurnRenderer();
      const result = await session.agent.runTool("remember", { fact }, makeCallbacks(renderer, session.tracer));
      renderer.finish();
      process.stdout.write((result.isError ? theme.err : theme.ok)(result.content) + "\n");
      return "continue";
    }
    case "help":
      process.stdout.write(
        [
          theme.bold("Commands:"),
          "  /help              show this help",
          "  /reset             clear conversation history",
          "  /compact           summarize the conversation so far to save context",
          "  /scratchpad        show the agent's working-memory scratchpad",
          "  /todos             show the agent's task list",
          "  /remember <fact>   save a durable fact to long-term memory",
          "  /voice             spoken conversation (say \"stop\" to end); /voice once",
          "                     /voice lang <locale> · /voice say <text> · /voice status",
          "  /info              show provider and workspace info",
          "  /exit              quit",
          "",
          theme.dim("Just type normally to talk to the agent."),
          "",
        ].join("\n"),
      );
      return "continue";
    case "info":
      process.stdout.write(
        theme.dim(
          `provider: ${session.providerId} · model: ${session.model} · cwd: ${session.workspaceRoot} · session: ${session.data.id}\n`,
        ),
      );
      return "continue";
    default:
      process.stdout.write(theme.warn(`Unknown command: ${cmd}. Try /help.\n`));
      return "continue";
  }
}

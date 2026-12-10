/**
 * The engine protocol spoken over `scissor serve --stdio`.
 *
 * One engine process hosts exactly one session. The host (GUI) drives it with
 * requests (`EngineMethods`); the engine streams progress as `event`
 * notifications and calls back into the host (`HostMethods`) whenever the
 * agent needs a human decision. Type-only imports keep this module free of
 * runtime dependencies so it can be shared with a renderer process.
 */
import type { CompactionInfo, PlanDecision } from "../agent.js";
import type { OperatingPoint } from "../experience/estimator.js";
import type { SandboxBackend } from "../sandbox/policy.js";
import type {
  ApprovalDecision,
  ApprovalPolicy,
  Message,
  ProviderId,
  Scratchpad,
  TodoItem,
  ToolCall,
  ToolPreview,
  ToolResult,
  Usage,
  VerificationResult,
} from "../types.js";

/** Bumped on any incompatible change to the methods or event shapes below. */
export const PROTOCOL_VERSION = 1;

export const EngineMethod = {
  Initialize: "initialize",
  SessionCreate: "session.create",
  SessionRun: "session.run",
  SessionCancel: "session.cancel",
  SessionState: "session.state",
  SessionTranscript: "session.transcript",
  SessionReset: "session.reset",
  SessionCompact: "session.compact",
  Shutdown: "shutdown",
} as const;

export const HostMethod = {
  Approval: "ui.approval",
  AskUser: "ui.askUser",
  PresentPlan: "ui.presentPlan",
} as const;

export const EngineNotification = {
  Event: "event",
  Log: "log",
} as const;

export interface InitializeParams {
  protocolVersion: number;
}

export interface InitializeResult {
  protocolVersion: number;
  engineVersion: string;
  platform: string;
  pid: number;
}

export interface SessionCreateParams {
  /** Absolute path of an existing directory. Required: a GUI has no meaningful cwd. */
  workspaceRoot: string;
  provider?: ProviderId;
  model?: string;
  approvalPolicy?: ApprovalPolicy;
  chatOnly?: boolean;
  /** Resume a saved session by id or file path. */
  resume?: string;
  noVerify?: boolean;
  tdd?: boolean;
  clarify?: boolean;
  mcp?: boolean;
  router?: boolean;
  trace?: boolean;
  /**
   * Let the agent edit scissor itself and call `restart_self`; a run then ends
   * with `restartRequested` and the host is expected to verify + respawn.
   */
  selfEdit?: boolean;
}

export interface SessionInfo {
  sessionId: string;
  provider: ProviderId;
  model: string;
  workspaceRoot: string;
  approvalPolicy: ApprovalPolicy;
  generation: number;
  sandbox: SandboxBackend;
  resumed: boolean;
  tracePath?: string;
}

export interface SessionRunParams {
  prompt: string;
}

export interface SessionRunResult {
  finalText: string;
  turns: number;
  aborted: boolean;
  restartRequested?: { reason: string };
  /** The run used its whole turn budget; it ended with a summary and can be continued. */
  turnLimit?: boolean;
}

export interface SessionStateResult {
  running: boolean;
  messageCount: number;
  todos: TodoItem[];
  scratchpad: Scratchpad;
}

export interface SessionTranscriptResult {
  messages: Message[];
}

export interface SessionCompactResult {
  compacted: boolean;
}

export interface SessionCancelResult {
  cancelled: boolean;
}

export interface ApprovalParams {
  call: ToolCall;
  preview: ToolPreview;
}

export interface ApprovalResult {
  decision: ApprovalDecision;
}

export interface AskUserParams {
  question: string;
  options?: string[];
  allowMultiple?: boolean;
}

export interface AskUserResult {
  answer: string;
}

export interface PresentPlanParams {
  summary: string;
  steps: string[];
}

export type PresentPlanResult = PlanDecision;

export interface LogParams {
  level: "info" | "warn";
  message: string;
}

/**
 * Agent progress, one notification per event. Consecutive text/reasoning
 * deltas may be coalesced into one event; ordering relative to other events is
 * always preserved.
 */
export type AgentEvent =
  | { type: "turn_start"; turn: number }
  | { type: "assistant_text"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "tool_start"; call: ToolCall; preview?: ToolPreview }
  | { type: "tool_end"; call: ToolCall; result: ToolResult }
  | { type: "usage"; usage: Usage }
  | { type: "verify_start" }
  | { type: "verify_result"; result: VerificationResult }
  | { type: "compact"; info: CompactionInfo }
  | { type: "subagent_start"; task: string; depth: number }
  | { type: "subagent_end"; summary: string; depth: number }
  | { type: "estimate"; estimate: OperatingPoint }
  /** Todos or scratchpad changed; carries the full new state. */
  | { type: "state"; todos: TodoItem[]; scratchpad: Scratchpad };

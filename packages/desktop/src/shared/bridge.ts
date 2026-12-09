/**
 * The contract between the Electron main process and the renderer, exposed
 * by the preload script as `window.scissor`. Type-only imports: the renderer
 * bundle must not pull in engine code.
 */
import type {
  AgentEvent,
  ApprovalParams,
  ApprovalPolicy,
  ApprovalResult,
  AskUserParams,
  AskUserResult,
  Message,
  PresentPlanParams,
  PresentPlanResult,
  ProviderId,
  SessionInfo,
  SessionRunResult,
  SessionStateResult,
  ExperienceReport,
} from "@scissor/core";
import type { DailyUsage, TraceReport, TraceSummary } from "@scissor/cli/insights";

export type { DailyUsage, ExperienceReport, TraceReport, TraceSummary };

export const IPC = {
  PickWorkspace: "scissor:pickWorkspace",
  ListSessions: "scissor:listSessions",
  StartSession: "scissor:startSession",
  StopSession: "scissor:stopSession",
  Run: "scissor:run",
  Cancel: "scissor:cancel",
  State: "scissor:state",
  Transcript: "scissor:transcript",
  Reset: "scissor:reset",
  Compact: "scissor:compact",
  ReplyPrompt: "scissor:replyPrompt",
  Update: "scissor:update",
  KeyStatus: "scissor:keyStatus",
  SetKey: "scissor:setKey",
  OpenExternal: "scissor:openExternal",
  Usage: "scissor:usage",
  TraceDetail: "scissor:traceDetail",
  Experience: "scissor:experience",
  McpList: "scissor:mcpList",
  McpSave: "scissor:mcpSave",
  McpRemove: "scissor:mcpRemove",
  McpSetEnabled: "scissor:mcpSetEnabled",
  McpTest: "scissor:mcpTest",
  EvalStart: "scissor:evalStart",
  EvalCancel: "scissor:evalCancel",
  EvalHistory: "scissor:evalHistory",
  EvalUpdate: "scissor:evalUpdate",
  SetNotifications: "scissor:setNotifications",
  /** Main asks the renderer to show a session (e.g. a notification was clicked). */
  Focus: "scissor:focus",
} as const;

export interface StartSessionOptions {
  workspaceRoot: string;
  /** Resume a saved session by id. */
  resume?: string;
  approvalPolicy?: ApprovalPolicy;
  provider?: ProviderId;
  model?: string;
  /** Write a JSONL trace to ~/.scissor/traces (feeds the usage page). */
  trace?: boolean;
}

export interface EngineHandle {
  engineId: string;
  info: SessionInfo;
}

/** A decision the agent is waiting on. */
export type HostPrompt =
  | { kind: "approval"; params: ApprovalParams }
  | { kind: "askUser"; params: AskUserParams }
  | { kind: "plan"; params: PresentPlanParams };

export type HostPromptReply = ApprovalResult | AskUserResult | PresentPlanResult;

/** Everything the main process pushes to the renderer, tagged by engine. */
export type EngineUpdate =
  | { engineId: string; kind: "event"; event: AgentEvent }
  | { engineId: string; kind: "log"; level: "info" | "warn"; message: string }
  | { engineId: string; kind: "prompt"; promptId: string; prompt: HostPrompt }
  /** The engine withdrew the prompt (run cancelled); drop it from the UI. */
  | { engineId: string; kind: "promptWithdrawn"; promptId: string }
  /** The engine process ended; `reason` carries stderr context on a crash. */
  | { engineId: string; kind: "exit"; code: number | null; reason?: string };

/** `Omit` applied to each member of a union separately. */
export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export interface SessionSummary {
  id: string;
  goal?: string;
  updatedAt: string;
  workspaceRoot: string;
  provider: ProviderId;
  model: string;
  messageCount: number;
}

export interface ProviderKeyStatus {
  provider: ProviderId;
  /** A key is stored in the OS keychain-backed store. */
  stored: boolean;
  /** The environment variable the key is injected as. */
  envVar: string;
}

export interface KeyStoreStatus {
  /** False when the OS offers no encryption (e.g. Linux without a keyring); storing is refused. */
  encryptionAvailable: boolean;
  providers: ProviderKeyStatus[];
}

export interface UsageData {
  traceDir: string;
  traces: TraceSummary[];
  daily: DailyUsage[];
}

/** An MCP server as the renderer sees it: env values never leave main. */
export interface McpServerView {
  name: string;
  transport: "stdio" | "http";
  command?: string;
  args: string[];
  url?: string;
  cwd?: string;
  envKeys: string[];
  enabled: boolean;
  autoApprove: string[];
}

export interface McpListResult {
  /** The config file being edited (honors SCISSOR_MCP_CONFIG). */
  path: string;
  servers: McpServerView[];
}

export interface McpServerDraft {
  name: string;
  transport: "stdio" | "http";
  command?: string;
  args: string[];
  url?: string;
  cwd?: string;
  /** `null` keeps the stored value for that variable; omitted keys are removed. */
  env: Record<string, string | null>;
  enabled: boolean;
  autoApprove: string[];
}

export interface McpTestResult {
  ok: boolean;
  error?: string;
  tools: { name: string; description: string }[];
  log: string[];
  ms?: number;
}

export type EvalSuite = "eval" | "bench";

export interface EvalRunOptions {
  suite: EvalSuite;
  /** Comma-separated provider ids, or "all"; default provider when omitted. */
  provider?: string;
  tasks?: string[];
}

export interface EvalTaskResult {
  taskId: string;
  title: string;
  pass: boolean;
  detail: string;
  turns: number;
  elapsedMs: number;
  timedOut: boolean;
}

export interface EvalRecord {
  id: string;
  suite: EvalSuite;
  startedAt: string;
  durationMs: number;
  exitCode: number | null;
  provider: string;
  model: string;
  passed: number;
  total: number;
  results: EvalTaskResult[];
  /** Set when the run produced no results (cancelled, crashed, bad args). */
  error?: string;
}

export type FocusTarget = { kind: "session"; engineId: string } | { kind: "evals" };

export type EvalUpdate = { kind: "line"; line: string } | { kind: "done"; record: EvalRecord };

export interface ScissorBridge {
  platform: string;
  pickWorkspace(): Promise<string | null>;
  listSessions(): Promise<SessionSummary[]>;
  startSession(opts: StartSessionOptions): Promise<EngineHandle>;
  stopSession(engineId: string): Promise<void>;
  run(engineId: string, prompt: string): Promise<SessionRunResult>;
  cancel(engineId: string): Promise<void>;
  state(engineId: string): Promise<SessionStateResult>;
  transcript(engineId: string): Promise<Message[]>;
  reset(engineId: string): Promise<void>;
  compact(engineId: string): Promise<boolean>;
  replyPrompt(promptId: string, reply: HostPromptReply): void;
  /** Subscribe to engine updates; returns an unsubscribe function. */
  onUpdate(listener: (update: EngineUpdate) => void): () => void;
  keyStatus(): Promise<KeyStoreStatus>;
  /** Store (or with `null`, delete) a provider key. */
  setKey(provider: ProviderId, key: string | null): Promise<void>;
  openExternal(url: string): Promise<void>;
  setNotifications(enabled: boolean): Promise<void>;
  usage(): Promise<UsageData>;
  traceDetail(id: string): Promise<TraceReport | null>;
  experience(): Promise<ExperienceReport>;
  mcpList(): Promise<McpListResult>;
  mcpSave(draft: McpServerDraft, previousName?: string): Promise<McpServerView>;
  mcpRemove(name: string): Promise<void>;
  mcpSetEnabled(name: string, enabled: boolean): Promise<void>;
  mcpTest(name: string): Promise<McpTestResult>;
  evalStart(opts: EvalRunOptions): Promise<void>;
  evalCancel(): Promise<boolean>;
  evalHistory(): Promise<EvalRecord[]>;
  onEvalUpdate(listener: (update: EvalUpdate) => void): () => void;
  /** Main asks to bring a session or page forward (a notification was clicked). */
  onFocus(listener: (target: FocusTarget) => void): () => void;
}

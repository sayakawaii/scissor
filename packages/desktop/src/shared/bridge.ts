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
} from "@scissor/core";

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
} as const;

export interface StartSessionOptions {
  workspaceRoot: string;
  /** Resume a saved session by id. */
  resume?: string;
  approvalPolicy?: ApprovalPolicy;
  provider?: ProviderId;
  model?: string;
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
}

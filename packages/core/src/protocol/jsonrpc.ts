/**
 * Minimal bidirectional JSON-RPC 2.0 peer over newline-delimited JSON.
 *
 * Both ends of the engine protocol (the `scissor serve --stdio` process and a
 * GUI host) use the same class: either side may issue requests, answer them,
 * and send notifications. Deliberately free of Node APIs so a renderer process
 * can share it.
 */

export const RpcErrorCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  /** The peer went away (stream closed) before answering. */
  PeerClosed: -32000,
  /** The request conflicts with work already in progress (e.g. a run is active). */
  Busy: -32001,
  /** The request was cancelled by the side that issued it. */
  Cancelled: -32800,
} as const;

/** Notification sent when the requester abandons an outstanding request. */
export const CANCEL_REQUEST_METHOD = "$/cancelRequest";

export class JsonRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "JsonRpcError";
    this.code = code;
    this.data = data;
  }
}

export type RpcId = number | string;

/** Passed to request handlers so long-running work can notice cancellation. */
export interface RequestContext {
  id: RpcId;
  signal: AbortSignal;
}

export type RequestHandler = (params: unknown, ctx: RequestContext) => unknown | Promise<unknown>;
export type NotificationHandler = (params: unknown) => void;

export interface RequestOptions {
  /** Abort the request locally and tell the peer to stop working on it. */
  signal?: AbortSignal;
}

interface Pending {
  resolve(value: unknown): void;
  reject(err: unknown): void;
  cleanup(): void;
}

interface WireMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: { code?: unknown; message?: unknown; data?: unknown };
}

export class JsonRpcPeer {
  private readonly send: (line: string) => void;
  private readonly requestHandlers = new Map<string, RequestHandler>();
  private readonly notificationHandlers = new Map<string, NotificationHandler>();
  private readonly pending = new Map<RpcId, Pending>();
  private readonly incoming = new Map<RpcId, AbortController>();
  private nextId = 1;
  private isClosed = false;

  /** `send` receives one serialized message (no trailing newline). */
  constructor(send: (line: string) => void) {
    this.send = send;
    this.notificationHandlers.set(CANCEL_REQUEST_METHOD, (params) => {
      const id = (params as { id?: unknown } | undefined)?.id;
      if (typeof id === "number" || typeof id === "string") this.incoming.get(id)?.abort();
    });
  }

  get closed(): boolean {
    return this.isClosed;
  }

  onRequest(method: string, handler: RequestHandler): void {
    this.requestHandlers.set(method, handler);
  }

  onNotification(method: string, handler: NotificationHandler): void {
    this.notificationHandlers.set(method, handler);
  }

  notify(method: string, params?: unknown): void {
    if (this.isClosed) return;
    this.write({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
  }

  request<R = unknown>(method: string, params?: unknown, opts: RequestOptions = {}): Promise<R> {
    if (this.isClosed) {
      return Promise.reject(new JsonRpcError(RpcErrorCode.PeerClosed, "peer is closed"));
    }
    if (opts.signal?.aborted) {
      return Promise.reject(new JsonRpcError(RpcErrorCode.Cancelled, "request cancelled"));
    }
    const id = this.nextId++;
    return new Promise<R>((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        this.notify(CANCEL_REQUEST_METHOD, { id });
        reject(new JsonRpcError(RpcErrorCode.Cancelled, "request cancelled"));
      };
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        cleanup: () => opts.signal?.removeEventListener("abort", onAbort),
      });
      this.write({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  /** Feed one line received from the peer. Blank lines are ignored. */
  receive(line: string): void {
    if (this.isClosed) return;
    const text = line.trim();
    if (text.length === 0) return;
    let msg: WireMessage;
    try {
      msg = JSON.parse(text) as WireMessage;
    } catch {
      this.writeError(null, RpcErrorCode.ParseError, "parse error");
      return;
    }
    if (typeof msg !== "object" || msg === null || Array.isArray(msg)) {
      this.writeError(null, RpcErrorCode.InvalidRequest, "invalid request");
      return;
    }

    if (typeof msg.method === "string") {
      if (msg.id === undefined || msg.id === null) {
        this.dispatchNotification(msg.method, msg.params);
      } else if (typeof msg.id === "number" || typeof msg.id === "string") {
        void this.dispatchRequest(msg.id, msg.method, msg.params);
      } else {
        this.writeError(null, RpcErrorCode.InvalidRequest, "invalid id");
      }
      return;
    }

    if (typeof msg.id === "number" || typeof msg.id === "string") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      p.cleanup();
      if (msg.error) {
        p.reject(
          new JsonRpcError(
            typeof msg.error.code === "number" ? msg.error.code : RpcErrorCode.InternalError,
            typeof msg.error.message === "string" ? msg.error.message : "unknown error",
            msg.error.data,
          ),
        );
      } else {
        p.resolve(msg.result);
      }
    }
  }

  /** Reject all outstanding requests and abort in-flight handlers. Idempotent. */
  close(reason = "peer closed"): void {
    if (this.isClosed) return;
    this.isClosed = true;
    for (const p of this.pending.values()) {
      p.cleanup();
      p.reject(new JsonRpcError(RpcErrorCode.PeerClosed, reason));
    }
    this.pending.clear();
    for (const c of this.incoming.values()) c.abort();
    this.incoming.clear();
  }

  private dispatchNotification(method: string, params: unknown): void {
    const handler = this.notificationHandlers.get(method);
    if (!handler) return;
    try {
      handler(params);
    } catch {
      /* notifications have no reply channel; a throwing handler must not kill the peer */
    }
  }

  private async dispatchRequest(id: RpcId, method: string, params: unknown): Promise<void> {
    const handler = this.requestHandlers.get(method);
    if (!handler) {
      this.writeError(id, RpcErrorCode.MethodNotFound, `method not found: ${method}`);
      return;
    }
    const controller = new AbortController();
    this.incoming.set(id, controller);
    try {
      const result = await handler(params, { id, signal: controller.signal });
      if (!this.isClosed) this.write({ jsonrpc: "2.0", id, result: result ?? null });
    } catch (err) {
      if (this.isClosed) return;
      if (err instanceof JsonRpcError) {
        this.writeError(id, err.code, err.message, err.data);
      } else {
        this.writeError(id, RpcErrorCode.InternalError, err instanceof Error ? err.message : String(err));
      }
    } finally {
      this.incoming.delete(id);
    }
  }

  private writeError(id: RpcId | null, code: number, message: string, data?: unknown): void {
    this.write({
      jsonrpc: "2.0",
      id,
      error: { code, message, ...(data === undefined ? {} : { data }) },
    });
  }

  private write(msg: object): void {
    this.send(JSON.stringify(msg));
  }
}

/**
 * Split a byte/text stream into lines. Returns a feed function; call it with
 * each chunk, and with no argument at end-of-stream to flush a final
 * unterminated line.
 */
export function createLineSplitter(onLine: (line: string) => void): (chunk?: string | Uint8Array) => void {
  const decoder = new TextDecoder();
  let buffer = "";
  return (chunk) => {
    if (chunk === undefined) {
      buffer += decoder.decode();
      if (buffer.length > 0) onLine(buffer);
      buffer = "";
      return;
    }
    buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    let nl = buffer.indexOf("\n");
    while (nl !== -1) {
      const line = buffer.slice(0, nl).replace(/\r$/, "");
      buffer = buffer.slice(nl + 1);
      onLine(line);
      nl = buffer.indexOf("\n");
    }
  };
}

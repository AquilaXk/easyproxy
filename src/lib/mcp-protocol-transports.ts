import { execFile, spawn, type ChildProcess } from "node:child_process";
import { win32 } from "node:path";
import { PassThrough } from "node:stream";
import { anySignal, cancelBodyOnAbort } from "./abort";
import { commandInvocation } from "./win-exec";
import {
  clampPositiveInt,
  consumeSseStream,
  ErrorCode,
  MCP_PROTOCOL_LIMITS,
  McpError,
  NdjsonLineFramer,
  parseJsonRpcBytesOrBatch,
  readBoundedErrorSnippet,
  readBoundedResponseBytes,
  type JsonRpcId,
  type JsonRpcMessage,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from "./mcp-protocol-framing";

export interface TransportSendOptions {
  relatedRequestId?: JsonRpcId;
  signal?: AbortSignal;
}

export interface Transport {
  start(): Promise<void>;
  send(message: JsonRpcMessage, options?: TransportSendOptions): Promise<void>;
  close(): Promise<void>;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JsonRpcMessage) => void;
  sessionId?: string;
  protocolVersion?: string;
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function isRequestFrame(msg: JsonRpcMessage): msg is JsonRpcRequest {
  return "method" in msg && "id" in msg;
}

function isResponseFrame(msg: JsonRpcMessage): msg is JsonRpcResponse {
  return !("method" in msg) && "id" in msg;
}

function writeNdjsonLine(stream: NodeJS.WritableStream, message: JsonRpcMessage): Promise<void> {
  return new Promise((resolve, reject) => {
    const line = `${JSON.stringify(message)}\n`;
    let settled = false;
    const finishResolve = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onDrain = () => finishResolve();
    const onError = (err: Error) => finishReject(toError(err));
    const onClose = () => finishReject(new McpError(ErrorCode.ConnectionClosed, "Stream closed while writing"));
    const cleanup = () => {
      stream.removeListener("drain", onDrain);
      stream.removeListener("error", onError);
      stream.removeListener("close", onClose);
      stream.removeListener("finish", onClose);
    };
    stream.once("error", onError);
    stream.once("close", onClose);
    stream.once("finish", onClose);
    try {
      const ok = stream.write(line, err => {
        if (err) finishReject(toError(err));
      });
      if (ok) finishResolve();
      else stream.once("drain", onDrain);
    } catch (err) {
      finishReject(toError(err));
    }
  });
}

export class InMemoryTransport implements Transport {
  private peer!: InMemoryTransport;
  private started = false;
  private closed = false;
  private inboundQueue: JsonRpcMessage[] = [];

  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JsonRpcMessage) => void;

  static createLinkedPair(): [InMemoryTransport, InMemoryTransport] {
    const client = new InMemoryTransport();
    const server = new InMemoryTransport();
    client.peer = server;
    server.peer = client;
    return [client, server];
  }

  async start(): Promise<void> {
    if (this.closed) throw new McpError(ErrorCode.ConnectionClosed, "Transport is closed");
    if (this.started) return;
    this.started = true;
    if (this.inboundQueue.length > 0) {
      const queued = this.inboundQueue.splice(0);
      queueMicrotask(() => {
        for (const msg of queued) {
          if (this.closed) break;
          this.onmessage?.(msg);
        }
      });
    }
  }

  async send(message: JsonRpcMessage): Promise<void> {
    if (this.closed || this.peer.closed) {
      throw new McpError(ErrorCode.ConnectionClosed, "Transport is closed");
    }
    const copy = structuredClone(message);
    if (this.peer.started) {
      queueMicrotask(() => {
        if (!this.peer.closed) this.peer.onmessage?.(copy);
      });
    } else {
      this.peer.inboundQueue.push(copy);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.inboundQueue = [];
    const peer = this.peer;
    this.onclose?.();
    if (peer && !peer.closed) await peer.close();
  }
}

export interface StdioServerTransportOptions {
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  maxLineBytes?: number;
  maxJsonDepth?: number;
}

export class StdioServerTransport implements Transport {
  private readonly stdin: NodeJS.ReadableStream;
  private readonly stdout: NodeJS.WritableStream;
  private readonly framer: NdjsonLineFramer;
  private started = false;
  private closed = false;
  private onDataListener?: (chunk: Buffer | string) => void;
  private onEndListener?: () => void;
  private onErrorListener?: (err: Error) => void;

  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JsonRpcMessage) => void;

  constructor(options: StdioServerTransportOptions = {}) {
    this.stdin = options.stdin ?? process.stdin;
    this.stdout = options.stdout ?? process.stdout;
    const maxLineBytes = clampPositiveInt(
      options.maxLineBytes,
      MCP_PROTOCOL_LIMITS.maxLineBytes,
      MCP_PROTOCOL_LIMITS.maxLineBytes,
      "maxLineBytes",
    );
    const maxJsonDepth = clampPositiveInt(
      options.maxJsonDepth,
      MCP_PROTOCOL_LIMITS.maxJsonDepth,
      MCP_PROTOCOL_LIMITS.maxJsonDepth,
      "maxJsonDepth",
    );
    this.framer = new NdjsonLineFramer(maxLineBytes, maxJsonDepth);
  }

  async start(): Promise<void> {
    if (this.closed) throw new McpError(ErrorCode.ConnectionClosed, "Transport is closed");
    if (this.started) throw new Error("StdioServerTransport already started");
    this.started = true;

    this.onDataListener = (chunk: Buffer | string) => {
      if (this.closed) return;
      try {
        const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        for (const msg of this.framer.push(bytes)) {
          if (this.closed) break;
          this.onmessage?.(msg);
        }
      } catch (err) {
        this.onerror?.(toError(err));
        void this.close();
      }
    };
    this.onEndListener = () => {
      if (this.closed) return;
      try {
        for (const msg of this.framer.flush()) {
          if (this.closed) break;
          this.onmessage?.(msg);
        }
      } catch (err) {
        this.onerror?.(toError(err));
      }
      void this.close();
    };
    this.onErrorListener = (err: Error) => {
      this.onerror?.(err);
      void this.close();
    };

    this.stdin.on("data", this.onDataListener);
    this.stdin.on("end", this.onEndListener);
    this.stdin.on("close", this.onEndListener);
    this.stdin.on("error", this.onErrorListener);
    this.stdin.resume?.();

    const stdinFlags = this.stdin as { readableEnded?: boolean; destroyed?: boolean };
    if (stdinFlags.readableEnded || stdinFlags.destroyed) {
      queueMicrotask(() => { void this.close(); });
    }
  }

  async send(message: JsonRpcMessage): Promise<void> {
    if (!this.started) throw new McpError(ErrorCode.ConnectionClosed, "Transport not started");
    if (this.closed) return;
    try {
      await writeNdjsonLine(this.stdout, message);
    } catch (err) {
      if (!this.closed) throw toError(err);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.onDataListener) this.stdin.removeListener("data", this.onDataListener);
    if (this.onEndListener) {
      this.stdin.removeListener("end", this.onEndListener);
      this.stdin.removeListener("close", this.onEndListener);
    }
    if (this.onErrorListener) this.stdin.removeListener("error", this.onErrorListener);
    this.stdin.pause?.();
    this.framer.reset();
    this.onclose?.();
  }
}

export interface StdioClientTransportOptions {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  stderr?: "inherit" | "pipe" | "ignore";
  maxLineBytes?: number;
  maxJsonDepth?: number;
  closeGraceMs?: number;
  killProcessTree?: (pid: number) => Promise<void> | void;
  platform?: NodeJS.Platform;
}

const WIN32_INHERITED_ENV_KEYS = [
  "APPDATA", "COMSPEC", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "PATH", "PATHEXT",
  "PROCESSOR_ARCHITECTURE", "PROGRAMFILES", "PROGRAMFILES(X86)", "SYSTEMDRIVE",
  "SYSTEMROOT", "TEMP", "TMP", "USERNAME", "USERPROFILE", "HOME",
  "EASYPROXY_HOME", "EPX_TEST_HOME_GUARD", "EPX_REAL_HOME",
  "EPX_DISABLE_UPDATE_CHECK", "EPX_TELEMETRY",
] as const;

const POSIX_INHERITED_ENV_KEYS = [
  "HOME", "LOGNAME", "PATH", "SHELL", "TERM", "TMPDIR", "TEMP", "TMP",
  "LANG", "LC_ALL", "LC_CTYPE", "USER",
  "EASYPROXY_HOME", "EPX_TEST_HOME_GUARD", "EPX_REAL_HOME",
  "EPX_DISABLE_UPDATE_CHECK", "EPX_TELEMETRY",
] as const;

function buildChildEnvironment(
  extra?: Record<string, string>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const out: Record<string, string> = {};
  const isWin = platform === "win32";
  const allowKeys: readonly string[] = isWin ? WIN32_INHERITED_ENV_KEYS : POSIX_INHERITED_ENV_KEYS;
  const allowLower = new Set(allowKeys.map(key => key.toLowerCase()));
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== "string" || value.startsWith("()")) continue;
    const match = isWin ? allowLower.has(key.toLowerCase()) : allowKeys.includes(key);
    if (match) out[key] = value;
  }
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (typeof value !== "string") continue;
      if (isWin) {
        const lower = key.toLowerCase();
        for (const existing of Object.keys(out)) {
          if (existing !== key && existing.toLowerCase() === lower) delete out[existing];
        }
      }
      out[key] = value;
    }
  }
  return out;
}

function defaultKillWindowsProcessTree(pid: number): Promise<void> {
  const systemRootKey = Object.keys(process.env).find(k => k.toLowerCase() === "systemroot");
  const systemRoot = (systemRootKey ? process.env[systemRootKey] : undefined) || "C:\\Windows";
  const taskkill = win32.join(systemRoot, "System32", "taskkill.exe");
  return new Promise(resolve => {
    execFile(taskkill, ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      timeout: MCP_PROTOCOL_LIMITS.taskkillTimeoutMs,
      killSignal: "SIGKILL",
    }, () => resolve());
  });
}

export class StdioClientTransport implements Transport {
  private readonly framer: NdjsonLineFramer;
  private readonly _stderr: PassThrough | null;
  private readonly closeGraceMs: number;
  private readonly platform: NodeJS.Platform;
  private readonly killProcessTree: (pid: number) => Promise<void> | void;
  private child?: ChildProcess;
  private exited = false;
  private exitPromise?: Promise<void>;
  private started = false;
  private closed = false;
  private closePromise?: Promise<void>;

  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JsonRpcMessage) => void;

  constructor(private readonly options: StdioClientTransportOptions) {
    const maxLineBytes = clampPositiveInt(
      options.maxLineBytes,
      MCP_PROTOCOL_LIMITS.maxLineBytes,
      MCP_PROTOCOL_LIMITS.maxLineBytes,
      "maxLineBytes",
    );
    const maxJsonDepth = clampPositiveInt(
      options.maxJsonDepth,
      MCP_PROTOCOL_LIMITS.maxJsonDepth,
      MCP_PROTOCOL_LIMITS.maxJsonDepth,
      "maxJsonDepth",
    );
    this.framer = new NdjsonLineFramer(maxLineBytes, maxJsonDepth);
    this._stderr = (options.stderr ?? "inherit") === "pipe" ? new PassThrough() : null;
    this.closeGraceMs = clampPositiveInt(
      options.closeGraceMs,
      MCP_PROTOCOL_LIMITS.stdioCloseGraceMs,
      30_000,
      "closeGraceMs",
    );
    this.platform = options.platform ?? process.platform;
    this.killProcessTree = options.killProcessTree ?? defaultKillWindowsProcessTree;
  }

  get stderr(): NodeJS.ReadableStream | null {
    return this._stderr;
  }

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  async start(): Promise<void> {
    if (this.closed) throw new McpError(ErrorCode.ConnectionClosed, "Transport is closed");
    if (this.started) throw new Error("StdioClientTransport already started");
    this.started = true;

    const env = buildChildEnvironment(this.options.env, this.platform);
    const invocation = commandInvocation(this.options.command, this.options.args ?? [], this.platform, { env });
    const child = spawn(invocation.file, invocation.args, {
      ...invocation.options,
      env,
      cwd: this.options.cwd,
      stdio: ["pipe", "pipe", this._stderr ? "pipe" : (this.options.stderr ?? "inherit")],
      windowsHide: true,
    });
    this.child = child;

    this.exitPromise = new Promise<void>(resolve => {
      const done = () => {
        this.exited = true;
        resolve();
      };
      child.once("close", done);
      child.once("error", () => {
        if (child.pid === undefined) done();
      });
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const onSpawn = () => { cleanup(); resolve(); };
        const onError = (err: Error) => { cleanup(); reject(err); };
        const cleanup = () => {
          child.removeListener("spawn", onSpawn);
          child.removeListener("error", onError);
        };
        child.once("spawn", onSpawn);
        child.once("error", onError);
      });
    } catch (err) {
      this.closed = true;
      this._stderr?.end();
      throw err;
    }

    if (this.closed) {
      await this.close();
      throw new McpError(ErrorCode.ConnectionClosed, "Transport closed during start");
    }

    if (this._stderr && child.stderr) {
      child.stderr.pipe(this._stderr);
      child.stderr.on("error", () => {});
    }
    child.stdin?.on("error", err => {
      if (!this.closed) this.onerror?.(toError(err));
    });
    child.on("error", err => {
      if (!this.closed) this.onerror?.(toError(err));
    });
    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (this.closed) return;
      try {
        const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        for (const msg of this.framer.push(bytes)) {
          if (this.closed) break;
          this.onmessage?.(msg);
        }
      } catch (err) {
        this.onerror?.(toError(err));
        void this.close();
      }
    });
    child.once("close", () => {
      if (!this.closed) {
        try {
          for (const msg of this.framer.flush()) {
            if (this.closed) break;
            this.onmessage?.(msg);
          }
        } catch (err) {
          this.onerror?.(toError(err));
        }
      }
      void this.close();
    });
  }

  async send(message: JsonRpcMessage): Promise<void> {
    if (!this.started || !this.child?.stdin || this.closed) {
      throw new McpError(ErrorCode.ConnectionClosed, "Stdio client transport is closed");
    }
    await writeNdjsonLine(this.child.stdin, message);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = this.performClose();
    return this.closePromise;
  }

  private async performClose(): Promise<void> {
    this.closed = true;
    const child = this.child;
    if (child) {
      try { child.stdin?.end(); } catch { /* ignore */ }
      if (!this.exited && this.exitPromise) {
        await this.raceExit(this.closeGraceMs);
      }
      if (!this.exited && child.pid !== undefined) {
        if (this.platform === "win32") {
          try { await this.killProcessTree(child.pid); } catch { /* best-effort */ }
          if (!this.exited) {
            try { child.kill(); } catch { /* already gone */ }
          }
        } else {
          try { child.kill("SIGTERM"); } catch { /* already gone */ }
          if (this.exitPromise) await this.raceExit(500);
          if (!this.exited) {
            try { child.kill("SIGKILL"); } catch { /* already gone */ }
          }
        }
        if (!this.exited && this.exitPromise) {
          await this.raceExit(1_000);
        }
      }
      try { child.stdout?.destroy(); } catch { /* ignore */ }
      try { child.stderr?.destroy(); } catch { /* ignore */ }
      try { child.stdin?.destroy(); } catch { /* ignore */ }
    }
    this._stderr?.end();
    this.framer.reset();
    this.onclose?.();
  }

  private async raceExit(timeoutMs: number): Promise<void> {
    if (!this.exitPromise || this.exited) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.exitPromise,
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

export interface StreamableHTTPClientTransportOptions {
  requestInit?: RequestInit;
  fetch?: typeof fetch;
  sessionId?: string;
  maxResponseBytes?: number;
  maxSseEventBytes?: number;
  maxSseBufferBytes?: number;
  maxSseStreamBytes?: number;
  maxJsonDepth?: number;
}

function assertValidSessionId(value: string): string {
  if (
    value.length === 0
    || value.length > MCP_PROTOCOL_LIMITS.maxSessionIdChars
    || /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new McpError(ErrorCode.InvalidRequest, "Invalid Mcp-Session-Id header");
  }
  return value;
}

export class StreamableHTTPClientTransport implements Transport {
  private readonly url: URL;
  private readonly requestInit?: RequestInit;
  private readonly fetchFn: typeof fetch;
  private readonly maxResponseBytes: number;
  private readonly maxSseEventBytes: number;
  private readonly maxSseBufferBytes: number;
  private readonly maxSseStreamBytes: number;
  private readonly maxJsonDepth: number;
  private abortController?: AbortController;
  private started = false;
  private closed = false;

  sessionId?: string;
  protocolVersion?: string;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JsonRpcMessage) => void;

  constructor(url: URL | string, options: StreamableHTTPClientTransportOptions = {}) {
    const parsed = url instanceof URL ? url : new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new RangeError(`Unsupported MCP HTTP protocol: ${parsed.protocol}`);
    }
    this.url = parsed;
    this.requestInit = options.requestInit;
    this.fetchFn = options.fetch ?? fetch;
    this.sessionId = options.sessionId !== undefined ? assertValidSessionId(options.sessionId) : undefined;
    this.maxResponseBytes = clampPositiveInt(
      options.maxResponseBytes,
      MCP_PROTOCOL_LIMITS.maxResponseBytes,
      MCP_PROTOCOL_LIMITS.maxResponseBytes,
      "maxResponseBytes",
    );
    this.maxSseEventBytes = clampPositiveInt(
      options.maxSseEventBytes,
      MCP_PROTOCOL_LIMITS.maxSseEventBytes,
      MCP_PROTOCOL_LIMITS.maxSseEventBytes,
      "maxSseEventBytes",
    );
    this.maxSseBufferBytes = clampPositiveInt(
      options.maxSseBufferBytes,
      MCP_PROTOCOL_LIMITS.maxSseBufferBytes,
      MCP_PROTOCOL_LIMITS.maxSseBufferBytes,
      "maxSseBufferBytes",
    );
    this.maxSseStreamBytes = clampPositiveInt(
      options.maxSseStreamBytes,
      MCP_PROTOCOL_LIMITS.maxSseStreamBytes,
      MCP_PROTOCOL_LIMITS.maxSseStreamBytes,
      "maxSseStreamBytes",
    );
    this.maxJsonDepth = clampPositiveInt(
      options.maxJsonDepth,
      MCP_PROTOCOL_LIMITS.maxJsonDepth,
      MCP_PROTOCOL_LIMITS.maxJsonDepth,
      "maxJsonDepth",
    );
  }

  async start(): Promise<void> {
    if (this.closed) throw new McpError(ErrorCode.ConnectionClosed, "Transport is closed");
    if (this.started) return;
    this.started = true;
    this.abortController = new AbortController();
  }

  private buildHeaders(contentType?: string): Headers {
    const headers = new Headers(this.requestInit?.headers);
    if (contentType) headers.set("Content-Type", contentType);
    headers.set("Accept", "application/json, text/event-stream");
    if (this.sessionId) headers.set("Mcp-Session-Id", this.sessionId);
    if (this.protocolVersion) headers.set("MCP-Protocol-Version", this.protocolVersion);
    return headers;
  }

  async send(message: JsonRpcMessage, options?: TransportSendOptions): Promise<void> {
    if (!this.started || !this.abortController || this.closed) {
      throw new McpError(ErrorCode.ConnectionClosed, "StreamableHTTPClientTransport is closed");
    }
    const signals: AbortSignal[] = [this.abortController.signal];
    if (this.requestInit?.signal) signals.push(this.requestInit.signal);
    if (options?.signal) signals.push(options.signal);
    const linked = anySignal(signals);
    let stopBodyCancel = () => {};

    try {
      const response = await this.fetchFn(this.url, {
        ...this.requestInit,
        method: "POST",
        headers: this.buildHeaders("application/json"),
        body: JSON.stringify(message),
        signal: linked.signal,
      });
      stopBodyCancel = cancelBodyOnAbort(response.body ?? null, linked.signal);

      const sessionHeader = response.headers.get("mcp-session-id");
      if (sessionHeader !== null) {
        try {
          this.sessionId = assertValidSessionId(sessionHeader);
        } catch (err) {
          await response.body?.cancel().catch(() => {});
          throw err;
        }
      }

      const expectsResponse = isRequestFrame(message);
      const expectedId = expectsResponse ? message.id : undefined;
      if (response.status === 202 || response.status === 204) {
        await response.body?.cancel().catch(() => {});
        if (expectsResponse) {
          throw new McpError(
            ErrorCode.InvalidRequest,
            response.status === 202
              ? "Unexpected 202 Accepted for JSON-RPC request"
              : "Unexpected 204 No Content for JSON-RPC request",
          );
        }
        return;
      }

      if (!response.ok) {
        if (response.status === 404 && this.sessionId) {
          this.sessionId = undefined;
        }
        const snippet = await readBoundedErrorSnippet(response, linked.signal);
        throw new McpError(
          ErrorCode.ConnectionClosed,
          `HTTP ${response.status}${snippet ? `: ${snippet}` : ""}`,
        );
      }

      const mediaType = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
      let answeredRequest = false;
      let nullIdError: McpError | undefined;
      const deliver = (inbound: JsonRpcMessage): void => {
        if (expectsResponse && isResponseFrame(inbound)) {
          if (inbound.id === expectedId) {
            answeredRequest = true;
          } else if (inbound.id === null && "error" in inbound) {
            nullIdError = new McpError(inbound.error.code, inbound.error.message, inbound.error.data);
          }
        }
        this.onmessage?.(inbound);
      };

      if (mediaType === "application/json") {
        const bytes = await readBoundedResponseBytes(response, this.maxResponseBytes, linked.signal);
        for (const inbound of parseJsonRpcBytesOrBatch(bytes, this.maxResponseBytes, this.maxJsonDepth)) {
          deliver(inbound);
        }
      } else if (mediaType === "text/event-stream") {
        if (!response.body) {
          throw new McpError(ErrorCode.InvalidRequest, "Missing SSE response body");
        }
        await consumeSseStream(response.body, {
          maxEventBytes: this.maxSseEventBytes,
          maxBufferBytes: this.maxSseBufferBytes,
          maxStreamBytes: this.maxSseStreamBytes,
          maxJsonDepth: this.maxJsonDepth,
          signal: linked.signal,
          onMessage: deliver,
        });
      } else {
        await response.body?.cancel().catch(() => {});
        throw new McpError(ErrorCode.InvalidRequest, `Unsupported HTTP content-type: ${mediaType || "none"}`);
      }

      if (expectsResponse && !answeredRequest) {
        if (nullIdError) throw nullIdError;
        throw new McpError(ErrorCode.ConnectionClosed, "HTTP response ended without JSON-RPC response");
      }
    } catch (err) {
      const error = toError(err);
      if (!linked.signal.aborted) this.onerror?.(error);
      throw error;
    } finally {
      stopBodyCancel();
      linked.cleanup();
    }
  }

  async terminateSession(): Promise<void> {
    if (!this.sessionId) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2_000);
    const signals: AbortSignal[] = [controller.signal];
    if (this.requestInit?.signal) signals.push(this.requestInit.signal);
    const linked = anySignal(signals);
    let stopBodyCancel = () => {};
    try {
      const response = await this.fetchFn(this.url, {
        ...this.requestInit,
        method: "DELETE",
        headers: this.buildHeaders(),
        signal: linked.signal,
      });
      stopBodyCancel = cancelBodyOnAbort(response.body ?? null, linked.signal);
      await response.body?.cancel().catch(() => {});
      if (!response.ok && response.status !== 405) {
        throw new McpError(ErrorCode.ConnectionClosed, `Failed to terminate MCP session: HTTP ${response.status}`);
      }
      this.sessionId = undefined;
    } finally {
      stopBodyCancel();
      linked.cleanup();
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.abortController?.abort();
    this.onclose?.();
  }
}

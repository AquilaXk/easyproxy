import { z } from "zod";
import { anySignal } from "./abort";
import {
  clampPositiveInt,
  ErrorCode,
  isPlainRecord,
  isValidJsonRpcId,
  LATEST_PROTOCOL_VERSION,
  MCP_PROTOCOL_LIMITS,
  McpError,
  parseJsonRpcBytes,
  SUPPORTED_PROTOCOL_VERSIONS,
  type JsonRpcErrorObject,
  type JsonRpcErrorResponse,
  type JsonRpcId,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcSuccessResponse,
} from "./mcp-protocol-framing";
import {
  InMemoryTransport,
  StdioClientTransport,
  StdioServerTransport,
  StreamableHTTPClientTransport,
  type StdioClientTransportOptions,
  type StdioServerTransportOptions,
  type StreamableHTTPClientTransportOptions,
  type Transport,
  type TransportSendOptions,
} from "./mcp-protocol-transports";

export {
  ErrorCode,
  InMemoryTransport,
  LATEST_PROTOCOL_VERSION,
  MCP_PROTOCOL_LIMITS,
  McpError,
  parseJsonRpcBytes,
  StdioClientTransport,
  StdioServerTransport,
  StreamableHTTPClientTransport,
  SUPPORTED_PROTOCOL_VERSIONS,
  type JsonRpcErrorObject,
  type JsonRpcErrorResponse,
  type JsonRpcId,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcSuccessResponse,
  type StdioClientTransportOptions,
  type StdioServerTransportOptions,
  type StreamableHTTPClientTransportOptions,
  type Transport,
  type TransportSendOptions,
};

export interface ImplementationInfo {
  name: string;
  version: string;
}

export interface ServerCapabilities {
  tools?: Record<string, unknown>;
  resources?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ClientCapabilities {
  [key: string]: unknown;
}

export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDefinition {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: ToolAnnotations;
}

export interface McpResourceDefinition {
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
}

export interface McpResourceContentsItem {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
}

export interface McpContentBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  [key: string]: unknown;
}

export interface McpCallToolResult {
  content: McpContentBlock[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

export interface McpReadResourceResult {
  contents: McpResourceContentsItem[];
}

export interface RequestHandlerExtra {
  signal: AbortSignal;
  requestId: JsonRpcId;
}

export interface RequestOptions {
  signal?: AbortSignal;
  timeout?: number;
}

export interface RequestSchemaMarker<Method extends string = string, Params = Record<string, unknown>> {
  readonly method: Method;
  readonly _params?: Params;
}

export const InitializeRequestSchema: RequestSchemaMarker<"initialize", Record<string, unknown>> = { method: "initialize" };
export const ListToolsRequestSchema: RequestSchemaMarker<"tools/list", { cursor?: string }> = { method: "tools/list" };
export const CallToolRequestSchema: RequestSchemaMarker<
  "tools/call",
  { name: string; arguments?: Record<string, unknown> }
> = { method: "tools/call" };
export const ListResourcesRequestSchema: RequestSchemaMarker<"resources/list", { cursor?: string }> = {
  method: "resources/list",
};
export const ReadResourceRequestSchema: RequestSchemaMarker<"resources/read", { uri: string }> = {
  method: "resources/read",
};

type SchemaParams<S> = S extends RequestSchemaMarker<string, infer P> ? P : Record<string, unknown>;

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function isJsonRpcRequest(msg: JsonRpcMessage): msg is JsonRpcRequest {
  return "method" in msg && "id" in msg;
}

function isJsonRpcNotification(msg: JsonRpcMessage): msg is JsonRpcNotification {
  return "method" in msg && !("id" in msg);
}

function isJsonRpcResponse(msg: JsonRpcMessage): msg is JsonRpcSuccessResponse | JsonRpcErrorResponse {
  return !("method" in msg) && "id" in msg;
}

const PROTOCOL_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

interface PendingOutbound {
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  abortTransport: (err: Error) => void;
  cleanupSignal: () => void;
}

type InboundRequestHandler = (
  request: { method: string; params: Record<string, unknown> },
  extra: RequestHandlerExtra,
) => Promise<Record<string, unknown>>;

export interface ProtocolOptions {
  requestTimeoutMs?: number;
  maxPendingRequests?: number;
}

class ProtocolHost {
  protected transport?: Transport;
  protected closed = false;
  protected nextRequestId = 1;
  protected readonly requestTimeoutMs: number;
  protected readonly maxPendingRequests: number;
  protected readonly closeController = new AbortController();
  protected readonly pendingOutbound = new Map<JsonRpcId, PendingOutbound>();
  protected readonly inFlightInbound = new Map<JsonRpcId, AbortController>();
  protected readonly requestHandlers = new Map<string, InboundRequestHandler>();
  protected readonly notificationHandlers = new Map<string, (params: Record<string, unknown>) => void>();
  private lastTransportError?: Error;

  onclose?: () => void;
  onerror?: (error: Error) => void;

  constructor(options: ProtocolOptions = {}) {
    this.requestTimeoutMs = clampPositiveInt(
      options.requestTimeoutMs,
      MCP_PROTOCOL_LIMITS.defaultRequestTimeoutMs,
      MCP_PROTOCOL_LIMITS.maxRequestTimeoutMs,
      "requestTimeoutMs",
    );
    this.maxPendingRequests = clampPositiveInt(
      options.maxPendingRequests,
      MCP_PROTOCOL_LIMITS.maxPendingRequests,
      MCP_PROTOCOL_LIMITS.maxPendingRequests,
      "maxPendingRequests",
    );
  }

  private closePromise?: Promise<void>;

  async connect(transport: Transport): Promise<void> {
    if (this.transport) throw new Error("Already connected to a transport");
    if (this.closed) throw new McpError(ErrorCode.ConnectionClosed, "Protocol host is closed");
    this.transport = transport;
    transport.onmessage = msg => this.handleMessage(msg);
    transport.onerror = err => {
      this.lastTransportError = err;
      this.onerror?.(err);
    };
    transport.onclose = () => this.handleTransportClose();
    try {
      await transport.start();
    } catch (err) {
      if (this.transport === transport) this.transport = undefined;
      transport.onmessage = undefined;
      transport.onerror = undefined;
      transport.onclose = undefined;
      throw err;
    }
  }

  protected async sendRequest<T extends Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    options?: RequestOptions,
  ): Promise<T> {
    const transport = this.transport;
    if (!transport || this.closed) {
      throw new McpError(ErrorCode.ConnectionClosed, "Not connected");
    }
    if (this.pendingOutbound.size >= this.maxPendingRequests) {
      throw new McpError(ErrorCode.InvalidRequest, `Exceeded max pending MCP requests (${this.maxPendingRequests})`);
    }
    if (options?.signal?.aborted) {
      const reason = options.signal.reason;
      throw reason instanceof Error ? reason : new Error(String(reason ?? "Request aborted"));
    }

    const id = this.nextRequestId++;
    const timeoutMs = clampPositiveInt(
      options?.timeout,
      this.requestTimeoutMs,
      MCP_PROTOCOL_LIMITS.maxRequestTimeoutMs,
      "timeout",
    );
    const requestAbort = new AbortController();
    const linked = options?.signal ? anySignal([options.signal, requestAbort.signal]) : undefined;

    return new Promise<T>((resolve, reject) => {
      const finishReject = (err: Error) => {
        const entry = this.pendingOutbound.get(id);
        if (!entry) return;
        this.pendingOutbound.delete(id);
        clearTimeout(entry.timer);
        entry.cleanupSignal();
        reject(err);
      };

      const notifyCancelled = (reason: string) => {
        if (method === "initialize" || this.closed || !this.transport) return;
        const cancelAbort = new AbortController();
        const cancelTimer = setTimeout(() => cancelAbort.abort(), 2_000);
        const cancelLinked = anySignal([this.closeController.signal, cancelAbort.signal]);
        void this.transport.send(
          {
            jsonrpc: "2.0",
            method: "notifications/cancelled",
            params: { requestId: id, reason },
          },
          { signal: cancelLinked.signal },
        ).catch(() => {}).finally(() => {
          clearTimeout(cancelTimer);
          cancelLinked.cleanup();
        });
      };

      const onAbort = () => {
        if (!this.pendingOutbound.has(id)) return;
        const reason = options?.signal?.reason;
        const err = reason instanceof Error ? reason : new Error(String(reason ?? "Request aborted"));
        finishReject(err);
        notifyCancelled(err.message);
      };

      options?.signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        const err = new McpError(ErrorCode.RequestTimeout, `MCP request ${method} timed out after ${timeoutMs}ms`);
        requestAbort.abort(err);
        finishReject(err);
        notifyCancelled(err.message);
      }, timeoutMs);

      this.pendingOutbound.set(id, {
        resolve: res => resolve(res as T),
        reject,
        timer,
        abortTransport: err => {
          if (!requestAbort.signal.aborted) requestAbort.abort(err);
        },
        cleanupSignal: () => {
          options?.signal?.removeEventListener("abort", onAbort);
          linked?.cleanup();
        },
      });

      const payload: JsonRpcRequest = {
        jsonrpc: "2.0",
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      };
      void transport.send(payload, { signal: linked?.signal ?? requestAbort.signal }).catch(err => {
        finishReject(toError(err));
      });
    });
  }

  protected async sendNotification(method: string, params?: Record<string, unknown>): Promise<void> {
    if (!this.transport || this.closed) {
      throw new McpError(ErrorCode.ConnectionClosed, "Not connected");
    }
    await this.transport.send({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = this.performClose();
    return this.closePromise;
  }

  private async performClose(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const closeErr = new McpError(ErrorCode.ConnectionClosed, "MCP connection closed");
    this.closeController.abort(closeErr);
    this.rejectAllPending(closeErr);
    const transport = this.transport;
    this.transport = undefined;
    if (transport) await transport.close().catch(() => {});
    this.onclose?.();
  }

  private handleTransportClose(): void {
    if (this.closed) return;
    this.closed = true;
    const err = this.lastTransportError ?? new McpError(ErrorCode.ConnectionClosed, "MCP connection closed");
    this.closeController.abort(err);
    this.rejectAllPending(err);
    this.transport = undefined;
    this.onclose?.();
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pendingOutbound.entries()) {
      this.pendingOutbound.delete(id);
      clearTimeout(entry.timer);
      entry.abortTransport(err);
      entry.cleanupSignal();
      entry.reject(err);
    }
  }

  private handleMessage(msg: JsonRpcMessage): void {
    if (this.closed) return;
    this.lastTransportError = undefined;
    if (isJsonRpcResponse(msg)) {
      if (msg.id === null) return;
      const pending = this.pendingOutbound.get(msg.id);
      if (!pending) return;
      this.pendingOutbound.delete(msg.id);
      clearTimeout(pending.timer);
      pending.cleanupSignal();
      if ("error" in msg) {
        pending.reject(new McpError(msg.error.code, msg.error.message, msg.error.data));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (isJsonRpcNotification(msg)) {
      if (msg.method === "notifications/cancelled") {
        const requestId = msg.params?.requestId;
        if (isValidJsonRpcId(requestId)) {
          const controller = this.inFlightInbound.get(requestId);
          if (controller) {
            const reason = typeof msg.params?.reason === "string" ? msg.params.reason : "Cancelled by peer";
            controller.abort(new DOMException(reason, "AbortError"));
          }
        }
        return;
      }
      this.notificationHandlers.get(msg.method)?.(msg.params ?? {});
      return;
    }

    if (isJsonRpcRequest(msg)) {
      void this.handleInboundRequest(msg);
    }
  }

  private async handleInboundRequest(msg: JsonRpcRequest): Promise<void> {
    const sendResponse = async (response: JsonRpcSuccessResponse | JsonRpcErrorResponse): Promise<void> => {
      if (this.closed || !this.transport) return;
      try {
        await this.transport.send(response, { relatedRequestId: msg.id });
      } catch (err) {
        if (!this.closed) this.onerror?.(toError(err));
      }
    };

    if (msg.method === "ping") {
      await sendResponse({ jsonrpc: "2.0", id: msg.id, result: {} });
      return;
    }

    const handler = this.requestHandlers.get(msg.method);
    if (!handler) {
      await sendResponse({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: ErrorCode.MethodNotFound, message: `Method not found: ${msg.method}` },
      });
      return;
    }
    if (this.inFlightInbound.has(msg.id)) {
      await sendResponse({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: ErrorCode.InvalidRequest, message: "Duplicate active request id" },
      });
      return;
    }
    if (this.inFlightInbound.size >= this.maxPendingRequests) {
      await sendResponse({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: ErrorCode.InternalError, message: "Too many concurrent requests" },
      });
      return;
    }

    const reqController = new AbortController();
    const linked = anySignal([reqController.signal, this.closeController.signal]);
    this.inFlightInbound.set(msg.id, reqController);
    try {
      const result = await handler(
        { method: msg.method, params: msg.params ?? {} },
        { signal: linked.signal, requestId: msg.id },
      );
      if (linked.signal.aborted || this.closed) return;
      await sendResponse({ jsonrpc: "2.0", id: msg.id, result });
    } catch (err) {
      if (linked.signal.aborted || this.closed) return;
      const errorObj = err instanceof McpError
        ? { code: err.code, message: err.rawMessage, ...(err.data !== undefined ? { data: err.data } : {}) }
        : { code: ErrorCode.InternalError, message: err instanceof Error ? err.message : String(err) };
      await sendResponse({ jsonrpc: "2.0", id: msg.id, error: errorObj });
    } finally {
      this.inFlightInbound.delete(msg.id);
      linked.cleanup();
    }
  }
}

export interface ServerOptions extends ProtocolOptions {
  capabilities?: ServerCapabilities;
  instructions?: string;
}

export class Server extends ProtocolHost {
  private readonly capabilities: ServerCapabilities;
  private readonly instructions?: string;
  private initialized = false;

  constructor(
    private readonly serverInfo: ImplementationInfo,
    options: ServerOptions = {},
  ) {
    super(options);
    this.capabilities = options.capabilities ? { ...options.capabilities } : {};
    this.instructions = options.instructions;

    this.requestHandlers.set("initialize", async request => {
      const requestedVersion = request.params.protocolVersion;
      if (
        typeof requestedVersion !== "string"
        || requestedVersion.length === 0
        || requestedVersion.length > 64
        || PROTOCOL_CONTROL_CHARS_RE.test(requestedVersion)
      ) {
        throw new McpError(ErrorCode.InvalidParams, "initialize requires a valid protocolVersion");
      }
      const negotiated = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requestedVersion)
        ? requestedVersion
        : LATEST_PROTOCOL_VERSION;
      this.initialized = true;
      return {
        protocolVersion: negotiated,
        capabilities: this.capabilities,
        serverInfo: this.serverInfo,
        ...(this.instructions !== undefined ? { instructions: this.instructions } : {}),
      };
    });

    this.notificationHandlers.set("notifications/initialized", () => {
      this.initialized = true;
    });
  }

  get isInitialized(): boolean {
    return this.initialized;
  }

  hasCapability(key: keyof ServerCapabilities): boolean {
    return this.capabilities[key] !== undefined;
  }

  updateCapabilities(patch: ServerCapabilities): void {
    Object.assign(this.capabilities, patch);
  }

  setRequestHandler<S extends RequestSchemaMarker>(
    schema: S,
    handler: (
      request: { method: S["method"]; params: SchemaParams<S> },
      extra: RequestHandlerExtra,
    ) => Promise<Record<string, unknown>>,
  ): void {
    this.requestHandlers.set(schema.method, (request, extra) =>
      handler({ method: schema.method as S["method"], params: request.params as SchemaParams<S> }, extra));
  }
}

export type McpToolInputSchema = z.ZodType | z.ZodRawShape;

export type InferToolArgs<TInput extends McpToolInputSchema | undefined> =
  TInput extends z.ZodType ? z.infer<TInput>
    : TInput extends z.ZodRawShape ? z.infer<z.ZodObject<TInput>>
    : Record<string, unknown>;

export interface McpServerOptions extends ProtocolOptions {
  instructions?: string;
  capabilities?: ServerCapabilities;
}

export interface RegisterToolConfig<TInput extends McpToolInputSchema | undefined = McpToolInputSchema | undefined> {
  title?: string;
  description?: string;
  inputSchema?: TInput;
  annotations?: ToolAnnotations;
}

export interface RegisterResourceMetadata {
  title?: string;
  description?: string;
  mimeType?: string;
}

interface RegisteredTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: ToolAnnotations;
  validator: z.ZodType;
  callback: (args: Record<string, unknown>, extra: RequestHandlerExtra) => Promise<McpCallToolResult>;
}

interface RegisteredResource {
  name: string;
  uri: string;
  description?: string;
  mimeType?: string;
  callback: (uri: URL, extra: RequestHandlerExtra) => Promise<McpReadResourceResult>;
}

function isZodSchema(value: unknown): value is z.ZodType {
  return value instanceof z.ZodType
    || (typeof value === "object" && value !== null && "_zod" in value && typeof (value as { safeParse?: unknown }).safeParse === "function");
}

function compileToolInputSchema(inputSchema: McpToolInputSchema | undefined): {
  validator: z.ZodType;
  jsonSchema: Record<string, unknown>;
} {
  if (inputSchema === undefined) {
    return {
      validator: z.object({}),
      jsonSchema: { type: "object", properties: {} },
    };
  }
  const validator = isZodSchema(inputSchema) ? inputSchema : z.object(inputSchema);
  const jsonSchema = z.toJSONSchema(validator, { unrepresentable: "any", io: "input" }) as Record<string, unknown>;
  if (!Object.hasOwn(jsonSchema, "type")) jsonSchema.type = "object";
  return { validator, jsonSchema };
}

export class McpServer {
  readonly server: Server;
  private readonly tools = new Map<string, RegisteredTool>();
  private readonly resources = new Map<string, RegisteredResource>();

  constructor(serverInfo: ImplementationInfo, options: McpServerOptions = {}) {
    this.server = new Server(serverInfo, {
      capabilities: options.capabilities,
      instructions: options.instructions,
      requestTimeoutMs: options.requestTimeoutMs,
      maxPendingRequests: options.maxPendingRequests,
    });

    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [...this.tools.values()].map(tool => ({
        name: tool.name,
        ...(tool.title !== undefined ? { title: tool.title } : {}),
        ...(tool.description !== undefined ? { description: tool.description } : {}),
        inputSchema: tool.inputSchema,
        ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {}),
      })),
    }));

    this.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const name = request.params?.name;
      if (typeof name !== "string" || !this.tools.has(name)) {
        throw new McpError(ErrorCode.InvalidParams, `Tool ${String(name ?? "")} not found`);
      }
      const tool = this.tools.get(name)!;
      const rawArgs = request.params.arguments === undefined ? {} : request.params.arguments;
      if (!isPlainRecord(rawArgs)) {
        throw new McpError(ErrorCode.InvalidParams, `Tool ${name} arguments must be an object`);
      }
      const parsed = await tool.validator.safeParseAsync(rawArgs);
      if (!parsed.success) {
        throw new McpError(ErrorCode.InvalidParams, `Invalid arguments for tool ${name}: ${parsed.error.message}`);
      }
      try {
        const result = await tool.callback(parsed.data as Record<string, unknown>, extra);
        return result as unknown as Record<string, unknown>;
      } catch (err) {
        if (extra.signal.aborted) throw err;
        return {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        };
      }
    });

    this.server.setRequestHandler(ListResourcesRequestSchema, async () => ({
      resources: [...this.resources.values()].map(res => ({
        uri: res.uri,
        name: res.name,
        ...(res.description !== undefined ? { description: res.description } : {}),
        ...(res.mimeType !== undefined ? { mimeType: res.mimeType } : {}),
      })),
    }));

    this.server.setRequestHandler(ReadResourceRequestSchema, async (request, extra) => {
      const uri = request.params?.uri;
      if (typeof uri !== "string" || uri.length === 0) {
        throw new McpError(ErrorCode.InvalidParams, "Resource uri must be a non-empty string");
      }
      const resource = this.resources.get(uri);
      if (!resource) {
        throw new McpError(ErrorCode.InvalidParams, `Resource not found: ${uri}`);
      }
      const parsedUri = new URL(uri);
      return await resource.callback(parsedUri, extra) as unknown as Record<string, unknown>;
    });
  }

  registerTool<TInput extends McpToolInputSchema | undefined = undefined>(
    name: string,
    config: RegisterToolConfig<TInput>,
    callback: (args: InferToolArgs<TInput>, extra: RequestHandlerExtra) => Promise<McpCallToolResult>,
  ): void {
    if (!name || typeof name !== "string") throw new RangeError("Tool name must be a non-empty string");
    if (this.tools.has(name)) throw new Error(`Tool ${name} is already registered`);
    const { validator, jsonSchema } = compileToolInputSchema(config.inputSchema);
    this.tools.set(name, {
      name,
      title: config.title,
      description: config.description,
      inputSchema: jsonSchema,
      annotations: config.annotations,
      validator,
      callback: callback as RegisteredTool["callback"],
    });
    if (!this.server.hasCapability("tools")) {
      this.server.updateCapabilities({ tools: {} });
    }
  }

  registerResource(
    name: string,
    uri: string,
    metadata: RegisterResourceMetadata,
    callback: (uri: URL, extra: RequestHandlerExtra) => Promise<McpReadResourceResult>,
  ): void {
    if (!name || typeof name !== "string") throw new RangeError("Resource name must be a non-empty string");
    new URL(uri); // NOSONAR: the constructor throws on an invalid resource URI, which is the check
    if (this.resources.has(uri)) throw new Error(`Resource ${uri} is already registered`);
    this.resources.set(uri, {
      name,
      uri,
      description: metadata.description,
      mimeType: metadata.mimeType,
      callback,
    });
    if (!this.server.hasCapability("resources")) {
      this.server.updateCapabilities({ resources: {} });
    }
  }

  async connect(transport: Transport): Promise<void> {
    await this.server.connect(transport);
  }

  async close(): Promise<void> {
    await this.server.close();
  }
}

export interface ClientOptions extends ProtocolOptions {
  capabilities?: ClientCapabilities;
}

export class Client extends ProtocolHost {
  private readonly capabilities: ClientCapabilities;
  private serverCapabilities?: ServerCapabilities;
  private serverInfo?: ImplementationInfo;
  private instructions?: string;
  private protocolVersion?: string;

  constructor(
    private readonly clientInfo: ImplementationInfo,
    options: ClientOptions = {},
  ) {
    super(options);
    this.capabilities = options.capabilities ? { ...options.capabilities } : {};
  }

  override async connect(transport: Transport, options?: RequestOptions): Promise<void> {
    try {
      await super.connect(transport);
      const initResult = await this.sendRequest<{
        protocolVersion?: unknown;
        capabilities?: unknown;
        serverInfo?: unknown;
        instructions?: unknown;
      }>(
        "initialize",
        {
          protocolVersion: LATEST_PROTOCOL_VERSION,
          capabilities: this.capabilities,
          clientInfo: this.clientInfo,
        },
        options,
      );
      if (
        !isPlainRecord(initResult)
        || typeof initResult.protocolVersion !== "string"
        || initResult.protocolVersion.length === 0
        || initResult.protocolVersion.length > 64
        || PROTOCOL_CONTROL_CHARS_RE.test(initResult.protocolVersion)
      ) {
        throw new McpError(ErrorCode.InvalidRequest, "Server returned invalid initialize response");
      }
      this.protocolVersion = initResult.protocolVersion;
      transport.protocolVersion = initResult.protocolVersion;
      this.serverCapabilities = isPlainRecord(initResult.capabilities) ? initResult.capabilities : {};
      if (isPlainRecord(initResult.serverInfo) && typeof initResult.serverInfo.name === "string" && typeof initResult.serverInfo.version === "string") {
        this.serverInfo = { name: initResult.serverInfo.name, version: initResult.serverInfo.version };
      }
      this.instructions = typeof initResult.instructions === "string" ? initResult.instructions : undefined;
      await this.sendNotification("notifications/initialized");
    } catch (err) {
      await this.close().catch(() => {});
      throw err;
    }
  }

  getServerCapabilities(): ServerCapabilities | undefined {
    return this.serverCapabilities;
  }

  getServerVersion(): ImplementationInfo | undefined {
    return this.serverInfo;
  }

  getInstructions(): string | undefined {
    return this.instructions;
  }

  getProtocolVersion(): string | undefined {
    return this.protocolVersion;
  }

  async ping(options?: RequestOptions): Promise<Record<string, unknown>> {
    return await this.sendRequest("ping", undefined, options);
  }

  async listTools(params?: { cursor?: string }, options?: RequestOptions): Promise<{ tools: McpToolDefinition[]; nextCursor?: string }> {
    const res = await this.sendRequest("tools/list", params, options);
    if (
      !isPlainRecord(res)
      || !Array.isArray(res.tools)
      || !res.tools.every(tool =>
        isPlainRecord(tool)
        && typeof tool.name === "string"
        && tool.name.length > 0
        && (tool.inputSchema === undefined || isPlainRecord(tool.inputSchema)))
    ) {
      throw new McpError(ErrorCode.InvalidRequest, "Server returned invalid tools/list response");
    }
    return res as { tools: McpToolDefinition[]; nextCursor?: string };
  }

  async callTool(
    params: { name: string; arguments?: Record<string, unknown> },
    _resultSchema?: unknown,
    options?: RequestOptions,
  ): Promise<McpCallToolResult> {
    const res = await this.sendRequest("tools/call", params, options);
    if (
      !isPlainRecord(res)
      || (res.content !== undefined && (!Array.isArray(res.content) || !res.content.every(isPlainRecord)))
    ) {
      throw new McpError(ErrorCode.InvalidRequest, "Server returned invalid tools/call response");
    }
    return {
      ...res,
      content: Array.isArray(res.content) ? res.content : [],
    } as McpCallToolResult;
  }

  async listResources(params?: { cursor?: string }, options?: RequestOptions): Promise<{ resources: McpResourceDefinition[]; nextCursor?: string }> {
    const res = await this.sendRequest("resources/list", params, options);
    if (
      !isPlainRecord(res)
      || !Array.isArray(res.resources)
      || !res.resources.every(item => isPlainRecord(item) && typeof item.uri === "string" && item.uri.length > 0)
    ) {
      throw new McpError(ErrorCode.InvalidRequest, "Server returned invalid resources/list response");
    }
    return res as { resources: McpResourceDefinition[]; nextCursor?: string };
  }

  async readResource(params: { uri: string }, options?: RequestOptions): Promise<McpReadResourceResult> {
    const res = await this.sendRequest("resources/read", params, options);
    if (
      !isPlainRecord(res)
      || !Array.isArray(res.contents)
      || !res.contents.every(isPlainRecord)
    ) {
      throw new McpError(ErrorCode.InvalidRequest, "Server returned invalid resources/read response");
    }
    return res as unknown as McpReadResourceResult;
  }
}

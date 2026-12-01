import {
  assertJsonNestingDepth,
  DEFAULT_MAX_JSON_NESTING_DEPTH,
} from "./json-depth-guard";

export const LATEST_PROTOCOL_VERSION = "2025-11-25";
export const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

export const MCP_PROTOCOL_LIMITS = Object.freeze({
  maxLineBytes: 16 * 1024 * 1024,
  maxResponseBytes: 16 * 1024 * 1024,
  maxSseEventBytes: 16 * 1024 * 1024,
  maxSseBufferBytes: 16 * 1024 * 1024,
  maxJsonDepth: DEFAULT_MAX_JSON_NESTING_DEPTH,
  maxPendingRequests: 128,
  defaultRequestTimeoutMs: 120_000,
  maxRequestTimeoutMs: 600_000,
  maxBatchSize: 32,
  maxSessionIdChars: 4096,
  maxHttpErrorSnippetBytes: 4096,
  maxSseDataLines: 65_536,
  stdioCloseGraceMs: 2_000,
  taskkillTimeoutMs: 5_000,
});

export const ErrorCode = {
  ConnectionClosed: -32000,
  RequestTimeout: -32001,
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
} as const;

export class McpError extends Error {
  readonly rawMessage: string;

  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(
      code === ErrorCode.ConnectionClosed || code === ErrorCode.RequestTimeout
        ? message
        : `MCP error ${code}: ${message}`,
    );
    this.name = "McpError";
    this.rawMessage = message;
  }
}

export type JsonRpcId = string | number;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: Record<string, unknown>;
}

export interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcNotification
  | JsonRpcResponse;

const utf8Fatal = new TextDecoder("utf-8", { fatal: true });
const utf8Lossy = new TextDecoder("utf-8", { fatal: false });
const utf8Encoder = new TextEncoder();
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function clampPositiveInt(
  value: number | undefined,
  fallback: number,
  hardMax: number,
  label: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > hardMax) {
    throw new RangeError(`${label} must be a safe integer in 1..${hardMax}`);
  }
  return value;
}

export function isValidJsonRpcId(value: unknown): value is JsonRpcId {
  if (typeof value === "string") return value.length > 0 && value.length <= 512;
  return typeof value === "number" && Number.isFinite(value);
}

export function parseJsonRpcMessage(raw: unknown): JsonRpcMessage {
  if (!isPlainRecord(raw)) {
    throw new McpError(ErrorCode.InvalidRequest, "JSON-RPC message must be a JSON object");
  }
  if (raw.jsonrpc !== "2.0") {
    throw new McpError(ErrorCode.InvalidRequest, 'JSON-RPC message must specify jsonrpc: "2.0"');
  }
  const hasId = Object.hasOwn(raw, "id") && raw.id !== undefined;
  if (hasId && !isValidJsonRpcId(raw.id)) {
    throw new McpError(ErrorCode.InvalidRequest, "JSON-RPC id must be a non-empty string or finite number");
  }
  const hasMethod = Object.hasOwn(raw, "method") && raw.method !== undefined;
  const hasResult = Object.hasOwn(raw, "result") && raw.result !== undefined;
  const hasError = Object.hasOwn(raw, "error") && raw.error !== undefined;

  if (hasMethod) {
    if (hasResult || hasError) {
      throw new McpError(ErrorCode.InvalidRequest, "JSON-RPC request/notification cannot carry result or error");
    }
    if (typeof raw.method !== "string" || raw.method.length === 0 || raw.method.length > 256 || CONTROL_CHARS_RE.test(raw.method)) {
      throw new McpError(ErrorCode.InvalidRequest, "JSON-RPC method is invalid");
    }
    const hasParams = Object.hasOwn(raw, "params") && raw.params !== undefined;
    if (hasParams && !isPlainRecord(raw.params)) {
      throw new McpError(ErrorCode.InvalidParams, "JSON-RPC params must be an object");
    }
    if (hasId) {
      return {
        jsonrpc: "2.0",
        id: raw.id as JsonRpcId,
        method: raw.method,
        ...(hasParams ? { params: raw.params as Record<string, unknown> } : {}),
      };
    }
    return {
      jsonrpc: "2.0",
      method: raw.method,
      ...(hasParams ? { params: raw.params as Record<string, unknown> } : {}),
    };
  }

  if (!hasId) {
    throw new McpError(ErrorCode.InvalidRequest, "JSON-RPC response must include id");
  }
  if (hasResult === hasError) {
    throw new McpError(ErrorCode.InvalidRequest, "JSON-RPC response must include exactly one of result or error");
  }
  if (hasResult) {
    if (!isPlainRecord(raw.result)) {
      throw new McpError(ErrorCode.InvalidRequest, "JSON-RPC result must be an object");
    }
    return {
      jsonrpc: "2.0",
      id: raw.id as JsonRpcId,
      result: raw.result,
    };
  }
  if (!isPlainRecord(raw.error) || !Number.isInteger(raw.error.code) || typeof raw.error.message !== "string") {
    throw new McpError(ErrorCode.InvalidRequest, "JSON-RPC error must include integer code and string message");
  }
  return {
    jsonrpc: "2.0",
    id: raw.id as JsonRpcId,
    error: {
      code: raw.error.code as number,
      message: raw.error.message,
      ...(Object.hasOwn(raw.error, "data") && raw.error.data !== undefined ? { data: raw.error.data } : {}),
    },
  };
}

function parseJsonValueFromBytes(bytes: Uint8Array, maxBytes: number, maxDepth: number): unknown {
  if (bytes.byteLength > maxBytes) {
    throw new McpError(ErrorCode.InvalidRequest, `MCP payload exceeds ${maxBytes} bytes`);
  }
  let text: string;
  try {
    text = utf8Fatal.decode(bytes);
  } catch {
    throw new McpError(ErrorCode.ParseError, "Invalid UTF-8 in MCP payload");
  }
  try {
    assertJsonNestingDepth(bytes, maxDepth);
  } catch (err) {
    throw new McpError(ErrorCode.InvalidRequest, err instanceof Error ? err.message : "JSON nesting depth exceeded");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new McpError(ErrorCode.ParseError, "Malformed JSON in MCP payload");
  }
}

export function parseJsonRpcBytes(bytes: Uint8Array, maxBytes: number, maxDepth: number): JsonRpcMessage {
  return parseJsonRpcMessage(parseJsonValueFromBytes(bytes, maxBytes, maxDepth));
}

export function parseJsonRpcBytesOrBatch(
  bytes: Uint8Array,
  maxBytes: number,
  maxDepth: number,
  maxBatchSize: number = MCP_PROTOCOL_LIMITS.maxBatchSize,
): JsonRpcMessage[] {
  const parsed = parseJsonValueFromBytes(bytes, maxBytes, maxDepth);
  if (Array.isArray(parsed)) {
    if (parsed.length === 0 || parsed.length > maxBatchSize) {
      throw new McpError(ErrorCode.InvalidRequest, `JSON-RPC batch size must be in 1..${maxBatchSize}`);
    }
    return parsed.map(parseJsonRpcMessage);
  }
  return [parseJsonRpcMessage(parsed)];
}

function isAsciiWs(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0d;
}

function trimLineBytes(bytes: Uint8Array): Uint8Array {
  let start = 0;
  let end = bytes.byteLength;
  while (start < end && isAsciiWs(bytes[start]!)) start += 1;
  while (end > start && isAsciiWs(bytes[end - 1]!)) end -= 1;
  return start === 0 && end === bytes.byteLength ? bytes : bytes.subarray(start, end);
}

function concatUint8Arrays(chunks: Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export class NdjsonLineFramer {
  private chunks: Uint8Array[] = [];
  private pendingBytes = 0;

  constructor(
    private readonly maxLineBytes: number,
    private readonly maxJsonDepth: number,
  ) {}

  push(chunk: Uint8Array): JsonRpcMessage[] {
    const out: JsonRpcMessage[] = [];
    let start = 0;
    while (start < chunk.byteLength) {
      const nl = chunk.indexOf(0x0a, start);
      if (nl === -1) {
        const tailLen = chunk.byteLength - start;
        if (this.pendingBytes + tailLen > this.maxLineBytes) {
          this.reset();
          throw new McpError(ErrorCode.InvalidRequest, `NDJSON line exceeds ${this.maxLineBytes} bytes`);
        }
        this.chunks.push(chunk.slice(start));
        this.pendingBytes += tailLen;
        break;
      }
      const segLen = nl - start;
      if (this.pendingBytes + segLen > this.maxLineBytes) {
        this.reset();
        throw new McpError(ErrorCode.InvalidRequest, `NDJSON line exceeds ${this.maxLineBytes} bytes`);
      }
      const line = this.takeLine(chunk.subarray(start, nl));
      start = nl + 1;
      const trimmed = trimLineBytes(line);
      if (trimmed.byteLength > 0) {
        out.push(parseJsonRpcBytes(trimmed, this.maxLineBytes, this.maxJsonDepth));
      }
    }
    return out;
  }

  flush(): JsonRpcMessage[] {
    if (this.pendingBytes === 0) return [];
    const line = concatUint8Arrays(this.chunks, this.pendingBytes);
    this.reset();
    const trimmed = trimLineBytes(line);
    if (trimmed.byteLength === 0) return [];
    return [parseJsonRpcBytes(trimmed, this.maxLineBytes, this.maxJsonDepth)];
  }

  reset(): void {
    this.chunks = [];
    this.pendingBytes = 0;
  }

  private takeLine(tail: Uint8Array): Uint8Array {
    if (this.pendingBytes === 0) return tail;
    const chunks = this.chunks;
    const total = this.pendingBytes + tail.byteLength;
    this.chunks = [];
    this.pendingBytes = 0;
    if (tail.byteLength > 0) chunks.push(tail);
    return concatUint8Arrays(chunks, total);
  }
}

export async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null && /^\d+$/.test(declaredLength.trim())) {
    const parsedLength = Number(declaredLength.trim());
    if (!Number.isSafeInteger(parsedLength) || parsedLength > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new McpError(ErrorCode.InvalidRequest, `HTTP response exceeds ${maxBytes} bytes`);
    }
  }
  const body = response.body;
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const onAbort = () => { void reader.cancel(signal?.reason).catch(() => {}); };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new McpError(ErrorCode.InvalidRequest, `HTTP response exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
      total += value.byteLength;
    }
    return concatUint8Arrays(chunks, total);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try { reader.releaseLock(); } catch { /* already released */ }
  }
}

export async function readBoundedErrorSnippet(response: Response): Promise<string> {
  try {
    const body = response.body;
    if (!body) return "";
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (total < MCP_PROTOCOL_LIMITS.maxHttpErrorSnippetBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const remaining = MCP_PROTOCOL_LIMITS.maxHttpErrorSnippetBytes - total;
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
        chunks.push(slice);
        total += slice.byteLength;
        if (total >= MCP_PROTOCOL_LIMITS.maxHttpErrorSnippetBytes) {
          await reader.cancel().catch(() => {});
          break;
        }
      }
      return utf8Lossy.decode(concatUint8Arrays(chunks, total)).trim();
    } finally {
      try { await reader.cancel(); } catch { /* ignore */ }
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  } catch {
    return "";
  }
}

export async function consumeSseStream(
  body: ReadableStream<Uint8Array>,
  options: {
    maxEventBytes: number;
    maxBufferBytes: number;
    maxJsonDepth: number;
    signal?: AbortSignal;
    onMessage: (msg: JsonRpcMessage) => void;
  },
): Promise<void> {
  const { maxEventBytes, maxBufferBytes, maxJsonDepth, signal, onMessage } = options;
  const reader = body.getReader();
  const onAbort = () => { void reader.cancel(signal?.reason).catch(() => {}); };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });

  let lineChunks: Uint8Array[] = [];
  let lineBytes = 0;
  let skipNextLf = false;
  let eventName: string | undefined;
  let dataLines: string[] = [];
  let dataBytes = 0;

  const resetAll = (): void => {
    lineChunks = [];
    lineBytes = 0;
    eventName = undefined;
    dataLines = [];
    dataBytes = 0;
  };

  const dispatchEvent = (): void => {
    if (dataLines.length === 0) {
      eventName = undefined;
      return;
    }
    const name = eventName;
    const joined = dataLines.join("\n");
    eventName = undefined;
    dataLines = [];
    dataBytes = 0;
    if (name !== undefined && name !== "message") return;
    if (joined.trim().length === 0) return;
    const payload = utf8Encoder.encode(joined);
    const message = parseJsonRpcBytes(payload, maxEventBytes, maxJsonDepth);
    onMessage(message);
  };

  const processLine = (rawLine: Uint8Array): void => {
    if (rawLine.byteLength === 0) {
      dispatchEvent();
      return;
    }
    let line: string;
    try {
      line = utf8Fatal.decode(rawLine);
    } catch {
      throw new McpError(ErrorCode.ParseError, "Invalid UTF-8 in SSE stream");
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let valueStart = colon === -1 ? line.length : colon + 1;
    if (line[valueStart] === " ") valueStart += 1;
    const value = line.slice(valueStart);
    if (field === "event") {
      if (utf8Encoder.encode(value).byteLength > maxBufferBytes) {
        throw new McpError(ErrorCode.InvalidRequest, `SSE event name exceeds ${maxBufferBytes} bytes`);
      }
      eventName = value;
    } else if (field === "data") {
      if (dataLines.length >= MCP_PROTOCOL_LIMITS.maxSseDataLines) {
        throw new McpError(ErrorCode.InvalidRequest, `SSE event exceeds ${MCP_PROTOCOL_LIMITS.maxSseDataLines} lines`);
      }
      const valueBytes = utf8Encoder.encode(value).byteLength;
      const nextEventBytes = dataBytes + valueBytes + (dataLines.length > 0 ? 1 : 0);
      if (nextEventBytes > maxEventBytes || nextEventBytes > maxBufferBytes) {
        throw new McpError(ErrorCode.InvalidRequest, `SSE event exceeds ${Math.min(maxEventBytes, maxBufferBytes)} bytes`);
      }
      dataLines.push(value);
      dataBytes = nextEventBytes;
    }
  };

  const pushChunk = (chunk: Uint8Array): void => {
    let start = 0;
    while (start < chunk.byteLength) {
      if (skipNextLf) {
        skipNextLf = false;
        if (chunk[start] === 0x0a) {
          start += 1;
          continue;
        }
      }
      const nextLf = chunk.indexOf(0x0a, start);
      const nextCr = chunk.indexOf(0x0d, start);
      const newline = nextCr < 0 ? nextLf : nextLf < 0 ? nextCr : Math.min(nextCr, nextLf);
      if (newline < 0) {
        const rem = chunk.byteLength - start;
        if (lineBytes + dataBytes + rem > maxBufferBytes) {
          throw new McpError(ErrorCode.InvalidRequest, `SSE buffer exceeds ${maxBufferBytes} bytes`);
        }
        lineChunks.push(chunk.slice(start));
        lineBytes += rem;
        return;
      }
      const segLen = newline - start;
      if (lineBytes + dataBytes + segLen > maxBufferBytes) {
        throw new McpError(ErrorCode.InvalidRequest, `SSE buffer exceeds ${maxBufferBytes} bytes`);
      }
      const tail = chunk.subarray(start, newline);
      const complete = lineBytes === 0
        ? tail
        : concatUint8Arrays([...lineChunks, ...(tail.byteLength > 0 ? [tail] : [])], lineBytes + tail.byteLength);
      lineChunks = [];
      lineBytes = 0;
      skipNextLf = chunk[newline] === 0x0d;
      start = newline + 1;
      processLine(complete);
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value && value.byteLength > 0) pushChunk(value);
      if (!done) continue;
      if (lineBytes > 0) {
        const trailing = concatUint8Arrays(lineChunks, lineBytes);
        lineChunks = [];
        lineBytes = 0;
        processLine(trailing);
      }
      dispatchEvent();
      break;
    }
  } catch (err) {
    resetAll();
    throw err;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try { await reader.cancel(); } catch { /* already closed */ }
    try { reader.releaseLock(); } catch { /* already released */ }
  }
}

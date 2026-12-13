import {
  assertJsonNestingDepth,
  DEFAULT_MAX_JSON_NESTING_DEPTH,
} from "./json-depth-guard";
import {
  createInterruptibleStreamReader,
  readBoundedResponseBytes as readBoundedBodyBytes,
  readBoundedResponsePrefixBytes,
} from "./bounded-body";
import { CrLfLineScanner } from "./sse-decoder";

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
  maxSseStreamBytes: 64 * 1024 * 1024,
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
  id: JsonRpcId | null;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcNotification
  | JsonRpcResponse;

const utf8Fatal = new TextDecoder("utf-8", { fatal: true });
const utf8Lossy = new TextDecoder("utf-8", { fatal: false });
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const SSE_FIELD_DATA_BYTES = [0x64, 0x61, 0x74, 0x61] as const;
const SSE_FIELD_EVENT_BYTES = [0x65, 0x76, 0x65, 0x6e, 0x74] as const;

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
  const hasMethod = Object.hasOwn(raw, "method") && raw.method !== undefined;
  const hasResult = Object.hasOwn(raw, "result") && raw.result !== undefined;
  const hasError = Object.hasOwn(raw, "error") && raw.error !== undefined;
  const isNullErrorId = hasError && !hasMethod && !hasResult && raw.id === null;
  if (hasId && !isNullErrorId && !isValidJsonRpcId(raw.id)) {
    throw new McpError(ErrorCode.InvalidRequest, "JSON-RPC id must be a non-empty string or finite number");
  }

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
  if (!isPlainRecord(raw.error) || !Number.isSafeInteger(raw.error.code) || typeof raw.error.message !== "string") {
    throw new McpError(ErrorCode.InvalidRequest, "JSON-RPC error must include integer code and string message");
  }
  return {
    jsonrpc: "2.0",
    id: isNullErrorId ? null : (raw.id as JsonRpcId),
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

function toAbortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  return new DOMException(String(reason ?? "The operation was aborted."), "AbortError");
}

export async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (signal?.aborted) {
    await response.body?.cancel(signal.reason).catch(() => {});
    throw toAbortError(signal);
  }
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null && /^\d+$/.test(declaredLength.trim())) {
    const parsedLength = Number(declaredLength.trim());
    if (!Number.isSafeInteger(parsedLength) || parsedLength > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new McpError(ErrorCode.InvalidRequest, `HTTP response exceeds ${maxBytes} bytes`);
    }
  }
  let result: Awaited<ReturnType<typeof readBoundedBodyBytes>>;
  try {
    result = await readBoundedBodyBytes(response, { maxBytes, signal });
  } catch (err) {
    if (signal?.aborted) throw toAbortError(signal);
    throw err;
  }
  if (result.oversized) {
    throw new McpError(ErrorCode.InvalidRequest, `HTTP response exceeds ${maxBytes} bytes`);
  }
  return result.bytes;
}

export async function readBoundedErrorSnippet(response: Response, signal?: AbortSignal): Promise<string> {
  try {
    const bytes = await readBoundedResponsePrefixBytes(
      response,
      MCP_PROTOCOL_LIMITS.maxHttpErrorSnippetBytes,
      signal,
    );
    return bytes.byteLength === 0 ? "" : utf8Lossy.decode(bytes).trim();
  } catch {
    return "";
  }
}

function matchSseFieldBytes(input: Uint8Array, prefix: readonly number[]): number {
  const plen = prefix.length;
  if (input.byteLength < plen) return -1;
  for (let i = 0; i < plen; i += 1) {
    if (input[i] !== prefix[i]) return -1;
  }
  if (input.byteLength === plen) return plen;
  if (input[plen] !== 0x3a) return -1;
  let valueStart = plen + 1;
  if (valueStart < input.byteLength && input[valueStart] === 0x20) valueStart += 1;
  return valueStart;
}

function isAllAsciiWhitespace(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.byteLength; i += 1) {
    const b = bytes[i]!;
    if (b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) return false;
  }
  return true;
}

function hasNonAscii(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.byteLength; i += 1) {
    if (bytes[i]! >= 0x80) return true;
  }
  return false;
}

function validateUtf8Bytes(bytes: Uint8Array): string | undefined {
  if (!hasNonAscii(bytes)) return undefined;
  try {
    return utf8Fatal.decode(bytes);
  } catch {
    throw new McpError(ErrorCode.ParseError, "Invalid UTF-8 in SSE stream");
  }
}

function joinDataChunksWithLf(chunks: Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    if (i > 0) {
      out[offset] = 0x0a;
      offset += 1;
    }
    const chunk = chunks[i]!;
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function consumeSseStream(
  body: ReadableStream<Uint8Array>,
  options: {
    maxEventBytes: number;
    maxBufferBytes: number;
    maxStreamBytes: number;
    maxJsonDepth: number;
    signal?: AbortSignal;
    onMessage: (msg: JsonRpcMessage) => void;
  },
): Promise<void> {
  const { maxEventBytes, maxBufferBytes, maxStreamBytes, maxJsonDepth, signal, onMessage } = options;
  if (signal?.aborted) {
    await body.cancel(signal.reason).catch(() => {});
    throw toAbortError(signal);
  }
  const reader = body.getReader();
  const waiting = createInterruptibleStreamReader(reader, signal, toAbortError);

  let lineChunks: Uint8Array[] = [];
  let lineBytes = 0;
  const lineScanner = new CrLfLineScanner();
  let isFirstLine = true;
  let eventName: string | undefined;
  let dataChunks: Uint8Array[] = [];
  let singleLineDecoded: string | undefined;
  let dataBytes = 0;
  let streamBytes = 0;
  let completed = false;

  const resetAll = (): void => {
    lineChunks = [];
    lineBytes = 0;
    eventName = undefined;
    dataChunks = [];
    singleLineDecoded = undefined;
    dataBytes = 0;
  };

  const dispatchEvent = (): void => {
    if (dataChunks.length === 0) {
      eventName = undefined;
      return;
    }
    const name = eventName;
    const chunks = dataChunks;
    const preDecoded = singleLineDecoded;
    const totalBytes = dataBytes;
    eventName = undefined;
    dataChunks = [];
    singleLineDecoded = undefined;
    dataBytes = 0;
    if (name !== undefined && name !== "" && name !== "message") return;
    const payload = joinDataChunksWithLf(chunks, totalBytes);
    if (isAllAsciiWhitespace(payload)) return;
    if (payload.byteLength > maxEventBytes) {
      throw new McpError(ErrorCode.InvalidRequest, `MCP payload exceeds ${maxEventBytes} bytes`);
    }
    let text: string;
    if (chunks.length === 1 && preDecoded !== undefined) {
      text = preDecoded;
    } else {
      try {
        text = utf8Fatal.decode(payload);
      } catch {
        throw new McpError(ErrorCode.ParseError, "Invalid UTF-8 in SSE stream");
      }
    }
    if (text.trim().length === 0) return;
    try {
      assertJsonNestingDepth(payload, maxJsonDepth);
    } catch (err) {
      throw new McpError(ErrorCode.InvalidRequest, err instanceof Error ? err.message : "JSON nesting depth exceeded");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new McpError(ErrorCode.ParseError, "Malformed JSON in MCP payload");
    }
    onMessage(parseJsonRpcMessage(parsed));
  };

  const processLine = (rawLine: Uint8Array): void => {
    let input = rawLine;
    if (isFirstLine) {
      isFirstLine = false;
      if (input.byteLength >= 3 && input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf) {
        input = input.subarray(3);
      }
    }
    if (input.byteLength === 0) {
      dispatchEvent();
      return;
    }
    if (input[0] === 0x3a) {
      validateUtf8Bytes(input);
      return;
    }
    const dataValueStart = matchSseFieldBytes(input, SSE_FIELD_DATA_BYTES);
    if (dataValueStart >= 0) {
      // Validate UTF-8 immediately (fail-closed even if stream ends before blank line)
      // and copy only the bounded value slice so pooled/large chunk buffers are never aliased or pinned.
      const valueSlice = input.slice(dataValueStart);
      const decoded = validateUtf8Bytes(valueSlice);
      if (dataChunks.length >= MCP_PROTOCOL_LIMITS.maxSseDataLines) {
        throw new McpError(ErrorCode.InvalidRequest, `SSE event exceeds ${MCP_PROTOCOL_LIMITS.maxSseDataLines} lines`);
      }
      const valueBytes = valueSlice.byteLength;
      const nextEventBytes = dataBytes + valueBytes + (dataChunks.length > 0 ? 1 : 0);
      if (nextEventBytes > maxEventBytes || nextEventBytes > maxBufferBytes) {
        throw new McpError(ErrorCode.InvalidRequest, `SSE event exceeds ${Math.min(maxEventBytes, maxBufferBytes)} bytes`);
      }
      singleLineDecoded = dataChunks.length === 0 ? decoded : undefined;
      dataChunks.push(valueSlice);
      dataBytes = nextEventBytes;
      return;
    }
    const eventValueStart = matchSseFieldBytes(input, SSE_FIELD_EVENT_BYTES);
    if (eventValueStart >= 0) {
      const valueBytes = input.byteLength - eventValueStart;
      if (valueBytes > maxBufferBytes) {
        throw new McpError(ErrorCode.InvalidRequest, `SSE event name exceeds ${maxBufferBytes} bytes`);
      }
      try {
        eventName = utf8Fatal.decode(input.subarray(eventValueStart));
      } catch {
        throw new McpError(ErrorCode.ParseError, "Invalid UTF-8 in SSE stream");
      }
      return;
    }
    validateUtf8Bytes(input);
  };

  const pushChunk = (chunk: Uint8Array): void => {
    // Total bytes bound the number of lines, so blank/comment lines (which never fill the buffer) cannot stall the loop.
    streamBytes += chunk.byteLength;
    if (streamBytes > maxStreamBytes) {
      throw new McpError(ErrorCode.InvalidRequest, `SSE stream exceeds ${maxStreamBytes} bytes`);
    }
    lineScanner.beginBytes(chunk);
    while (lineScanner.nextBytes(chunk)) {
      const segLen = lineScanner.segEnd - lineScanner.segStart;
      if (!lineScanner.terminated) {
        if (lineBytes + dataBytes + segLen > maxBufferBytes) {
          throw new McpError(ErrorCode.InvalidRequest, `SSE buffer exceeds ${maxBufferBytes} bytes`);
        }
        lineChunks.push(chunk.slice(lineScanner.segStart, lineScanner.segEnd));
        lineBytes += segLen;
        return;
      }
      if (segLen === 0 && lineBytes === 0) {
        if (isFirstLine) isFirstLine = false;
        if (dataChunks.length > 0 || eventName !== undefined) dispatchEvent();
        continue;
      }
      if (lineBytes + dataBytes + segLen > maxBufferBytes) {
        throw new McpError(ErrorCode.InvalidRequest, `SSE buffer exceeds ${maxBufferBytes} bytes`);
      }
      const tail = chunk.subarray(lineScanner.segStart, lineScanner.segEnd);
      const complete = lineBytes === 0
        ? tail
        : concatUint8Arrays([...lineChunks, ...(tail.byteLength > 0 ? [tail] : [])], lineBytes + tail.byteLength);
      lineChunks = [];
      lineBytes = 0;
      processLine(complete);
    }
  };

  try {
    for (;;) {
      const { done, value } = await waiting.read();
      if (value && value.byteLength > 0) pushChunk(value);
      if (!done) continue;
      // Per WHATWG SSE spec, incomplete events without a blank-line terminator at EOF are discarded.
      resetAll();
      completed = true;
      break;
    }
  } catch (err) {
    resetAll();
    throw err;
  } finally {
    waiting.dispose();
    if (!completed) {
      try { await reader.cancel(signal?.aborted ? signal.reason : undefined); } catch { /* already closed */ }
    }
    try { reader.releaseLock(); } catch { /* already released */ }
  }
}

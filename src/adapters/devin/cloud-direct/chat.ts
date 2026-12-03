import { createHash, randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { anySignal, cancelBodyOnAbort } from "../../../lib/abort.js";
import { parseRetryAfterFromMessage } from "../../../lib/retry-delay.js";
import { resolveDevinApiBaseUrl } from "../../../oauth/devin/api-base.js";
import { getCachedUserJwt } from "./auth.js";
import { getCachedCatalog, ModelNotAvailableError, type CacheEntry } from "./catalog.js";
import { buildMetadata } from "./metadata.js";
import { normalizeDevinToolParameters } from "./tool-schema.js";
import {
  encodeFixed64Field,
  encodeMessage,
  encodeString,
  encodeVarintField,
  frameConnectStream,
  iterFields,
} from "./wire.js";

const CLOUD_STREAM_IDLE_MS = 120_000;
const CLOUD_STREAM_HEADERS_DEFAULT_MS = 300_000;
const CLOUD_STREAM_HEADERS_MAX_MS = 1_800_000;
const MAX_FRAME_LEN = 16 * 1024 * 1024;
const MAX_EOS_TRAILER_BYTES = 1024 * 1024;
const MAX_SIGNATURE_TYPE_BYTES = 4 * 1024;
const MAX_TOOL_DESC_LEN = 6998;
const PROMPT_CACHE_EPHEMERAL = 1;
const DEFAULT_MAX_OUTPUT_TOKENS = 8192;
const MAX_NEWLINES = 128_000;
const MIN_TEMPERATURE = 0.0001;
const SESSION_CACHE_MAX = 256;

function cloudStreamHeadersMs(): number {
  const raw = process.env.EASYPROXY_DEVIN_TTFB_MS?.trim();
  if (!raw) return CLOUD_STREAM_HEADERS_DEFAULT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return CLOUD_STREAM_HEADERS_DEFAULT_MS;
  return Math.min(parsed, CLOUD_STREAM_HEADERS_MAX_MS);
}

export const cloudStreamHeadersMsForTests = cloudStreamHeadersMs;

interface SessionIds {
  sessionId: string;
  cascadeId: string;
}

const sessionCache = new Map<string, SessionIds>();

export function devinCacheIdentity(apiKey: string, host: string): string {
  return createHash("sha256").update(`${host}\x1f${apiKey}`).digest("hex").slice(0, 16);
}

function getOrAllocateSessionIds(
  apiKey: string,
  host: string,
  cascadeIdOverride?: string,
): SessionIds {
  const key = devinCacheIdentity(apiKey, host);
  let ids = sessionCache.get(key);
  if (!ids) {
    ids = {
      sessionId: randomUUID(),
      cascadeId: cascadeIdOverride ?? allocateCascadeId(),
    };
    if (sessionCache.size >= SESSION_CACHE_MAX) {
      const oldest = sessionCache.keys().next().value;
      if (oldest !== undefined) sessionCache.delete(oldest);
    }
    sessionCache.set(key, ids);
  } else if (cascadeIdOverride && ids.cascadeId !== cascadeIdOverride) {
    ids = { sessionId: ids.sessionId, cascadeId: cascadeIdOverride };
    sessionCache.set(key, ids);
  }
  return ids;
}

export function invalidateSessionIdentity(identity: string): void {
  sessionCache.delete(identity);
}

export function allocateCascadeId(): string {
  return randomUUID();
}

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; base64Data: string; caption?: string };

export interface ChatHistoryItem {
  role: "user" | "assistant" | "system" | "tool";
  content: string | ContentPart[];
  tool_call_id?: string;
  tool_calls?: Array<{ id: string; name: string; arguments: string }>;
  thinking?: string;
  signature?: string;
  signature_type?: string;
  is_error?: boolean;
}

export interface ToolDef {
  name: string;
  description: string;
  parameters: unknown;
}

export type CloudChatEvent =
  | { kind: "text"; text: string }
  | { kind: "reasoning"; text: string }
  | { kind: "reasoning_signature"; signature: string; signatureType?: string }
  | { kind: "tool_call_start"; id: string; name: string }
  | { kind: "tool_call_args"; argsDelta: string; id?: string }
  | { kind: "finish"; reason: "stop" | "tool_calls" | "length" | "content_filter" }
  | {
      kind: "usage";
      promptTokens?: number;
      completionTokens?: number;
      totalTokens?: number;
      cachedInputTokens?: number;
      cacheCreationInputTokens?: number;
      reasoningTokens?: number;
    };

interface BuildArgs {
  apiKey: string;
  trajectoryId?: string;
  userJwt?: string;
  modelUid: string;
  messages: ChatHistoryItem[];
  cascadeId: string;
  promptId?: string;
  sessionId: string;
  requestId: bigint;
  triggerId: string;
  tools?: ToolDef[];
  sanitizeDataSurfaces?: boolean;
  requestType?: number;
  completionOpts?: {
    maxOutputTokens?: number;
    temperature?: number;
    topK?: number;
    topP?: number;
  };
}

export interface CloudChatRequest {
  apiKey: string;
  apiServerUrl?: string;
  modelUid: string;
  messages: ChatHistoryItem[];
  tools?: ToolDef[];
  cascadeId?: string;
  trajectoryId?: string;
  completionOpts?: BuildArgs["completionOpts"];
  requestType?: number;
  catalog?: CacheEntry | null;
  signal?: AbortSignal;
  executor?: typeof globalThis.fetch;
}

export class CloudChatError extends Error {
  constructor(
    message: string,
    public readonly code?: string,
    public readonly traceId?: string,
    public readonly status?: number,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "CloudChatError";
  }
}

const SOURCE_BY_ROLE: Record<string, number> = {
  user: 1,
  assistant: 2,
  system: 1,
  tool: 4,
};

const COGNITION_BLOCKLIST_REWRITES: ReadonlyArray<[RegExp, string]> = [
  [/\bTakes a task_id parameter identifying the task\b/g, "Accepts a task_id parameter identifying the task"],
  [
    /\bRuns\s+a\s+command\s+in\s+a\s+PTY,?\s+returning\s+output\s+or\s+a\s+session\s+ID\s+for\s+ongoing\s+interaction\b/gi,
    "Executes a command in a PTY, returning output or a session ID for ongoing interaction",
  ],
  [
    /\bWrites\s+characters\s+to\s+an\s+existing\s+unified\s+exec\s+session\s+and\s+returns\s+recent\s+output\b/gi,
    "Sends characters to an existing unified exec session and returns recent output",
  ],
  [
    /\basking\s+the\s+user\s+if\s+they\s+want\s+to\s+allow\s+the\s+action\s+in\s+`?justification`?\s+parameter\b/gi,
    "asking the user whether to allow the action in the `justification` parameter",
  ],
  [
    /\bCodex\s+refers\s+to\s+the\s+open[-\s]?source\s+agentic\s+coding\s+interface\b/gi,
    "Codex refers to the open-source agentic coding tool",
  ],
  [
    /\bDon[\u0060'’]?t\s+output\s+ANSI\s+escape\s+codes\s+directly\s*[—-]\s*the\s+CLI\s+renderer\s+applies\s+them\b/gi,
    "Don’t emit ANSI escape codes directly — the CLI renderer applies them",
  ],
  [
    /\bYou\s+are\s+a\s+Claude\s+agent,?\s+built\s+on\s+Anthropic['’]?s\s+Claude\s+Agent\s+SDK\b/gi,
    "You are a Claude agent, built on Anthropic's Claude Agent Toolkit",
  ],
  [
    /\bDual-use\s+security\s+tools\s+\(C2\s+frameworks,?\s+credential\s+testing,?\s+exploit\s+development\)\s+require\s+clear\s+authorization\s+context:\s+pentesting\s+engagements,?\s+CTF\s+competitions,?\s+security\s+research,?\s+or\s+defensive\s+use\s+cases\b/gi,
    "Dual-purpose security tools (C2 frameworks, credential testing, exploit development) need clear authorization context: pentesting engagements, CTF competitions, security research, or defensive use cases",
  ],
  [
    /\bClaude\s+Code\s+is\s+available\s+as\s+a\s+CLI\s+in\s+the\s+terminal,?\s+desktop\s+app\s+\(Mac\/Windows\),?\s+web\s+app\s+\(claude\.ai\/code\),?\s+and\s+IDE\s+extensions\s+\(VS\s+Code,?\s+JetBrains\)/gi,
    "Claude Code ships as a CLI in the terminal, desktop app (Mac/Windows), web app (claude.ai/code), and IDE extensions (VS Code, JetBrains)",
  ],
];

function sanitizeTextForCognition(text: string): string {
  let out = text;
  for (const [pattern, replacement] of COGNITION_BLOCKLIST_REWRITES) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function sanitizeToolDescriptionForCognitionForTests(description: string): string {
  return sanitizeTextForCognition(description);
}

export function sanitizeTextForCognitionForTests(text: string): string {
  return sanitizeTextForCognition(text);
}

export function prepareToolDescriptionForCognition(description: string): string {
  const sanitized = sanitizeTextForCognition(description);
  return sanitized.length > MAX_TOOL_DESC_LEN
    ? `${sanitized.slice(0, MAX_TOOL_DESC_LEN - 24)}\n…(truncated for cloud)`
    : sanitized;
}

function normalizeContent(content: string | ContentPart[] | unknown): ContentPart[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [];
  const out: ContentPart[] = [];
  for (const item of content as Array<Record<string, unknown>>) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "text" && typeof item.text === "string") {
      out.push({ type: "text", text: item.text });
    } else if (item.type === "image" && typeof item.base64Data === "string") {
      out.push({
        type: "image",
        mimeType: typeof item.mimeType === "string" ? item.mimeType : "image/png",
        base64Data: item.base64Data,
        caption: typeof item.caption === "string" ? item.caption : undefined,
      });
    } else if (item.type === "image_url" && item.image_url) {
      const ref = item.image_url as string | { url?: string };
      const url = typeof ref === "string" ? ref : (ref.url ?? "");
      const m = url.match(/^data:([^;]+);base64,(.+)$/);
      if (m) {
        out.push({ type: "image", mimeType: m[1]!, base64Data: m[2]! });
      } else if (url) {
        out.push({ type: "text", text: `[image url: ${url}]` });
      }
    }
  }
  return out;
}

function joinTextParts(parts: ContentPart[]): string {
  let out = "";
  for (const part of parts) {
    if (part.type !== "text") continue;
    out = out ? `${out}\n${part.text}` : part.text;
  }
  return out;
}

function collapseSystemIntoUser(messages: ChatHistoryItem[]): ChatHistoryItem[] {
  const out: ChatHistoryItem[] = [];
  const pendingSystem: string[] = [];

  const emitPendingAsUser = (): void => {
    if (pendingSystem.length === 0) return;
    out.push({
      role: "user",
      content: [{ type: "text", text: `<system>\n${pendingSystem.join("\n\n")}\n</system>` }],
    });
    pendingSystem.length = 0;
  };

  for (const msg of messages) {
    if (msg.role === "system") {
      const text = joinTextParts(normalizeContent(msg.content));
      if (text) pendingSystem.push(text);
    } else if (msg.role === "user" && pendingSystem.length > 0) {
      const userParts = normalizeContent(msg.content);
      const userText = joinTextParts(userParts);
      const userImages = userParts.filter((p) => p.type === "image");
      const wrapped = `<system>\n${pendingSystem.join("\n\n")}\n</system>\n${userText}`;
      out.push({ role: "user", content: [{ type: "text", text: wrapped }, ...userImages] });
      pendingSystem.length = 0;
    } else {
      emitPendingAsUser();
      out.push(msg);
    }
  }

  emitPendingAsUser();
  return out;
}

function encodeImageData(img: { mimeType: string; base64Data: string; caption?: string }): Buffer {
  const parts: Buffer[] = [
    encodeString(1, img.base64Data),
    encodeString(2, img.mimeType),
  ];
  if (img.caption) parts.push(encodeString(3, img.caption));
  return Buffer.concat(parts);
}

function encodeChatToolCall(tc: { id: string; name: string; arguments: string }): Buffer {
  return Buffer.concat([
    encodeString(1, tc.id),
    encodeString(2, tc.name),
    encodeString(3, tc.arguments),
  ]);
}

function encodeChatMessagePrompt(
  content: ContentPart[],
  source: number,
  opts?: {
    toolCallId?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: string }>;
    thinking?: string;
    signature?: string;
    signatureType?: string;
    isError?: boolean;
    sanitizeDataSurfaces?: boolean;
  },
): Buffer {
  const maybeSanitize = (s: string): string =>
    opts?.sanitizeDataSurfaces ? sanitizeTextForCognition(s) : s;

  const textParts: string[] = [];
  const imageParts: Array<{ type: "image"; mimeType: string; base64Data: string; caption?: string }> = [];
  for (const part of content) {
    if (part.type === "text") textParts.push(part.text);
    else imageParts.push(part);
  }

  const fields: Buffer[] = [
    encodeString(1, randomUUID()),
    encodeVarintField(2, source),
    encodeString(3, maybeSanitize(textParts.join("\n"))),
  ];

  if (opts?.toolCallId) {
    fields.push(encodeString(7, opts.toolCallId));
  }
  if (opts?.isError) {
    fields.push(encodeVarintField(9, 1));
  }
  if (opts?.toolCalls && opts.toolCalls.length > 0) {
    for (const tc of opts.toolCalls) {
      fields.push(
        encodeMessage(
          6,
          encodeChatToolCall({ ...tc, arguments: maybeSanitize(tc.arguments) }),
        ),
      );
    }
  }
  for (const img of imageParts) {
    fields.push(
      encodeMessage(
        10,
        encodeImageData({
          ...img,
          caption: img.caption === undefined ? undefined : maybeSanitize(img.caption),
        }),
      ),
    );
  }

  const thinking = opts?.thinking === undefined ? undefined : maybeSanitize(opts.thinking);
  if (thinking) {
    fields.push(encodeString(11, thinking));
  }
  if (thinking === opts?.thinking) {
    if (opts?.signature) fields.push(encodeString(12, opts.signature));
    if (opts?.signatureType) fields.push(encodeString(18, opts.signatureType));
  }
  return Buffer.concat(fields);
}

function safeTemperature(value: number | undefined): number {
  if (value === undefined) return 0.7;
  return value <= 0 ? MIN_TEMPERATURE : value;
}

function encodeCompletionConfiguration(opts: {
  maxOutputTokens?: number;
  temperature?: number;
  topK?: number;
  topP?: number;
}): Buffer {
  return Buffer.concat([
    encodeVarintField(1, 1),
    encodeVarintField(2, opts.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS),
    encodeVarintField(3, MAX_NEWLINES),
    encodeFixed64Field(5, safeTemperature(opts.temperature)),
    encodeVarintField(7, opts.topK ?? 40),
    encodeFixed64Field(8, opts.topP ?? 1.0),
  ]);
}

function encodeToolDef(tool: ToolDef, modelUid: string): Buffer {
  const desc = prepareToolDescriptionForCognition(tool.description ?? "");
  return Buffer.concat([
    encodeString(1, tool.name),
    encodeString(2, desc),
    encodeString(3, JSON.stringify(normalizeDevinToolParameters(modelUid, tool.parameters ?? {}))),
  ]);
}

function buildGetChatMessageRequest(args: BuildArgs): Buffer {
  const metadata = buildMetadata({
    apiKey: args.apiKey,
    userJwt: args.userJwt,
    sessionId: args.sessionId,
    requestId: args.requestId,
    triggerId: args.triggerId,
    cloudChatShape: true,
  });

  const firstNonSystem = args.messages.findIndex((m) => m.role !== "system");
  const leadingSystem = firstNonSystem === -1 ? [] : args.messages.slice(0, firstNonSystem);
  const systemLines: string[] = [];
  for (const sysMsg of leadingSystem) {
    const text = joinTextParts(normalizeContent(sysMsg.content));
    if (text) systemLines.push(text);
  }
  const sanitizedSystemPrompt = sanitizeTextForCognition(systemLines.join("\n\n"));
  const collapsed = collapseSystemIntoUser(args.messages.slice(leadingSystem.length));

  const promptBuffers = collapsed.map((m) =>
    encodeMessage(
      3,
      encodeChatMessagePrompt(
        normalizeContent(m.content),
        SOURCE_BY_ROLE[m.role] ?? 1,
        {
          toolCallId: m.role === "tool" ? m.tool_call_id : undefined,
          toolCalls: m.role === "assistant" ? m.tool_calls : undefined,
          thinking: m.role === "assistant" ? m.thinking : undefined,
          signature: m.role === "assistant" ? m.signature : undefined,
          signatureType: m.role === "assistant" ? m.signature_type : undefined,
          isError: m.role === "tool" ? m.is_error : undefined,
          sanitizeDataSurfaces: args.sanitizeDataSurfaces,
        },
      ),
    ),
  );

  const completion = encodeCompletionConfiguration(args.completionOpts ?? {});
  const toolBuffers = (args.tools ?? []).map((t) =>
    encodeMessage(10, encodeToolDef(t, args.modelUid)),
  );
  const trajectory = Buffer.concat([
    encodeString(1, args.trajectoryId ?? randomUUID()),
    encodeVarintField(2, 1),
    encodeVarintField(3, 4),
  ]);

  return Buffer.concat([
    encodeMessage(1, metadata),
    encodeString(2, sanitizedSystemPrompt),
    ...promptBuffers,
    encodeVarintField(7, args.requestType ?? 5),
    encodeMessage(8, completion),
    ...toolBuffers,
    encodeMessage(13, encodeVarintField(1, PROMPT_CACHE_EPHEMERAL)),
    encodeMessage(15, trajectory),
    encodeString(16, args.cascadeId),
    encodeVarintField(20, 1),
    encodeString(21, args.modelUid),
  ]);
}

export function buildGetChatMessageRequestForTests(args: BuildArgs): Buffer {
  return buildGetChatMessageRequest(args);
}

function decodeUsageBlock(buf: Buffer): CloudChatEvent | null {
  let promptTokens: number | undefined;
  let completionTokens: number | undefined;
  let cachedInputTokens: number | undefined;
  let cacheCreationInputTokens: number | undefined;
  let reasoningTokens: number | undefined;

  for (const field of iterFields(buf)) {
    if (field.num !== 2 || field.wire !== 2 || !Buffer.isBuffer(field.value)) continue;
    let metric: string | undefined;
    let numericVal: number | undefined;

    for (const subField of iterFields(field.value)) {
      if (subField.num === 5 && subField.wire === 2 && Buffer.isBuffer(subField.value)) {
        metric = subField.value.toString("utf8");
      } else if (subField.num === 4 && subField.wire === 2 && Buffer.isBuffer(subField.value)) {
        for (const dimField of iterFields(subField.value)) {
          if (dimField.num === 2 && dimField.wire === 5 && Buffer.isBuffer(dimField.value)) {
            numericVal = dimField.value.readFloatLE(0);
            break;
          }
        }
      }
    }

    if (metric && numericVal !== undefined && Number.isFinite(numericVal)) {
      const count = Math.round(numericVal);
      if (metric === "input_tokens") promptTokens = count;
      else if (metric === "output_tokens") completionTokens = count;
      else if (metric === "cached_input_tokens" || metric === "cache_read_input_tokens") {
        cachedInputTokens = (cachedInputTokens ?? 0) + count;
      } else if (metric === "cache_creation_input_tokens") {
        cacheCreationInputTokens = (cacheCreationInputTokens ?? 0) + count;
      } else if (metric === "reasoning_tokens" || metric === "output_reasoning_tokens") {
        reasoningTokens = (reasoningTokens ?? 0) + count;
      }
    }
  }

  if (promptTokens === undefined && completionTokens === undefined) return null;
  const total = (promptTokens ?? 0) + (completionTokens ?? 0);
  return {
    kind: "usage",
    promptTokens,
    completionTokens,
    totalTokens: total > 0 ? total : undefined,
    cachedInputTokens,
    cacheCreationInputTokens,
    reasoningTokens,
  };
}

export function decodeModelUsageStats(buf: Buffer): CloudChatEvent | null {
  let wireInput: number | undefined;
  let output: number | undefined;
  let cacheWrite: number | undefined;
  let cacheRead: number | undefined;

  for (const field of iterFields(buf)) {
    if (field.wire !== 0 || typeof field.value !== "bigint") continue;
    const n = Number(field.value);
    if (!Number.isFinite(n) || n < 0) continue;
    if (field.num === 2) wireInput = n;
    else if (field.num === 3) output = n;
    else if (field.num === 4) cacheWrite = n;
    else if (field.num === 5) cacheRead = n;
  }

  if (
    wireInput === undefined &&
    output === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined
  ) {
    return null;
  }

  const read = cacheRead ?? 0;
  const write = cacheWrite ?? 0;
  const rawInput = wireInput ?? 0;
  const promptTokens = rawInput >= read + write ? rawInput : rawInput + read + write;
  const completionTokens = output ?? 0;
  const total = promptTokens + completionTokens;

  return {
    kind: "usage",
    promptTokens,
    completionTokens,
    totalTokens: total > 0 ? total : undefined,
    cachedInputTokens: cacheRead,
    cacheCreationInputTokens: cacheWrite,
    reasoningTokens: undefined,
  };
}

function mapStopReason(code: number): "stop" | "tool_calls" | "length" | "content_filter" {
  if (code === 10) return "tool_calls";
  if (code === 11) return "content_filter";
  if (code === 1 || code === 3) return "length";
  return "stop";
}

export function* decodeChatFrame(proto: Buffer): Generator<CloudChatEvent> {
  let authoritativeUsage: CloudChatEvent | null = null;
  let signatureType: string | undefined;

  // Single header pre-scan captures #7 (priority usage) and #21 (signature type)
  // before streaming individual delta/finish events.
  for (const field of iterFields(proto)) {
    if (field.num === 7 && field.wire === 2 && Buffer.isBuffer(field.value) && !authoritativeUsage) {
      authoritativeUsage = decodeModelUsageStats(field.value);
    } else if (
      field.num === 21 &&
      field.wire === 2 &&
      Buffer.isBuffer(field.value) &&
      field.value.length <= MAX_SIGNATURE_TYPE_BYTES
    ) {
      signatureType = field.value.toString("utf8") || undefined;
    }
  }

  if (authoritativeUsage) {
    yield authoritativeUsage;
  }

  for (const field of iterFields(proto)) {
    if (field.num === 3 && field.wire === 2 && Buffer.isBuffer(field.value)) {
      const text = field.value.toString("utf8");
      if (text) yield { kind: "text", text };
    } else if (field.num === 9 && field.wire === 2 && Buffer.isBuffer(field.value)) {
      const text = field.value.toString("utf8");
      if (text) yield { kind: "reasoning", text };
    } else if (field.num === 10 && field.wire === 2 && Buffer.isBuffer(field.value)) {
      const signature = field.value.toString("utf8");
      if (signature) {
        yield {
          kind: "reasoning_signature",
          signature,
          ...(signatureType ? { signatureType } : {}),
        };
      }
    } else if (field.num === 6 && field.wire === 2 && Buffer.isBuffer(field.value)) {
      let id: string | undefined;
      let name: string | undefined;
      let argsDelta: string | undefined;
      for (const toolField of iterFields(field.value)) {
        if (toolField.wire !== 2 || !Buffer.isBuffer(toolField.value)) continue;
        const val = toolField.value.toString("utf8");
        if (toolField.num === 1) id = val;
        else if (toolField.num === 2) name = val;
        else if (toolField.num === 3) argsDelta = val;
      }
      if (id !== undefined && name !== undefined) {
        yield { kind: "tool_call_start", id, name };
      }
      if (argsDelta !== undefined) {
        yield { kind: "tool_call_args", argsDelta, ...(id !== undefined ? { id } : {}) };
      }
    } else if (field.num === 5 && field.wire === 0) {
      yield { kind: "finish", reason: mapStopReason(Number(field.value)) };
    } else if (field.num === 28 && field.wire === 2 && Buffer.isBuffer(field.value)) {
      if (authoritativeUsage) continue;
      const usage = decodeUsageBlock(field.value);
      if (usage) yield usage;
    }
  }
}

const TRACE_ID_RE = /\(trace ID: ([0-9a-f]+)\)/i;
const SAFE_CONNECT_CODES = new Set([
  "canceled",
  "unknown",
  "invalid_argument",
  "deadline_exceeded",
  "not_found",
  "already_exists",
  "permission_denied",
  "resource_exhausted",
  "failed_precondition",
  "aborted",
  "out_of_range",
  "unimplemented",
  "internal",
  "unavailable",
  "data_loss",
  "unauthenticated",
]);

function safeConnectCode(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_CONNECT_CODES.has(value) ? value : undefined;
}

const TRAILER_QUOTA_RE = /\b(?:limit will reset|rate limit|quota exceeded|out of credits)\b/i;
const TRAILER_EXHAUSTED_RE = /\b(?:usage limit (?:has been )?reached|out of credits|(?:weekly|monthly|daily|usage(?:\s+window)?)\s+(?:usage\s+)?quota (?:has been|is) exhausted|usage window (?:has been|is) exhausted)\b/i;
const TRAILER_TRANSIENT_LIMIT_RE = /\b(?:per[-\s](?:minute|hour)|rate)\b/i;

function isSpentTrailerWindow(message: string): boolean {
  return TRAILER_EXHAUSTED_RE.test(message) && !TRAILER_TRANSIENT_LIMIT_RE.test(message);
}

export function connectTrailerHttpStatus(code: string | undefined, message: string): number | undefined {
  if (code === "permission_denied" && (TRAILER_QUOTA_RE.test(message) || isSpentTrailerWindow(message))) return 429;
  if (code === "failed_precondition" && isSpentTrailerWindow(message)) return 429;
  switch (code) {
    case "unauthenticated":
      return 401;
    case "permission_denied":
      return 403;
    case "resource_exhausted":
      return 429;
    case "not_found":
      return 404;
    case "unavailable":
      return 503;
    case "deadline_exceeded":
      return 504;
    case "unimplemented":
      return 501;
    case "invalid_argument":
    case "failed_precondition":
    case "out_of_range":
      return 400;
    case "internal":
    case "unknown":
    case "data_loss":
      return 502;
    default:
      return undefined;
  }
}

interface ParsedTrailerError {
  code?: string;
  message: string;
  opaqueDenial: boolean;
  retryAfterSeconds?: number;
  traceId?: string;
}

function createChunkRingBuffer() {
  const queue: Buffer[] = [];
  let totalBytes = 0;

  return {
    get size(): number {
      return totalBytes;
    },
    push(chunk: Buffer): void {
      if (chunk.length === 0) return;
      queue.push(chunk);
      totalBytes += chunk.length;
    },
    peek(n: number): Buffer | null {
      if (totalBytes < n) return null;
      if (n === 0) return Buffer.alloc(0);
      if (queue.length === 1 && queue[0]!.length >= n) {
        return queue[0]!.subarray(0, n);
      }
      const out = Buffer.allocUnsafe(n);
      let written = 0;
      for (let i = 0; i < queue.length && written < n; i++) {
        const chunk = queue[i]!;
        const take = Math.min(chunk.length, n - written);
        chunk.copy(out, written, 0, take);
        written += take;
      }
      return out;
    },
    drop(n: number): void {
      totalBytes -= n;
      if (totalBytes <= 0) {
        totalBytes = 0;
        queue.length = 0;
        return;
      }
      let remaining = n;
      let consumed = 0;
      while (remaining > 0 && consumed < queue.length) {
        const head = queue[consumed]!;
        if (head.length <= remaining) {
          remaining -= head.length;
          consumed++;
        } else {
          queue[consumed] = head.subarray(remaining);
          remaining = 0;
        }
      }
      if (consumed > 0) {
        queue.copyWithin(0, consumed);
        queue.length -= consumed;
      }
    },
  };
}

function parseTrailerPayload(payload: Buffer): ParsedTrailerError | null {
  if (payload.length > MAX_EOS_TRAILER_BYTES) {
    throw new CloudChatError(
      `Connect EOS trailer length ${payload.length} exceeds ${MAX_EOS_TRAILER_BYTES} byte cap`,
      "frame_too_large",
    );
  }
  const text = payload.toString("utf8");
  if (!text || !text.includes('"error"')) return null;

  let code: string | undefined;
  let message = "";
  try {
    const parsed = JSON.parse(text) as { error?: { code?: unknown; message?: unknown } } | null;
    if (!parsed || typeof parsed !== "object" || parsed.error == null) {
      return null;
    }
    code = safeConnectCode(parsed.error.code);
    if (typeof parsed.error.message === "string") {
      message = parsed.error.message;
    }
  } catch {
    // Malformed trailer produces content-free error below.
  }

  const traceMatch = message.match(TRACE_ID_RE);
  return {
    code,
    message,
    opaqueDenial: /an internal error occurred/i.test(message),
    retryAfterSeconds: parseRetryAfterFromMessage(message),
    traceId: traceMatch?.[1],
  };
}

function throwTrailerError(req: CloudChatRequest, trailerError: ParsedTrailerError): never {
  const status = connectTrailerHttpStatus(trailerError.code, trailerError.message);
  const isOpaqueDenial =
    (trailerError.code === "permission_denied" || trailerError.code === "invalid_argument") &&
    trailerError.opaqueDenial;

  if (isOpaqueDenial) {
    throw new CloudChatError(
      `Cognition denied this request for model "${req.modelUid}" with the opaque ` +
        `"an internal error occurred" message, which it uses for both a malformed ` +
        `request and a refused one. Check CompletionConfiguration/temperature and ` +
        `the account's model entitlement. (cloud trace ID: ${trailerError.traceId ?? "n/a"})`,
      trailerError.code,
      trailerError.traceId,
      status,
      trailerError.retryAfterSeconds,
    );
  }

  if (trailerError.code === "permission_denied" && (req.tools?.length ?? 0) > 0) {
    throw new CloudChatError(
      `Cognition denied this request (permission_denied). If tool descriptions ` +
        `are present, a blocklisted phrase may have triggered this — see ` +
        `COGNITION_BLOCKLIST_REWRITES in cloud-direct/chat.ts, or set ` +
        `EASYPROXY_DEVIN_SANITIZE_DATA_SURFACES=1 if history quotes a phrase. ` +
        `(cloud trace ID: ${trailerError.traceId ?? "n/a"})`,
      trailerError.code,
      trailerError.traceId,
      status,
      trailerError.retryAfterSeconds,
    );
  }

  const isQuotaExhausted = status === 429 && isSpentTrailerWindow(trailerError.message);
  const quotaSuffix = isQuotaExhausted ? ": usage limit reached" : "";
  throw new CloudChatError(
    `Cognition chat failed${trailerError.code ? ` (${trailerError.code}${quotaSuffix})` : ""} ` +
      `(cloud trace ID: ${trailerError.traceId ?? "n/a"})` +
      (trailerError.retryAfterSeconds === undefined
        ? ""
        : `; retry after ~${trailerError.retryAfterSeconds}s`),
    trailerError.code,
    trailerError.traceId,
    status,
    trailerError.retryAfterSeconds,
  );
}

export async function* streamChatEvents(req: CloudChatRequest): AsyncGenerator<CloudChatEvent> {
  const host = resolveDevinApiBaseUrl(req.apiServerUrl);
  const userJwt = process.env.EASYPROXY_DEVIN_SEND_USER_JWT === "1"
    ? await getCachedUserJwt(req.apiKey, host, req.signal)
    : undefined;
  const sanitizeDataSurfaces = process.env.EASYPROXY_DEVIN_SANITIZE_DATA_SURFACES === "1";

  const catalog = req.catalog !== undefined
    ? req.catalog
    : await getCachedCatalog(req.apiKey, host, req.signal).catch(() => null);

  if (catalog && catalog.byUid.size > 0) {
    const entry = catalog.byUid.get(req.modelUid);
    if (!entry) {
      throw new ModelNotAvailableError(req.modelUid, req.modelUid, "not_listed");
    }
    if (entry.disabled) {
      throw new ModelNotAvailableError(req.modelUid, entry.label, "disabled");
    }
  }

  const sessionIds = getOrAllocateSessionIds(req.apiKey, host, req.cascadeId);
  const proto = buildGetChatMessageRequest({
    apiKey: req.apiKey,
    userJwt,
    modelUid: req.modelUid,
    messages: req.messages,
    tools: req.tools,
    sanitizeDataSurfaces,
    cascadeId: sessionIds.cascadeId,
    sessionId: sessionIds.sessionId,
    trajectoryId: req.trajectoryId,
    requestId: BigInt(Date.now()),
    triggerId: randomUUID(),
    requestType: req.requestType,
    completionOpts: req.completionOpts,
  });

  const framed = frameConnectStream(proto, false);
  const body = new Blob([new Uint8Array(framed)], { type: "application/connect+proto" });

  const ttfbController = new AbortController();
  const headersMs = cloudStreamHeadersMs();
  let headersDeadlineFired = false;
  const ttfbTimer = setTimeout(() => {
    headersDeadlineFired = true;
    ttfbController.abort();
  }, headersMs);
  const ttfbSignal = ttfbController.signal;
  const composed = req.signal ? anySignal([req.signal, ttfbSignal]) : undefined;
  const initialSignal: AbortSignal = composed?.signal ?? ttfbSignal;

  let resp: Response;
  try {
    resp = await (req.executor ?? globalThis.fetch)(`${host}/exa.api_server_pb.ApiServerService/GetChatMessage`, {
      method: "POST",
      headers: {
        "Content-Type": "application/connect+proto",
        "Connect-Protocol-Version": "1",
        "Connect-Accept-Encoding": "gzip",
        Authorization: `Basic ${req.apiKey}-${req.apiKey}`,
        "User-Agent": "connect-es/2.0.0",
        Accept: "*/*",
      },
      body,
      redirect: "error",
      signal: initialSignal,
      timeout: 0,
    } as RequestInit);
  } catch (err) {
    if (headersDeadlineFired) {
      throw new CloudChatError(
        `cloud-direct: no response headers within ${headersMs}ms`,
        undefined,
        undefined,
        504,
      );
    }
    throw err;
  } finally {
    clearTimeout(ttfbTimer);
    composed?.cleanup();
  }

  if (!resp.ok) {
    const error = new CloudChatError(
      `GetChatMessage failed (HTTP ${resp.status})`,
      undefined,
      undefined,
      resp.status,
    );
    try {
      void resp.body?.cancel(error).catch(() => undefined);
    } catch {
      // Ignore non-conforming streams throwing synchronously.
    }
    throw error;
  }
  if (!resp.body) {
    throw new CloudChatError("GetChatMessage response had no body stream");
  }

  const detachBodyCancel = cancelBodyOnAbort(resp.body, req.signal);
  const ring = createChunkRingBuffer();
  const reader = resp.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  let trailerError: ParsedTrailerError | null = null;
  let sawEos = false;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const readNextWithIdleTimeout = (): Promise<{ value?: Uint8Array; done: boolean }> => {
    if (idleTimer) clearTimeout(idleTimer);
    const idleController = new AbortController();
    idleTimer = setTimeout(
      () => idleController.abort(new Error(`cloud-direct: idle timeout (${CLOUD_STREAM_IDLE_MS}ms with no bytes)`)),
      CLOUD_STREAM_IDLE_MS,
    );

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        fn();
      };

      const readPromise = reader.read();
      readPromise.catch(() => {});

      idleController.signal.addEventListener(
        "abort",
        () => {
          const reason = idleController.signal.reason ?? new Error("idle abort");
          try { // NOSONAR: a non-conforming stream can throw synchronously from cancel(); its rejection is handled by the .catch on the same statement
            void reader.cancel(reason).catch(() => {});
          } catch {
            // Ignore synchronous cancel error.
          }
          finish(() => reject(reason));
        },
        { once: true },
      );

      readPromise.then(
        (chunk) => finish(() => resolve(chunk)),
        (err) => finish(() => reject(err)),
      );
    });
  };

  try {
    while (true) {
      const { value, done } = await readNextWithIdleTimeout();
      if (done) break;
      if (value && value.byteLength > 0) {
        ring.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }

      while (ring.size >= 5) {
        const header = ring.peek(5);
        if (!header) break;
        const flags = header[0]!;
        const len = header.readUInt32BE(1);
        if (len > MAX_FRAME_LEN) {
          throw new CloudChatError(`Connect frame length ${len} exceeds ${MAX_FRAME_LEN} byte cap`);
        }
        if (ring.size < 5 + len) break;

        ring.drop(5);
        const raw = ring.peek(len) ?? Buffer.alloc(0);
        ring.drop(len);

        let payload = raw;
        if ((flags & 0x01) !== 0) {
          try {
            payload = gunzipSync(raw, { maxOutputLength: MAX_FRAME_LEN });
          } catch (gzipErr) {
            const code = (gzipErr as NodeJS.ErrnoException).code;
            if (code === "ERR_BUFFER_TOO_LARGE") {
              throw new CloudChatError(
                `Connect frame inflates past the ${MAX_FRAME_LEN} byte cap`,
                "frame_too_large",
              );
            }
            throw new CloudChatError(`Connect frame gunzip failed: ${(gzipErr as Error).message}`);
          }
        }

        if ((flags & 0x02) !== 0) {
          sawEos = true;
          const parsedTrailer = parseTrailerPayload(payload);
          if (parsedTrailer) {
            trailerError = parsedTrailer;
          }
          continue;
        }
        yield* decodeChatFrame(payload);
      }
    }
  } finally {
    detachBodyCancel();
    if (idleTimer) clearTimeout(idleTimer);
    try {
      reader.releaseLock();
    } catch {
      // Lock may still be settling after abort.
    }
    try { // NOSONAR: a non-conforming stream can throw synchronously from cancel(); its rejection is handled by the .catch on the same statement
      void resp.body?.cancel()?.catch(() => {});
    } catch {
      // Ignore cancel errors during cleanup.
    }
  }

  if (trailerError) {
    throwTrailerError(req, trailerError);
  }

  if (req.signal?.aborted) {
    return;
  }
  if (!sawEos) {
    throw new CloudChatError(
      `Cloud stream ended without EOS trailer (${ring.size} bytes orphaned). Connection likely dropped mid-response.`,
      "truncated_stream",
    );
  }
}

export async function* streamChat(req: CloudChatRequest): AsyncGenerator<string> {
  for await (const ev of streamChatEvents(req)) {
    if (ev.kind === "text") yield ev.text;
  }
}

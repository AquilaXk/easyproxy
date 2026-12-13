import { captureAnthropicRejectionPayloads, keepAnthropicReplayBlock } from "./anthropic-rejection-memo";
import { anthropicDeclaredTools } from "./anthropic-tool-catalog";
import { anthropicReplayContent, createAnthropicReplayCapture } from "./anthropic-replay";
import { withAnthropicProgressUpdates } from "./anthropic-progress";
import type { IncomingMeta, ProviderAdapter } from "./base";
import { createAdapterTierMetadata, type AdapterTierMetadata } from "../providers/fastwire";
import { ANTHROPIC_FAST_MODE_BETA, mergeAnthropicBetaHeader } from "../providers/anthropic-fast";
import { createToolCallIdAllocator, type ToolCallIdAllocator } from "./tool-call-id";
import { debugDroppedFrame } from "../lib/debug";
import type {
  AdapterEvent,
  EpxAssistantMessage,
  EpxContentPart,
  EpxMessage,
  EpxParsedRequest,
  EpxProviderConfig,
  EpxTextContent,
  EpxThinkingContent,
  EpxToolCall,
  EpxToolResultMessage,
  EpxUsage,
} from "../types";
import { isAllowedToolChoice, namespacedToolName, resolveToolChoiceWireName } from "../types";
import { ANTHROPIC_OAUTH_BETA, CLAUDE_CODE_SYSTEM_INSTRUCTION, applyClaudeToolPrefix, stripClaudeToolPrefix } from "../oauth/anthropic";
import { sameProviderContinuationOwner } from "../responses/provider-continuation";
import { parseDataUrl } from "./image";
import { enforceAnthropicImageLimits } from "./anthropic-image-guard";
import { normalizeAnthropicImages } from "./anthropic-image-normalize";
import { normalizeAnthropicOutputSchema } from "./anthropic-output-schema";
import { normalizeAnthropicInputSchema } from "./anthropic-input-schema";
import { identifyRoutedModel } from "./identity";
import { redactSecretString } from "../lib/redact";
import { CLAUDE_CODE_HEADERS, claudeCodeSessionId } from "./client-fingerprint";
import { CLAUDE_CLI_SDK_PACKAGE_VERSION, CLAUDE_CLI_USER_AGENT } from "../providers/claude-cli-identity";
import { buildNonOpenAIToolCatalogNudgeForTools } from "./tool-catalog-nudge";
import { injectOtlpTraceparent } from "../lib/trace-context";
import { parseEpxCacheControl, resolvePreservedAnthropicCacheControl, type EpxCacheControl } from "../protocols/cache-control";
import { decodeServerSentEvents } from "../lib/sse-decoder";
import { isLikelyRealAnthropicThinkingSignature } from "../responses/reasoning-envelope";
import { isTranslatorBudgetExceededError, retainTranslatedEventBatch, type TranslatorBudget } from "../lib/translator-budget";
import { readBoundedUpstreamJson, handleBoundedUpstreamJsonError } from "./bounded-json-response";
import { isReasoningEffortOmitted, modelRecordValue } from "../reasoning-effort";
import { resolveThinkingEnabled } from "../clients/reasoning-controls";
import { resolveReasoningCapabilities } from "../providers/reasoning-capabilities";
import { declaresThinkingToggleWire, reasoningControlsAreUnsupported } from "./reasoning-controls";
import { applyAgentRouterLanguageFraming, isAgentRouterEndpoint } from "./agentrouter";
import { anthropicCacheWrite1hTokens, resolveAnthropicCacheRetention, type AnthropicCacheRetention } from "./anthropic/cache-retention";
import { advisorServerExchange, advisorServerToolDestination, hostedAdvisorCredentials, planAnthropicServerTools } from "./anthropic/advisor-tool";
import { applyAnthropicPerMessageEffort } from "./anthropic/per-message-effort";
import { ANTHROPIC_SLOW_USAGE_LIMIT, ANTHROPIC_USAGE_LIMIT_HEADER, normalizeInboundAnthropicUsageLimit } from "./anthropic/slow-mode";
import { credentialDomainFor } from "../protocols/opaque-state";
import { claudeFamilyVersion, rejectsCombinedSampling, rejectsForcedToolChoice, rejectsSamplingParameters, supportsExplicitThinkingDisable, usesAdaptiveThinking, usesBetweenToolsFloor } from "./anthropic-model-contract";


export { isLikelyRealAnthropicThinkingSignature };

/**
 * Bridge error fidelity (web-search/images loops): extract a display-safe summary from an
 * Anthropic JSON error envelope so `Provider error <status>` carries the upstream reason.
 * JSON-only extraction — HTML/non-JSON bodies yield "" so raw markup is never echoed.
 */
export function formatAnthropicErrorBody(status: number, _headers: Headers, payloadText: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadText);
  } catch {
    return "";
  }
  const detail = extractAnthropicErrorDetail(parsed);
  if (!detail) return "";
  return redactSecretString(detail).slice(0, 400);
}

export function isAnthropicContentFilterStopReason(
  stopReason: string | undefined,
): stopReason is "refusal" | "content_filter" {
  return stopReason === "refusal" || stopReason === "content_filter";
}

/**
 * Anthropic `refusal` / `content_filter` is a permanent sampling decision, not a disconnect
 * (#4312). Codex does not read `incomplete_details.retryable`: it retries every
 * `response.incomplete`. The explicit `retryable: false` verdict here is the marker the bridge
 * uses to deliver the turn to a Responses client as a terminal `response.failed` instead
 * (`src/bridge/terminal-refusal.ts`); a `done` with that stopReason carries no verdict and
 * stays a plain incomplete. Usage is preserved: a filtered turn still consumed tokens.
 * `max_tokens` stays a `done` so the client can continue from a legitimate truncation.
 */
export function anthropicContentFilterIncomplete(
  stopReason: string,
  usage: EpxUsage | undefined,
): Extract<AdapterEvent, { type: "incomplete" }> {
  return {
    type: "incomplete",
    reason: "content_filter",
    retryable: false,
    message: `upstream ended the turn with stop_reason "${stopReason}"`,
    usage,
  };
}

export function isAnthropicRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function anthropicStructuralValueType(value: unknown): string {
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}

export interface InvalidAnthropicShapeDiagnostic {
  reason: "content_not_array" | "content_block_not_object";
  blockIndex?: number;
  valueType: string;
}

/**
 * Structured refusal for a malformed buffered response body, shaped like the google adapter's
 * `invalidGoogleShapeEvent` so an operator reading a log can tell which rung failed: the content
 * container, or one block inside an otherwise well-formed container.
 */
export function invalidAnthropicShapeEvent(
  diagnostic: InvalidAnthropicShapeDiagnostic,
): Extract<AdapterEvent, { type: "error" }> {
  const at = diagnostic.blockIndex !== undefined ? `; blockIndex=${diagnostic.blockIndex}` : "";
  const subject = diagnostic.reason === "content_not_array" ? "content" : "content block";
  return {
    type: "error",
    message: `anthropic response contained invalid ${subject} (${diagnostic.reason}${at}; valueType=${diagnostic.valueType})`,
    status: 502,
    errorType: "upstream_error",
  };
}

export function extractAnthropicErrorDetail(parsed: unknown): string | undefined {
  if (typeof parsed === "string") return parsed.trim() || undefined;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;
  // Anthropic envelope: { type: "error", error: { type, message } }; tolerate a bare
  // { error: { message } } and a string error field.
  const err = obj.error;
  if (typeof err === "string" && err.trim()) return err.trim();
  if (err !== null && typeof err === "object" && !Array.isArray(err)) {
    const e = err as Record<string, unknown>;
    const msg = e.message;
    if (typeof msg !== "string" || !msg.trim()) return undefined;
    const type = e.type;
    return typeof type === "string" && type.trim()
      ? `${type.trim()}: ${msg.trim()}`
      : msg.trim();
  }
  return undefined;
}

export function usesNativeAnthropicEndpoint(provider: EpxProviderConfig): boolean {
  try {
    return new URL(provider.baseUrl).hostname === "api.anthropic.com";
  } catch {
    throw new Error(`anthropic provider has malformed baseUrl: ${provider.baseUrl}`);
  }
}

/** Normalize provider baseUrl paths ending in `/`, `/v1`, or `/v1/messages` to `{origin}/v1/messages`. */
export function anthropicMessagesUrl(baseUrl: string): string {
  try {
    new URL(baseUrl);
  } catch {
    throw new Error(`anthropic provider has malformed baseUrl: ${baseUrl}`);
  }
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  const root = trimmed.replace(/\/v1\/messages\/?$/i, "").replace(/\/v1\/?$/i, "").replace(/\/+$/, "");
  return `${root}/v1/messages`;
}

export function synthesizeToolUseId(): string {
  return `toolu_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

/**
 * A tool_use id that a client can actually echo back. `??` only catches a missing
 * field, so an Anthropic-compatible relay that sends `""` or `"   "` produced a
 * call whose id round-trips as blank — the next turn then cannot pair the result
 * with its call. Treat blank as absent and synthesize (#765).
 */
export function usableToolUseId(id: unknown): string {
  return typeof id === "string" && id.trim() ? id : synthesizeToolUseId();
}

/**
 * Bound repair for a malformed tool-arguments string under the compatibility profile (#658):
 * a gateway such as AgentRouter can concatenate JSON objects (`{}{"value":42}`). Find the
 * last parseable JSON object by scanning suffixes from each object-open brace and prefixes
 * ending at each object-close brace. Both scans walk backwards from the end trying at most
 * `maxCandidates` positions, so no offset index is ever materialized: a brace-dense hostile
 * input costs at most 2 × maxCandidates bounded JSON.parse attempts and no extra storage.
 * Inputs above MAX_REPAIRABLE_TOOL_ARGUMENT_BYTES are not repaired at all.
 */
export const MAX_REPAIRABLE_TOOL_ARGUMENT_BYTES = 1024 * 1024;

/**
 * Whether `input` encodes to more than `max` UTF-8 bytes, with an early exit so the check
 * itself never allocates a copy of a hostile string. `string.length` counts UTF-16 code
 * units, which undercounts astral text by 2x against a byte budget.
 */
export function utf8BytesExceed(input: string, max: number): boolean {
  let bytes = 0;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length
      && input.charCodeAt(i + 1) >= 0xdc00 && input.charCodeAt(i + 1) <= 0xdfff) {
      // A complete surrogate pair is one 4-byte scalar. Anything else — a high surrogate
      // followed by another high surrogate or a non-surrogate — encodes as two separate
      // U+FFFD replacements, so the next unit must NOT be skipped.
      bytes += 4;
      i++;
    } else bytes += 3; // lone surrogates encode as U+FFFD (3 bytes)
    if (bytes > max) return true;
  }
  return false;
}

export function lastValidJsonObject(input: string, maxCandidates: number): string | undefined {
  const tryParseObject = (candidate: string): string | undefined => {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return candidate;
    } catch { /* keep scanning */ }
    return undefined;
  };
  let scanFrom = input.length - 1;
  for (let tried = 0; tried < maxCandidates && scanFrom >= 0; tried++) {
    const open = input.lastIndexOf("{", scanFrom);
    if (open === -1) break;
    const repaired = tryParseObject(input.slice(open));
    if (repaired !== undefined) return repaired;
    scanFrom = open - 1;
  }
  scanFrom = input.length - 1;
  for (let tried = 0; tried < maxCandidates && scanFrom >= 0; tried++) {
    const close = input.lastIndexOf("}", scanFrom);
    if (close === -1) break;
    const repaired = tryParseObject(input.slice(0, close + 1));
    if (repaired !== undefined) return repaired;
    scanFrom = close - 1;
  }
  return undefined;
}

export function toolUseArguments(input: unknown, lenient = false): string {
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) return "{}";
    try {
      JSON.parse(trimmed);
      return trimmed;
    } catch {
      if (lenient && !utf8BytesExceed(trimmed, MAX_REPAIRABLE_TOOL_ARGUMENT_BYTES)) {
        const repaired = lastValidJsonObject(trimmed, 32);
        if (repaired !== undefined) return repaired;
      }
      // A tool call's arguments must be a JSON object. Re-encoding an unparseable string as a
      // JSON *string* is the double-encoding #765 reports: the caller then receives
      // `"get weather"` where an object was required and the tool call is unusable either way.
      // An empty object at least fails in the tool's own argument validation.
      return "{}";
    }
  }
  return JSON.stringify(input ?? {});
}

/**
 * Whether arguments assembled from a stream's `input_json_delta` fragments are usable.
 * A tool block that sent no fragments at all is fine — that is a no-argument call. Anything
 * else has to parse, because unlike the non-stream path the fragments have already been
 * forwarded to the client and cannot be repaired after the fact.
 */
export function streamedToolArgumentsParse(assembled: string): boolean {
  const trimmed = assembled.trim();
  if (!trimmed) return true;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

/** A server tool's complete streamed input; undefined when it cannot be recovered. */
export function serverToolInput(json: string): Record<string, unknown> | undefined {
  try {
    const input = JSON.parse(json) as unknown;
    return isAnthropicRecord(input) ? input : undefined;
  } catch {
    return undefined;
  }
}

export function anthropicKeyUsesBearer(provider: EpxProviderConfig): boolean {
  return provider.apiKeyTransport === "bearer";
}

/** The `anthropic-version` every Messages request from this proxy pins. */
export const ANTHROPIC_API_VERSION = "2023-06-01";

/**
 * The fixed headers of every Messages request this proxy builds, before credentials. Shared by
 * the adapter and the managed native lane so both pin the same version and client identity.
 */
export function anthropicBaseRequestHeaders(stream: boolean | undefined): Record<string, string> {
  return {
    "Content-Type": "application/json",
    "anthropic-version": ANTHROPIC_API_VERSION,
    "Accept": stream ? "text/event-stream" : "application/json",
    "User-Agent": `@anthropic-ai/sdk/${CLAUDE_CLI_SDK_PACKAGE_VERSION}`,
  };
}

/** The configured credential used by the non-OAuth Messages serializer. */
export function anthropicApiKeyForRequest(provider: EpxProviderConfig): string | undefined {
  return provider.authMode !== "oauth" && typeof provider.apiKey === "string" ? provider.apiKey : undefined;
}

/** Key-auth credential placement: `x-api-key`, or a bearer when the provider asks for one. */
export function applyAnthropicKeyAuth(headers: Record<string, string>, provider: EpxProviderConfig): void {
  const apiKey = anthropicApiKeyForRequest(provider);
  if (apiKey === undefined) return;
  if (anthropicKeyUsesBearer(provider)) headers["Authorization"] = `Bearer ${apiKey}`;
  else headers["x-api-key"] = apiKey;
}

export function resolveTranslatedAnthropicSessionKey(parsed: EpxParsedRequest, incoming?: IncomingMeta): string | undefined {
  return parsed._codexOwnThreadId?.trim()
    || parsed._clientThreadId?.trim()
    || (parsed.options.promptCacheKey?.trim() || undefined)
    || incoming?.headers?.get("x-claude-code-session-id")?.trim()
    || incoming?.headers?.get("session_id")?.trim()
    || incoming?.headers?.get("session-id")?.trim()
    || incoming?.headers?.get("thread-id")?.trim()
    || undefined;
}

/**
 * OAuth (Claude Pro/Max) credential placement: the bearer, the OAuth beta pair and the Claude
 * Code client fingerprint. Shared by the adapter and the managed native lane.
 */
export function applyAnthropicOAuthAuth(headers: Record<string, string>, accessToken: string, sessionKey?: string | null): void {
  headers["Authorization"] = `Bearer ${accessToken}`;
  headers["anthropic-beta"] = ANTHROPIC_OAUTH_BETA;
  headers["User-Agent"] = CLAUDE_CLI_USER_AGENT;
  // Match the real Claude Code CLI request fingerprint: a valid OAuth token with an empty
  // header set is a non-first-party signature. (cch billing-header signing is intentionally
  // out of scope — brittle and version-coupled.)
  Object.assign(headers, CLAUDE_CODE_HEADERS);
  headers["X-Claude-Code-Session-Id"] = claudeCodeSessionId(accessToken, sessionKey);
  headers["x-client-request-id"] = crypto.randomUUID();
}

/** The provider's Messages endpoint, refusing a base URL with an unresolved `{placeholder}`. */
export function resolveAnthropicMessagesUrl(provider: Pick<EpxProviderConfig, "baseUrl">): string {
  const url = anthropicMessagesUrl(provider.baseUrl);
  // indexOf instead of a regex: \{[^}]*\} is quadratic on brace-only input (CodeQL js/polynomial-redos).
  const openBrace = url.indexOf("{");
  const closeBrace = openBrace === -1 ? -1 : url.indexOf("}", openBrace);
  const unresolvedPlaceholder = closeBrace === -1 ? undefined : url.slice(openBrace, closeBrace + 1);
  if (unresolvedPlaceholder) {
    throw new Error(`anthropic baseUrl contains unresolved ${unresolvedPlaceholder}`);
  }
  return url;
}

/** Map a Responses reasoning effort to an Anthropic extended-thinking budget (tokens, >= 1024). */
export function reasoningBudget(effort: string): number {
  switch (effort) {
    case "minimal": return 1024;
    case "low": return 4096;
    case "high": return 16384;
    case "xhigh": return 24576;
    case "max": return 32000;
    case "medium":
    default: return 8192;
  }
}

/** `output_config.effort` accepts low|medium|high|xhigh|max — "minimal" is rejected with a 400. */
export function adaptiveEffort(effort: string): string {
  return effort === "minimal" ? "low" : effort;
}

export function defaultReasoningEffort(provider: EpxProviderConfig, modelId: string): string | undefined {
  const value = modelRecordValue(provider.modelDefaultReasoningEfforts, modelId);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  // `__omit__` means "send no reasoning field", not "an effort literally named
  // __omit__". Without this the sentinel reached the wire as
  // `output_config.effort: "__omit__"` on adaptive models, and enabled budget
  // thinking on the rest — the opposite of what it asks for (#2432).
  if (!trimmed || isReasoningEffortOmitted(trimmed)) return undefined;
  return trimmed;
}

export function usageFromAnthropic(usage: unknown): EpxUsage | undefined {
  if (!isAnthropicRecord(usage)) return undefined;
  const tokens = (key: string): number | undefined => {
    const value = usage[key];
    if (value === undefined) return 0;
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  };
  const input = tokens("input_tokens");
  const output = tokens("output_tokens");
  const read = tokens("cache_read_input_tokens");
  const write = tokens("cache_creation_input_tokens");
  // Invalid upstream usage is unreported, not a measured zero or a string that
  // can pass through aggregation into a human-readable usage report.
  if (input === undefined || output === undefined || read === undefined || write === undefined) return undefined;
  const hasCache = usage.cache_read_input_tokens !== undefined || usage.cache_creation_input_tokens !== undefined;
  // Anthropic reports input_tokens EXCLUSIVE of cache read/write; normalize to the
  // canonical inclusive convention (types.ts EpxUsage / devlog 070).
  const inputTokens = input + read + write;
  if (!Number.isFinite(inputTokens)) return undefined;
  // Thinking is a reported subset of output, not extra billable output or an
  // estimate from visible summaries. Invalid optional detail leaves totals intact.
  const thinking = isAnthropicRecord(usage.output_tokens_details) ? usage.output_tokens_details.thinking_tokens : undefined;
  const reasoningOutputTokens = typeof thinking === "number" && Number.isFinite(thinking) && thinking >= 0 && thinking <= output ? thinking : undefined;
  const write1h = anthropicCacheWrite1hTokens(usage, write);
  return {
    inputTokens,
    outputTokens: output,
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
    ...(hasCache ? {
      cachedInputTokens: read,
      cacheReadInputTokens: read,
      cacheCreationInputTokens: write,
      ...(write1h !== undefined ? { cacheCreation1hInputTokens: write1h } : {}),
    } : {}),
  };
}

export type PendingAnthropicUsage = Record<string, unknown> | null | undefined;

export function mergeAnthropicUsage(base: PendingAnthropicUsage, next: unknown): PendingAnthropicUsage {
  // null remembers an invalid observation. A later partial cumulative frame
  // cannot re-establish the missing totals, while an absent update changes nothing.
  if (base === null) return null;
  if (next === undefined) return base;
  if (!isAnthropicRecord(next)) return null;
  // Anthropic `message_delta.usage` values are CUMULATIVE; adding them to the
  // message_start snapshot double-counted output tokens. Later frames win per key.
  const merged = { ...base, ...next };
  return usageFromAnthropic(merged) === undefined ? null : merged;
}


import { openCodeZenGeminiEndpoint } from "../types/opencode-zen";
import type { AdapterFetchContext, AdapterRequest, IncomingMeta, ProviderAdapter } from "./base";
import { debugDroppedFrame, debugProviderDiagnosticLazy } from "../lib/debug";
import { createToolCallIdAllocator } from "./tool-call-id";
import { openCodeGoGeminiEndpoint } from "../types/opencode-go";
import { withProviderFailureFacts } from "../lib/failure-detail";
import { createImageBudget, materializeInlineImage, MAX_ENCODED_BYTES_PER_IMAGE, artifactHttpUrl } from "../images/artifacts";
import type {
  AdapterEvent,
  EpxAssistantMessage,
  EpxContentPart,
  EpxParsedRequest,
  EpxProviderConfig,
  EpxProviderOpaqueToolCallMetadata,
  EpxTextContent,
  EpxToolCall,
  EpxToolResultMessage,
  EpxUsage,
} from "../types";
import { isAllowedToolChoice, namespacedToolName, resolveToolChoiceWireName, toolChoiceToolPredicate } from "../types";
import type { EpxTool } from "../types";
import { contentPartsToText, parseDataUrl } from "./image";
import { bindVertexRequestAuthority, GCP_CREDENTIAL_MARKER_PREFIX, gcpCredentialMarkerAccount, getVertexAccessTokenWithAuthority } from "../lib/gcp-adc";
import { isProviderApiKeyPaused, ProviderApiKeyPausedError } from "../providers/api-key-pause";
import { fetchVertexWithRetry, GOOGLE_HOSTED_ITERATION_SEND_LIMIT } from "./google-http";
import { safeVertexHttpErrorMessage } from "./google-errors";
import { readDisplaySafeErrorPayloadText } from "./upstream-http-error";
import { googleModeLabel, googlePromptBlockedEvent, googleStopReason, isGoogleTruncatedTurn, vertexTruncationErrorEvent } from "./google-truncation";
import { googleSessionId, isLikelyRealThoughtSignature } from "./google-thought-session";
import { usageFromGemini } from "./google-usage";
import { compileGoogleWireBody } from "./google-wire-compiler";
import type { GoogleToolSchemaLossReport, GoogleToolSchemaProfile } from "./google-tool-schema";
import { identifyRoutedModel } from "./identity";
import {
  applyGoogleReplay,
  applyGoogleThoughtSignatureFallback,
  clearGoogleReplay,
  observeGoogleReplay,
} from "./google-thought-replay";
import { selectVertexEndpoint, vertexInferenceUrl, vertexReplayModelKey } from "./google-vertex-endpoint";
import { captureVertexAmbientKey, vertexAmbientKeyIsCurrent } from "../providers/vertex-environment-authority";
import { resolveVertexApiKeyProject, VERTEX_PROJECT_AUTO } from "./google-vertex-key-project";
import { forgetThoughtSignatureForReplay, lookupReplayThoughtSignature } from "../responses/thought-signature-replay";
import {
  isTranslatorBudgetExceededError,
  retainTranslatedEventBatch,
  TRANSLATOR_MAX_TURN_BYTES,
  type TranslatorBudget,
} from "../lib/translator-budget";
import { assertJsonNestingDepth, JsonNestingDepthExceededError } from "../lib/json-depth-guard";
import { buildNonOpenAIToolCatalogNudgeForTools } from "./tool-catalog-nudge";
import { geminiProgressLead, trimsGeminiProgressHistory } from "./google-progress-history";
import { configuredReasoningEfforts, mapReasoningEffort } from "../reasoning-effort";
import { injectOtlpTraceparent } from "../lib/trace-context";

// Google-family models (Gemini/Vertex) tend to emit long running commentary between
// tool calls. This steers them to keep the BETWEEN-STEP text to one line and reason internally
// while still driving tools to completion. The FINAL answer is explicitly exempt so task output is
// not truncated. Appended to systemInstruction for the `google` adapter only, so non-Google
// providers are unaffected.
const GOOGLE_BREVITY_INSTRUCTION = [
  "Output style for this session:",
  "- While you are still working (between tool calls), keep any text you emit to a single short line; do not narrate at length.",
  "- Do detailed reasoning internally, not as visible intermediate output.",
  "- Prefer taking the next tool action over explaining; keep calling tools until the task is complete.",
  "- This applies only to intermediate progress text. Your final answer after the work is done is exempt: write it in full and at whatever length the task requires.",
  "- Formatting: The client environment renders standard Markdown and does not support LaTeX math delimiters ($...$, $$...$$, \\(...\\), \\[...\\]). Do not use LaTeX math delimiters or LaTeX markup (such as \\text{}, \\times, \\le, \\ge, etc.) for variables, formulas, dimensions, or units. Use clean plain text, Markdown, and Unicode symbols (e.g. 180°, 2560 × 1920 px, ≤, ≥, Δ, ±) instead.",
].join("\n");

/**
 * Documented output ceiling for a Google-surface model, or `undefined` when the id is not
 * recognized.
 *
 * Unknown ids return `undefined` deliberately. An earlier revision returned a 16,384 floor for
 * anything unmatched, which silently truncated aliases, gateway ids, and any model added after
 * this table was written — the operator asked for N tokens and got 16,384 with no signal. A cap
 * we cannot justify is worse than no cap: `structure/config.md` is explicit
 * that an explicit request value wins, so an unrecognized model passes through untouched and the
 * upstream remains the authority on its own limit.
 *
 * Matching is prefix/family based rather than substring based for the same reason: `includes("pro")`
 * matched any id containing "pro" (`my-prototype-model`), and `includes("oss")` matched any id
 * containing "oss" (`crossover-v2`).
 */
export function maxOutputTokensForGoogleModel(modelId: string): number | undefined {
  const lower = modelId.toLowerCase().trim();
  if (lower.startsWith("gemini")) {
    // Pro tops out one token below the flash/other Gemini ceiling; both are documented values.
    return /(^|[-.])pro([-.]|$)/.test(lower) ? 65535 : 65536;
  }
  if (lower.startsWith("claude")) return 64000;
  if (lower.startsWith("gpt-oss")) return 32768;
  return undefined;
}

export function clampGoogleMaxOutputTokens(
  modelId: string,
  requestedTokens?: number,
): number | undefined {
  if (requestedTokens === undefined || requestedTokens <= 0) return undefined;
  const modelMax = maxOutputTokensForGoogleModel(modelId);
  // Unknown model: honour the request as-is rather than inventing a ceiling for it.
  if (modelMax === undefined) return requestedTokens;
  return Math.min(requestedTokens, modelMax);
}

/**
 * Some Google direct deployments expose current Gemini Flash generations with a `-tiered`
 * wire suffix (`gemini-3.7-flash` -> `gemini-3.7-flash-tiered`). Keep the picker-visible id
 * stable and make the mapping configurable for deployments that still serve the bare id.
 */
const GEMINI_DIRECT_WIRE_RENAMES: Record<string, string> = {
  "gemini-3.7-flash": "gemini-3.7-flash-tiered",
  "gemini-3.6-flash": "gemini-3.6-flash-tiered",
};

function resolveDirectGeminiWireModelId(modelId: string, applyRenames: boolean): string {
  if (!applyRenames) return modelId;
  return Object.hasOwn(GEMINI_DIRECT_WIRE_RENAMES, modelId)
    ? GEMINI_DIRECT_WIRE_RENAMES[modelId]!
    : modelId;
}

/** Vertex API key: provider.apiKey if it looks real (not a sentinel), else GOOGLE_CLOUD_API_KEY env. */
function resolveVertexApiKey(optKey?: string): string | undefined {
  // A `gcp-sa:` marker is the keychain-backed credential reference (see gcp-adc): it is not
  // API-key material, so it must not be sent as x-goog-api-key — the ADC branch below handles it.
  // AND the marker means the operator named one credential explicitly: the GOOGLE_CLOUD_API_KEY
  // env fallback must NOT fire (it would silently route this provider's inference through the
  // ambient env key instead of the configured service account).
  if (optKey && optKey.startsWith(GCP_CREDENTIAL_MARKER_PREFIX)) return undefined;
  const realKey = optKey && !optKey.startsWith("<") && optKey !== "N/A"
    ? optKey
    : undefined;
  return realKey || process.env.GOOGLE_CLOUD_API_KEY;
}

/** Prefer Codex's stable opaque thread key; retain the existing deterministic fallback for clients
 * that omit it. The replay store hashes this value and never retains the raw session identifier. */
function vertexReplaySessionId(parsed: EpxParsedRequest): string {
  const threadId = parsed._clientThreadId?.trim();
  return threadId || googleSessionId(parsed);
}

/**
 * Stable tool-call id for the Gemini wire `functionCall.id` / `functionResponse.id` fields.
 *
 * Gemini treats these ids as optional and pairs a call with its response by id when present, so
 * emitting them is harmless for Gemini models.
 *
 * Non-conforming characters are mapped to `_`. To keep the mapping injective (so two distinct raw ids like `call:a` and `call/a` cannot
 * collide into one `tool_use.id` within a request), a short hash of the original raw id is appended
 * whenever any character had to be rewritten. The transform is deterministic, so a call id and its
 * matching result id — equal at the source, since Codex pairs them — still normalize identically and
 * the call/response pairing is preserved. Returns `undefined` for an empty id so the caller omits the
 * field entirely rather than inventing a non-matching one.
 */
// Aliasing the stateless transform here would reintroduce the collision it cannot prevent:
// a rewritten id can equal a distinct raw id that already conforms. Use a request-scoped
// allocator, exactly as the Anthropic adapter does, so call/response pairing stays injective.

/**
 * Inline image parts (Gemini `inline_data`) extracted from tool-result content. Only base64 data URLs
 * can be inlined; a remote URL has no mime type we can supply, so it is skipped here (the textual
 * result already carries an "[image]" marker via contentPartsToText).
 */
function toolResultImageParts(content: string | EpxContentPart[]): unknown[] {
  if (typeof content === "string") return [];
  const parts: unknown[] = [];
  for (const p of content) {
    if (p.type !== "image") continue;
    const data = parseDataUrl(p.imageUrl);
    if (data) parts.push({ inline_data: { mime_type: data.mediaType, data: data.base64 } });
  }
  return parts;
}

/**
 * A video URI Gemini fetches on its own behalf, as a `file_data` reference.
 *
 * Deliberately an allowlist of the forms Google documents, not "anything that is
 * not a data: URL". `file_data` tells Gemini to go and get the bytes; pointing it
 * at an arbitrary host would either fail upstream or make the proxy the reason a
 * caller's private URL got dereferenced by Google. Anything not matched here
 * keeps the existing `[video: …]` text marker.
 *
 * Returns the uri alone: the documented REST example for a YouTube part carries
 * `file_data.file_uri` and nothing else, and the Files API knows the type of what
 * it stored. An invented `mime_type` would be a guess on both paths.
 *
 * https://ai.google.dev/gemini-api/docs/generate-content/video-understanding
 */
function geminiFetchableVideoUri(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;

  const host = parsed.hostname.toLowerCase();
  const youtubeHosts = new Set([
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
    "www.youtube-nocookie.com",
    "youtube-nocookie.com",
  ]);
  if (youtubeHosts.has(host)) return url;

  // The Files API resource form, https://generativelanguage.googleapis.com/v1beta/files/<id>.
  // Anchored at the start so the resumable-upload endpoint (/upload/v1beta/files/<id>) does
  // not match: that URL is not a readable resource, and passing it as `file_data.file_uri`
  // would have Gemini dereference something it cannot read. The version segment stays loose
  // because this service is reachable as v1, v1beta and v1alpha.
  if (host === "generativelanguage.googleapis.com" && /^\/v1[a-z0-9]*\/files\/[^/]+$/.test(parsed.pathname)) {
    return url;
  }

  return null;
}

/**
 * The caller's requested video mode as GenerateContent spells it.
 *
 * `media_processing` sits on the part beside `inline_data`/`file_data` and takes
 * `STATIC` (the default) or `AGENTIC`. `processing: "agentic"` — the spelling in
 * the original request and in Google's Interactions API — is a different API and
 * is ignored here, so forwarding it verbatim would have looked like a
 * pass-through while agentic mode never actually engaged.
 *
 * Upper-cased and forwarded rather than checked against our own copy of the enum:
 * that list is Google's to extend, and a stale allowlist here would silently
 * downgrade a caller using a newer mode. An unrecognized value fails upstream
 * naming the field, which is a better failure than us dropping it.
 */
function geminiMediaProcessing(processing: string | undefined): string | undefined {
  return processing ? processing.toUpperCase() : undefined;
}

const GEMINI_EMPTY_PLACEHOLDER = "(empty)";
const GEMINI_EMPTY_TOOL_OUTPUT_PLACEHOLDER = "(empty tool output)";
const GEMINI_MISSING_TOOL_RESULT = "[missing tool_result for this tool_use in history]";

/** A Gemini text part, or undefined when the value cannot form a valid non-empty text block. */
function geminiTextPart(text: unknown): { text: string } | undefined {
  return typeof text === "string" && text.length > 0 ? { text } : undefined;
}

/**
 * Text for `functionResponse.response.result`. `contentPartsToText` collapses an empty array — or one
 * holding only empty text — to its "[image]" marker, which would claim an image the turn does not
 * actually carry (`toolResultImageParts` adds none). Fall back to the placeholder unless the content
 * has something representable.
 */
function geminiToolResultText(content: string | EpxContentPart[]): string {
  if (typeof content === "string") return content || GEMINI_EMPTY_TOOL_OUTPUT_PLACEHOLDER;
  const hasContent = content.some(p => p.type !== "text" || p.text.length > 0);
  return hasContent ? contentPartsToText(content) : GEMINI_EMPTY_TOOL_OUTPUT_PLACEHOLDER;
}

function geminiToolResultParts(
  msg: EpxToolResultMessage,
  wireName: string,
  wireCallId: string,
  nestToolResultImages: boolean,
): unknown[] {
  const functionResponse: Record<string, unknown> = {
    name: wireName,
    // Google documents an "error" key for a call that failed to execute; CPA writes it on every route.
    response: msg.isError ? { error: geminiToolResultText(msg.content) } : { result: geminiToolResultText(msg.content) },
    id: wireCallId,
  };
  const images = toolResultImageParts(msg.content);
  // Vertex Gemini 3+ models reject image siblings beside a functionResponse as an unsupported model tail (ADR-7279, ADR-8969).
  if (nestToolResultImages && images.length > 0) {
    functionResponse.parts = images;
    return [{ functionResponse }];
  }
  return [{ functionResponse }, ...images];
}

function geminiMissingToolResultPart(wireName: string, wireCallId: string): unknown {
  return {
    functionResponse: {
      name: wireName,
      response: { result: GEMINI_MISSING_TOOL_RESULT },
      id: wireCallId,
    },
  };
}

function geminiUnrepresentableToolCallPart(tc: EpxToolCall, wireName: string): unknown {
  const args = typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments);
  return { text: `[tool_use without a usable id: ${wireName}]\n${args}` };
}

function geminiOrphanToolResultParts(msg: EpxToolResultMessage): unknown[] {
  const label = msg.toolName ? `${msg.toolName} (${msg.toolCallId})` : msg.toolCallId;
  return [
    { text: `[tool_result without adjacent tool_use: ${label}]\n${geminiToolResultText(msg.content)}` },
    ...toolResultImageParts(msg.content),
  ];
}

function messagesToGeminiFormat(
  parsed: EpxParsedRequest,
  identityModelId: string,
  nestToolResultImages = false,
): { systemInstruction?: unknown; contents: unknown[]; replayedCallIds: string[] } {
  // Neutralize Codex's GPT-5 identity line so a routed model
  // never misreports as GPT-5/OpenAI, and never leaks the proxy identity upstream.
  const toolCatalogNudge = buildNonOpenAIToolCatalogNudgeForTools(parsed.context.tools, parsed.options.toolChoice);
  const identifiedSystemText = identifyRoutedModel([
    ...(parsed.context.systemPrompt ?? []),
    ...(toolCatalogNudge ? [toolCatalogNudge] : []),
    GOOGLE_BREVITY_INSTRUCTION,
  ].join("\n\n"), identityModelId);
  const systemInstruction = { parts: [{ text: identifiedSystemText }] };

  const contents: unknown[] = [];
  const replayedCallIds: string[] = [];

  const callIds = createToolCallIdAllocator();
  for (const msg of parsed.context.messages) {
    if (msg.role === "assistant") {
      for (const part of (msg as EpxAssistantMessage).content) {
        if (part.type === "toolCall") callIds.reserve((part as EpxToolCall).id);
      }
    } else if (msg.role === "toolResult") {
      callIds.reserve((msg as EpxToolResultMessage).toolCallId);
    }
  }
  for (let i = 0; i < parsed.context.messages.length; i++) {
    const msg = parsed.context.messages[i];
    switch (msg.role) {
      case "user":
      case "developer": {
        if (typeof msg.content === "string") {
          contents.push({ role: "user", parts: [{ text: msg.content || GEMINI_EMPTY_PLACEHOLDER }] });
        } else {
          const parts: unknown[] = [];
          for (const p of msg.content as EpxContentPart[]) {
            if (p.type === "image") {
              const data = parseDataUrl(p.imageUrl);
              // Gemini takes base64 via inline_data; a remote URL needs a mime type we don't have, so
              // fall back to a short marker rather than inlining the URL as a huge text blob.
              parts.push(data ? { inline_data: { mime_type: data.mediaType, data: data.base64 } } : { text: `[image: ${p.imageUrl}]` });
              continue;
            }
            if (p.type === "video") {
              // `media_processing` rides on the PART, so it applies to inline bytes
              // exactly as it does to a fetched uri — emitting it on only one of the
              // two would silently drop the mode for data: URLs.
              const mediaProcessing = geminiMediaProcessing(p.processing);
              const processingPart = mediaProcessing ? { media_processing: mediaProcessing } : {};

              // Gemini accepts inline video bytes in the same Part union as images.
              const data = parseDataUrl(p.videoUrl);
              if (data) {
                parts.push({
                  inline_data: { mime_type: data.mediaType, data: data.base64 },
                  ...processingPart,
                });
                continue;
              }
              // Two URI forms Gemini fetches itself: a YouTube watch URL and a Files API
              // uri. Those ARE valid file_data references (#3271), and flattening them to
              // a text marker was the whole reason agentic video could not be reached —
              // the video never arrived as a video. Every other remote URL keeps the
              // marker: we have no mime type for it and no evidence Gemini can fetch it.
              const fileUri = geminiFetchableVideoUri(p.videoUrl);
              if (fileUri) {
                // Emitted only when the caller asked for a mode, so no existing
                // request gains a field it did not have.
                parts.push({ file_data: { file_uri: fileUri }, ...processingPart });
                continue;
              }
              parts.push({ text: `[video: ${p.videoUrl}]` });
              continue;
            }
            if (p.type === "document") {
              // Gemini takes document bytes through the same inline_data part as images and
              // video. The marker on the part is the fallback for wires without one, not this
              // wire's best effort (#5212).
              parts.push({ inline_data: { mime_type: p.mediaType, data: p.data } });
              continue;
            }
            // Gemini accepts WAV and MP3 bytes as inline_data.
            if (p.type === "audio") {
              parts.push({ inline_data: { mime_type: p.format === "mp3" ? "audio/mp3" : "audio/wav", data: p.data } });
              continue;
            }
            // Drop empty/malformed text instead of emitting `{ text: "" }` or a bare `{}` part.
            const textPart = geminiTextPart(p.text);
            if (textPart) parts.push(textPart);
          }
          contents.push({ role: "user", parts: parts.length > 0 ? parts : [{ text: GEMINI_EMPTY_PLACEHOLDER }] });
        }
        break;
      }
      case "assistant": {
        const aMsg = msg as EpxAssistantMessage;
        const parts: unknown[] = [];
        const toolCalls: Array<{ wireCallId: string; wireName: string }> = [];
        // Progress text before a Gemini tool call replays as its lead sentence, so planning the
        // model leaked into visible text is not copied forward (google-progress-history.ts).
        const trimProgress = trimsGeminiProgressHistory(identityModelId)
          && aMsg.phase !== "final_answer"
          && aMsg.content.some(part => part.type === "toolCall");
        let progressLeadKept = false;
        let afterToolCall = false;
        for (const p of aMsg.content) {
          if (p.type === "text") {
            let text: unknown = (p as EpxTextContent).text;
            if (trimProgress && !afterToolCall) {
              if (progressLeadKept || typeof text !== "string") continue;
              text = geminiProgressLead(text);
              if (text === undefined) continue;
              progressLeadKept = true;
            }
            const textPart = geminiTextPart(text);
            if (textPart) parts.push(textPart);
          } else if (p.type === "toolCall") {
            afterToolCall = true;
            const tc = p as EpxToolCall;
            // Preserve the thought signature on the function-call part so Gemini-3
            // reasoning continuity survives history-driven (stateless) turns, not just same-process
            // streaming covered by the replay cache. Only forward a REAL upstream signature — the
            // Responses parser also stashes synthetic item ids (`fc_...`) on this field, and sending
            // those as a thoughtSignature breaks continuity (the replay cache supplies the real one).
            const callId = callIds.allocate(tc.id);
            const wireName = namespacedToolName(tc.namespace, tc.name);
            if (callId === undefined) {
              // An empty source id cannot be paired safely, so preserve the call as text and let its
              // result follow the same orphan-text path instead of emitting an invalid functionCall.
              parts.push(geminiUnrepresentableToolCallPart(tc, wireName));
              continue;
            }
            const functionCall: Record<string, unknown> = { name: wireName, args: tc.arguments };
            // Gemini accepts the optional id and pairs call/response by it.
            functionCall.id = callId;
            toolCalls.push({ wireCallId: callId, wireName });
            const part: Record<string, unknown> = { functionCall };
            // Prefer the metadata that travelled with this exact call; fall back to the legacy
            // field for callers that have not been migrated. Never merge or synthesize.
            // Final fallback (#1926): the durable store, read AT SERIALIZATION TIME. The
            // Responses parser runs before the route/credential scope is bound, so its
            // parse-time lookup can never hit; by the time this adapter serializes, the
            // credential-scoped identity is bound and the durable lookup is meaningful.
            const signature = tc.providerMetadata?.google?.thoughtSignature
              ?? tc.thoughtSignature
              ?? lookupReplayThoughtSignature(tc.id, parsed._reasoningReplayScope);
            if (isLikelyRealThoughtSignature(signature)) {
              part.thoughtSignature = signature;
              replayedCallIds.push(tc.id);
            }
            parts.push(part);
          }
        }
        // A turn with nothing Gemini can represent (e.g. thinking-only) would serialize as
        // `parts: []`. Skip it, as the Anthropic adapter does for its own empty assistant content.
        if (parts.length === 0) break;
        contents.push({ role: "model", parts });
        if (toolCalls.length > 0) {
          // Gemini requires one adjacent response batch for the whole
          // function-call turn. Replayed histories can be interrupted, reversed, duplicated, or
          // contain an orphan result; repair only this wire boundary without inventing success.
          const requiredIds = new Set(toolCalls.map(call => call.wireCallId));
          const resultsById = new Map<string, EpxToolResultMessage>();
          const orphanResults: EpxToolResultMessage[] = [];
          let j = i + 1;
          while (j < parsed.context.messages.length && parsed.context.messages[j].role === "toolResult") {
            const result = parsed.context.messages[j] as EpxToolResultMessage;
            const wireResultId = callIds.lookup(result.toolCallId);
            if (wireResultId !== undefined && requiredIds.has(wireResultId) && !resultsById.has(wireResultId)) {
              resultsById.set(wireResultId, result);
            } else {
              orphanResults.push(result);
            }
            j++;
          }

          const responseParts: unknown[] = [];
          for (const call of toolCalls) {
            const result = resultsById.get(call.wireCallId);
            if (result) responseParts.push(...geminiToolResultParts(result, call.wireName, call.wireCallId, nestToolResultImages));
            else responseParts.push(geminiMissingToolResultPart(call.wireName, call.wireCallId));
          }
          const orphanParts = orphanResults.flatMap(geminiOrphanToolResultParts);
          contents.push({ role: "user", parts: responseParts });
          // Orphan images cannot share Argon's response batch or claim another call's ownership.
          if (nestToolResultImages && orphanParts.some(part => typeof part === "object" && part !== null && "inline_data" in part)) {
            contents.push({ role: "user", parts: orphanParts });
          } else {
            responseParts.push(...orphanParts);
          }
          i = j - 1;
        }
        break;
      }
      case "toolResult": {
        // A standalone functionResponse is invalid without an immediately preceding matching
        // functionCall batch. Preserve the result as explicit user text (plus any representable
        // image siblings) rather than manufacturing a successful call or sending a 400-prone shape.
        contents.push({ role: "user", parts: geminiOrphanToolResultParts(msg as EpxToolResultMessage) });
        break;
      }
    }
  }

  // A functionCall turn may not open the request: the upstream requires it to follow a user or
  // function-response turn, and rejects with "function call turn comes immediately after a user
  // turn or after a function response turn" (HTTP 400, #5008). Context compaction can truncate a
  // long history so it opens on an assistant tool call. Prepend a user nudge, the same repair
  // Kiro applies to assistant-head turns (src/adapters/kiro/payload.ts). A model head carrying
  // only text is left alone: no upstream rule against it is demonstrated, and repairing it would
  // inject a turn into valid requests.
  const firstTurn = contents[0] as { role?: string; parts?: Array<{ functionCall?: unknown }> } | undefined;
  if (firstTurn?.role === "model" && firstTurn.parts?.some(p => p.functionCall !== undefined)) {
    contents.unshift({ role: "user", parts: [{ text: "(continue)" }] });
  }

  // The Gemini API rejects assistant-tail (model-tail in Gemini terms) histories with "Requests
  // ending with a model turn are not supported" (HTTP 400). Context compaction,
  // previous_response_id expansion, subagent orchestration, and interrupted-turn replay can all
  // produce a model-tail history. Append a user "(continue)" nudge, mirroring the anthropic adapter's
  // tail guard (src/adapters/anthropic.ts).
  const lastTurn = contents.length > 0 ? (contents[contents.length - 1] as { role?: string }) : undefined;
  if (!lastTurn || lastTurn.role === "model") {
    contents.push({ role: "user", parts: [{ text: "(continue)" }] });
  }

  return { systemInstruction, contents, replayedCallIds };
}

function toolsToGeminiFormat(parsed: EpxParsedRequest): unknown[] | undefined {
  if (!parsed.context.tools?.length) return undefined;
  const tools = advertisedGeminiTools(parsed);
  if (tools.length === 0) return undefined;
  return [{
    functionDeclarations: tools.map(t => ({
      name: namespacedToolName(t.namespace, t.name),
      description: t.description,
      parameters: t.parameters,
    })),
  }];
}

/** The declarations this request actually advertises, after any allowed-tools filter. */
function advertisedGeminiTools(parsed: EpxParsedRequest): readonly EpxTool[] {
  const declared = parsed.context.tools ?? [];
  return isAllowedToolChoice(parsed.options.toolChoice)
    ? declared.filter(toolChoiceToolPredicate(parsed.options.toolChoice, declared))
    : declared;
}

/**
 * Client tool_choice enforcement on the wire. The catalog nudge states the same contract in
 * prose, but without functionCallingConfig the model is free to ignore it. "auto" stays absent
 * so the common case is byte-identical. The allowedTools variant already filters the
 * declarations in toolsToGeminiFormat; only its "required" half needs a wire mode.
 *
 * A caller that declares strict tools is asking for its argument schemas to be enforced, and
 * Gemini expresses that as VALIDATED. The mode existed and was plumbed end to end, but was only
 * ever reachable by matching a model name, so a strict declaration arrived as an ordinary
 * unvalidated AUTO turn and the response looked the same either way (#5210). VALIDATED replaces
 * AUTO only: ANY and NONE are stronger constraints the caller asked for explicitly, and
 * overwriting either of them would lose the choice this function exists to enforce.
 */
function toolChoiceToGeminiToolConfig(parsed: EpxParsedRequest): Record<string, unknown> | undefined {
  const choice = parsed.options.toolChoice;
  const validated = advertisedGeminiTools(parsed).some(t => t.strict === true)
    ? { functionCallingConfig: { mode: "VALIDATED" } }
    : undefined;
  if (!choice || choice === "auto") return validated;
  if (choice === "none") return { functionCallingConfig: { mode: "NONE" } };
  if (choice === "required") return { functionCallingConfig: { mode: "ANY" } };
  if (isAllowedToolChoice(choice)) {
    return choice.mode === "required" ? { functionCallingConfig: { mode: "ANY" } } : validated;
  }
  return {
    functionCallingConfig: {
      mode: "ANY",
      allowedFunctionNames: [resolveToolChoiceWireName(parsed.context.tools, choice.name, choice)],
    },
  };
}

/**
 * Cap on buffered image-capable response bodies (100 MiB), matching
 * IMAGES_RESPONSE_MAX_BYTES in src/server/images.ts. Non-image models and text
 * SSE frames stay capped at TRANSLATOR_MAX_TURN_BYTES (32 MiB).
 */
const MAX_IMAGE_RESPONSE_BYTES = 100 * 1024 * 1024;

// Note: imagen-* models use a different API surface (prediction/image-generation
// schema) and must NOT be treated as responseModalities-capable Gemini models.
// Explicit allowlist only — never `/gemini/ && /image/` (resurrects media-gen IDs).
const IMAGE_CAPABLE_MODELS = new Set([
  "gemini-3.1-flash-image",
  "gemini-2.0-flash-preview-image-generation",
  "gemini-3-pro-image-preview",
]);

function isImageCapableModel(modelId: string): boolean {
  return IMAGE_CAPABLE_MODELS.has(modelId);
}

/**
 * Model-visible markdown link for a materialized artifact. Uses the authenticated
 * opaque HTTP route so remote/container clients can fetch the image without host
 * filesystem paths leaking into the transcript.
 */
function artifactMarkdownUrl(filePath: string): string {
  return artifactHttpUrl(filePath).replace(/([()])/g, "\\$1");
}

interface GoogleResponsePart {
  text?: unknown;
  thought?: boolean;
  thoughtSignature?: string;
  thought_signature?: string;
  extra_content?: { google?: { thought_signature?: unknown } };
  functionCall?: unknown;
}

interface GoogleFunctionCall {
  name: string;
  args?: unknown;
}

/**
 * Read a Gemini thought signature from a response part. Gemini can place it
 * either directly on the part (`thoughtSignature` / `thought_signature`) or inside the same
 * nested `extra_content.google.thought_signature` shape used on the Responses wire.
 */
function googlePartThoughtSignature(part: GoogleResponsePart): string | undefined {
  const direct = part.thoughtSignature ?? part.thought_signature;
  if (typeof direct === "string" && direct.length > 0) return direct;
  const nested = part.extra_content?.google?.thought_signature;
  return typeof nested === "string" && nested.length > 0 ? nested : undefined;
}

/**
 * Carry a Gemini thought signature with the exact function-call part that produced it. Google
 * validates the signature against that specific part, so it must ride the individual tool call
 * rather than be re-matched by name/arguments later (issue #1735).
 */
function googleToolCallMetadataFromPart(
  part: GoogleResponsePart,
  fallbackSignature?: string,
): { providerMetadata: EpxProviderOpaqueToolCallMetadata } | undefined {
  const signature = googlePartThoughtSignature(part) ?? fallbackSignature;
  if (!isLikelyRealThoughtSignature(signature)) return undefined;
  return { providerMetadata: { google: { thoughtSignature: signature } } };
}

/**
 * Google marks model-internal reasoning as a normal text-bearing part plus `thought: true`.
 * Keep that provider visibility bit authoritative here so the streaming and buffered parsers
 * cannot accidentally expose the same hidden reasoning through different event types.
 */
function googlePartTextEvent(part: GoogleResponsePart, thoughtSummary = false): AdapterEvent | undefined {
  // A malformed scalar/object is not text and must not cross the AdapterEvent boundary. Dropping
  // only this optional field preserves the rest of the part without inventing assistant output by
  // coercion; an empty string keeps its existing no-event behavior.
  if (typeof part.text !== "string" || part.text.length === 0) return undefined;
  return part.thought === true
    ? thoughtSummary
      ? { type: "thinking_delta", thinking: part.text }
      : { type: "reasoning_raw_delta", text: part.text }
    : { type: "text_delta", text: part.text };
}

interface InvalidGoogleFunctionCallDiagnostic {
  reason:
    | "function_call_not_object"
    | "function_call_name_invalid"
    | "function_call_name_blank";
  partIndex: number;
  valueType: string;
}

interface InvalidGoogleShapeDiagnostic {
  reason:
    | "candidates_not_array"
    | "candidate_not_object"
    | "content_not_object"
    | "parts_not_array"
    | "part_not_object";
  partIndex?: number;
  valueType: string;
}

function isGoogleRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function googleStructuralValueType(value: unknown): string {
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}

/**
 * Gemini delivers one complete functionCall per part, so a missing name cannot be repaired by a
 * later delta. Validate the whole parts array before observing signatures or emitting content: a
 * malformed call must terminate the claimed response rather than enter replay state or reach the
 * bridge as a nameless dispatch. Null remains an absence encoding, matching other optional fields.
 */
function diagnoseGoogleFunctionCalls(
  parts: readonly GoogleResponsePart[],
): InvalidGoogleFunctionCallDiagnostic | undefined {
  for (let partIndex = 0; partIndex < parts.length; partIndex++) {
    const functionCall = parts[partIndex]?.functionCall;
    if (functionCall === undefined || functionCall === null) continue;
    if (!isGoogleRecord(functionCall)) {
      return {
        reason: "function_call_not_object",
        partIndex,
        valueType: googleStructuralValueType(functionCall),
      };
    }
    if (typeof functionCall.name !== "string") {
      return {
        reason: "function_call_name_invalid",
        partIndex,
        valueType: googleStructuralValueType(functionCall.name),
      };
    }
    if (functionCall.name.trim().length === 0) {
      return {
        reason: "function_call_name_blank",
        partIndex,
        valueType: "string",
      };
    }
  }
  return undefined;
}

function googleFunctionCall(part: GoogleResponsePart): GoogleFunctionCall | undefined {
  const functionCall = part.functionCall;
  if (!isGoogleRecord(functionCall) || typeof functionCall.name !== "string") return undefined;
  return { name: functionCall.name, args: functionCall.args };
}

function invalidGoogleFunctionCallEvent(
  diagnostic: InvalidGoogleFunctionCallDiagnostic,
): Extract<AdapterEvent, { type: "error" }> {
  const subject = diagnostic.reason === "function_call_not_object"
    ? "invalid function call"
    : diagnostic.reason === "function_call_name_blank"
      ? "blank function call name"
      : "invalid function call name";
  return {
    type: "error",
    message: `google response contained ${subject} (${diagnostic.reason}; partIndex=${diagnostic.partIndex}; valueType=${diagnostic.valueType}) — cannot dispatch`,
  };
}

/**
 * A candidate's `content` is claimed model output inside a well-formed frame, so it is governed by
 * the #1332 nested-shape rule (fail closed) rather than #1240's root-frame padding rule (skip).
 *
 * Absence stays legal, and so does one encoding of it: an empty array is how a JSON writer with no
 * distinct empty-object form spells an empty `content`, and it already behaves as "no parts". A
 * NON-empty array is the opposite case — `content?.parts` silently reads `undefined` from it, so a
 * candidate shaped `content: [{ parts: [...] }]` dropped its own text and completed as an empty
 * turn.
 */
function diagnoseGoogleContent(content: unknown): InvalidGoogleShapeDiagnostic | undefined {
  if (content === undefined || content === null || isGoogleRecord(content)) return undefined;
  if (Array.isArray(content) && content.length === 0) return undefined;
  return { reason: "content_not_object", valueType: googleStructuralValueType(content) };
}

/**
 * `content.parts` sits one rung below the candidate guard added in #1332, and both parsers
 * consumed it unchecked: `for (const part of {})` throws `{} is not iterable`, and a `[null]`
 * element throws on `part.thoughtSignature`. A `parts` that is absent or `null` keeps its existing
 * skip — only a present, non-null container is validated.
 */
function diagnoseGoogleParts(parts: unknown): InvalidGoogleShapeDiagnostic | undefined {
  if (!Array.isArray(parts)) {
    return { reason: "parts_not_array", valueType: googleStructuralValueType(parts) };
  }
  for (let partIndex = 0; partIndex < parts.length; partIndex++) {
    const part: unknown = parts[partIndex];
    if (!isGoogleRecord(part)) {
      return { reason: "part_not_object", partIndex, valueType: googleStructuralValueType(part) };
    }
  }
  return undefined;
}

function invalidGoogleShapeEvent(
  diagnostic: InvalidGoogleShapeDiagnostic,
): Extract<AdapterEvent, { type: "error" }> {
  const at = diagnostic.partIndex !== undefined ? `; partIndex=${diagnostic.partIndex}` : "";
  // The subject names the rung that failed, so an operator reading a log can tell a broken
  // candidate list from a well-formed candidate whose parts are broken. The candidate subject keeps
  // the exact wording #1332 introduced as its prefix, so an existing grep still matches.
  const subject = diagnostic.reason === "candidates_not_array" || diagnostic.reason === "candidate_not_object"
    ? "candidates"
    : diagnostic.reason === "content_not_object"
      ? "content"
      : "content parts";
  return {
    type: "error",
    message: `google response contained invalid ${subject} (${diagnostic.reason}${at}; valueType=${diagnostic.valueType})`,
  };
}

/** Build Gemini transport and response parsing for AI Studio, Vertex or Go. */
export function createGoogleAdapter(provider: EpxProviderConfig): ProviderAdapter {
  const toolSchemaPolicy = provider.googleToolSchemaPolicy ?? "compatible";
  const toolSchemaProfile = {
    endpointClass: provider.googleMode ?? "ai-studio",
  } satisfies GoogleToolSchemaProfile;
  const reportToolSchemaLoss = (report: GoogleToolSchemaLossReport): void => {
    if (!report.lossy && report.uncertainComparisons === 0) return;
    debugProviderDiagnosticLazy("google", "google-tool-schema-loss", () => ({ ...report }));
  };
  // Per-request closure: resolveAdapter builds a fresh adapter per request (server.ts), so buildRequest
  // can stash the Vertex model/session for parseStream's reasoning-replay observation.
  let returnsThoughtSummaries = false;
  let requestImageCapable = false;
  // Vertex replay stays transport-scoped: a signature minted by one Google backend must never be
  // sent to another merely because the public model id and first prompt happen to match.
  let vertexReplayModel: string | undefined;
  let vertexReplaySession: string | undefined;
  let restoreGoogleToolName = (name: string): string => name;
  let lastInjectedCallIds: string[] = [];
  let lastReasoningReplayScope: EpxParsedRequest["_reasoningReplayScope"];

  // Conservative batch invalidation: upstream Gemini errors (e.g.
  // "Function call is missing a thought_signature in functionCall parts") do not specify which
  // specific call_id was rejected. When a request containing replayed signatures is rejected,
  // we evict all callIds injected in that turn (lastInjectedCallIds) from the durable store
  // and clear the session replay cache, preventing poisoned-signature loops while allowing
  // subsequent turns to re-accumulate valid signatures. Unrelated calls from other turns remain intact.
  //
  // Memory-cache clearing stays broad (any invalid-argument/signature error can poison the
  // session replay cache), but durable-store eviction is intentionally narrower: it only runs
  // when the error text explicitly mentions a signature, so a generic tool-schema
  // INVALID_ARGUMENT does not destroy valid durable signatures.
  //
  // `httpStatus` is the real upstream status when the rejection arrived as an HTTP error. The
  // normalized Vertex error text keeps only Google's message, not its status enum,
  // so a 400 such as "bad model" would otherwise leave the poisoned session entry in place (#8054).
  function handleSignatureRejection(errorMessage?: string, httpStatus?: number) {
    const text = errorMessage ?? "";
    const isInvalidArgument = httpStatus === 400 || /invalid_argument|invalid argument/i.test(text);
    const isSignatureError = /signature|thought_signature|thoughtSignature/i.test(text);
    // The in-memory replay cache only exists for Vertex (vertexReplayModel/vertexReplaySession are
    // undefined elsewhere).
    if (vertexReplayModel && vertexReplaySession && (isInvalidArgument || isSignatureError)) {
      clearGoogleReplay(vertexReplayModel, vertexReplaySession);
    }
    // The DURABLE store is not mode-scoped: signatures are remembered through
    // rememberAndSerializeExtraContent and read back by lookupReplayThoughtSignature on every
    // Google mode, including AI Studio. Gating eviction on Vertex therefore left AI Studio
    // with rejected signatures cached forever, replaying them into every subsequent turn — the
    // store poisons itself and the request keeps failing. Eviction follows the same scope the
    // write does.
    if (isSignatureError) {
      for (const callId of lastInjectedCallIds) {
        forgetThoughtSignatureForReplay(callId, lastReasoningReplayScope);
      }
    }
  }

  return {
    name: "google",

    // Vertex gets Kiro-style retry/timeout + classified, redacted errors.
    // Direct AI-Studio uses the canonical server transport (fetchWithTransientRetry), which
    // retries transient 5xx responses through providerFetch while preserving multi-key pool
    // 429 rotation and raw error formatting.
    ...(provider.googleMode === "vertex"
      ? {
          hostedIterationSendLimit: GOOGLE_HOSTED_ITERATION_SEND_LIMIT,
          fetchResponse: async (request: AdapterRequest, ctx?: AdapterFetchContext): Promise<Response> => {
            const res = await fetchVertexWithRetry(request, ctx, { toolSchemaProfile, toolSchemaPolicy });
            // A rejected replay usually arrives as a real HTTP 400, and the dispatcher reports a
            // non-ok response without ever calling parseStream/parseResponse — the only other
            // callers of clear-on-invalid. Without this, the bad signature stays cached and is
            // replayed on every turn until the TTL expires (#8054). Read a clone so the body the
            // dispatcher formats is untouched, and await it so the next turn cannot race ahead of
            // the eviction. No resend here: payload rejection stays resend-is-futile.
            if (res.status === 400) {
              handleSignatureRejection(await readDisplaySafeErrorPayloadText(res.clone(), ctx?.abortSignal), res.status);
            }
            return res;
          },
          formatErrorBody: (status: number, _headers: Headers, payloadText: string): string =>
            safeVertexHttpErrorMessage(status, payloadText),
        }
      : {}),

    /** Compile an admitted request into the selected Gemini endpoint, body and authentication. */
    async buildRequest(parsed: EpxParsedRequest, incoming?: IncomingMeta) {
      requestImageCapable = isImageCapableModel(parsed.modelId);
      // Structured-output admission runs FIRST, before messagesToGeminiFormat writes
      // lastInjectedCallIds/lastReasoningReplayScope: a refused request must not leave
      // adapter-scoped replay state pointing at call ids that never went out. These
      // refusals are local and precede any fetch, and carry no request content, schema
      // body, URL or credential.
      const requestedTextFormat = parsed.options.textFormat;
      if (requestedTextFormat) {
        if (isImageCapableModel(parsed.modelId)) {
          // An image-output model is configured with responseModalities; constraining the
          // same turn to JSON text is contradictory. Say so rather than dropping the schema.
          throw new Error(
            "google image-capable models cannot combine image output with structured output — "
            + "remove response_format or select a text model",
          );
        }
        if (requestedTextFormat.type === "json_schema" && !requestedTextFormat.schema) {
          // Downgrading a malformed json_schema to bare JSON mode would silently drop the
          // constraint the caller asked for.
          throw new Error("google structured output requires text.format.schema for type json_schema");
        }
      }
      const routedModelId = provider.googleMode === "vertex" || openCodeZenGeminiEndpoint(provider, parsed.modelId) !== undefined
        ? parsed.modelId
        : resolveDirectGeminiWireModelId(parsed.modelId, provider.directGeminiWireRenames !== false);
      const configuredEfforts = configuredReasoningEfforts(provider, parsed.modelId);
      const thinkingEligible = !isImageCapableModel(parsed.modelId)
        && (configuredEfforts !== undefined
          ? configuredEfforts.length > 0
          : (provider.googleMode !== "vertex"
            && (parsed.modelId === "gemini-3.5-flash" || parsed.modelId === "gemini-3.6-flash")));
      returnsThoughtSummaries = thinkingEligible && provider.showThinkingSummary === true
        && /^gemini-/.test(routedModelId) && !isImageCapableModel(parsed.modelId);
      // AI Studio's `-tiered` spelling is wire-only; the selector keeps its own identity.
      const identityModelId = parsed.modelId;
      const { systemInstruction, contents, replayedCallIds } = messagesToGeminiFormat(
        parsed,
        identityModelId,
        provider.googleMode === "vertex" && /^gemini-(?:[3-9]|\d{2,})(?:[.-]|$)/i.test(parsed.modelId),
      );
      lastInjectedCallIds = [...replayedCallIds];
      lastReasoningReplayScope = parsed._reasoningReplayScope;
      const tools = toolsToGeminiFormat(parsed);

      const body: Record<string, unknown> = { contents };
      if (systemInstruction) body.systemInstruction = systemInstruction;
      if (tools) body.tools = tools;
      // Only meaningful with declarations on the wire: mode ANY with an empty
      // catalog is a guaranteed upstream 400.
      const toolConfig = tools ? toolChoiceToGeminiToolConfig(parsed) : undefined;
      if (toolConfig) body.toolConfig = toolConfig;

      const generationConfig: Record<string, unknown> = {};
      const clampedMaxOutputTokens = clampGoogleMaxOutputTokens(identityModelId, parsed.options.maxOutputTokens);
      if (clampedMaxOutputTokens !== undefined) generationConfig.maxOutputTokens = clampedMaxOutputTokens;
      if (parsed.options.temperature !== undefined) generationConfig.temperature = parsed.options.temperature;
      if (parsed.options.topP !== undefined) generationConfig.topP = parsed.options.topP;
      if (parsed.options.stopSequences) generationConfig.stopSequences = parsed.options.stopSequences;
      // Effort → thinkingLevel follows the configured ladder: any model advertising reasoning
      // efforts (registry preset or user config) sends the mapped level, so a picker-selected
      // effort actually reaches the wire (gemini-3.1-pro-preview ships a ladder). The original
      // gemini-3.5/3.6-flash direct-mode slice stays hardcoded so unladdered configs keep their
      // current behavior; Vertex participates only through an explicitly configured ladder (the
      // seed google-vertex entry ships none). Image models are excluded — thinkingConfig would
      // suppress the responseModalities fallback below.
      const rawThinkingLevel = thinkingEligible
        ? mapReasoningEffort(provider, parsed.modelId, parsed.options.reasoning)
        : undefined;
      const thinkingLevel = rawThinkingLevel === "xhigh" && configuredEfforts === undefined
        ? "high"
        : rawThinkingLevel;
      const includeThoughts = thinkingEligible
        && provider.showThinkingSummary === true
        && parsed.options.hideThinkingSummary !== true
        && /^gemini-/.test(routedModelId);
      if (thinkingLevel || includeThoughts) {
        generationConfig.thinkingConfig = {
          ...(thinkingLevel ? { thinkingLevel } : {}),
          ...(includeThoughts ? { includeThoughts: true } : {}),
        };
      }
      if (!generationConfig.thinkingConfig && isImageCapableModel(parsed.modelId)) {
        generationConfig.responseModalities = ["TEXT", "IMAGE"];
      }
      // Structured output travels in generationConfig on generateContent itself.
      // responseJsonSchema takes ordinary JSON Schema (lowercase types), which is what
      // options.textFormat.schema already holds; responseSchema would require Gemini's
      // uppercase typed Schema form, and the docs require omitting it when
      // responseJsonSchema is used. The response type does not change — the model
      // returns text containing the conforming JSON — so response parsing is untouched.
      // The tool-parameter sanitizer is deliberately NOT applied: it narrows a schema
      // to the function-declaration subset and would corrupt a valid output schema.
      const textFormat = parsed.options.textFormat;
      if (textFormat) {
        generationConfig.responseMimeType = "application/json";
        if (textFormat.type === "json_schema" && textFormat.schema) {
          generationConfig.responseJsonSchema = textFormat.schema;
        }
      }
      if (Object.keys(generationConfig).length > 0) body.generationConfig = generationConfig;
      const rawBodyRecord = parsed._rawBody && typeof parsed._rawBody === "object"
        ? parsed._rawBody as Record<string, unknown>
        : undefined;
      const rawCachedContent = typeof rawBodyRecord?.cachedContent === "string"
        ? rawBodyRecord.cachedContent.trim()
        : typeof rawBodyRecord?.cached_content === "string"
          ? rawBodyRecord.cached_content.trim()
          : "";
      if (rawCachedContent && rawCachedContent.length <= 512) {
        body.cachedContent = rawCachedContent;
      }

      const method = parsed.stream ? "streamGenerateContent" : "generateContent";
      const streamParam = parsed.stream ? "?alt=sse" : "";
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (provider.headers) Object.assign(headers, provider.headers);
      injectOtlpTraceparent(headers, incoming?.otlpTraceparent);

      if (isProviderApiKeyPaused(provider)) throw new ProviderApiKeyPausedError();

      if (provider.googleMode === "vertex") {
        if (provider.authMode === "forward") throw new Error("Vertex does not support forward authentication");
        const compiled = compileGoogleWireBody(body, toolSchemaProfile, toolSchemaPolicy);
        reportToolSchemaLoss(compiled.toolSchemaLossReport);
        restoreGoogleToolName = compiled.restoreToolName;
        const apiKey = resolveVertexApiKey(provider.apiKey);
        const ambientAuthority = apiKey && (!provider.apiKey || provider.apiKey.startsWith("<") || provider.apiKey === "N/A")
          ? captureVertexAmbientKey(apiKey) : undefined;
        const beforeCredentialSend = () => {
          incoming?.beforePhysicalSend?.();
          if (ambientAuthority && !vertexAmbientKeyIsCurrent(ambientAuthority)) throw new Error("Vertex credential authority changed before auxiliary send");
        };
        let vertexEndpoint = selectVertexEndpoint(provider, Boolean(apiKey));
        if (apiKey && vertexEndpoint.kind === "project" && vertexEndpoint.project === VERTEX_PROJECT_AUTO) {
          // Unresolved keys use express for this request so Google's status drives key failover.
          const project = await resolveVertexApiKeyProject(apiKey, {
            signal: incoming?.abortSignal,
            provider,
            providerName: incoming?.providerName,
            beforeSend: beforeCredentialSend,
          });
          vertexEndpoint = project ? { ...vertexEndpoint, project } : { kind: "express" };
        }
        const url = vertexInferenceUrl(vertexEndpoint, parsed.modelId, method, streamParam);
        vertexReplayModel = vertexReplayModelKey(vertexEndpoint, parsed.modelId);
        vertexReplaySession = vertexReplaySessionId(parsed);
        // Compile names before replay so the cache matches the exact provider-visible
        // functionCall identity. The transport prefix above prevents cross-backend signature reuse (#1254).
        if (Array.isArray((compiled.body as { contents?: unknown[] }).contents)) {
          applyGoogleReplay(
            vertexReplayModel,
            vertexReplaySession,
            (compiled.body as { contents: unknown[] }).contents,
          );
          applyGoogleThoughtSignatureFallback(
            vertexReplayModel,
            (compiled.body as { contents: unknown[] }).contents,
          );
        }
        // Endpoint, location and model path were validated above, before any credential is attached.
        let adcAuthority: Awaited<ReturnType<typeof getVertexAccessTokenWithAuthority>> | undefined;
        if (apiKey) headers["x-goog-api-key"] = apiKey;
        else {
          // Resolve each marker per request; never share a process-global active account.
          const markerAccount = gcpCredentialMarkerAccount(provider.apiKey);
          adcAuthority = await getVertexAccessTokenWithAuthority({ markerAccount, signal: incoming?.abortSignal, beforeSend: beforeCredentialSend });
          headers["Authorization"] = `Bearer ${adcAuthority.token}`;
        }
        const request = { url, method: "POST", headers, body: JSON.stringify(compiled.body) };
        if (adcAuthority) bindVertexRequestAuthority(request, url, headers["Authorization"]!, { source: adcAuthority.source, generation: adcAuthority.generation, markerAccount: adcAuthority.markerAccount });
        else if (apiKey && ambientAuthority) {
          bindVertexRequestAuthority(request, url, apiKey, { ambientKey: ambientAuthority });
        }
        return request;
      }

      // Go and Zen use separate guarded Gemini endpoints; AI Studio retains /v1beta.
      const goEndpoint = openCodeGoGeminiEndpoint(provider, routedModelId);
      const zenEndpoint = openCodeZenGeminiEndpoint(provider, routedModelId);
      const endpoint = goEndpoint ?? zenEndpoint ?? `${provider.baseUrl}/v1beta/models/${routedModelId}`;
      const url = `${endpoint}:${method}${streamParam}`;
      const apiKey = provider.apiKey?.trim();
      if (!apiKey) throw new Error(`${goEndpoint ? "OpenCode Go" : zenEndpoint ? "OpenCode Zen" : "google (AI Studio)"} requires a non-empty API key`);
      if (goEndpoint) {
        // Console inference documents Bearer auth. Send only the selected Go key.
        for (const name of Object.keys(headers)) {
          if (["authorization", "x-goog-api-key", "x-api-key"].includes(name.toLowerCase())) delete headers[name];
        }
        headers["Authorization"] = `Bearer ${apiKey}`;
      } else {
        headers["x-goog-api-key"] = apiKey;
      }

      const compiled = compileGoogleWireBody(body, toolSchemaProfile, toolSchemaPolicy);
      reportToolSchemaLoss(compiled.toolSchemaLossReport);
      restoreGoogleToolName = compiled.restoreToolName;
      // A functionCall issued by another model (a combo hop, #7298) has no Gemini signature, and
      // Gemini 3 refuses the turn without one. The same Gemini-only sentinel Vertex applies;
      // a real signature carried by history always wins.
      if (Array.isArray((compiled.body as { contents?: unknown[] }).contents)) {
        applyGoogleThoughtSignatureFallback(routedModelId, (compiled.body as { contents: unknown[] }).contents);
      }
      return { url, method: "POST", headers, body: JSON.stringify(compiled.body) };
    },

    async *parseStream(response: Response, budget: TranslatorBudget): AsyncGenerator<AdapterEvent> {
      if (!response.body) {
        yield { type: "error", message: "No response body" };
        return;
      }
      // Streaming responses are processed incrementally (SSE chunks), so the full body
      // is never buffered — no Content-Length pre-check is needed here. Per-image size
      // protection is enforced on each chunk via MAX_ENCODED_BYTES_PER_IMAGE before
      // materializeInlineImage is called (see the inline.data check below).

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let bufferBytes = 0;
      const appendDecoded = (fragment: string): void => {
        if (!fragment) return;
        // TextDecoder emits complete code points, so only new text needs UTF-8 measurement.
        const nextBytes = bufferBytes + Buffer.byteLength(fragment);
        const reservation = budget.reserveTransient(nextBytes, { kind: "live_transient" });
        try {
          buffer += fragment;
          reservation.commitRetained();
        } catch (error) {
          reservation.release();
          throw error;
        }
        budget.releaseRetained(bufferBytes, { kind: "live_transient" });
        bufferBytes = nextBytes;
      };
      let pendingUsage: EpxUsage | undefined;
      let toolCallsStarted = 0;
      let sawVisibleOutput = false;
      let lastFinishReason: string | undefined;
      let sawAnyFrame = false;
      let sawTerminalSignal = false;
      let pendingStreamThoughtSig: string | undefined;

      const maxSseFrameBytes = requestImageCapable ? MAX_IMAGE_RESPONSE_BYTES : TRANSLATOR_MAX_TURN_BYTES;
      const handleDataLine = async function* (line: string): AsyncGenerator<AdapterEvent, "continue" | "content" | "terminate"> {
        const payload = line.slice(5).trim();
        if (!payload) return "continue";
        if (payload.length > maxSseFrameBytes) {
          yield { type: "error", message: `upstream SSE data frame exceeds ${maxSseFrameBytes} bytes` };
          return "terminate";
        }
        let emittedContentEvent = false;

        let parsed: unknown;
        try {
          parsed = JSON.parse(payload);
        } catch {
          yield { type: "error", message: "malformed upstream SSE data frame" };
          return "terminate";
        }
        // `JSON.parse("null")` returns null rather than throwing, so the catch above cannot cover
        // it and the `chunk.error` read below crashed the stream (see openai-chat.ts). Skip such a
        // frame rather than terminating, for the reason given there: it is padding between real
        // frames, not a broken stream. Deliberately returns BEFORE `sawAnyFrame`, so a stream made
        // only of non-record frames still fails the terminal-signal check below instead of
        // completing empty. An unparseable frame stays terminal.
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          return "continue";
        }
        const chunk = parsed as Record<string, unknown>;
        sawAnyFrame = true;

        // Inline provider error inside a 200 stream → terminal error (see openai-chat.ts).
        if (chunk.error) {
          const err = chunk.error as { message?: string; status?: unknown } | undefined;
          // Clear-on-invalid: a signature rejection means our replayed thoughtSignatures are stale.
          // Drop the cache entry and durable store entry for rejected calls so the next turn
          // starts clean instead of re-injecting a bad sig.
          handleSignatureRejection(err?.message);
          // Only the closed RPC status class and finish reason ride along for the request log (#8446).
          yield withProviderFailureFacts({ type: "error", message: err?.message ?? "upstream error" } as AdapterEvent,
            { type: err?.status, finishReason: lastFinishReason });
          return "terminate";
        }

        // usageMetadata is a top-level field independent of candidates; read it BEFORE the
        // candidates guard so a usage-only final chunk is not dropped.
        if (chunk.usageMetadata) {
          // Accumulate usage; emit a single terminal `done` post-loop so usage is never
          // dropped on EOF and the stream never yields two `done` events.
          pendingUsage = usageFromGemini(chunk.usageMetadata) ?? pendingUsage;
          sawTerminalSignal = true;
        }
        const rawCandidates = chunk.candidates;
        // `null` is an absence encoding, not corruption, and terminating on it is the #1219
        // failure mode one rung in: a `{"candidates":null}` frame arriving between a content
        // delta and the finish chunk killed a turn whose answer had already fully arrived. An
        // absent key and an empty array are already skipped here; `null` joins them. A non-null
        // non-array container is still claimed structure the parser cannot read, and stays
        // terminal.
        // A prompt Google refused before generating arrives as promptFeedback with no candidates.
        const feedback = chunk.promptFeedback;
        if ((rawCandidates === undefined || rawCandidates === null || (Array.isArray(rawCandidates) && rawCandidates.length === 0))
          && isGoogleRecord(feedback) && typeof feedback.blockReason === "string" && feedback.blockReason) {
          yield googlePromptBlockedEvent(googleModeLabel(provider.googleMode), feedback.blockReason, pendingUsage);
          return "terminate";
        }
        if (rawCandidates === undefined || rawCandidates === null) return "continue";
        if (!Array.isArray(rawCandidates)) {
          yield invalidGoogleShapeEvent({
            reason: "candidates_not_array",
            valueType: googleStructuralValueType(rawCandidates),
          });
          return "terminate";
        }
        if (rawCandidates.length === 0) return "continue";
        const rawCandidate = rawCandidates[0];
        if (!isGoogleRecord(rawCandidate)) {
          // Unlike a root `data: null` keepalive, this is a claimed response candidate. Treat it
          // as terminal protocol corruption so the turn cannot complete after silently losing
          // a candidate or tool call (#1325).
          yield invalidGoogleShapeEvent({
            reason: "candidate_not_object",
            valueType: googleStructuralValueType(rawCandidate),
          });
          return "terminate";
        }
        const candidate = rawCandidate as {
          content?: unknown;
          finishReason?: string;
        };

        if (typeof candidate.finishReason === "string" && candidate.finishReason) {
          lastFinishReason = candidate.finishReason;
          sawTerminalSignal = true;
        }

        // One rung below the candidate guard above, same rule: this is claimed content, not
        // padding, so it fails closed rather than being iterated or silently dropped (#1325).
        const rawContent: unknown = candidate.content;
        const invalidContent = diagnoseGoogleContent(rawContent);
        if (invalidContent) {
          yield invalidGoogleShapeEvent(invalidContent);
          return "terminate";
        }
        const rawParts: unknown = isGoogleRecord(rawContent) ? rawContent.parts : undefined;
        let parts: GoogleResponsePart[] | undefined;
        if (rawParts !== undefined && rawParts !== null) {
          const invalidParts = diagnoseGoogleParts(rawParts);
          if (invalidParts) {
            yield invalidGoogleShapeEvent(invalidParts);
            return "terminate";
          }
          parts = rawParts as GoogleResponsePart[];
          const invalidFunctionCall = diagnoseGoogleFunctionCalls(parts);
          if (invalidFunctionCall) {
            yield invalidGoogleFunctionCallEvent(invalidFunctionCall);
            return "terminate";
          }
        }
        // Record Gemini thought signatures for the next stateless tool-result turn.
        if (parts && vertexReplayModel && vertexReplaySession) {
          // Observation may scan the whole frame, so use it only for replay-cache side effects.
          // The source-order loop below exclusively owns stream carry and cannot pair backwards.
          observeGoogleReplay(
            vertexReplayModel,
            vertexReplaySession,
            parts as unknown[],
            pendingStreamThoughtSig,
          );
        }
        if (parts) {
          for (const part of parts) {
            const sig = googlePartThoughtSignature(part);
            if (part.thought === true && sig && isLikelyRealThoughtSignature(sig)) {
              pendingStreamThoughtSig = sig;
            }
            const textEvent = googlePartTextEvent(part, returnsThoughtSummaries);
            if (textEvent) {
              emittedContentEvent = true;
              // Thought text is not visible output: a thoughts-only turn that drops its answer fails closed.
              if (textEvent.type === "text_delta") sawVisibleOutput = true;
              yield textEvent;
            }
            const inline = (part as { inlineData?: { mimeType?: string; data?: string } }).inlineData;
            if (inline && typeof inline.data === "string") {
              if (inline.data.length > MAX_ENCODED_BYTES_PER_IMAGE) {
                yield { type: "error", message: "inline image exceeds per-image size cap" };
              } else {
                try {
                  const filePath = await materializeInlineImage(inline.data, imageBudget);
                  const escapedPath = artifactMarkdownUrl(filePath);
                  emittedContentEvent = true;
                  sawVisibleOutput = true;
                  yield { type: "text_delta", text: `\n![image](${escapedPath})\n` };
                } catch {
                  yield { type: "error", message: "failed to materialize inline image" };
                }
              }
            }
            const functionCall = googleFunctionCall(part);
            if (functionCall) {
              const id = `call_${crypto.randomUUID().slice(0, 8)}`;
              toolCallsStarted++;
              emittedContentEvent = true;
              sawVisibleOutput = true;
              const restoredName = restoreGoogleToolName(functionCall.name);
              yield {
                type: "tool_call_start",
                id,
                name: restoredName,
                ...googleToolCallMetadataFromPart(part, pendingStreamThoughtSig),
              };
              yield { type: "tool_call_delta", arguments: JSON.stringify(functionCall.args ?? {}) };
              yield { type: "tool_call_end" };
            }
          }
        }
        return emittedContentEvent ? "content" : "continue";
      };
      const imageBudget = createImageBudget();

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const decoded = decoder.decode(value, { stream: true });
          appendDecoded(decoded);
          // Cap incomplete frames before waiting for a newline — otherwise a single
          // unterminated data: payload can grow without bound.
          if (buffer.length > maxSseFrameBytes) {
            yield { type: "error", message: `upstream SSE data frame exceeds ${maxSseFrameBytes} bytes` };
            try { await reader.cancel(); } catch { /* ignore */ }
            return;
          }

          // The retained suffix contains no newline; an unfinished line needs no rescan.
          if (!decoded.includes("\n")) continue;
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          const residualBytes = Buffer.byteLength(buffer);
          const residualReservation = budget.reserveTransient(residualBytes, { kind: "live_transient" });
          residualReservation.commitRetained();
          budget.releaseRetained(bufferBytes, { kind: "live_transient" });
          bufferBytes = residualBytes;

          let sawLiveness = false;
          let sawContentEvent = false;
          for (const line of lines) {
            if (line.startsWith("data:")) {
              const result = yield* handleDataLine(line);
              if (result === "terminate") return;
              if (result === "content") sawContentEvent = true;
              continue;
            }
            sawLiveness = true;
            if (line.startsWith(":") || !line.trim()) continue;
            debugDroppedFrame("google", line);
          }
          if (sawLiveness && !sawContentEvent) yield { type: "heartbeat" };
        }
        appendDecoded(decoder.decode());
        if (buffer.trim().length > 0) {
          const residual = buffer.trim();
          if (residual.startsWith(":")) {
            yield { type: "heartbeat" };
          } else if (!residual.startsWith("data:")) {
            yield { type: "error", message: "upstream stream ended with an incomplete SSE frame — possible truncation" };
            return;
          } else if ((yield* handleDataLine(residual)) === "terminate") return;
        }
        // Fail-closed on every Google mode: a turn cut off mid tool call (MAX_TOKENS /
        // MALFORMED_FUNCTION_CALL), or one whose output Google dropped before anything visible
        // arrived (UNEXPECTED_TOOL_CALL / MALFORMED_RESPONSE), surfaces an error instead of a
        // silently incomplete done. Mirrors kiro-truncation.
        if (isGoogleTruncatedTurn(lastFinishReason, toolCallsStarted, sawVisibleOutput)) {
          yield vertexTruncationErrorEvent(lastFinishReason, toolCallsStarted, pendingUsage, googleModeLabel(provider.googleMode));
          return;
        }
        if (!sawAnyFrame || !sawTerminalSignal) {
          yield { type: "error", message: "upstream stream ended without a terminal signal — possible truncation" };
          return;
        }
        const stopReason = googleStopReason(lastFinishReason);
        yield {
          type: "done",
          usage: pendingUsage,
          ...(stopReason ? { stopReason } : {}),
        };
      } catch (error) {
        if (!isTranslatorBudgetExceededError(error)) throw error;
        try { await reader.cancel(error); } catch { /* already closed */ }
        yield {
          type: "error",
          status: 502,
          errorType: "upstream_error",
          code: "translation_buffer_limit",
          message: "upstream translation buffer exceeded the safe limit",
        };
      } finally {
        budget.releaseRetained(bufferBytes, { kind: "live_transient" });
        reader.releaseLock();
      }
    },

    async parseResponse(response: Response, budget: TranslatorBudget): Promise<AdapterEvent[]> {
      const maxResponseBytes = requestImageCapable ? MAX_IMAGE_RESPONSE_BYTES : TRANSLATOR_MAX_TURN_BYTES;
      // Reject oversized responses before JSON parse. Prefer Content-Length when
      // present and truthful; always stream-read with a hard byte cap so a missing
      // or lying Content-Length cannot force a full in-memory buffer + parse.
      const contentLength = Number(response.headers.get("content-length"));
      if (Number.isFinite(contentLength) && contentLength > maxResponseBytes) {
        try { await response.body?.cancel(); } catch { /* ignore */ }
        return [{ type: "error", message: `google response too large (content-length ${contentLength} exceeds ${maxResponseBytes} bytes)` }];
      }
      let rawBytesBuffer: Uint8Array;
      let rawText: string;
      let rawTextBytes = 0;
      let chargedReadBytes = 0;
      try {
        const reader = response.body?.getReader();
        if (!reader) return [{ type: "error", message: "google response had no body" }];
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxResponseBytes) {
              await reader.cancel().catch(() => {});
              return [{ type: "error", message: `google response too large (exceeded ${maxResponseBytes} bytes)` }];
            }
            budget.chargeRetained(value.byteLength, { kind: "retained_collectors" });
            chargedReadBytes += value.byteLength;
            chunks.push(value);
          }
        } finally {
          try { await reader.cancel(); } catch { /* ignore */ }
          reader.releaseLock();
        }
        const bytesReservation = budget.reserveTransient(total, { kind: "retained_collectors" });
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        bytesReservation.commitRetained();
        budget.releaseRetained(chargedReadBytes, { kind: "retained_collectors" });
        chargedReadBytes = total;
        rawBytesBuffer = bytes;
        rawText = new TextDecoder().decode(bytes);
        rawTextBytes = Buffer.byteLength(rawText, "utf8");
        const textReservation = budget.reserveTransient(rawTextBytes, { kind: "retained_collectors" });
        textReservation.commitRetained();
        budget.releaseRetained(chargedReadBytes, { kind: "retained_collectors" });
        chargedReadBytes = 0;
      } catch (err) {
        if (chargedReadBytes > 0) {
          budget.releaseRetained(chargedReadBytes, { kind: "retained_collectors" });
          chargedReadBytes = 0;
        }
        return [{ type: "error", message: err instanceof Error ? err.message : "failed to read google response body" }];
      } finally {
        if (chargedReadBytes > 0) {
          budget.releaseRetained(chargedReadBytes, { kind: "retained_collectors" });
        }
      }
      let raw: Record<string, unknown>;
      let rawBytes = 0;
      try {
        assertJsonNestingDepth(rawBytesBuffer);
        const parsedRaw: unknown = JSON.parse(rawText);
        // `JSON.parse("null")` returns null instead of throwing, so the catch below cannot see it
        // and the `raw.error` read crashed the turn — #1219 at the buffered body root, which #1240
        // never reached because that audit swept SSE frame parsers only. There is no next frame to
        // recover into here, so unlike a stream frame this fails closed, matching the
        // unparseable-body branch just below and the buffered candidate guards added in #2232.
        if (!isGoogleRecord(parsedRaw)) {
          budget.releaseRetained(rawTextBytes, { kind: "retained_collectors" });
          const valueType = googleStructuralValueType(parsedRaw);
          return [{ type: "error", message: `google response was not a JSON object (${valueType})` }];
        }
        raw = parsedRaw;
        rawBytes = Buffer.byteLength(JSON.stringify(raw), "utf8");
        const rawReservation = budget.reserveTransient(rawBytes, { kind: "retained_collectors" });
        rawReservation.commitRetained();
        budget.releaseRetained(rawTextBytes, { kind: "retained_collectors" });
      } catch (error) {
        budget.releaseRetained(rawTextBytes, { kind: "retained_collectors" });
        if (error instanceof JsonNestingDepthExceededError) {
          return [{ type: "error", message: error.message }];
        }
        return [{ type: "error", message: "google response was not valid JSON" }];
      }
      const finish = (events: AdapterEvent[]): AdapterEvent[] => {
        retainTranslatedEventBatch(events, budget);
        budget.releaseRetained(rawBytes, { kind: "retained_collectors" });
        rawBytes = 0;
        return events;
      };
      if (raw.error) {
        const err = raw.error as { message?: string };
        handleSignatureRejection(err.message);
        return finish([{ type: "error", message: err.message ?? "upstream error" }]);
      }
      const events: AdapterEvent[] = [];

      const rawCandidates: unknown = raw.candidates;
      // Parity with the streaming path, which has rejected a non-array `candidates` since #1332.
      // Buffered accepted `"abc"` outright (`"abc".length` is 3, so the emptiness check below
      // passed and `candidates[0]` was the character `"a"`), and reported `{}`/`5` as an absent
      // candidate list rather than a malformed one.
      if (rawCandidates !== undefined && rawCandidates !== null && !Array.isArray(rawCandidates)) {
        return finish([invalidGoogleShapeEvent({
          reason: "candidates_not_array",
          valueType: googleStructuralValueType(rawCandidates),
        })]);
      }
      const candidates = rawCandidates as { finishReason?: string }[] | undefined;
      if (!candidates?.length) {
        const feedback = (raw as { promptFeedback?: unknown }).promptFeedback;
        if (isGoogleRecord(feedback) && typeof feedback.blockReason === "string" && feedback.blockReason) {
          return finish([googlePromptBlockedEvent(googleModeLabel(provider.googleMode), feedback.blockReason,
            usageFromGemini(raw.usageMetadata))]);
        }
        return finish([{ type: "error", message: "google response contained no candidates" }]);
      }
      const rawCandidate: unknown = candidates[0];
      if (!isGoogleRecord(rawCandidate)) {
        // The streaming parser already treats this as terminal protocol corruption (#1325/#1332).
        // Buffered returned a bare `done`, so a claimed-but-malformed candidate was reported to
        // the caller as a successful empty turn.
        return finish([invalidGoogleShapeEvent({
          reason: "candidate_not_object",
          valueType: googleStructuralValueType(rawCandidate),
        })]);
      }
      const candidate = rawCandidate as { content?: unknown; finishReason?: string };
      let toolCallsStarted = 0;
      let sawVisibleOutput = false;
      const imageBudget = createImageBudget();
      const rawContent: unknown = candidate.content;
      const invalidContent = diagnoseGoogleContent(rawContent);
      if (invalidContent) return finish([invalidGoogleShapeEvent(invalidContent)]);
      const rawParts: unknown = isGoogleRecord(rawContent) ? rawContent.parts : undefined;
      if (rawParts !== undefined && rawParts !== null) {
        const invalidParts = diagnoseGoogleParts(rawParts);
        if (invalidParts) return finish([invalidGoogleShapeEvent(invalidParts)]);
        const parts = rawParts as GoogleResponsePart[];
        const invalidFunctionCall = diagnoseGoogleFunctionCalls(parts);
        if (invalidFunctionCall) return finish([invalidGoogleFunctionCallEvent(invalidFunctionCall)]);
        // Non-streaming Google-family response: observe thought signatures for the next turn,
        // using the same transport-scoped namespace as the streaming path.
        if (vertexReplayModel && vertexReplaySession) {
          observeGoogleReplay(vertexReplayModel, vertexReplaySession, parts as unknown[]);
        }
        let pendingThoughtSig: string | undefined;
        for (const part of parts) {
          const sig = googlePartThoughtSignature(part);
          if (part.thought === true && sig && isLikelyRealThoughtSignature(sig)) {
            pendingThoughtSig = sig;
          }
          const textEvent = googlePartTextEvent(part, returnsThoughtSummaries);
          if (textEvent) {
            if (textEvent.type === "text_delta") sawVisibleOutput = true;
            events.push(textEvent);
          }
          const inline = (part as { inlineData?: { mimeType?: string; data?: string } }).inlineData;
          if (inline && typeof inline.data === "string") {
            if (inline.data.length > MAX_ENCODED_BYTES_PER_IMAGE) {
              events.push({ type: "error", message: "inline image exceeds per-image size cap" });
            } else {
              try {
                const filePath = await materializeInlineImage(inline.data, imageBudget);
                const escapedPath = artifactMarkdownUrl(filePath);
                sawVisibleOutput = true;
                events.push({ type: "text_delta", text: `\n![image](${escapedPath})\n` });
              } catch {
                events.push({ type: "error", message: "failed to materialize inline image" });
              }
            }
          }
          const functionCall = googleFunctionCall(part);
          if (functionCall) {
            const id = `call_${crypto.randomUUID().slice(0, 8)}`;
            toolCallsStarted++;
            sawVisibleOutput = true;
            events.push({
              type: "tool_call_start",
              id,
              name: restoreGoogleToolName(functionCall.name),
              ...googleToolCallMetadataFromPart(part, pendingThoughtSig),
            });
            events.push({ type: "tool_call_delta", arguments: JSON.stringify(functionCall.args ?? {}) });
            events.push({ type: "tool_call_end" });
          }
        }
      }

      // Fail-closed, same rule as the stream path, on every Google mode.
      if (isGoogleTruncatedTurn(candidate.finishReason, toolCallsStarted, sawVisibleOutput)) {
        return finish([vertexTruncationErrorEvent(
          candidate.finishReason,
          toolCallsStarted,
          usageFromGemini(raw.usageMetadata),
          googleModeLabel(provider.googleMode),
        )]);
      }

      const usage = usageFromGemini(raw.usageMetadata);
      // Mirror the streaming path: a buffered turn cut off by the token limit or a content filter
      // must carry its stop reason, or the bridge sees a clean `done` and reports the truncated
      // turn as completed — and, on a compaction turn, installs the half-written summary as
      // replacement history (#422).
      const finishReason = candidate.finishReason as string | undefined;
      const stopReason = googleStopReason(finishReason);
      events.push({
        type: "done",
        usage,
        ...(stopReason ? { stopReason } : {}),
      });
      return finish(events);
    },
  };
}

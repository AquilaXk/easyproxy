import { createHash } from "node:crypto";
import type { EpxConfig } from "../types";
import { isApiKeyExpired, type DataPlaneAdmission } from "../server/auth-cors";
import { acquireApiKeyBudgetLease, type ApiKeyBudgetLease } from "../server/api-key-budget";
import { addFinalRequestLog, interceptFinalRequestLog, type RequestLogContext } from "../server/request-log";
import { linkRequestSessionLane } from "../server/request-log-conversation";
import { resolveAdmissionModelScope, routeAllowedByScope } from "../server/admission-model-scope";
import { resolveInboundBodyLimitBytes } from "../server/request-decompress";
import { readBoundedResponseBytes } from "../lib/bounded-body";
import { assertJsonNestingDepth } from "../lib/json-depth-guard";
import { routeModel } from "../router";
import { calculateCost, resolveMatchedPrice } from "../usage/cost";
import {
  computeResponseCacheKey,
  getCachedGatewayResponse,
  parseResponseCacheDirective,
  putCachedGatewayResponse,
  resolveResponseCachePolicy,
  type CachedGatewayResponse,
} from "./response-cache";
import {
  computeSemanticScopeHash,
  lookupSemanticCache,
  putSemanticCacheEntry,
  resolveSemanticCachePolicy,
} from "./semantic-cache";

type Rec = Record<string, unknown>;
const isRec = (value: unknown): value is Rec =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// WHY: Replay SSE in 16 KiB slices so cached streams exercise real chunked SSE framing without buffering overhead.
const SSE_REPLAY_CHUNK_BYTES = 16 * 1024;
// WHY: Cap prompt UTF-8 byte length extracted for semantic embedding lookup so large turns stay bounded and skip rather than truncate.
const MAX_SEMANTIC_PROMPT_BYTES = 16 * 1024;
// WHY: Cap internal embedding response read when computing local semantic-cache vectors.
const MAX_SEMANTIC_EMBED_RESPONSE_BYTES = 2 * 1024 * 1024;

/**
 * Only cache explicitly deterministic inference requests so stochastic sampling (temperature > 0)
 * and stateful continuations (`previous_response_id`, `store: true`) are never served stale answers.
 */
export function isDeterministicInferenceRequest(body: unknown): body is Rec {
  if (!isRec(body)) return false;
  if (typeof body.model !== "string" || !body.model.trim()) return false;
  if (body.store === true) return false;
  if (typeof body.previous_response_id === "string" && body.previous_response_id.trim()) return false;
  if (typeof body.n === "number" && body.n > 1) return false;

  const temp = body.temperature;
  if (temp !== undefined) {
    if (typeof temp !== "number" || temp !== 0) return false;
    return true;
  }
  return typeof body.seed === "number" && Number.isFinite(body.seed);
}

/**
 * Reconstruct a Response (JSON or SSE stream) from a cached gateway entry.
 */
export function buildCachedGatewayReplayResponse(
  cached: CachedGatewayResponse,
  tier: "exact" | "semantic" = "exact",
): Response {
  const headers = new Headers({
    "content-type": cached.contentType,
    "x-epx-cache-status": "HIT",
    ...(tier === "semantic" ? { "x-epx-cache-tier": "semantic" } : {}),
  });
  const isSse = cached.contentType.toLowerCase().includes("text/event-stream");
  if (!isSse) {
    return new Response(cached.body, { status: cached.status, headers });
  }
  const bytes = cached.body;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.byteLength; offset += SSE_REPLAY_CHUNK_BYTES) {
        controller.enqueue(bytes.subarray(offset, Math.min(bytes.byteLength, offset + SSE_REPLAY_CHUNK_BYTES)));
      }
      controller.close();
    },
  });
  return new Response(stream, { status: cached.status, headers });
}

function credentialMaterialFromRequest(req: Request, config: EpxConfig, modelSelector: string): string {
  const parts = [
    req.headers.get("authorization") ?? "",
    req.headers.get("x-api-key") ?? "",
    req.headers.get("x-easyproxy-api-key") ?? "",
    config.defaultProvider ?? "",
    modelSelector,
  ];
  const providerPrefix = modelSelector.includes("/") ? modelSelector.slice(0, modelSelector.indexOf("/")) : config.defaultProvider;
  const provider = providerPrefix ? config.providers[providerPrefix] : undefined;
  if (provider) {
    parts.push(provider.baseUrl ?? "", provider.apiKey ?? "", provider.authMode ?? "");
  }
  return parts.join("\0");
}

function canServeCachedHitUnderScope(
  config: EpxConfig,
  admission: DataPlaneAdmission,
  modelSelector: string,
): boolean {
  const scope = resolveAdmissionModelScope(config, admission);
  if (!scope) return true;
  if (scope.denied) return false;
  try {
    const route = routeModel(config, modelSelector);
    if (route.combo) return false;
    return routeAllowedByScope(scope, { providerName: route.providerName, modelId: route.modelId });
  } catch {
    return false;
  }
}

function extractTextFromContent(content: unknown, out: string[]): void {
  if (typeof content === "string") {
    if (content.trim()) out.push(content);
    return;
  }
  if (!Array.isArray(content)) return;
  for (const part of content) {
    if (typeof part === "string" && part.trim()) {
      out.push(part);
    } else if (isRec(part)) {
      if (typeof part.text === "string" && part.text.trim()) out.push(part.text);
      else if (typeof part.input_text === "string" && part.input_text.trim()) out.push(part.input_text);
    }
  }
}

function extractSemanticPromptParts(body: Rec): {
  promptText: string;
  systemDigest: string;
  toolsDigest: string;
} | null {
  const systemParts: string[] = [];
  const promptParts: string[] = [];

  if (typeof body.instructions === "string") systemParts.push(body.instructions);
  if (body.system !== undefined) extractTextFromContent(body.system, systemParts);

  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (!isRec(msg)) continue;
      if (msg.role === "system" || msg.role === "developer") {
        extractTextFromContent(msg.content, systemParts);
      } else {
        const role = typeof msg.role === "string" ? msg.role : "user";
        const segs: string[] = [];
        extractTextFromContent(msg.content, segs);
        if (segs.length > 0) promptParts.push(`${role}: ${segs.join("\n")}`);
      }
    }
  } else if (typeof body.input === "string") {
    promptParts.push(body.input);
  } else if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (typeof item === "string") {
        promptParts.push(item);
      } else if (isRec(item)) {
        if (item.role === "system" || item.role === "developer") {
          extractTextFromContent(item.content, systemParts);
        } else {
          extractTextFromContent(item.content, promptParts);
        }
      }
    }
  }

  // Skip semantic caching when prompt exceeds 16 KiB UTF-8 bytes rather than truncating, so long prompts sharing a prefix never false-hit.
  const promptText = promptParts.join("\n").trim();
  if (promptText.length === 0 || Buffer.byteLength(promptText, "utf8") > MAX_SEMANTIC_PROMPT_BYTES) {
    return null;
  }
  const systemDigest = systemParts.length > 0
    ? createHash("sha256").update(systemParts.join("\n")).digest("hex")
    : "";
  const toolsDigest = body.tools !== undefined
    ? createHash("sha256").update(JSON.stringify(body.tools)).digest("hex")
    : "";
  return { promptText, systemDigest, toolsDigest };
}

function settleInternalEmbeddingLease(
  lease: ApiKeyBudgetLease,
  logCtx: RequestLogContext,
  res: Response | undefined,
): void {
  if (!res?.ok) {
    lease.releaseHoldOnly();
    return;
  }
  if (res.headers.get("x-epx-cache-status") === "HIT") {
    lease.releaseUnused();
    return;
  }
  const inputTokens = logCtx.usage?.inputTokens ?? logCtx.usage?.totalTokens ?? 0;
  const totalTokens = logCtx.usage?.totalTokens ?? inputTokens;
  let costUsd = 0;
  try {
    const price = resolveMatchedPrice(logCtx.provider, logCtx.model);
    if (price && inputTokens > 0) {
      const breakdown = calculateCost(
        { input: inputTokens, output: 0, cacheRead: 0, cacheWrite: 0 },
        price.cost4,
      );
      if (Number.isFinite(breakdown.total) && breakdown.total > 0) {
        costUsd = breakdown.total;
      }
    }
  } catch {
    costUsd = 0;
  }
  const now = Date.now();
  lease.settleTokens(totalTokens, now);
  lease.settleCostUsd(costUsd, now);
}

async function computeSemanticQueryVector(params: {
  embeddingModel: string;
  promptText: string;
  req: Request;
  config: EpxConfig;
  admission: DataPlaneAdmission;
}): Promise<number[] | null> {
  const { embeddingModel, promptText, req, config, admission } = params;
  let embedLease: ApiKeyBudgetLease | undefined;
  let res: Response | undefined;
  let leaseSettled = false;
  if (admission.kind === "configured") {
    const entry = config.apiKeys?.find(k => k.id === admission.keyId);
    if (!entry || isApiKeyExpired(entry)) return null;
    const budgetDecision = acquireApiKeyBudgetLease(entry);
    if (!budgetDecision.allowed) return null;
    embedLease = budgetDecision.lease;
  }
  const silentLogCtx: RequestLogContext = {
    model: embeddingModel,
    provider: "semantic-cache-embed",
    client: "other",
    admissionKind: admission.kind,
    ...(admission.kind === "configured" ? { apiKeyId: admission.keyId } : {}),
    ...(embedLease ? { apiKeyBudgetLease: embedLease } : {}),
  };
  // Intercept final request logging so internal semantic-cache embeddings never pollute usage.jsonl, /api/logs, or plugin hooks.
  interceptFinalRequestLog(silentLogCtx, () => {});
  try {
    const { handleEmbeddings } = await import("../server/embeddings");
    const headers = new Headers({ "content-type": "application/json" });
    for (const name of ["authorization", "x-api-key", "x-easyproxy-api-key"]) {
      const val = req.headers.get(name);
      if (val) headers.set(name, val);
    }
    const embedReq = new Request("http://127.0.0.1/v1/embeddings", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: embeddingModel, input: promptText, encoding_format: "float" }),
      signal: req.signal,
    });
    res = await handleEmbeddings(embedReq, config, silentLogCtx, {
      requestId: `sem-${Date.now()}`,
      start: Date.now(),
      admission,
    });
    if (embedLease) {
      settleInternalEmbeddingLease(embedLease, silentLogCtx, res);
      leaseSettled = true;
    }
    if (!res.ok) return null;
    const read = await readBoundedResponseBytes(res, {
      maxBytes: MAX_SEMANTIC_EMBED_RESPONSE_BYTES,
      signal: req.signal,
    });
    if (read.oversized || read.bytes.byteLength === 0) return null;
    assertJsonNestingDepth(read.bytes);
    const parsed = JSON.parse(new TextDecoder().decode(read.bytes)) as { data?: Array<{ embedding?: unknown }> };
    const vec = parsed?.data?.[0]?.embedding;
    if (!Array.isArray(vec) || vec.length === 0) return null;
    if (!vec.every((v): v is number => typeof v === "number" && Number.isFinite(v))) return null;
    return vec;
  } catch {
    return null;
  } finally {
    if (embedLease && !leaseSettled) {
      embedLease.releaseHoldOnly();
    }
  }
}

export function isCacheableSsePayload(
  bytes: Uint8Array,
  endpoint: "/v1/chat/completions" | "/v1/messages" | "/v1/responses",
): boolean {
  if (bytes.byteLength === 0) return false;
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  const blocks = text.split(/\r?\n\r?\n/);
  let sawTerminal = false;
  for (const block of blocks) {
    if (!block.trim()) continue;
    let eventName = "";
    const dataLines: string[] = [];
    for (const rawLine of block.split(/\r?\n/)) {
      if (rawLine.startsWith(":")) continue;
      if (rawLine.startsWith("event:")) {
        eventName = rawLine.slice("event:".length).trim();
      } else if (rawLine.startsWith("data:")) {
        const payload = rawLine.slice("data:".length);
        dataLines.push(payload.startsWith(" ") ? payload.slice(1) : payload);
      }
    }
    const lowerEvent = eventName.toLowerCase();
    if (lowerEvent === "error" || lowerEvent === "response.failed" || lowerEvent === "response.incomplete") return false;
    const data = dataLines.join("\n").trim();
    if (endpoint === "/v1/chat/completions" && data === "[DONE]") {
      sawTerminal = true;
      continue;
    }
    let parsedType: string | undefined;
    if (data.startsWith("{")) {
      try {
        const parsed = JSON.parse(data) as unknown;
        if (isRec(parsed)) {
          if (parsed.error !== undefined && parsed.error !== null) return false;
          if (typeof parsed.type === "string") {
            parsedType = parsed.type;
            if (parsedType === "error" || parsedType === "response.failed" || parsedType === "response.incomplete") return false;
            if (
              parsedType === "response.completed"
              && isRec(parsed.response)
              && typeof parsed.response.status === "string"
              && parsed.response.status !== "completed"
            ) {
              return false;
            }
          }
        }
      } catch {
        // Non-JSON data frame; rely on explicit event: header if present.
      }
    }
    if (endpoint === "/v1/messages" && (lowerEvent === "message_stop" || parsedType === "message_stop")) {
      sawTerminal = true;
    } else if (endpoint === "/v1/responses" && (lowerEvent === "response.completed" || parsedType === "response.completed")) {
      sawTerminal = true;
    }
  }
  return sawTerminal;
}

function wrapResponseForCacheCapture(
  response: Response,
  endpoint: "/v1/chat/completions" | "/v1/messages" | "/v1/responses",
  maxEntryBytes: number,
  isSse: boolean,
  onCaptured: (bytes: Uint8Array, contentType: string) => void,
): Response {
  const body = response.body;
  if (!body) return response;

  const contentType = response.headers.get("content-type") ?? (isSse ? "text/event-stream" : "application/json");
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let overflowed = false;
  let cancelled = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  const wrappedStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!reader) reader = body.getReader();
      try {
        const { done, value } = await reader.read();
        if (done) {
          if (!overflowed && !cancelled && totalBytes > 0) {
            const combined = new Uint8Array(totalBytes);
            let offset = 0;
            for (const c of chunks) {
              combined.set(c, offset);
              offset += c.byteLength;
            }
            if (!isSse || isCacheableSsePayload(combined, endpoint)) {
              onCaptured(combined, contentType);
            }
          }
          chunks.length = 0;
          controller.close();
          return;
        }
        if (!overflowed) {
          if (totalBytes + value.byteLength <= maxEntryBytes) {
            const copy = new Uint8Array(value.byteLength);
            copy.set(value);
            chunks.push(copy);
            totalBytes += value.byteLength;
          } else {
            overflowed = true;
            chunks.length = 0;
          }
        }
        controller.enqueue(value);
      } catch (err) {
        chunks.length = 0;
        controller.error(err);
      }
    },
    cancel() {
      cancelled = true;
      chunks.length = 0;
      void reader?.cancel().catch(() => {});
    },
  });

  const headers = new Headers(response.headers);
  headers.set("x-epx-cache-status", "MISS");
  return new Response(wrappedStream, { status: response.status, headers });
}

/**
 * Wraps a `/v1/chat/completions`, `/v1/messages`, or `/v1/responses` handler with opt-in
 * exact-match response caching (both non-streaming JSON and SSE stream replay) plus optional
 * 2nd-tier local semantic caching (`config.responseCache.semantic`).
 * Preserves tenant isolation, virtual-key model scope enforcement, `x-epx-cache: bypass|refresh`,
 * `x-epx-cache-status: HIT|MISS|BYPASS`, bounded reads, and `releaseHoldOnly()` accounting on HITs.
 */
export async function withDeterministicGatewayResponseCache(params: {
  endpoint: "/v1/chat/completions" | "/v1/messages" | "/v1/responses";
  req: Request;
  config: EpxConfig;
  admission: DataPlaneAdmission;
  logCtx: RequestLogContext;
  requestId: string;
  start: number;
  dispatch: (effectiveReq: Request) => Promise<Response>;
}): Promise<Response> {
  const { endpoint, req, config, admission, logCtx, requestId, start, dispatch } = params;
  const policy = resolveResponseCachePolicy(config.responseCache);
  if (!policy.enabled) {
    return dispatch(req);
  }

  const directive = parseResponseCacheDirective(req.headers);
  if (directive === "bypass") {
    const res = await dispatch(req);
    const headers = new Headers(res.headers);
    headers.set("x-epx-cache-status", "BYPASS");
    return new Response(res.body, { status: res.status, headers });
  }

  // Skip pre-buffering compressed bodies so downstream decompression + body budget stay authoritative.
  if (req.headers.has("content-encoding")) {
    return dispatch(req);
  }

  const maxInboundBytes = resolveInboundBodyLimitBytes(config.maxInboundBodyBytes);
  const declaredLen = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredLen) && declaredLen > maxInboundBytes) {
    return dispatch(req);
  }

  // Bounded body read honoring configured inbound limit; preserves exact raw bytes for downstream dispatch.
  let rawBytes: Uint8Array<ArrayBuffer>;
  try {
    const read = await readBoundedResponseBytes(req, {
      maxBytes: maxInboundBytes,
      signal: req.signal,
    });
    if (read.oversized) {
      logCtx.apiKeyBudgetLease?.releaseUnused();
      addFinalRequestLog(requestId, start, logCtx, 413, { closeReason: "non_stream" });
      return Response.json(
        { error: { type: "invalid_request_error", code: "payload_too_large", message: "Request body exceeds maximum size limit" } },
        { status: 413 },
      );
    }
    rawBytes = read.bytes;
  } catch {
    return dispatch(req);
  }

  const makeReplayReq = () => {
    const replay = new Request(req.url, {
      method: req.method,
      headers: new Headers(req.headers),
      body: rawBytes.slice(0),
      signal: req.signal,
    });
    linkRequestSessionLane(req, replay);
    return replay;
  };

  let parsedBody: unknown;
  try {
    assertJsonNestingDepth(rawBytes);
    parsedBody = JSON.parse(new TextDecoder().decode(rawBytes));
  } catch {
    return dispatch(makeReplayReq());
  }

  if (!isDeterministicInferenceRequest(parsedBody)) {
    return dispatch(makeReplayReq());
  }

  const modelSelector = String(parsedBody.model).trim();
  const tenantId = admission.kind === "configured" ? admission.keyId : admission.kind;
  const credentialMaterial = credentialMaterialFromRequest(req, config, modelSelector);
  const cacheKey = computeResponseCacheKey({
    endpoint,
    tenantId,
    credentialMaterial,
    providerName: modelSelector.includes("/") ? modelSelector.slice(0, modelSelector.indexOf("/")) : (config.defaultProvider ?? "default"),
    modelId: modelSelector,
    payload: parsedBody,
  });

  if (!cacheKey) {
    return dispatch(makeReplayReq());
  }

  const scopePermitsHit = canServeCachedHitUnderScope(config, admission, modelSelector);

  if (directive === "default" && scopePermitsHit) {
    const hit = getCachedGatewayResponse(cacheKey);
    if (hit) {
      logCtx.requestedModel = modelSelector;
      logCtx.model = modelSelector;
      logCtx.provider = "response-cache";
      logCtx.apiKeyBudgetLease?.releaseHoldOnly();
      addFinalRequestLog(requestId, start, logCtx, hit.status, {
        terminalStatus: "completed",
        closeReason: "non_stream",
      });
      return buildCachedGatewayReplayResponse(hit, "exact");
    }
  }

  // Optional 2nd-tier local semantic cache (Float32 BLOB cosine similarity, 4,096 candidate cap).
  // Fail-Closed when piiMasking is active (raw PII must never leave to an external embeddingModel
  // or cross-hit another turn's restored PII) or when the virtual key lacks scope for embeddingModel.
  // Exact-match caching above remains strictly isolated per (tenantId, credentialMaterial, full payload hash).
  const semanticPolicy = resolveSemanticCachePolicy(config.responseCache?.semantic);
  const piiMaskingActive = config.piiMasking?.enabled === true;
  const semanticPermitted = !piiMaskingActive
    && semanticPolicy.enabled
    && Boolean(semanticPolicy.embeddingModel)
    && scopePermitsHit
    && canServeCachedHitUnderScope(config, admission, semanticPolicy.embeddingModel!);
  let semanticContext: { scopeHash: string; vector: number[] } | null = null;
  if (semanticPermitted) {
    const extracted = extractSemanticPromptParts(parsedBody);
    if (extracted) {
      const { promptText, systemDigest, toolsDigest } = extracted;
      const vector = await computeSemanticQueryVector({
        embeddingModel: semanticPolicy.embeddingModel!,
        promptText,
        req,
        config,
        admission,
      });
      if (vector) {
        const scopeHash = computeSemanticScopeHash({
          endpoint,
          tenantId,
          credentialMaterial,
          modelId: modelSelector,
          stream: parsedBody.stream === true,
          systemDigest,
          toolsDigest,
        });
        semanticContext = { scopeHash, vector };
        if (directive === "default") {
          const semHit = lookupSemanticCache({
            scopeHash,
            queryVector: vector,
            config: config.responseCache?.semantic,
          });
          if (semHit) {
            logCtx.requestedModel = modelSelector;
            logCtx.model = modelSelector;
            logCtx.provider = "semantic-cache";
            logCtx.apiKeyBudgetLease?.releaseHoldOnly();
            addFinalRequestLog(requestId, start, logCtx, semHit.status, {
              terminalStatus: "completed",
              closeReason: "non_stream",
            });
            return buildCachedGatewayReplayResponse(semHit, "semantic");
          }
        }
      }
    }
  }

  const upstreamRes = await dispatch(makeReplayReq());
  if (upstreamRes.status !== 200 || !upstreamRes.body) {
    return upstreamRes;
  }

  const contentType = upstreamRes.headers.get("content-type") ?? "application/json";
  const isSse = contentType.toLowerCase().includes("text/event-stream");
  return wrapResponseForCacheCapture(
    upstreamRes,
    endpoint,
    policy.maxEntryBytes,
    isSse,
    (capturedBytes, capturedContentType) => {
      putCachedGatewayResponse(
        cacheKey,
        { status: 200, contentType: capturedContentType, body: capturedBytes },
        config.responseCache,
      );
      if (semanticContext) {
        putSemanticCacheEntry({
          cacheKey,
          scopeHash: semanticContext.scopeHash,
          vector: semanticContext.vector,
          status: 200,
          contentType: capturedContentType,
          body: capturedBytes,
          ttlMs: policy.ttlMs,
          config: config.responseCache?.semantic,
        });
      }
    },
  );
}

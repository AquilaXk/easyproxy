/**
 * Cohere-compatible `/v1/rerank` data-plane handler enforcing request bounds, SSRF/DNS policy,
 * key scope & spend budget holds, outbound secret hygiene, and combo failover.
 */
import {
  getCombo,
  NoAvailableComboTargetsError,
  noteComboFailure,
  noteComboSuccess,
  pickComboTarget,
  settleComboReprobeSuccess,
  targetKey,
} from "../combos";
import type { NormalizedComboTarget } from "../combos/types";
import { sanitizeUpstreamErrorText } from "../adapters/upstream-http-error";
import { formatErrorResponse } from "../bridge";
import { markProxyError } from "../lib/client-error-body";
import { providerDestinationConfigError, providerDestinationResolvedError } from "../lib/destination-policy";
import { clientFacingModelLabel } from "../lib/error-destination";
import { isTransientUpstreamStatus } from "../lib/upstream-retry";
import type { EpxProviderTransport } from "../providers/xai-transport";
import { NoEligiblePolicyCandidateError, routeConcreteModel, routeModel, type RouteResult } from "../router";
import type { EpxConfig, EpxProviderConfig, EpxUsage } from "../types";
import { AdmissionModelDeniedError, assertRouteAllowedByScope, resolveAdmissionModelScope } from "./admission-model-scope";
import { reservePreDispatchApiKeyHold } from "./api-key-budget-estimate";
import type { DataPlaneAdmission } from "./auth-cors";
import {
  adapterSupportsAuxiliaryEndpoint,
  resolveAuxiliaryUpstreamHeaders,
  sendAuxiliaryUpstreamRequest,
} from "./auxiliary-upstream";
import { applyOutboundPayloadHygiene, OUTBOUND_SECRET_BLOCKED_MESSAGE } from "./outbound-payload-hygiene";
import { readJsonRequestBody, resolveInboundBodyLimitBytes } from "./request-decompress";
import { addFinalRequestLog, markLocalRequestLogRefusal, type RequestLogContext } from "./request-log";

const MAX_RERANK_DOCS = 1_000;
const MAX_QUERY_CHARS = 128_000;
const MAX_TOTAL_PAYLOAD_CHARS = 2_000_000;
const MAX_UPSTREAM_RESPONSE_BYTES = 16 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 120_000;
const MAX_CHUNK_DOCS_CAP = 10_000;
const MAX_RANK_FIELDS = 64;
const MAX_RANK_FIELD_LEN = 128;

const STRIP_PATH_SUFFIXES = ["/embeddings", "/responses", "/chat/completions"] as const;
const API_VERSION_SEGMENT_RE = /\/v\d+(?:alpha|beta)?$/i;
const FAILOVER_HTTP_STATUSES = new Set([401, 402, 403, 408, 429]);

type RerankDocument = string | Record<string, unknown>;

interface ParsedRerankBody {
  model: string;
  query: string;
  documents: RerankDocument[];
  topN?: number;
  returnDocuments?: boolean;
  maxChunksPerDoc?: number;
  rawScores?: boolean;
  rankFields?: string[];
  estimatedTokens: number;
}

interface RerankCandidate {
  providerName: string;
  modelId: string;
  provider: EpxProviderConfig;
  comboTarget?: NormalizedComboTarget;
}

interface RerankHandlerOptions {
  requestId: string;
  start: number;
  admission?: DataPlaneAdmission;
  onRequestBodyRead?: () => void;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseRerankRequest(raw: unknown): { ok: true; value: ParsedRerankBody } | { ok: false; error: string } {
  const obj = asObject(raw);
  if (!obj) return { ok: false, error: "request body must be a JSON object" };

  if (typeof obj.model !== "string" || !obj.model.trim() || obj.model.length > 256) {
    return { ok: false, error: "model must be a non-empty string (<= 256 chars)" };
  }
  const model = obj.model.trim();

  if (typeof obj.query !== "string" || obj.query.trim().length === 0) {
    return { ok: false, error: "query must be a non-empty string" };
  }
  if (obj.query.length > MAX_QUERY_CHARS) {
    return { ok: false, error: `query exceeds ${MAX_QUERY_CHARS} characters` };
  }

  if (!Array.isArray(obj.documents) || obj.documents.length === 0) {
    return { ok: false, error: "documents must be a non-empty array" };
  }
  if (obj.documents.length > MAX_RERANK_DOCS) {
    return { ok: false, error: `documents exceeds ${MAX_RERANK_DOCS} items` };
  }

  let totalChars = obj.query.length;
  for (const item of obj.documents) {
    if (typeof item === "string") {
      totalChars += item.length;
    } else if (asObject(item)) {
      totalChars += JSON.stringify(item).length;
    } else {
      return { ok: false, error: "documents items must be strings or objects" };
    }
    if (totalChars > MAX_TOTAL_PAYLOAD_CHARS) {
      return { ok: false, error: `rerank payload exceeds ${MAX_TOTAL_PAYLOAD_CHARS} total characters` };
    }
  }

  let topN: number | undefined;
  if (obj.top_n !== undefined) {
    if (
      typeof obj.top_n !== "number"
      || !Number.isSafeInteger(obj.top_n)
      || obj.top_n < 1
      || obj.top_n > MAX_RERANK_DOCS
    ) {
      return { ok: false, error: `top_n must be an integer between 1 and ${MAX_RERANK_DOCS}` };
    }
    topN = obj.top_n;
  }

  let returnDocuments: boolean | undefined;
  if (obj.return_documents !== undefined) {
    if (typeof obj.return_documents !== "boolean") {
      return { ok: false, error: "return_documents must be a boolean" };
    }
    returnDocuments = obj.return_documents;
  }

  let maxChunksPerDoc: number | undefined;
  if (obj.max_chunks_per_doc !== undefined) {
    if (
      typeof obj.max_chunks_per_doc !== "number"
      || !Number.isSafeInteger(obj.max_chunks_per_doc)
      || obj.max_chunks_per_doc < 1
      || obj.max_chunks_per_doc > MAX_CHUNK_DOCS_CAP
    ) {
      return { ok: false, error: "max_chunks_per_doc must be a positive integer" };
    }
    maxChunksPerDoc = obj.max_chunks_per_doc;
  }

  let rawScores: boolean | undefined;
  if (obj.raw_scores !== undefined) {
    if (typeof obj.raw_scores !== "boolean") {
      return { ok: false, error: "raw_scores must be a boolean" };
    }
    rawScores = obj.raw_scores;
  }

  let rankFields: string[] | undefined;
  if (obj.rank_fields !== undefined) {
    if (
      !Array.isArray(obj.rank_fields)
      || obj.rank_fields.length > MAX_RANK_FIELDS
      || !obj.rank_fields.every(field => typeof field === "string" && field.length > 0 && field.length <= MAX_RANK_FIELD_LEN)
    ) {
      return { ok: false, error: "rank_fields must be a bounded array of non-empty strings" };
    }
    rankFields = obj.rank_fields;
  }

  return {
    ok: true,
    value: {
      model,
      query: obj.query,
      documents: obj.documents as RerankDocument[],
      ...(topN !== undefined ? { topN } : {}),
      ...(returnDocuments !== undefined ? { returnDocuments } : {}),
      ...(maxChunksPerDoc !== undefined ? { maxChunksPerDoc } : {}),
      ...(rawScores !== undefined ? { rawScores } : {}),
      ...(rankFields !== undefined ? { rankFields } : {}),
      estimatedTokens: Math.max(1, Math.ceil(totalChars / 4)),
    },
  };
}

function normalizeRerankEndpointPath(rawPath: string): string {
  let normalized = rawPath.replace(/\/+$/, "");
  if (normalized.endsWith("/rerank")) return normalized;
  for (const suffix of STRIP_PATH_SUFFIXES) {
    if (normalized.endsWith(suffix)) {
      normalized = normalized.slice(0, -suffix.length);
      break;
    }
  }
  normalized = normalized.replace(/\/+$/, "");
  return API_VERSION_SEGMENT_RE.test(normalized) ? `${normalized}/rerank` : `${normalized}/v1/rerank`;
}

export function resolveRerankUrl(provider: Pick<EpxProviderConfig, "baseUrl">): string {
  const baseUrl = provider.baseUrl.trim();
  try {
    const parsed = new URL(baseUrl);
    parsed.pathname = normalizeRerankEndpointPath(parsed.pathname);
    return parsed.toString();
  } catch {
    return normalizeRerankEndpointPath(baseUrl);
  }
}

function expandRouteCandidates(route: RouteResult, config: EpxConfig): RerankCandidate[] {
  const candidates: RerankCandidate[] = [
    {
      providerName: route.providerName,
      modelId: route.modelId,
      provider: route.provider,
      ...(route.combo ? { comboTarget: route.combo.target } : {}),
    },
  ];
  if (!route.combo) return candidates;

  const combo = getCombo(config, route.combo.comboId);
  if (!combo?.targets?.length) return candidates;

  const seen = new Set<string>([targetKey(route.combo.target)]);
  const reprobeTargets = route.combo.cooldownReprobeTargets
    ? Object.entries(route.combo.cooldownReprobeTargets)
    : undefined;

  for (let idx = 0; idx < combo.targets.length; idx += 1) {
    const picked = pickComboTarget(config, route.combo.comboId, {
      exclude: seen,
      allowCooldownReprobe: false,
      cooldownReprobeTargets: reprobeTargets,
      preview: true,
      eligible: target => {
        try {
          const resolved = routeConcreteModel(config, `${target.provider}/${target.model}`);
          return resolved.provider.disabled !== true && adapterSupportsAuxiliaryEndpoint(resolved.provider);
        } catch {
          return false;
        }
      },
    });
    if (!picked) break;
    const key = targetKey(picked.target);
    if (seen.has(key)) break;
    seen.add(key);

    try {
      const resolved = routeConcreteModel(config, key);
      if (!resolved.provider.disabled) {
        candidates.push({
          providerName: resolved.providerName,
          modelId: resolved.modelId,
          provider: resolved.provider,
          comboTarget: picked.target,
        });
      }
    } catch {
      // Ignore unreachable targets while building failover order.
    }
  }
  return candidates;
}

function releaseBudgetLease(logCtx: RequestLogContext, upstreamAttempted: boolean): void {
  if (upstreamAttempted) logCtx.apiKeyBudgetLease?.releaseHoldOnly();
  else logCtx.apiKeyBudgetLease?.releaseUnused();
}

function emitProxyRefusal(
  logCtx: RequestLogContext,
  opts: RerankHandlerOptions,
  status: number,
  errorType: string,
  code: string,
  message: string,
  upstreamAttempted: boolean,
  wrapProxyError = true,
): Response {
  releaseBudgetLease(logCtx, upstreamAttempted);
  markLocalRequestLogRefusal(logCtx, code);
  logCtx.errorCode = code;
  addFinalRequestLog(opts.requestId, opts.start, logCtx, status, { closeReason: "non_stream" });
  const res = formatErrorResponse(status, errorType, message);
  return wrapProxyError ? markProxyError(res) : res;
}

function extractRerankUsage(payload: unknown, fallbackTokens: number): EpxUsage {
  const root = asObject(payload);
  if (root) {
    const meta = asObject(root.meta);
    const metaTokens = asObject(meta?.tokens);
    const usageObj = asObject(root.usage);

    const rawInput = metaTokens?.input_tokens ?? usageObj?.prompt_tokens ?? usageObj?.total_tokens;
    const rawTotal = usageObj?.total_tokens ?? metaTokens?.input_tokens;

    const input = typeof rawInput === "number" && Number.isFinite(rawInput) && rawInput >= 0
      ? Math.trunc(rawInput)
      : undefined;
    const total = typeof rawTotal === "number" && Number.isFinite(rawTotal) && rawTotal >= 0
      ? Math.trunc(rawTotal)
      : undefined;

    if (input !== undefined || total !== undefined) {
      const resolvedInput = input ?? total ?? fallbackTokens;
      const resolvedTotal = total ?? resolvedInput;
      return {
        inputTokens: resolvedInput,
        outputTokens: 0,
        totalTokens: resolvedTotal,
        upstreamReported: true,
      };
    }
  }
  return {
    inputTokens: fallbackTokens,
    outputTokens: 0,
    totalTokens: fallbackTokens,
    estimated: true,
  };
}

function classifyRouteError(error: unknown, requestedModel: string): {
  status: number;
  errorType: string;
  code: string;
  message: string;
} {
  const message = error instanceof Error ? error.message : `unknown model ${requestedModel}`;
  const isBlockedDestination = message.includes("baseUrl targets a blocked metadata endpoint")
    || message.includes("baseUrl points to a ")
    || message.includes("baseUrl must use https:");
  if (isBlockedDestination) {
    return { status: 400, errorType: "invalid_request_error", code: "destination_rejected", message };
  }
  if (error instanceof NoAvailableComboTargetsError) {
    return { status: 503, errorType: "upstream_error", code: "combo_unavailable", message };
  }
  return { status: 404, errorType: "invalid_request_error", code: "model_not_found", message };
}

function shouldFailoverStatus(status: number): boolean {
  return isTransientUpstreamStatus(status) || status >= 500 || FAILOVER_HTTP_STATUSES.has(status);
}

export async function handleRerank(
  req: Request,
  config: EpxConfig,
  logCtx: RequestLogContext,
  options: RerankHandlerOptions,
): Promise<Response> {
  const maxBodyBytes = resolveInboundBodyLimitBytes(config.maxInboundBodyBytes);
  let rawBody: unknown;
  try {
    rawBody = await readJsonRequestBody(req, undefined, maxBodyBytes);
    options.onRequestBodyRead?.();
  } catch (err) {
    const status = (err as { status?: number })?.status ?? 400;
    const code = (err as { code?: string })?.code ?? "invalid_json";
    return emitProxyRefusal(
      logCtx,
      options,
      status,
      status === 413 ? "request_too_large" : "invalid_request_error",
      code,
      err instanceof Error ? err.message : "invalid request body",
      false,
    );
  }

  const parsedResult = parseRerankRequest(rawBody);
  if (!parsedResult.ok) {
    return emitProxyRefusal(
      logCtx,
      options,
      400,
      "invalid_request_error",
      "invalid_rerank_request",
      parsedResult.error,
      false,
    );
  }

  const parsed = parsedResult.value;
  const hygieneInput = { query: parsed.query, documents: parsed.documents };
  const hygiene = applyOutboundPayloadHygiene(hygieneInput, config, logCtx);
  if (hygiene.blocked) {
    releaseBudgetLease(logCtx, false);
    addFinalRequestLog(options.requestId, options.start, logCtx, 400, { closeReason: "non_stream" });
    return markProxyError(formatErrorResponse(400, "invalid_request_error", OUTBOUND_SECRET_BLOCKED_MESSAGE));
  }
  const cleanPayload = hygiene.body as typeof hygieneInput;
  parsed.query = cleanPayload.query;
  parsed.documents = cleanPayload.documents;
  logCtx.requestedModel = parsed.model;

  let route: RouteResult;
  try {
    route = routeModel(config, parsed.model);
  } catch (err) {
    if (err instanceof NoEligiblePolicyCandidateError) logCtx.routeDecision = err.trace;
    const mapped = classifyRouteError(err, parsed.model);
    return emitProxyRefusal(logCtx, options, mapped.status, mapped.errorType, mapped.code, mapped.message, false);
  }

  const candidates = expandRouteCandidates(route, config);
  const admissionScope = resolveAdmissionModelScope(config, options.admission);
  const comboConfig = route.combo ? getCombo(config, route.combo.comboId) : undefined;
  const isEwma = comboConfig?.strategy === "ewma-latency";

  const failCandidate = (candidate: RerankCandidate): void => {
    if (!route.combo) return;
    noteComboFailure(
      route.combo.comboId,
      candidate.comboTarget ?? { provider: candidate.providerName, model: candidate.modelId },
      route.combo.writerGeneration,
      { recordEwma: isEwma, ewmaLatency: comboConfig?.ewmaLatency },
    );
  };

  let upstreamAttempted = false;
  let lastStatus = 502;
  let lastMessage = "upstream rerank request failed";
  let lastCode = "upstream_error";

  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index]!;
    const hasMore = index < candidates.length - 1;
    logCtx.provider = candidate.providerName;
    logCtx.model = candidate.modelId;

    try {
      assertRouteAllowedByScope(admissionScope, clientFacingModelLabel(parsed.model, "requested"), {
        providerName: candidate.providerName,
        modelId: candidate.modelId,
      });
    } catch (err) {
      if (err instanceof AdmissionModelDeniedError) {
        return emitProxyRefusal(logCtx, options, 403, "permission_error", "api_key_scope_denied", err.message, upstreamAttempted);
      }
      throw err;
    }

    if (!adapterSupportsAuxiliaryEndpoint(candidate.provider)) {
      if (hasMore) continue;
      return emitProxyRefusal(
        logCtx,
        options,
        400,
        "invalid_request_error",
        "rerank_unsupported_provider",
        `provider ${candidate.providerName} (${candidate.provider.adapter}) does not support /v1/rerank`,
        upstreamAttempted,
      );
    }

    const holdRefusal = await reservePreDispatchApiKeyHold({
      req,
      config,
      logCtx,
      providerName: candidate.providerName,
      modelId: candidate.modelId,
      estimatedInputTokens: parsed.estimatedTokens,
      maxOutputTokens: 0,
      upstreamAttempted,
    });
    if (holdRefusal) {
      addFinalRequestLog(options.requestId, options.start, logCtx, holdRefusal.status, { closeReason: "non_stream" });
      return holdRefusal;
    }

    const syncDestErr = providerDestinationConfigError(candidate.providerName, candidate.provider);
    if (syncDestErr) {
      if (hasMore) {
        failCandidate(candidate);
        lastStatus = 400;
        lastMessage = syncDestErr;
        lastCode = "destination_rejected";
        continue;
      }
      return emitProxyRefusal(logCtx, options, 400, "invalid_request_error", "destination_rejected", syncDestErr, upstreamAttempted);
    }

    const transport = candidate.provider as EpxProviderTransport;
    if (typeof transport.fetch !== "function") {
      const dnsErr = await providerDestinationResolvedError(candidate.providerName, candidate.provider);
      if (dnsErr) {
        if (hasMore) {
          failCandidate(candidate);
          lastStatus = 400;
          lastMessage = dnsErr;
          lastCode = "destination_rejected";
          continue;
        }
        return emitProxyRefusal(logCtx, options, 400, "invalid_request_error", "destination_rejected", dnsErr, upstreamAttempted);
      }
    }

    const headerRes = await resolveAuxiliaryUpstreamHeaders(req, config, candidate, logCtx);
    if ("error" in headerRes) {
      const authErr = headerRes.error;
      if (authErr.shouldFailover) failCandidate(candidate);
      lastStatus = authErr.status;
      lastMessage = authErr.message;
      lastCode = authErr.code;
      if (authErr.shouldFailover && hasMore) continue;
      return emitProxyRefusal(logCtx, options, authErr.status, authErr.errorType, lastCode, lastMessage, upstreamAttempted);
    }

    const upstreamBody: Record<string, unknown> = {
      model: candidate.modelId,
      query: parsed.query,
      documents: parsed.documents,
      ...(parsed.topN !== undefined ? { top_n: parsed.topN } : {}),
      ...(parsed.returnDocuments !== undefined ? { return_documents: parsed.returnDocuments } : {}),
      ...(parsed.maxChunksPerDoc !== undefined ? { max_chunks_per_doc: parsed.maxChunksPerDoc } : {}),
      ...(parsed.rawScores !== undefined ? { raw_scores: parsed.rawScores } : {}),
      ...(parsed.rankFields !== undefined ? { rank_fields: parsed.rankFields } : {}),
    };

    const startedMs = Date.now();
    const outcome = await sendAuxiliaryUpstreamRequest({
      url: resolveRerankUrl(candidate.provider),
      headers: headerRes.headers,
      payload: upstreamBody,
      reqSignal: req.signal,
      fetchImpl: transport.fetch ?? globalThis.fetch,
      config,
      provider: candidate.provider,
      maxResponseBytes: MAX_UPSTREAM_RESPONSE_BYTES,
      defaultBodyTimeoutMs: UPSTREAM_TIMEOUT_MS,
      onAttemptStart: () => {
        upstreamAttempted = true;
      },
    });

    if (outcome.kind === "client_cancel") {
      logCtx.errorCode = "client_cancel";
      addFinalRequestLog(options.requestId, options.start, logCtx, 499, { closeReason: "client_cancel" });
      return formatErrorResponse(499, "client_closed_request", "request cancelled by client");
    }

    if (outcome.kind === "fetch_error") {
      failCandidate(candidate);
      lastStatus = 502;
      lastMessage = outcome.message;
      lastCode = "upstream_fetch_failed";
      if (hasMore) continue;
      logCtx.errorCode = lastCode;
      addFinalRequestLog(options.requestId, options.start, logCtx, 502, { closeReason: "non_stream" });
      return formatErrorResponse(502, "upstream_error", lastMessage);
    }

    if (outcome.kind === "redirect") {
      failCandidate(candidate);
      lastStatus = 502;
      lastMessage = `upstream redirected with HTTP ${outcome.status}`;
      lastCode = "upstream_redirect_rejected";
      if (hasMore) continue;
      logCtx.errorCode = lastCode;
      addFinalRequestLog(options.requestId, options.start, logCtx, 502, { closeReason: "non_stream" });
      return markProxyError(formatErrorResponse(502, "upstream_error", lastMessage));
    }

    if (outcome.kind === "oversized") {
      failCandidate(candidate);
      lastStatus = 502;
      lastMessage = `upstream rerank response exceeded ${MAX_UPSTREAM_RESPONSE_BYTES} bytes`;
      lastCode = "upstream_response_too_large";
      if (hasMore) continue;
      logCtx.errorCode = lastCode;
      addFinalRequestLog(options.requestId, options.start, logCtx, 502, { closeReason: "non_stream" });
      return markProxyError(formatErrorResponse(502, "upstream_error", lastMessage));
    }

    const text = new TextDecoder().decode(outcome.bytes);
    if (!outcome.upstreamRes.ok) {
      const upstreamStatus = outcome.upstreamRes.status;
      lastStatus = upstreamStatus;
      lastMessage = sanitizeUpstreamErrorText(text) || `upstream returned HTTP ${upstreamStatus}`;
      lastCode = `upstream_${upstreamStatus}`;
      if (shouldFailoverStatus(upstreamStatus)) {
        failCandidate(candidate);
        if (hasMore) continue;
      }
      logCtx.errorCode = lastCode;
      addFinalRequestLog(options.requestId, options.start, logCtx, upstreamStatus, { closeReason: "non_stream" });
      return formatErrorResponse(
        upstreamStatus,
        upstreamStatus === 429 ? "rate_limit_error" : "upstream_error",
        lastMessage,
      );
    }

    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      failCandidate(candidate);
      lastStatus = 502;
      lastMessage = "upstream returned invalid JSON for rerank";
      lastCode = "invalid_upstream_json";
      if (hasMore) continue;
      logCtx.errorCode = lastCode;
      addFinalRequestLog(options.requestId, options.start, logCtx, 502, { closeReason: "non_stream" });
      return formatErrorResponse(502, "upstream_error", lastMessage);
    }

    const payloadObj = asObject(payload);
    if (!payloadObj || !Array.isArray(payloadObj.results)) {
      failCandidate(candidate);
      lastStatus = 502;
      lastMessage = "upstream returned a malformed rerank payload";
      lastCode = "invalid_upstream_payload";
      if (hasMore) continue;
      logCtx.errorCode = lastCode;
      addFinalRequestLog(options.requestId, options.start, logCtx, 502, { closeReason: "non_stream" });
      return formatErrorResponse(502, "upstream_error", lastMessage);
    }

    if (route.combo && comboConfig && candidate.comboTarget) {
      noteComboSuccess(
        route.combo.comboId,
        comboConfig,
        candidate.comboTarget,
        route.combo.writerGeneration,
        { latencyMs: Math.max(1, Date.now() - startedMs) },
      );
      if (targetKey(candidate.comboTarget) === targetKey(route.combo.target)) {
        settleComboReprobeSuccess(route.combo);
      }
    }

    const usage = extractRerankUsage(payloadObj, parsed.estimatedTokens);
    logCtx.usage = usage;
    logCtx.usageWireParsed = !usage.estimated;
    addFinalRequestLog(options.requestId, options.start, logCtx, 200, { closeReason: "non_stream" });
    return new Response(JSON.stringify(payloadObj), {
      status: 200,
      headers: { "Content-Type": "application/json", "cache-control": "no-store" },
    });
  }

  logCtx.errorCode = lastCode;
  addFinalRequestLog(options.requestId, options.start, logCtx, lastStatus, { closeReason: "non_stream" });
  return formatErrorResponse(lastStatus, "upstream_error", lastMessage);
}

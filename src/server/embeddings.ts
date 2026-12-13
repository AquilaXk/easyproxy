import {
  getCombo,
  NoAvailableComboTargetsError,
  noteComboFailure,
  noteComboSuccess,
  pickComboTarget,
  settleComboReprobeSuccess,
  targetKey,
} from "../combos";
import { releaseCircuitProbeLease } from "../routing/circuit-breaker";
import type { NormalizedComboTarget } from "../combos/types";
import { sanitizeUpstreamErrorText } from "../adapters/upstream-http-error";
import { formatErrorResponse } from "../bridge";
import { markProxyError } from "../lib/client-error-body";
import { providerDestinationConfigError, providerDestinationResolvedError } from "../lib/destination-policy";
import { isTransientUpstreamStatus } from "../lib/upstream-retry";
import type { EpxProviderTransport } from "../providers/xai-transport";
import { NoEligiblePolicyCandidateError, routeConcreteModel, routeModel, type RouteResult } from "../router";
import type { EpxConfig, EpxProviderConfig, EpxUsage } from "../types";
import { clientFacingModelLabel } from "../lib/error-destination";
import { AdmissionModelDeniedError, assertRouteAllowedByScope, resolveAdmissionModelScope } from "./admission-model-scope";
import { reservePreDispatchApiKeyHold } from "./api-key-budget-estimate";
import type { DataPlaneAdmission } from "./auth-cors";
import {
  adapterSupportsAuxiliaryEndpoint,
  resolveAuxiliaryUpstreamHeaders,
  sendAuxiliaryUpstreamRequest,
} from "./auxiliary-upstream";
import { readJsonRequestBody, resolveInboundBodyLimitBytes } from "./request-decompress";
import { addFinalRequestLog, markLocalRequestLogRefusal, type RequestLogContext } from "./request-log";
import { applyOutboundPayloadHygiene, OUTBOUND_SECRET_BLOCKED_MESSAGE } from "./outbound-payload-hygiene";
import {
  computeResponseCacheKey,
  getCachedGatewayResponse,
  parseResponseCacheDirective,
  putCachedGatewayResponse,
} from "../cache/response-cache";

const MAX_EMBEDDING_INPUT_ITEMS = 2_048;
const MAX_EMBEDDING_TOTAL_CHARS = 2_000_000;
const MAX_EMBEDDING_TOKEN_IDS_PER_ITEM = 32_768;
const MAX_EMBEDDINGS_RESPONSE_BYTES = 32 * 1024 * 1024;
const EMBEDDINGS_TIMEOUT_MS = 120_000;
const MAX_DIMENSIONS = 65_536;

type ValidatedEmbeddingsRequest = {
  model: string;
  input: string | string[] | number[] | number[][];
  encodingFormat?: "float" | "base64";
  dimensions?: number;
  user?: string;
  estimatedTokens: number;
};

type Rec = Record<string, unknown>;
const isRec = (value: unknown): value is Rec =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function validateEmbeddingsBody(raw: unknown): { ok: true; body: ValidatedEmbeddingsRequest } | { ok: false; message: string } {
  if (!isRec(raw)) return { ok: false, message: "request body must be a JSON object" };
  if (typeof raw.model !== "string" || !raw.model.trim() || raw.model.length > 256) {
    return { ok: false, message: "model must be a non-empty string (<= 256 chars)" };
  }
  const model = raw.model.trim();
  const input = raw.input;
  let totalChars = 0;
  let estimatedTokens = 0;

  if (typeof input === "string") {
    if (input.length === 0) return { ok: false, message: "input string must not be empty" };
    if (input.length > MAX_EMBEDDING_TOTAL_CHARS) {
      return { ok: false, message: `input exceeds ${MAX_EMBEDDING_TOTAL_CHARS} characters` };
    }
    totalChars = input.length;
    estimatedTokens = Math.max(1, Math.ceil(totalChars / 4));
  } else if (Array.isArray(input)) {
    if (input.length === 0) return { ok: false, message: "input array must not be empty" };
    if (input.length > MAX_EMBEDDING_INPUT_ITEMS) {
      return { ok: false, message: `input array exceeds ${MAX_EMBEDDING_INPUT_ITEMS} items` };
    }
    const allStrings = input.every((item) => typeof item === "string");
    if (allStrings) {
      for (const item of input as string[]) {
        totalChars += item.length;
        if (totalChars > MAX_EMBEDDING_TOTAL_CHARS) {
          return { ok: false, message: `input exceeds ${MAX_EMBEDDING_TOTAL_CHARS} total characters` };
        }
      }
      estimatedTokens = Math.max(input.length, Math.ceil(totalChars / 4));
    } else if (input.every((item) => typeof item === "number")) {
      if (input.length > MAX_EMBEDDING_TOKEN_IDS_PER_ITEM) {
        return { ok: false, message: `token array items must have 1..${MAX_EMBEDDING_TOKEN_IDS_PER_ITEM} tokens` };
      }
      for (const tok of input as unknown[]) {
        if (typeof tok !== "number" || !Number.isSafeInteger(tok) || tok < 0) {
          return { ok: false, message: "token array items must contain non-negative integers" };
        }
      }
      estimatedTokens = input.length;
    } else if (input.every((item) => Array.isArray(item))) {
      for (const seq of input as unknown[][]) {
        if (seq.length === 0 || seq.length > MAX_EMBEDDING_TOKEN_IDS_PER_ITEM) {
          return { ok: false, message: `token array items must have 1..${MAX_EMBEDDING_TOKEN_IDS_PER_ITEM} tokens` };
        }
        for (const tok of seq) {
          if (typeof tok !== "number" || !Number.isSafeInteger(tok) || tok < 0) {
            return { ok: false, message: "token array items must contain non-negative integers" };
          }
        }
        estimatedTokens += seq.length;
      }
    } else {
      return { ok: false, message: "input array must contain either strings or non-empty integer token arrays" };
    }
  } else {
    return { ok: false, message: "input must be a non-empty string or array of strings/token arrays" };
  }

  let encodingFormat: "float" | "base64" | undefined;
  if (raw.encoding_format !== undefined) {
    if (raw.encoding_format !== "float" && raw.encoding_format !== "base64") {
      return { ok: false, message: "encoding_format must be \"float\" or \"base64\"" };
    }
    encodingFormat = raw.encoding_format;
  }

  let dimensions: number | undefined;
  if (raw.dimensions !== undefined) {
    if (typeof raw.dimensions !== "number" || !Number.isSafeInteger(raw.dimensions) || raw.dimensions < 1 || raw.dimensions > MAX_DIMENSIONS) {
      return { ok: false, message: `dimensions must be an integer between 1 and ${MAX_DIMENSIONS}` };
    }
    dimensions = raw.dimensions;
  }

  let user: string | undefined;
  if (raw.user !== undefined) {
    if (typeof raw.user !== "string" || raw.user.length > 256) {
      return { ok: false, message: "user must be a string <= 256 chars" };
    }
    user = raw.user;
  }

  return {
    ok: true,
    body: {
      model,
      input: input as ValidatedEmbeddingsRequest["input"],
      ...(encodingFormat ? { encodingFormat } : {}),
      ...(dimensions !== undefined ? { dimensions } : {}),
      ...(user !== undefined ? { user } : {}),
      estimatedTokens: Math.max(1, estimatedTokens),
    },
  };
}

export function resolveEmbeddingsUrl(provider: Pick<EpxProviderConfig, "baseUrl">): string {
  const trimmed = provider.baseUrl.trim();
  try {
    const parsed = new URL(trimmed);
    let path = parsed.pathname;
    while (path.endsWith("/")) path = path.slice(0, -1);
    if (!path.endsWith("/embeddings")) {
      if (path.endsWith("/responses")) path = path.slice(0, -"/responses".length);
      else if (path.endsWith("/chat/completions")) path = path.slice(0, -"/chat/completions".length);
      while (path.endsWith("/")) path = path.slice(0, -1);
      path = /\/v\d+(?:alpha|beta)?$/i.test(path) ? `${path}/embeddings` : `${path}/v1/embeddings`;
    }
    parsed.pathname = path;
    return parsed.toString();
  } catch {
    let base = trimmed;
    while (base.endsWith("/")) base = base.slice(0, -1);
    if (base.endsWith("/embeddings")) return base;
    if (base.endsWith("/responses")) base = base.slice(0, -"/responses".length);
    else if (base.endsWith("/chat/completions")) base = base.slice(0, -"/chat/completions".length);
    while (base.endsWith("/")) base = base.slice(0, -1);
    if (/\/v\d+(?:alpha|beta)?$/i.test(base)) {
      return `${base}/embeddings`;
    }
    return `${base}/v1/embeddings`;
  }
}

function adapterSupportsEmbeddings(provider: Pick<EpxProviderConfig, "adapter" | "authMode" | "baseUrl">): boolean {
  return adapterSupportsAuxiliaryEndpoint(provider);
}

interface ResolvedEmbeddingCandidate {
  providerName: string;
  modelId: string;
  provider: EpxProviderConfig;
  comboTarget?: NormalizedComboTarget;
}

function resolveEmbeddingCandidates(route: RouteResult, config: EpxConfig): ResolvedEmbeddingCandidate[] {
  const candidates: ResolvedEmbeddingCandidate[] = [
    {
      providerName: route.providerName,
      modelId: route.modelId,
      provider: route.provider,
      ...(route.combo ? { comboTarget: route.combo.target } : {}),
    },
  ];
  if (route.combo) {
    const combo = getCombo(config, route.combo.comboId);
    if (combo?.targets?.length) {
      const excluded = new Set<string>([targetKey(route.combo.target)]);
      const reprobeEntries = route.combo.cooldownReprobeTargets
        ? Object.entries(route.combo.cooldownReprobeTargets)
        : undefined;
      for (let step = 0; step < combo.targets.length; step += 1) {
        const nextPick = pickComboTarget(config, route.combo.comboId, {
          exclude: excluded,
          allowCooldownReprobe: false,
          cooldownReprobeTargets: reprobeEntries,
          preview: true,
          eligible: (target) => {
            try {
              const resolved = routeConcreteModel(config, `${target.provider}/${target.model}`);
              return resolved.provider.disabled !== true && adapterSupportsEmbeddings(resolved.provider);
            } catch {
              return false;
            }
          },
        });
        if (!nextPick) break;
        const key = targetKey(nextPick.target);
        if (excluded.has(key)) break;
        excluded.add(key);
        try {
          const resolved = routeConcreteModel(config, key);
          if (!resolved.provider.disabled) {
            candidates.push({
              providerName: resolved.providerName,
              modelId: resolved.modelId,
              provider: resolved.provider,
              comboTarget: nextPick.target,
            });
          }
        } catch {
          // Skip targets whose resolved route fails during candidate expansion.
        }
      }
    }
  }
  return candidates;
}

function releaseEmbeddingLeaseOnRefusal(logCtx: RequestLogContext, upstreamAttempted: boolean): void {
  if (upstreamAttempted) logCtx.apiKeyBudgetLease?.releaseHoldOnly();
  else logCtx.apiKeyBudgetLease?.releaseUnused();
}

function parseEmbeddingsUsage(payload: unknown, fallbackTokens: number): { usage: EpxUsage; totalTokens: number } {
  const rawUsage = isRec(payload) && isRec(payload.usage) ? payload.usage : undefined;
  const prompt = typeof rawUsage?.prompt_tokens === "number" && Number.isFinite(rawUsage.prompt_tokens) && rawUsage.prompt_tokens >= 0
    ? Math.trunc(rawUsage.prompt_tokens)
    : undefined;
  const total = typeof rawUsage?.total_tokens === "number" && Number.isFinite(rawUsage.total_tokens) && rawUsage.total_tokens >= 0
    ? Math.trunc(rawUsage.total_tokens)
    : undefined;
  const inputTokens = prompt ?? total ?? fallbackTokens;
  const totalTokens = total ?? inputTokens;
  return {
    usage: {
      inputTokens,
      outputTokens: 0,
      totalTokens,
      ...(prompt !== undefined || total !== undefined ? { upstreamReported: true as const } : { estimated: true }),
    },
    totalTokens,
  };
}

export async function handleEmbeddings(
  req: Request,
  config: EpxConfig,
  logCtx: RequestLogContext,
  options: {
    requestId: string;
    start: number;
    admission?: DataPlaneAdmission;
    onRequestBodyRead?: () => void;
  },
): Promise<Response> {
  const maxBodyBytes = resolveInboundBodyLimitBytes(config.maxInboundBodyBytes);
  let rawBody: unknown;
  try {
    rawBody = await readJsonRequestBody(req, undefined, maxBodyBytes);
    options.onRequestBodyRead?.();
  } catch (error) {
    const status = (error as { status?: number })?.status ?? 400;
    const code = (error as { code?: string })?.code ?? "invalid_json";
    releaseEmbeddingLeaseOnRefusal(logCtx, false);
    markLocalRequestLogRefusal(logCtx, code);
    logCtx.errorCode = code;
    addFinalRequestLog(options.requestId, options.start, logCtx, status, { closeReason: "non_stream" });
    return markProxyError(formatErrorResponse(status, status === 413 ? "request_too_large" : "invalid_request_error", error instanceof Error ? error.message : "invalid request body"));
  }

  const validated = validateEmbeddingsBody(rawBody);
  if (!validated.ok) {
    releaseEmbeddingLeaseOnRefusal(logCtx, false);
    markLocalRequestLogRefusal(logCtx, "invalid_embeddings_request");
    logCtx.errorCode = "invalid_embeddings_request";
    addFinalRequestLog(options.requestId, options.start, logCtx, 400, { closeReason: "non_stream" });
    return markProxyError(formatErrorResponse(400, "invalid_request_error", validated.message));
  }

  const parsed = validated.body;
  const hygienePayload: { input: ValidatedEmbeddingsRequest["input"]; user?: string } = {
    input: parsed.input,
    ...(parsed.user !== undefined ? { user: parsed.user } : {}),
  };
  const hygiene = applyOutboundPayloadHygiene(hygienePayload, config, logCtx);
  if (hygiene.blocked) {
    releaseEmbeddingLeaseOnRefusal(logCtx, false);
    addFinalRequestLog(options.requestId, options.start, logCtx, 400, { closeReason: "non_stream" });
    return markProxyError(formatErrorResponse(400, "invalid_request_error", OUTBOUND_SECRET_BLOCKED_MESSAGE));
  }
  const sanitized = hygiene.body as typeof hygienePayload;
  parsed.input = sanitized.input;
  if (sanitized.user !== undefined) parsed.user = sanitized.user;
  logCtx.requestedModel = parsed.model;
  let route: RouteResult;
  try {
    route = routeModel(config, parsed.model);
  } catch (error) {
    releaseEmbeddingLeaseOnRefusal(logCtx, false);
    if (error instanceof NoEligiblePolicyCandidateError) {
      logCtx.routeDecision = error.trace;
    }
    const msg = error instanceof Error ? error.message : `unknown model ${parsed.model}`;
    const isDestinationBlocked = msg.includes("baseUrl targets a blocked metadata endpoint")
      || msg.includes("baseUrl points to a ")
      || msg.includes("baseUrl must use https:");
    const isUnavailableCombo = error instanceof NoAvailableComboTargetsError;
    const status = isDestinationBlocked ? 400 : isUnavailableCombo ? 503 : 404;
    const code = isDestinationBlocked ? "destination_rejected" : isUnavailableCombo ? "combo_unavailable" : "model_not_found";
    markLocalRequestLogRefusal(logCtx, code);
    logCtx.errorCode = code;
    addFinalRequestLog(options.requestId, options.start, logCtx, status, { closeReason: "non_stream" });
    return markProxyError(formatErrorResponse(status, isUnavailableCombo ? "upstream_error" : "invalid_request_error", msg));
  }

  const candidates = resolveEmbeddingCandidates(route, config);
  const admissionScope = resolveAdmissionModelScope(config, options.admission);
  const comboConfig = route.combo ? getCombo(config, route.combo.comboId) : undefined;
  const isEwmaCombo = comboConfig?.strategy === "ewma-latency";
  let pendingCircuitProbeLease = route.combo?.circuitProbeLease;
  const takeProbeLeaseFor = (candidate: ResolvedEmbeddingCandidate) => {
    if (!pendingCircuitProbeLease || !route.combo) return undefined;
    if (candidate.comboTarget && targetKey(candidate.comboTarget) === targetKey(route.combo.target)) {
      const lease = pendingCircuitProbeLease;
      pendingCircuitProbeLease = undefined;
      return lease;
    }
    return undefined;
  };
  const recordComboFailure = (candidate: ResolvedEmbeddingCandidate, status?: number): void => {
    if (!route.combo) return;
    noteComboFailure(
      route.combo.comboId,
      candidate.comboTarget ?? { provider: candidate.providerName, model: candidate.modelId },
      route.combo.writerGeneration,
      {
        recordEwma: isEwmaCombo,
        ewmaLatency: comboConfig?.ewmaLatency,
        status,
        circuitBreaker: comboConfig?.circuitBreaker,
        circuitProbeLease: takeProbeLeaseFor(candidate),
      },
    );
  };

  let upstreamAttempted = false;
  let lastErrorStatus = 502;
  let lastErrorMessage = "upstream embeddings request failed";
  let lastErrorCode = "upstream_error";

  try {
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]!;
    const hasMore = i < candidates.length - 1;
    logCtx.provider = candidate.providerName;
    logCtx.model = candidate.modelId;

    try {
      assertRouteAllowedByScope(admissionScope, clientFacingModelLabel(parsed.model, "requested"), {
        providerName: candidate.providerName,
        modelId: candidate.modelId,
      });
    } catch (error) {
      if (error instanceof AdmissionModelDeniedError) {
        releaseEmbeddingLeaseOnRefusal(logCtx, upstreamAttempted);
        markLocalRequestLogRefusal(logCtx, "api_key_scope_denied");
        logCtx.errorCode = "api_key_scope_denied";
        addFinalRequestLog(options.requestId, options.start, logCtx, 403, { closeReason: "non_stream" });
        return markProxyError(formatErrorResponse(403, "permission_error", error.message));
      }
      throw error;
    }

    if (!adapterSupportsEmbeddings(candidate.provider)) {
      if (hasMore) continue;
      releaseEmbeddingLeaseOnRefusal(logCtx, upstreamAttempted);
      logCtx.errorCode = "embeddings_unsupported_provider";
      markLocalRequestLogRefusal(logCtx, "embeddings_unsupported_provider");
      addFinalRequestLog(options.requestId, options.start, logCtx, 400, { closeReason: "non_stream" });
      return markProxyError(formatErrorResponse(
        400,
        "invalid_request_error",
        `provider ${candidate.providerName} (${candidate.provider.adapter}) does not support /v1/embeddings`,
      ));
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
        recordComboFailure(candidate);
        lastErrorStatus = 400;
        lastErrorMessage = syncDestErr;
        lastErrorCode = "destination_rejected";
        continue;
      }
      releaseEmbeddingLeaseOnRefusal(logCtx, upstreamAttempted);
      markLocalRequestLogRefusal(logCtx, "destination_rejected");
      logCtx.errorCode = "destination_rejected";
      addFinalRequestLog(options.requestId, options.start, logCtx, 400, { closeReason: "non_stream" });
      return markProxyError(formatErrorResponse(400, "invalid_request_error", syncDestErr));
    }
    const candidateTransport = candidate.provider as EpxProviderTransport;
    if (typeof candidateTransport.fetch !== "function") {
      const dnsErr = await providerDestinationResolvedError(candidate.providerName, candidate.provider);
      if (dnsErr) {
        if (hasMore) {
          recordComboFailure(candidate);
          lastErrorStatus = 400;
          lastErrorMessage = dnsErr;
          lastErrorCode = "destination_rejected";
          continue;
        }
        releaseEmbeddingLeaseOnRefusal(logCtx, upstreamAttempted);
        markLocalRequestLogRefusal(logCtx, "destination_rejected");
        logCtx.errorCode = "destination_rejected";
        addFinalRequestLog(options.requestId, options.start, logCtx, 400, { closeReason: "non_stream" });
        return markProxyError(formatErrorResponse(400, "invalid_request_error", dnsErr));
      }
    }

    const url = resolveEmbeddingsUrl(candidate.provider);
    const headerResolution = await resolveAuxiliaryUpstreamHeaders(req, config, candidate, logCtx);
    if ("error" in headerResolution) {
      const authErr = headerResolution.error;
      if (authErr.shouldFailover) recordComboFailure(candidate);
      lastErrorStatus = authErr.status;
      lastErrorMessage = authErr.message;
      lastErrorCode = authErr.code;
      if (authErr.shouldFailover && hasMore) continue;
      releaseEmbeddingLeaseOnRefusal(logCtx, upstreamAttempted);
      markLocalRequestLogRefusal(logCtx, lastErrorCode);
      logCtx.errorCode = lastErrorCode;
      addFinalRequestLog(options.requestId, options.start, logCtx, authErr.status, { closeReason: "non_stream" });
      return markProxyError(formatErrorResponse(authErr.status, authErr.errorType, lastErrorMessage));
    }
    const { headers } = headerResolution;

    const upstreamPayload: Record<string, unknown> = {
      model: candidate.modelId,
      input: parsed.input,
      ...(parsed.encodingFormat ? { encoding_format: parsed.encodingFormat } : {}),
      ...(parsed.dimensions !== undefined ? { dimensions: parsed.dimensions } : {}),
      ...(parsed.user !== undefined ? { user: parsed.user } : {}),
    };

    const cacheEnabled = config.responseCache?.enabled === true;
    const cacheDirective = cacheEnabled ? parseResponseCacheDirective(req.headers) : "bypass";
    const credentialMaterial = [
      headers.get("authorization") ?? "",
      headers.get("x-api-key") ?? "",
      headers.get("api-key") ?? "",
      headers.get("x-goog-api-key") ?? "",
    ].join("\0");
    const cacheKey = cacheEnabled && cacheDirective !== "bypass"
      ? computeResponseCacheKey({
        endpoint: "/v1/embeddings",
        endpointUrl: url,
        tenantId: `${logCtx.admissionKind ?? "loopback"}:${logCtx.apiKeyId ?? ""}`,
        credentialMaterial,
        providerName: candidate.providerName,
        modelId: candidate.modelId,
        payload: upstreamPayload,
      })
      : null;
    const allowCacheRead = cacheKey !== null
      && cacheDirective === "default"
      && route.combo?.cooldownReprobeTargets === undefined;
    if (allowCacheRead) {
      const hit = getCachedGatewayResponse(cacheKey);
      if (hit) {
        // Release token/cost/concurrency holds without refunding RPM or daily request quotas.
        logCtx.apiKeyBudgetLease?.releaseHoldOnly();
        addFinalRequestLog(options.requestId, options.start, logCtx, hit.status, {
          closeReason: "non_stream",
        });
        return new Response(hit.body, {
          status: hit.status,
          headers: {
            "Content-Type": hit.contentType,
            "x-epx-cache-status": "HIT",
          },
        });
      }
    }

    const fetchImpl = candidateTransport.fetch ?? globalThis.fetch;
    const attemptStartMs = Date.now();
    const outcome = await sendAuxiliaryUpstreamRequest({
      url,
      headers,
      payload: upstreamPayload,
      reqSignal: req.signal,
      fetchImpl,
      config,
      provider: candidate.provider,
      maxResponseBytes: MAX_EMBEDDINGS_RESPONSE_BYTES,
      defaultBodyTimeoutMs: EMBEDDINGS_TIMEOUT_MS,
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
      lastErrorStatus = 502;
      lastErrorMessage = outcome.message;
      lastErrorCode = "upstream_fetch_failed";
      recordComboFailure(candidate, 502);
      if (hasMore) continue;
      logCtx.errorCode = lastErrorCode;
      addFinalRequestLog(options.requestId, options.start, logCtx, 502, { closeReason: "non_stream" });
      return formatErrorResponse(502, "upstream_error", lastErrorMessage);
    }
    if (outcome.kind === "redirect") {
      recordComboFailure(candidate, 502);
      lastErrorStatus = 502;
      lastErrorMessage = `upstream redirected with HTTP ${outcome.status}`;
      lastErrorCode = "upstream_redirect_rejected";
      if (hasMore) continue;
      logCtx.errorCode = lastErrorCode;
      addFinalRequestLog(options.requestId, options.start, logCtx, 502, { closeReason: "non_stream" });
      return markProxyError(formatErrorResponse(502, "upstream_error", lastErrorMessage));
    }
    if (outcome.kind === "oversized") {
      recordComboFailure(candidate, 502);
      lastErrorStatus = 502;
      lastErrorMessage = `upstream embeddings response exceeded ${MAX_EMBEDDINGS_RESPONSE_BYTES} bytes`;
      lastErrorCode = "upstream_response_too_large";
      if (hasMore) continue;
      logCtx.errorCode = lastErrorCode;
      addFinalRequestLog(options.requestId, options.start, logCtx, 502, { closeReason: "non_stream" });
      return markProxyError(formatErrorResponse(502, "upstream_error", lastErrorMessage));
    }
    const { upstreamRes, bytes } = outcome;
    const text = new TextDecoder().decode(bytes);
    if (!upstreamRes.ok) {
      lastErrorStatus = upstreamRes.status;
      lastErrorMessage = sanitizeUpstreamErrorText(text) || `upstream returned HTTP ${upstreamRes.status}`;
      lastErrorCode = `upstream_${upstreamRes.status}`;
      const shouldFailoverOrPenalize =
        isTransientUpstreamStatus(upstreamRes.status)
        || upstreamRes.status >= 500
        || upstreamRes.status === 429
        || upstreamRes.status === 401
        || upstreamRes.status === 403
        || upstreamRes.status === 408
        || upstreamRes.status === 402;
      if (shouldFailoverOrPenalize) {
        recordComboFailure(candidate, upstreamRes.status);
        if (hasMore) continue;
      }
      logCtx.errorCode = lastErrorCode;
      addFinalRequestLog(options.requestId, options.start, logCtx, upstreamRes.status, { closeReason: "non_stream" });
      return formatErrorResponse(upstreamRes.status, upstreamRes.status === 429 ? "rate_limit_error" : "upstream_error", lastErrorMessage);
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      recordComboFailure(candidate, 502);
      lastErrorStatus = 502;
      lastErrorMessage = "upstream returned invalid JSON for embeddings";
      lastErrorCode = "invalid_upstream_json";
      if (hasMore) continue;
      logCtx.errorCode = lastErrorCode;
      addFinalRequestLog(options.requestId, options.start, logCtx, 502, { closeReason: "non_stream" });
      return formatErrorResponse(502, "upstream_error", lastErrorMessage);
    }

    if (!isRec(json)) {
      recordComboFailure(candidate, 502);
      lastErrorStatus = 502;
      lastErrorMessage = "upstream returned a non-object embeddings payload";
      lastErrorCode = "invalid_upstream_payload";
      if (hasMore) continue;
      logCtx.errorCode = lastErrorCode;
      addFinalRequestLog(options.requestId, options.start, logCtx, 502, { closeReason: "non_stream" });
      return formatErrorResponse(502, "upstream_error", lastErrorMessage);
    }

    const { usage } = parseEmbeddingsUsage(json, parsed.estimatedTokens);
    if (route.combo && comboConfig && candidate.comboTarget) {
      noteComboSuccess(
        route.combo.comboId,
        comboConfig,
        candidate.comboTarget,
        route.combo.writerGeneration,
        { latencyMs: Math.max(1, Date.now() - attemptStartMs), circuitProbeLease: takeProbeLeaseFor(candidate) },
      );
      if (targetKey(candidate.comboTarget) === targetKey(route.combo.target)) {
        settleComboReprobeSuccess(route.combo);
      }
    }
    logCtx.usage = usage;
    logCtx.usageWireParsed = !usage.estimated;
    addFinalRequestLog(options.requestId, options.start, logCtx, 200, {
      closeReason: "non_stream",
    });
    const serializedJson = JSON.stringify(json);
    if (cacheKey && cacheDirective !== "bypass") {
      putCachedGatewayResponse(
        cacheKey,
        { status: 200, contentType: "application/json", body: new TextEncoder().encode(serializedJson) },
        config.responseCache,
      );
    }
    return new Response(serializedJson, {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        ...(cacheEnabled ? { "x-epx-cache-status": cacheDirective === "bypass" ? "BYPASS" : "MISS" } : {}),
      },
    });
  }

  logCtx.errorCode = lastErrorCode;
  addFinalRequestLog(options.requestId, options.start, logCtx, lastErrorStatus, { closeReason: "non_stream" });
  return formatErrorResponse(lastErrorStatus, "upstream_error", lastErrorMessage);
  } finally {
    releaseCircuitProbeLease(pendingCircuitProbeLease);
  }
}

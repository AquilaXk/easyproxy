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
import { clientFacingModelLabel } from "../lib/error-destination";
import { isTransientUpstreamStatus } from "../lib/upstream-retry";
import type { EpxProviderTransport } from "../providers/xai-transport";
import { NoEligiblePolicyCandidateError, routeConcreteModel, routeModel, type RouteResult } from "../router";
import { AdmissionModelDeniedError, assertRouteAllowedByScope, resolveAdmissionModelScope } from "./admission-model-scope";
import { reservePreDispatchApiKeyHold } from "./api-key-budget-estimate";
import type { DataPlaneAdmission } from "./auth-cors";
import { getValidAccessToken } from "../oauth/index";
import { isProviderApiKeyPaused, ProviderApiKeyPausedError } from "../providers/api-key-pause";
import { resolveCurrentProviderApiKeyTransport } from "../providers/api-key-selection";
import { isCanonicalOpenAiForwardProvider } from "../providers/openai-forward-destination";
import { signalWithTimeout } from "../lib/abort";
import { authorizationCredential } from "../lib/authorization-scheme";
import { readBoundedResponseBytes } from "../lib/bounded-body";
import { isLocalUpstream } from "../lib/local-upstream";
import { redactSecretString } from "../lib/redact";
import { providerConnectTimeoutMs, providerStallTimeoutSec, resolveConnectTimeoutMs, resolveStallTimeoutMs } from "../stall-timeout";
import type { EpxConfig, EpxProviderConfig } from "../types";
import { isProxyAdmissionSecret, validateForwardAdmissionCredential } from "./auth-cors";
import { fetchWithHeaderTimeout } from "./responses/fetch-helpers";
import { applyOutboundPayloadHygiene, OUTBOUND_SECRET_BLOCKED_MESSAGE } from "./outbound-payload-hygiene";
import {
  computeResponseCacheKey,
  getCachedGatewayResponse,
  parseResponseCacheDirective,
  putCachedGatewayResponse,
} from "../cache/response-cache";
import { readJsonRequestBody, resolveInboundBodyLimitBytes } from "./request-decompress";
import { addFinalRequestLog, markLocalRequestLogRefusal, type RequestLogContext } from "./request-log";

export const SUPPORTED_AUXILIARY_ADAPTERS = new Set(["openai-responses", "openai-chat"]);

export function adapterSupportsAuxiliaryEndpoint(
  provider: Pick<EpxProviderConfig, "adapter" | "authMode" | "baseUrl">,
): boolean {
  if (!SUPPORTED_AUXILIARY_ADAPTERS.has(provider.adapter)) return false;
  if (isCanonicalOpenAiForwardProvider(provider as EpxProviderConfig)) return false;
  return Boolean(provider.baseUrl && provider.baseUrl.trim().length > 0);
}

export interface AuxiliaryUpstreamAuthError {
  status: number;
  errorType: "authentication_error" | "permission_error";
  message: string;
  code: string;
  shouldFailover: boolean;
}

export async function resolveAuxiliaryUpstreamHeaders(
  req: Request,
  config: EpxConfig,
  candidate: { providerName: string; provider: EpxProviderConfig },
  logCtx: RequestLogContext,
): Promise<{ headers: Headers } | { error: AuxiliaryUpstreamAuthError }> {
  const headers = new Headers({ "content-type": "application/json" });
  if (candidate.provider.headers) {
    for (const [k, v] of Object.entries(candidate.provider.headers)) {
      headers.set(k, v);
    }
  }

  if (candidate.provider.authMode === "oauth") {
    let token: string | null = null;
    try {
      token = await getValidAccessToken(candidate.providerName);
    } catch {
      token = null;
    }
    if (!token) {
      return {
        error: {
          status: 401,
          errorType: "authentication_error",
          message: `OAuth access token unavailable for provider ${candidate.providerName}`,
          code: "oauth_token_unavailable",
          shouldFailover: true,
        },
      };
    }
    headers.set("authorization", `Bearer ${token}`);
  } else if (candidate.provider.authMode === "forward") {
    const callerBearer = authorizationCredential(req.headers);
    if (callerBearer) {
      if (isProxyAdmissionSecret(callerBearer, config)) {
        return {
          error: {
            status: 401,
            errorType: "authentication_error",
            message: "EasyProxy admission credentials cannot be forwarded upstream",
            code: "forward_credential_rejected",
            shouldFailover: false,
          },
        };
      }
      headers.set("authorization", `Bearer ${callerBearer}`);
    } else if (headers.has("authorization")) {
      try {
        validateForwardAdmissionCredential(headers, config);
      } catch {
        return {
          error: {
            status: 401,
            errorType: "authentication_error",
            message: "EasyProxy admission credentials cannot be forwarded upstream",
            code: "forward_credential_rejected",
            shouldFailover: false,
          },
        };
      }
    } else if (!candidate.provider.keyOptional) {
      return {
        error: {
          status: 401,
          errorType: "authentication_error",
          message: `Caller bearer credential required for forward-auth provider ${candidate.providerName}`,
          code: "forward_authorization_required",
          shouldFailover: true,
        },
      };
    }
  } else {
    if (isProviderApiKeyPaused(candidate.provider)) {
      return {
        error: {
          status: 403,
          errorType: "permission_error",
          message: new ProviderApiKeyPausedError().message,
          code: "provider_key_paused",
          shouldFailover: true,
        },
      };
    }
    const transport = resolveCurrentProviderApiKeyTransport(config, candidate.providerName, candidate.provider);
    if (!transport) {
      if (candidate.provider.keyOptional) {
        if (candidate.provider.apiKey) headers.set("authorization", `Bearer ${candidate.provider.apiKey}`);
      } else {
        return {
          error: {
            status: 403,
            errorType: "permission_error",
            message: `no active API key available for provider ${candidate.providerName}`,
            code: "provider_key_unavailable",
            shouldFailover: true,
          },
        };
      }
    } else if (transport.apiKey) {
      headers.set("authorization", `Bearer ${transport.apiKey}`);
    }
  }

  if (logCtx.otlpSpan?.traceparent && !headers.has("traceparent")) {
    headers.set("traceparent", logCtx.otlpSpan.traceparent);
  }
  return { headers };
}

export type AuxiliaryUpstreamFetchOutcome =
  | { kind: "response"; upstreamRes: Response; bytes: Uint8Array }
  | { kind: "oversized" }
  | { kind: "redirect"; status: number }
  | { kind: "client_cancel" }
  | { kind: "fetch_error"; message: string };

/**
 * Dispatches an auxiliary POST request with independent Phase 1 header-arrival
 * (`connectTimeoutMs`) and Phase 2 response-body deadlines so a tight connect
 * timeout never prematurely aborts a streaming or slow-to-buffer response body.
 */
export async function sendAuxiliaryUpstreamRequest(params: {
  url: string;
  headers: Headers;
  payload: Record<string, unknown>;
  reqSignal: AbortSignal;
  fetchImpl: typeof globalThis.fetch;
  config: EpxConfig;
  provider: EpxProviderConfig;
  maxResponseBytes: number;
  defaultBodyTimeoutMs: number;
  onAttemptStart?: () => void;
}): Promise<AuxiliaryUpstreamFetchOutcome> {
  const {
    url,
    headers,
    payload,
    reqSignal,
    fetchImpl,
    config,
    provider,
    maxResponseBytes,
    defaultBodyTimeoutMs,
    onAttemptStart,
  } = params;

  const localUpstream = isLocalUpstream(url);
  const configuredConnect = providerConnectTimeoutMs(config, provider);
  const headerTimeoutMs = configuredConnect !== undefined
    ? resolveConnectTimeoutMs(configuredConnect, { localUpstream })
    : localUpstream
      ? defaultBodyTimeoutMs
      : Math.min(resolveConnectTimeoutMs(undefined, { localUpstream: false }), defaultBodyTimeoutMs);

  const configuredStallMs = resolveStallTimeoutMs(providerStallTimeoutSec(config, provider), { localUpstream });
  const effectiveBodyTimeoutMs = configuredStallMs > 0 ? configuredStallMs : defaultBodyTimeoutMs;

  let bodyDeadline: ReturnType<typeof signalWithTimeout> | undefined;
  let upstreamRes: Response | undefined;
  try {
    onAttemptStart?.();
    upstreamRes = await fetchWithHeaderTimeout(
      url,
      {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      },
      reqSignal,
      headerTimeoutMs,
      false,
      fetchImpl,
    );

    if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
      if (upstreamRes.body && !upstreamRes.body.locked) {
        void upstreamRes.body.cancel().catch(() => undefined);
      }
      return { kind: "redirect", status: upstreamRes.status };
    }

    bodyDeadline = signalWithTimeout(effectiveBodyTimeoutMs, reqSignal);
    const bytesResult = await readBoundedResponseBytes(upstreamRes, {
      maxBytes: maxResponseBytes,
      signal: bodyDeadline.signal,
    });
    if (bytesResult.oversized) {
      return { kind: "oversized" };
    }
    return { kind: "response", upstreamRes, bytes: bytesResult.bytes };
  } catch (error) {
    if (reqSignal.aborted) {
      return { kind: "client_cancel" };
    }
    return {
      kind: "fetch_error",
      message: redactSecretString(error instanceof Error ? error.message : String(error)),
    };
  } finally {
    bodyDeadline?.cleanup();
  }
}

const AUXILIARY_API_VERSION_SEGMENT_RE = /\/v\d+(?:alpha|beta)?$/i;
const AUXILIARY_FAILOVER_STATUSES = new Set([401, 402, 403, 408, 429]);

export interface AuxiliaryRouteCandidate {
  providerName: string;
  modelId: string;
  provider: EpxProviderConfig;
  comboTarget?: NormalizedComboTarget;
}

export interface AuxiliaryHandlerOptions {
  requestId: string;
  start: number;
  admission?: DataPlaneAdmission;
  onRequestBodyRead?: () => void;
}

function normalizeAuxiliaryEndpointPath(
  rawPath: string,
  endpointSuffix: string,
  stripSuffixes: readonly string[],
): string {
  let normalized = rawPath.replace(/\/+$/, "");
  const canonicalTail = `/${endpointSuffix}`;
  if (normalized.endsWith(canonicalTail)) return normalized;
  for (const suffix of stripSuffixes) {
    if (normalized.endsWith(suffix)) {
      normalized = normalized.slice(0, -suffix.length);
      break;
    }
  }
  normalized = normalized.replace(/\/+$/, "");
  return AUXILIARY_API_VERSION_SEGMENT_RE.test(normalized)
    ? `${normalized}${canonicalTail}`
    : `${normalized}/v1${canonicalTail}`;
}

export function resolveAuxiliaryEndpointUrl(
  provider: Pick<EpxProviderConfig, "baseUrl">,
  endpointSuffix: string,
  stripSuffixes: readonly string[],
): string {
  const baseUrl = provider.baseUrl.trim();
  try {
    const parsed = new URL(baseUrl);
    parsed.pathname = normalizeAuxiliaryEndpointPath(parsed.pathname, endpointSuffix, stripSuffixes);
    return parsed.toString();
  } catch {
    return normalizeAuxiliaryEndpointPath(baseUrl, endpointSuffix, stripSuffixes);
  }
}

export function expandAuxiliaryRouteCandidates(
  route: RouteResult,
  config: EpxConfig,
): AuxiliaryRouteCandidate[] {
  const candidates: AuxiliaryRouteCandidate[] = [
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
      // Skip unreachable targets while ordering fallback candidates.
    }
  }
  return candidates;
}

export function releaseAuxiliaryBudgetLease(
  logCtx: RequestLogContext,
  upstreamAttempted: boolean,
): void {
  if (upstreamAttempted) logCtx.apiKeyBudgetLease?.releaseHoldOnly();
  else logCtx.apiKeyBudgetLease?.releaseUnused();
}

export function emitAuxiliaryProxyRefusal(
  logCtx: RequestLogContext,
  opts: AuxiliaryHandlerOptions,
  status: number,
  errorType: string,
  code: string,
  message: string,
  upstreamAttempted: boolean,
  wrapProxyError = true,
): Response {
  releaseAuxiliaryBudgetLease(logCtx, upstreamAttempted);
  markLocalRequestLogRefusal(logCtx, code);
  logCtx.errorCode = code;
  addFinalRequestLog(opts.requestId, opts.start, logCtx, status, { closeReason: "non_stream" });
  const res = formatErrorResponse(status, errorType, message);
  return wrapProxyError ? markProxyError(res) : res;
}

export function classifyAuxiliaryRouteError(
  error: unknown,
  requestedModel: string,
): { status: number; errorType: string; code: string; message: string } {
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

export function shouldFailoverAuxiliaryStatus(status: number): boolean {
  return isTransientUpstreamStatus(status) || status >= 500 || AUXILIARY_FAILOVER_STATUSES.has(status);
}

export interface AuxiliaryEndpointSpec<TParsed extends { model: string; estimatedTokens: number }, THygiene extends Record<string, unknown>> {
  endpointPath: string;
  endpointLabel: string;
  invalidRequestCode: string;
  unsupportedProviderCode: string;
  maxResponseBytes: number;
  defaultTimeoutMs: number;
  parseRequest: (raw: unknown) => { ok: true; value: TParsed } | { ok: false; error: string };
  pickHygieneBody: (parsed: TParsed) => THygiene;
  applyCleanBody: (parsed: TParsed, clean: THygiene) => void;
  resolveUrl: (provider: Pick<EpxProviderConfig, "baseUrl">) => string;
  buildUpstreamPayload: (parsed: TParsed, candidate: AuxiliaryRouteCandidate) => Record<string, unknown>;
  buildSuccessResponse: (
    parsed: TParsed,
    outcome: Extract<AuxiliaryUpstreamFetchOutcome, { kind: "response" }>,
    logCtx: RequestLogContext,
  ) => { ok: true; response: Response } | { ok: false; code: string; message: string };
}

export async function handleAuxiliaryEndpointRequest<
  TParsed extends { model: string; estimatedTokens: number },
  THygiene extends Record<string, unknown>,
>(
  req: Request,
  config: EpxConfig,
  logCtx: RequestLogContext,
  options: AuxiliaryHandlerOptions,
  spec: AuxiliaryEndpointSpec<TParsed, THygiene>,
): Promise<Response> {
  const maxBodyBytes = resolveInboundBodyLimitBytes(config.maxInboundBodyBytes);
  let rawBody: unknown;
  try {
    rawBody = await readJsonRequestBody(req, undefined, maxBodyBytes);
    options.onRequestBodyRead?.();
  } catch (err) {
    const status = (err as { status?: number })?.status ?? 400;
    const code = (err as { code?: string })?.code ?? "invalid_json";
    return emitAuxiliaryProxyRefusal(
      logCtx,
      options,
      status,
      status === 413 ? "request_too_large" : "invalid_request_error",
      code,
      err instanceof Error ? err.message : "invalid request body",
      false,
    );
  }

  const parsedResult = spec.parseRequest(rawBody);
  if (!parsedResult.ok) {
    return emitAuxiliaryProxyRefusal(
      logCtx,
      options,
      400,
      "invalid_request_error",
      spec.invalidRequestCode,
      parsedResult.error,
      false,
    );
  }

  const parsed = parsedResult.value;
  const hygiene = applyOutboundPayloadHygiene(spec.pickHygieneBody(parsed), config, logCtx);
  if (hygiene.blocked) {
    releaseAuxiliaryBudgetLease(logCtx, false);
    addFinalRequestLog(options.requestId, options.start, logCtx, 400, { closeReason: "non_stream" });
    return markProxyError(formatErrorResponse(400, "invalid_request_error", OUTBOUND_SECRET_BLOCKED_MESSAGE));
  }
  spec.applyCleanBody(parsed, hygiene.body as THygiene);
  logCtx.requestedModel = parsed.model;

  let route: RouteResult;
  try {
    route = routeModel(config, parsed.model);
  } catch (err) {
    if (err instanceof NoEligiblePolicyCandidateError) logCtx.routeDecision = err.trace;
    const mapped = classifyAuxiliaryRouteError(err, parsed.model);
    return emitAuxiliaryProxyRefusal(logCtx, options, mapped.status, mapped.errorType, mapped.code, mapped.message, false);
  }

  const candidates = expandAuxiliaryRouteCandidates(route, config);
  const admissionScope = resolveAdmissionModelScope(config, options.admission);
  const comboConfig = route.combo ? getCombo(config, route.combo.comboId) : undefined;
  const isEwma = comboConfig?.strategy === "ewma-latency";
  let pendingCircuitProbeLease = route.combo?.circuitProbeLease;
  const takeProbeLeaseFor = (candidate: AuxiliaryRouteCandidate) => {
    if (!pendingCircuitProbeLease || !route.combo) return undefined;
    if (candidate.comboTarget && targetKey(candidate.comboTarget) === targetKey(route.combo.target)) {
      const lease = pendingCircuitProbeLease;
      pendingCircuitProbeLease = undefined;
      return lease;
    }
    return undefined;
  };

  const failCandidate = (candidate: AuxiliaryRouteCandidate, status?: number): void => {
    if (!route.combo) return;
    noteComboFailure(
      route.combo.comboId,
      candidate.comboTarget ?? { provider: candidate.providerName, model: candidate.modelId },
      route.combo.writerGeneration,
      {
        recordEwma: isEwma,
        ewmaLatency: comboConfig?.ewmaLatency,
        status,
        circuitBreaker: comboConfig?.circuitBreaker,
        circuitProbeLease: takeProbeLeaseFor(candidate),
      },
    );
  };

  let upstreamAttempted = false;
  let lastStatus = 502;
  let lastMessage = `upstream ${spec.endpointLabel} request failed`;
  let lastCode = "upstream_error";

  try {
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
        return emitAuxiliaryProxyRefusal(
          logCtx,
          options,
          403,
          "permission_error",
          "api_key_scope_denied",
          err.message,
          upstreamAttempted,
        );
      }
      throw err;
    }

    if (!adapterSupportsAuxiliaryEndpoint(candidate.provider)) {
      if (hasMore) continue;
      return emitAuxiliaryProxyRefusal(
        logCtx,
        options,
        400,
        "invalid_request_error",
        spec.unsupportedProviderCode,
        `provider ${candidate.providerName} (${candidate.provider.adapter}) does not support ${spec.endpointPath}`,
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
      return emitAuxiliaryProxyRefusal(logCtx, options, 400, "invalid_request_error", "destination_rejected", syncDestErr, upstreamAttempted);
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
        return emitAuxiliaryProxyRefusal(logCtx, options, 400, "invalid_request_error", "destination_rejected", dnsErr, upstreamAttempted);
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
      return emitAuxiliaryProxyRefusal(logCtx, options, authErr.status, authErr.errorType, lastCode, lastMessage, upstreamAttempted);
    }

    const upstreamPayload = spec.buildUpstreamPayload(parsed, candidate);
    const upstreamUrl = spec.resolveUrl(candidate.provider);
    const cacheEnabled = config.responseCache?.enabled === true && spec.endpointPath === "/v1/rerank";
    const cacheDirective = cacheEnabled ? parseResponseCacheDirective(req.headers) : "bypass";
    const credentialMaterial = [
      headerRes.headers.get("authorization") ?? "",
      headerRes.headers.get("x-api-key") ?? "",
      headerRes.headers.get("api-key") ?? "",
      headerRes.headers.get("x-goog-api-key") ?? "",
    ].join("\0");
    const cacheKey = cacheEnabled && cacheDirective !== "bypass"
      ? computeResponseCacheKey({
        endpoint: spec.endpointPath,
        endpointUrl: upstreamUrl,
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
        addFinalRequestLog(options.requestId, options.start, logCtx, hit.status, { closeReason: "non_stream" });
        return new Response(hit.body, {
          status: hit.status,
          headers: {
            "Content-Type": hit.contentType,
            "x-epx-cache-status": "HIT",
          },
        });
      }
    }

    const startedMs = Date.now();
    const outcome = await sendAuxiliaryUpstreamRequest({
      url: upstreamUrl,
      headers: headerRes.headers,
      payload: upstreamPayload,
      reqSignal: req.signal,
      fetchImpl: transport.fetch ?? globalThis.fetch,
      config,
      provider: candidate.provider,
      maxResponseBytes: spec.maxResponseBytes,
      defaultBodyTimeoutMs: spec.defaultTimeoutMs,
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
      failCandidate(candidate, 502);
      lastStatus = 502;
      lastMessage = outcome.message;
      lastCode = "upstream_fetch_failed";
      if (hasMore) continue;
      logCtx.errorCode = lastCode;
      addFinalRequestLog(options.requestId, options.start, logCtx, 502, { closeReason: "non_stream" });
      return formatErrorResponse(502, "upstream_error", lastMessage);
    }

    if (outcome.kind === "redirect") {
      failCandidate(candidate, 502);
      lastStatus = 502;
      lastMessage = `upstream redirected with HTTP ${outcome.status}`;
      lastCode = "upstream_redirect_rejected";
      if (hasMore) continue;
      logCtx.errorCode = lastCode;
      addFinalRequestLog(options.requestId, options.start, logCtx, 502, { closeReason: "non_stream" });
      return markProxyError(formatErrorResponse(502, "upstream_error", lastMessage));
    }

    if (outcome.kind === "oversized") {
      failCandidate(candidate, 502);
      lastStatus = 502;
      lastMessage = `upstream ${spec.endpointLabel} response exceeded ${spec.maxResponseBytes} bytes`;
      lastCode = "upstream_response_too_large";
      if (hasMore) continue;
      logCtx.errorCode = lastCode;
      addFinalRequestLog(options.requestId, options.start, logCtx, 502, { closeReason: "non_stream" });
      return markProxyError(formatErrorResponse(502, "upstream_error", lastMessage));
    }

    if (!outcome.upstreamRes.ok) {
      const upstreamStatus = outcome.upstreamRes.status;
      const errText = new TextDecoder().decode(outcome.bytes);
      lastStatus = upstreamStatus;
      lastMessage = sanitizeUpstreamErrorText(errText) || `upstream returned HTTP ${upstreamStatus}`;
      lastCode = `upstream_${upstreamStatus}`;
      if (shouldFailoverAuxiliaryStatus(upstreamStatus)) {
        failCandidate(candidate, upstreamStatus);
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

    const built = spec.buildSuccessResponse(parsed, outcome, logCtx);
    if (!built.ok) {
      failCandidate(candidate, 502);
      lastStatus = 502;
      lastMessage = built.message;
      lastCode = built.code;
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
        { latencyMs: Math.max(1, Date.now() - startedMs), circuitProbeLease: takeProbeLeaseFor(candidate) },
      );
      if (targetKey(candidate.comboTarget) === targetKey(route.combo.target)) {
        settleComboReprobeSuccess(route.combo);
      }
    }

    addFinalRequestLog(options.requestId, options.start, logCtx, 200, { closeReason: "non_stream" });
    if (cacheEnabled) {
      if (cacheKey && cacheDirective !== "bypass" && built.response.status === 200) {
        const clonedBytes = new Uint8Array(await built.response.clone().arrayBuffer());
        putCachedGatewayResponse(
          cacheKey,
          {
            status: built.response.status,
            contentType: built.response.headers.get("content-type") ?? "application/json",
            body: clonedBytes,
          },
          config.responseCache,
        );
      }
      built.response.headers.set("x-epx-cache-status", cacheDirective === "bypass" ? "BYPASS" : "MISS");
    }
    return built.response;
  }

  logCtx.errorCode = lastCode;
  addFinalRequestLog(options.requestId, options.start, logCtx, lastStatus, { closeReason: "non_stream" });
  return formatErrorResponse(lastStatus, "upstream_error", lastMessage);
  } finally {
    releaseCircuitProbeLease(pendingCircuitProbeLease);
  }
}

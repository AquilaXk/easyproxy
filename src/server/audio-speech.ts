/**
 * OpenAI-compatible `/v1/audio/speech` text-to-speech handler enforcing input/format limits,
 * SSRF/DNS policy, key scope & spend budget holds, secret hygiene, binary audio MIME checks,
 * and combo failover.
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

const MAX_INPUT_CHARS = 16_384;
const MAX_INSTRUCTIONS_CHARS = 4_096;
const MAX_AUDIO_RESPONSE_BYTES = 32 * 1024 * 1024;
const SPEECH_TIMEOUT_MS = 120_000;
const MIN_SPEECH_SPEED = 0.25;
const MAX_SPEECH_SPEED = 4.0;

const AUDIO_CONTENT_TYPES: Readonly<Record<string, string>> = {
  mp3: "audio/mpeg",
  opus: "audio/opus",
  aac: "audio/aac",
  flac: "audio/flac",
  wav: "audio/wav",
  pcm: "audio/pcm",
};

const STRIP_PATH_SUFFIXES = [
  "/audio/transcriptions",
  "/embeddings",
  "/responses",
  "/chat/completions",
] as const;
const API_VERSION_SEGMENT_RE = /\/v\d+(?:alpha|beta)?$/i;
const FAILOVER_HTTP_STATUSES = new Set([401, 402, 403, 408, 429]);

interface ParsedSpeechRequest {
  model: string;
  input: string;
  voice: string;
  responseFormat: string;
  speed?: number;
  instructions?: string;
  estimatedTokens: number;
}

interface SpeechCandidate {
  providerName: string;
  modelId: string;
  provider: EpxProviderConfig;
  comboTarget?: NormalizedComboTarget;
}

interface SpeechHandlerOptions {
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

function parseSpeechRequest(raw: unknown): { ok: true; value: ParsedSpeechRequest } | { ok: false; error: string } {
  const obj = asObject(raw);
  if (!obj) return { ok: false, error: "request body must be a JSON object" };

  if (typeof obj.model !== "string" || !obj.model.trim() || obj.model.length > 256) {
    return { ok: false, error: "model must be a non-empty string (<= 256 chars)" };
  }
  const model = obj.model.trim();

  if (typeof obj.input !== "string" || obj.input.trim().length === 0) {
    return { ok: false, error: "input must be a non-empty string" };
  }
  if (obj.input.length > MAX_INPUT_CHARS) {
    return { ok: false, error: `input exceeds ${MAX_INPUT_CHARS} characters` };
  }

  if (typeof obj.voice !== "string" || !obj.voice.trim() || obj.voice.length > 64) {
    return { ok: false, error: "voice must be a non-empty string (<= 64 chars)" };
  }
  const voice = obj.voice.trim();

  let responseFormat = "mp3";
  if (obj.response_format !== undefined) {
    if (typeof obj.response_format !== "string" || !Object.hasOwn(AUDIO_CONTENT_TYPES, obj.response_format)) {
      return {
        ok: false,
        error: `response_format must be one of: ${Object.keys(AUDIO_CONTENT_TYPES).join(", ")}`,
      };
    }
    responseFormat = obj.response_format;
  }

  let speed: number | undefined;
  if (obj.speed !== undefined) {
    if (
      typeof obj.speed !== "number"
      || !Number.isFinite(obj.speed)
      || obj.speed < MIN_SPEECH_SPEED
      || obj.speed > MAX_SPEECH_SPEED
    ) {
      return { ok: false, error: "speed must be a finite number between 0.25 and 4.0" };
    }
    speed = obj.speed;
  }

  let instructions: string | undefined;
  if (obj.instructions !== undefined) {
    if (typeof obj.instructions !== "string" || obj.instructions.length > MAX_INSTRUCTIONS_CHARS) {
      return { ok: false, error: `instructions must be a string (<= ${MAX_INSTRUCTIONS_CHARS} chars)` };
    }
    instructions = obj.instructions;
  }

  const totalChars = obj.input.length + (instructions?.length ?? 0);
  return {
    ok: true,
    value: {
      model,
      input: obj.input,
      voice,
      responseFormat,
      ...(speed !== undefined ? { speed } : {}),
      ...(instructions !== undefined ? { instructions } : {}),
      estimatedTokens: Math.max(1, Math.ceil(totalChars / 4)),
    },
  };
}

function normalizeAudioSpeechPath(rawPath: string): string {
  let normalized = rawPath.replace(/\/+$/, "");
  if (normalized.endsWith("/audio/speech")) return normalized;
  for (const suffix of STRIP_PATH_SUFFIXES) {
    if (normalized.endsWith(suffix)) {
      normalized = normalized.slice(0, -suffix.length);
      break;
    }
  }
  normalized = normalized.replace(/\/+$/, "");
  return API_VERSION_SEGMENT_RE.test(normalized)
    ? `${normalized}/audio/speech`
    : `${normalized}/v1/audio/speech`;
}

export function resolveAudioSpeechUrl(provider: Pick<EpxProviderConfig, "baseUrl">): string {
  const baseUrl = provider.baseUrl.trim();
  try {
    const parsed = new URL(baseUrl);
    parsed.pathname = normalizeAudioSpeechPath(parsed.pathname);
    return parsed.toString();
  } catch {
    return normalizeAudioSpeechPath(baseUrl);
  }
}

function expandSpeechCandidates(route: RouteResult, config: EpxConfig): SpeechCandidate[] {
  const candidates: SpeechCandidate[] = [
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
      // Skip unresolved targets during candidate discovery.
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
  opts: SpeechHandlerOptions,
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

function resolveValidatedAudioMediaType(upstreamHeader: string | null, format: string): string | null {
  const defaultType = AUDIO_CONTENT_TYPES[format] ?? "audio/mpeg";
  if (!upstreamHeader) return defaultType;
  const mediaType = upstreamHeader.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (mediaType.length === 0 || mediaType === "application/octet-stream") return defaultType;
  if (mediaType.startsWith("audio/") || mediaType === "application/ogg") return mediaType;
  return null;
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

export async function handleAudioSpeech(
  req: Request,
  config: EpxConfig,
  logCtx: RequestLogContext,
  options: SpeechHandlerOptions,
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

  const parsedResult = parseSpeechRequest(rawBody);
  if (!parsedResult.ok) {
    return emitProxyRefusal(
      logCtx,
      options,
      400,
      "invalid_request_error",
      "invalid_speech_request",
      parsedResult.error,
      false,
    );
  }

  const parsed = parsedResult.value;
  const hygieneInput: { input: string; instructions?: string } = {
    input: parsed.input,
    ...(parsed.instructions !== undefined ? { instructions: parsed.instructions } : {}),
  };
  const hygiene = applyOutboundPayloadHygiene(hygieneInput, config, logCtx);
  if (hygiene.blocked) {
    releaseBudgetLease(logCtx, false);
    addFinalRequestLog(options.requestId, options.start, logCtx, 400, { closeReason: "non_stream" });
    return markProxyError(formatErrorResponse(400, "invalid_request_error", OUTBOUND_SECRET_BLOCKED_MESSAGE));
  }
  const cleanPayload = hygiene.body as typeof hygieneInput;
  parsed.input = cleanPayload.input;
  if (cleanPayload.instructions !== undefined) parsed.instructions = cleanPayload.instructions;
  logCtx.requestedModel = parsed.model;

  let route: RouteResult;
  try {
    route = routeModel(config, parsed.model);
  } catch (err) {
    if (err instanceof NoEligiblePolicyCandidateError) logCtx.routeDecision = err.trace;
    const mapped = classifyRouteError(err, parsed.model);
    return emitProxyRefusal(logCtx, options, mapped.status, mapped.errorType, mapped.code, mapped.message, false);
  }

  const candidates = expandSpeechCandidates(route, config);
  const admissionScope = resolveAdmissionModelScope(config, options.admission);
  const comboConfig = route.combo ? getCombo(config, route.combo.comboId) : undefined;
  const isEwma = comboConfig?.strategy === "ewma-latency";

  const failCandidate = (candidate: SpeechCandidate): void => {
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
  let lastMessage = "upstream audio speech request failed";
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
        "speech_unsupported_provider",
        `provider ${candidate.providerName} (${candidate.provider.adapter}) does not support /v1/audio/speech`,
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
      input: parsed.input,
      voice: parsed.voice,
      response_format: parsed.responseFormat,
      ...(parsed.speed !== undefined ? { speed: parsed.speed } : {}),
      ...(parsed.instructions !== undefined ? { instructions: parsed.instructions } : {}),
    };

    const startedMs = Date.now();
    const outcome = await sendAuxiliaryUpstreamRequest({
      url: resolveAudioSpeechUrl(candidate.provider),
      headers: headerRes.headers,
      payload: upstreamBody,
      reqSignal: req.signal,
      fetchImpl: transport.fetch ?? globalThis.fetch,
      config,
      provider: candidate.provider,
      maxResponseBytes: MAX_AUDIO_RESPONSE_BYTES,
      defaultBodyTimeoutMs: SPEECH_TIMEOUT_MS,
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
      lastMessage = `upstream audio speech response exceeded ${MAX_AUDIO_RESPONSE_BYTES} bytes`;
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

    const mediaType = resolveValidatedAudioMediaType(
      outcome.upstreamRes.headers.get("content-type"),
      parsed.responseFormat,
    );
    if (!mediaType || outcome.bytes.byteLength === 0) {
      failCandidate(candidate);
      lastStatus = 502;
      lastMessage = "upstream returned invalid or empty audio payload";
      lastCode = "invalid_upstream_audio";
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

    const usage: EpxUsage = {
      inputTokens: parsed.estimatedTokens,
      outputTokens: 0,
      totalTokens: parsed.estimatedTokens,
      estimated: true,
    };
    logCtx.usage = usage;
    addFinalRequestLog(options.requestId, options.start, logCtx, 200, { closeReason: "non_stream" });

    const audioSlice = outcome.bytes.buffer.slice(
      outcome.bytes.byteOffset,
      outcome.bytes.byteOffset + outcome.bytes.byteLength,
    ) as ArrayBuffer;

    return new Response(audioSlice, {
      status: 200,
      headers: {
        "Content-Type": mediaType,
        "Cache-Control": "no-store",
      },
    });
  }

  logCtx.errorCode = lastCode;
  addFinalRequestLog(options.requestId, options.start, logCtx, lastStatus, { closeReason: "non_stream" });
  return formatErrorResponse(lastStatus, "upstream_error", lastMessage);
}

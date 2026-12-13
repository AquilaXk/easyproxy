import type { EpxConfig, EpxProviderConfig, EpxUsage } from "../types";
import type { RouteResult } from "../router";
import type { GeminiMethod } from "./gemini-native-paths";
import type { OllamaKind } from "../protocols/codecs/ollama";
import type { NativeLogIds } from "./native-chat-bridge";
import { addFinalRequestLog, markLocalRequestLogRefusal, recordFirstOutput, type RequestLogContext } from "./request-log";
import { resolveAdmissionModelScope, routeAllowedByScope } from "./admission-model-scope";
import { reservePreDispatchApiKeyHold } from "./api-key-budget-estimate";
import { applyOutboundPayloadHygiene, OUTBOUND_SECRET_BLOCKED_MESSAGE } from "./outbound-payload-hygiene";
import { geminiError } from "./gemini-inbound";
import { ollamaError } from "./ollama-inbound";
import { isRetiredGoogleAntigravity } from "../providers/retired-google-antigravity";
import { providerDestinationConfigError, providerDestinationResolvedError } from "../lib/destination-policy";
import { injectOtlpTraceparent } from "../lib/trace-context";
import { readBoundedResponseBytes } from "../lib/bounded-body";
import { assertJsonNestingDepth } from "../lib/json-depth-guard";
import { ollamaNativeChatUrl } from "../adapters/ollama-native-url";
import { selectVertexEndpoint, vertexInferenceUrl } from "../adapters/google-vertex-endpoint";
import { GCP_CREDENTIAL_MARKER_PREFIX, gcpCredentialMarkerAccount, getVertexAccessTokenWithAuthority } from "../lib/gcp-adc";

// WHY: Non-stream direct passthrough responses are buffered in memory before forwarding; cap to 32 MiB.
const MAX_DIRECT_NON_STREAM_BYTES = 32 * 1024 * 1024;
// WHY: Streaming passthrough enforces a cumulative byte ceiling to prevent unbounded memory/traffic relays.
const MAX_DIRECT_STREAM_BYTES = 64 * 1024 * 1024;
// WHY: Bounded upstream timeout when provider.timeoutMs is omitted.
const DEFAULT_DIRECT_TIMEOUT_MS = 200_000;
// WHY: Bound per-chunk line tail inspection buffer when extracting usage metrics from streams.
const MAX_STREAM_LINE_BUFFER_CHARS = 256 * 1024;

type Rec = Record<string, unknown>;
const isRec = (value: unknown): value is Rec =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function isBlockedAntigravityTarget(providerName: string, provider: EpxProviderConfig): boolean {
  const normalizedName = providerName.trim().toLowerCase();
  if (isRetiredGoogleAntigravity(providerName) || isRetiredGoogleAntigravity(normalizedName)) return true;
  if (normalizedName === "agy" || normalizedName.includes("antigravity")) return true;
  const baseLower = (provider.baseUrl ?? "").toLowerCase();
  if (baseLower.includes("cloudcode-pa") || baseLower.includes("antigravity")) return true;
  return false;
}

function resolveDirectVertexApiKey(rawKey?: string): string | undefined {
  const trimmed = rawKey?.trim();
  if (!trimmed || trimmed === "N/A" || trimmed.startsWith("<") || trimmed.startsWith(GCP_CREDENTIAL_MARKER_PREFIX)) {
    return undefined;
  }
  return trimmed;
}

function buildCaseInsensitiveHeaders(
  providerHeaders: Record<string, string> | undefined,
  extra: Record<string, string>,
): Headers {
  const headers = new Headers();
  if (providerHeaders) {
    for (const [k, v] of Object.entries(providerHeaders)) {
      headers.set(k, v);
    }
  }
  for (const [k, v] of Object.entries(extra)) {
    headers.set(k, v);
  }
  return headers;
}

function resolveGoogleDirectEndpoint(
  provider: EpxProviderConfig,
  modelId: string,
  method: Extract<GeminiMethod, "generateContent" | "streamGenerateContent">,
  sse: boolean,
  signal: AbortSignal,
): Promise<{ ok: true; url: string; headers: Headers } | { ok: false; status: number; message: string }> {
  return (async () => {
    const streamParam = method === "streamGenerateContent" && sse ? "?alt=sse" : "";

    if (provider.googleMode === "vertex") {
      if (provider.authMode === "forward" || provider.authMode === "oauth") {
        return { ok: false, status: 403, message: "Vertex direct passthrough requires API key or ADC credentials" };
      }
      const apiKey = resolveDirectVertexApiKey(provider.apiKey);
      const endpoint = selectVertexEndpoint(provider, Boolean(apiKey));
      const url = vertexInferenceUrl(endpoint, modelId, method, streamParam);
      if (apiKey) {
        const headers = buildCaseInsensitiveHeaders(provider.headers, {
          "content-type": "application/json",
          "x-goog-api-key": apiKey,
        });
        return { ok: true, url, headers };
      }
      try {
        const markerAccount = gcpCredentialMarkerAccount(provider.apiKey);
        const adc = await getVertexAccessTokenWithAuthority({ markerAccount, signal });
        const headers = buildCaseInsensitiveHeaders(provider.headers, {
          "content-type": "application/json",
          authorization: `Bearer ${adc.token}`,
        });
        return { ok: true, url, headers };
      } catch {
        return {
          ok: false,
          status: signal.aborted ? 499 : 401,
          message: signal.aborted ? "request cancelled" : "Vertex ADC token acquisition failed",
        };
      }
    }

    // Official AI Studio / Gemini API key path only (OAuth permanently excluded).
    const apiKey = provider.apiKey?.trim();
    if (!apiKey || apiKey === "N/A") {
      return { ok: false, status: 401, message: "Google direct passthrough requires a configured API key" };
    }
    const base = provider.baseUrl.replace(/\/+$/, "");
    const versionPrefix = /\/v1(?:beta|alpha)?$/i.test(base) ? "" : "/v1beta";
    const encodedModel = encodeURIComponent(modelId);
    const url = `${base}${versionPrefix}/models/${encodedModel}:${method}${streamParam}`;
    const headers = buildCaseInsensitiveHeaders(provider.headers, {
      "content-type": "application/json",
      "x-goog-api-key": apiKey,
    });
    return { ok: true, url, headers };
  })();
}

function extractGeminiUsage(payload: unknown): EpxUsage | undefined {
  if (!isRec(payload)) return undefined;
  const meta = payload.usageMetadata;
  if (!isRec(meta)) return undefined;
  const input = typeof meta.promptTokenCount === "number" && Number.isFinite(meta.promptTokenCount) ? meta.promptTokenCount : 0;
  const output = typeof meta.candidatesTokenCount === "number" && Number.isFinite(meta.candidatesTokenCount) ? meta.candidatesTokenCount : 0;
  const cached = typeof meta.cachedContentTokenCount === "number" && Number.isFinite(meta.cachedContentTokenCount) ? meta.cachedContentTokenCount : 0;
  const total = typeof meta.totalTokenCount === "number" && Number.isFinite(meta.totalTokenCount) ? meta.totalTokenCount : input + output;
  if (input === 0 && output === 0 && total === 0) return undefined;
  return {
    inputTokens: Math.max(0, input),
    outputTokens: Math.max(0, output),
    ...(cached > 0 ? { cachedInputTokens: cached, cacheReadInputTokens: cached } : {}),
    totalTokens: Math.max(total, input + output),
  };
}

function extractOllamaUsage(payload: unknown): EpxUsage | undefined {
  if (!isRec(payload)) return undefined;
  const input = typeof payload.prompt_eval_count === "number" && Number.isFinite(payload.prompt_eval_count) ? payload.prompt_eval_count : 0;
  const output = typeof payload.eval_count === "number" && Number.isFinite(payload.eval_count) ? payload.eval_count : 0;
  if (input === 0 && output === 0) return undefined;
  return {
    inputTokens: Math.max(0, input),
    outputTokens: Math.max(0, output),
    totalTokens: Math.max(0, input + output),
  };
}

function settleDirectError(
  ids: NativeLogIds,
  logCtx: RequestLogContext,
  status: number,
  upstreamAttempted: boolean,
  errorCode?: string,
): void {
  if (errorCode) logCtx.errorCode = errorCode;
  if (upstreamAttempted) logCtx.apiKeyBudgetLease?.releaseHoldOnly();
  else logCtx.apiKeyBudgetLease?.releaseUnused();
  addFinalRequestLog(ids.requestId, ids.start, logCtx, status, {
    terminalStatus: status === 499 ? "incomplete" : "failed",
    closeReason: status === 499 ? "client_cancel" : "non_stream",
  });
}

function createDirectStreamRelay(params: {
  upstreamBody: ReadableStream<Uint8Array>;
  signal: AbortSignal;
  ids: NativeLogIds;
  logCtx: RequestLogContext;
  inspectUsage: (textLine: string) => EpxUsage | undefined;
}): ReadableStream<Uint8Array> {
  const { upstreamBody, signal, ids, logCtx, inspectUsage } = params;
  const decoder = new TextDecoder();
  let committed = false;
  let sawFirstOutput = false;
  let totalBytes = 0;
  let tail = "";
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  const commitOnce = (status: number, closeReason: "terminal" | "client_cancel" | "body_overflow") => {
    if (committed) return;
    committed = true;
    if (status !== 200) {
      logCtx.apiKeyBudgetLease?.releaseHoldOnly();
    }
    addFinalRequestLog(ids.requestId, ids.start, logCtx, status, {
      terminalStatus: status === 200 ? "completed" : "failed",
      closeReason,
    });
  };

  const inspectChunkText = (chunkText: string) => {
    if (tail.length + chunkText.length > MAX_STREAM_LINE_BUFFER_CHARS) {
      tail = chunkText.slice(-MAX_STREAM_LINE_BUFFER_CHARS);
    } else {
      tail += chunkText;
    }
    const lines = tail.split(/\r?\n/);
    tail = lines.pop() ?? "";
    for (const rawLine of lines) {
      const line = rawLine.startsWith("data:") ? rawLine.slice(5).trim() : rawLine.trim();
      if (!line || line === "[DONE]") continue;
      const usage = inspectUsage(line);
      if (usage) logCtx.usage = usage;
    }
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!reader) reader = upstreamBody.getReader();
      try {
        const { done, value } = await reader.read();
        if (done) {
          const finalText = decoder.decode();
          if (finalText || tail) {
            inspectChunkText(finalText + "\n");
          }
          commitOnce(signal.aborted ? 499 : 200, signal.aborted ? "client_cancel" : "terminal");
          controller.close();
          return;
        }
        totalBytes += value.byteLength;
        if (totalBytes > MAX_DIRECT_STREAM_BYTES) {
          void reader.cancel().catch(() => {});
          logCtx.errorCode = "upstream_body_too_large";
          commitOnce(502, "body_overflow");
          controller.error(new Error("Direct passthrough stream exceeded maximum size"));
          return;
        }
        if (!sawFirstOutput && value.byteLength > 0) {
          sawFirstOutput = true;
          recordFirstOutput(logCtx, ids.start);
        }
        inspectChunkText(decoder.decode(value, { stream: true }));
        controller.enqueue(value);
      } catch (err) {
        if (signal.aborted) {
          commitOnce(499, "client_cancel");
        } else {
          commitOnce(502, "terminal");
        }
        controller.error(err);
      }
    },
    cancel() {
      void reader?.cancel().catch(() => {});
      commitOnce(499, "client_cancel");
    },
  });
}

function tryParseUsageLine(line: string, extractor: (payload: unknown) => EpxUsage | undefined): EpxUsage | undefined {
  if (!line.startsWith("{")) return undefined;
  try {
    assertJsonNestingDepth(Buffer.from(line, "utf8"));
    return extractor(JSON.parse(line));
  } catch {
    return undefined;
  }
}

/**
 * Gemini -> Google direct passthrough lane (official Gemini API key & Vertex ADC only).
 * Permanently excludes `google-antigravity` OAuth and enforces scope, outbound hygiene,
 * destination policy, and `reservePreDispatchApiKeyHold` before any network call.
 * Returns `null` when the route is ineligible and should fall back to the translated Chat lane.
 */
export async function tryGeminiDirectPassthrough(params: {
  method: Extract<GeminiMethod, "generateContent" | "streamGenerateContent">;
  sse: boolean;
  req: Request;
  originalBody: unknown;
  route: RouteResult;
  config: EpxConfig;
  logCtx: RequestLogContext;
  ids: NativeLogIds;
}): Promise<Response | null> {
  const { method, sse, req, originalBody, route, config, logCtx, ids } = params;
  const { provider, providerName, modelId } = route;

  // Hard policy boundary: official Google adapter only, never retired google-antigravity or OAuth.
  if (provider.adapter !== "google") return null;
  if (isBlockedAntigravityTarget(providerName, provider)) return null;
  if (provider.authMode === "oauth" || provider.authMode === "forward") return null;
  // Defer multi-key pool providers to the translated/adapter pool rotation lane.
  if (provider.googleMode !== "vertex" && Array.isArray(provider.apiKeyPool) && provider.apiKeyPool.length > 0 && !provider.apiKey?.trim()) {
    return null;
  }
  // Defer to translated path when opt-in PII masking or response caching is active.
  if (config.piiMasking?.enabled === true || config.responseCache?.enabled === true) return null;
  if (!isRec(originalBody)) return null;

  const scope = resolveAdmissionModelScope(config, ids.admission);
  if (!routeAllowedByScope(scope, { providerName, modelId })) {
    markLocalRequestLogRefusal(logCtx, "model_not_allowed");
    settleDirectError(ids, logCtx, 403, false, "model_not_allowed");
    return geminiError(403, "API key is not permitted to use this model");
  }

  logCtx.provider = providerName;
  logCtx.model = modelId;

  const endpoint = await resolveGoogleDirectEndpoint(provider, modelId, method, sse, req.signal);
  if (!endpoint.ok) {
    settleDirectError(ids, logCtx, endpoint.status, false, "direct_passthrough_auth");
    return geminiError(endpoint.status, endpoint.message);
  }

  // Destination SSRF check against the resolved target URL.
  const targetProvider = { baseUrl: endpoint.url, allowPrivateNetwork: provider.allowPrivateNetwork };
  const cfgErr = providerDestinationConfigError(providerName, targetProvider);
  if (cfgErr) {
    settleDirectError(ids, logCtx, 403, false, "destination_blocked");
    return geminiError(403, cfgErr);
  }
  const dnsErr = await providerDestinationResolvedError(providerName, targetProvider);
  if (dnsErr) {
    settleDirectError(ids, logCtx, 403, false, "destination_blocked");
    return geminiError(403, dnsErr);
  }

  // Apply outbound secret guard & tool output compression (honoring X-EasyProxy-Token-Saver: off).
  const clonedBody = structuredClone(originalBody);
  const hygiene = applyOutboundPayloadHygiene(clonedBody, config, logCtx, {
    skipCacheBreakpoints: true,
    requestHeaders: req.headers,
  });
  if (hygiene.blocked) {
    settleDirectError(ids, logCtx, 400, false, "outbound_secret_blocked");
    return geminiError(400, OUTBOUND_SECRET_BLOCKED_MESSAGE);
  }

  const serializedBody = JSON.stringify(hygiene.body);
  const decodedBytes = Buffer.byteLength(serializedBody);
  const genCfg = isRec(hygiene.body) && isRec(hygiene.body.generationConfig) ? hygiene.body.generationConfig : undefined;
  const maxOutputTokens = typeof genCfg?.maxOutputTokens === "number" && Number.isFinite(genCfg.maxOutputTokens) && genCfg.maxOutputTokens > 0
    ? Math.trunc(genCfg.maxOutputTokens)
    : undefined;

  // Mandatory pre-dispatch virtual key hold enforcement.
  const holdRefusal = await reservePreDispatchApiKeyHold({
    req,
    config,
    logCtx,
    providerName,
    modelId,
    decodedBytes,
    maxOutputTokens,
  });
  if (holdRefusal) {
    addFinalRequestLog(ids.requestId, ids.start, logCtx, holdRefusal.status, {
      terminalStatus: "failed",
      closeReason: "non_stream",
    });
    return geminiError(holdRefusal.status, "API key budget exceeded", holdRefusal.headers.get("retry-after"));
  }

  injectOtlpTraceparent(endpoint.headers, logCtx.otlpSpan?.traceparent);
  const timeoutMs = DEFAULT_DIRECT_TIMEOUT_MS;
  const fetchSignal = AbortSignal.any([req.signal, AbortSignal.timeout(timeoutMs)]);
  const fetcher = (provider as EpxProviderConfig & { fetch?: typeof fetch }).fetch ?? fetch;

  let upstream: Response;
  try {
    upstream = await fetcher(endpoint.url, {
      method: "POST",
      headers: endpoint.headers,
      body: serializedBody,
      signal: fetchSignal,
      redirect: "error",
    });
  } catch {
    if (req.signal.aborted) {
      settleDirectError(ids, logCtx, 499, true, "client_cancel");
      return geminiError(499, "request cancelled");
    }
    settleDirectError(ids, logCtx, 502, true, "upstream_fetch_failed");
    return geminiError(502, "upstream Google request failed");
  }

  if (!upstream.ok) {
    try { await readBoundedResponseBytes(upstream, { maxBytes: 64 * 1024, signal: req.signal }); } catch { /* ignore */ }
    settleDirectError(ids, logCtx, upstream.status, true, `upstream_http_${upstream.status}`);
    return geminiError(upstream.status, "upstream request failed", upstream.headers.get("retry-after"));
  }

  if (method === "streamGenerateContent") {
    if (!upstream.body) {
      settleDirectError(ids, logCtx, 502, true, "empty_upstream_body");
      return geminiError(502, "upstream returned an empty stream");
    }
    const contentType = upstream.headers.get("content-type") ?? (sse ? "text/event-stream" : "application/json");
    const stream = createDirectStreamRelay({
      upstreamBody: upstream.body,
      signal: req.signal,
      ids,
      logCtx,
      inspectUsage: line => tryParseUsageLine(line, extractGeminiUsage),
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": contentType },
    });
  }

  let bodyBytes: Uint8Array<ArrayBuffer>;
  try {
    const read = await readBoundedResponseBytes(upstream, { maxBytes: MAX_DIRECT_NON_STREAM_BYTES, signal: req.signal });
    if (read.oversized) {
      settleDirectError(ids, logCtx, 502, true, "upstream_body_too_large");
      return geminiError(502, "upstream response exceeded safe size limit");
    }
    bodyBytes = read.bytes;
  } catch {
    if (req.signal.aborted) {
      settleDirectError(ids, logCtx, 499, true, "client_cancel");
      return geminiError(499, "request cancelled");
    }
    settleDirectError(ids, logCtx, 502, true, "upstream_read_failed");
    return geminiError(502, "failed reading upstream response");
  }

  try {
    assertJsonNestingDepth(bodyBytes);
    const parsed = JSON.parse(new TextDecoder().decode(bodyBytes));
    const usage = extractGeminiUsage(parsed);
    if (usage) logCtx.usage = usage;
  } catch {
    // Forward raw bytes if upstream returned non-JSON 200; usage stays unset.
  }

  recordFirstOutput(logCtx, ids.start);
  addFinalRequestLog(ids.requestId, ids.start, logCtx, 200, {
    terminalStatus: "completed",
    closeReason: "non_stream",
  });
  return new Response(bodyBytes, {
    status: 200,
    headers: { "content-type": upstream.headers.get("content-type") ?? "application/json" },
  });
}

/**
 * Ollama -> Ollama direct passthrough lane for `adapter: "ollama-native"` providers.
 * Enforces scope, destination policy, outbound hygiene, and `reservePreDispatchApiKeyHold`
 * before any upstream request. Returns `null` when the route should use the translated Chat lane.
 */
export async function tryOllamaDirectPassthrough(params: {
  kind: OllamaKind;
  req: Request;
  originalBody: unknown;
  route: RouteResult;
  config: EpxConfig;
  logCtx: RequestLogContext;
  ids: NativeLogIds;
}): Promise<Response | null> {
  const { kind, req, originalBody, route, config, logCtx, ids } = params;
  const { provider, providerName, modelId } = route;

  if (provider.adapter !== "ollama-native") return null;
  if (config.piiMasking?.enabled === true || config.responseCache?.enabled === true) return null;
  if (!isRec(originalBody)) return null;

  const scope = resolveAdmissionModelScope(config, ids.admission);
  if (!routeAllowedByScope(scope, { providerName, modelId })) {
    markLocalRequestLogRefusal(logCtx, "model_not_allowed");
    settleDirectError(ids, logCtx, 403, false, "model_not_allowed");
    return ollamaError(403, "API key is not permitted to use this model");
  }

  let targetUrl: string;
  try {
    const chatUrl = ollamaNativeChatUrl(provider.baseUrl);
    if (kind === "chat") {
      targetUrl = chatUrl;
    } else {
      const parsed = new URL(chatUrl);
      parsed.pathname = "/api/generate";
      targetUrl = parsed.toString();
    }
  } catch {
    return null;
  }

  logCtx.provider = providerName;
  logCtx.model = modelId;

  const targetProvider = { baseUrl: targetUrl, allowPrivateNetwork: provider.allowPrivateNetwork };
  const cfgErr = providerDestinationConfigError(providerName, targetProvider);
  if (cfgErr) {
    settleDirectError(ids, logCtx, 403, false, "destination_blocked");
    return ollamaError(403, cfgErr);
  }
  const dnsErr = await providerDestinationResolvedError(providerName, targetProvider);
  if (dnsErr) {
    settleDirectError(ids, logCtx, 403, false, "destination_blocked");
    return ollamaError(403, dnsErr);
  }

  const forwardedBody: Rec = { ...(structuredClone(originalBody) as Rec), model: modelId };
  const hygiene = applyOutboundPayloadHygiene(forwardedBody, config, logCtx, {
    skipCacheBreakpoints: true,
    requestHeaders: req.headers,
  });
  if (hygiene.blocked) {
    settleDirectError(ids, logCtx, 400, false, "outbound_secret_blocked");
    return ollamaError(400, OUTBOUND_SECRET_BLOCKED_MESSAGE);
  }

  const serializedBody = JSON.stringify(hygiene.body);
  const decodedBytes = Buffer.byteLength(serializedBody);
  const opts = isRec(hygiene.body) && isRec(hygiene.body.options) ? hygiene.body.options : undefined;
  const maxOutputTokens = typeof opts?.num_predict === "number" && Number.isFinite(opts.num_predict) && opts.num_predict > 0
    ? Math.trunc(opts.num_predict)
    : undefined;

  const holdRefusal = await reservePreDispatchApiKeyHold({
    req,
    config,
    logCtx,
    providerName,
    modelId,
    decodedBytes,
    maxOutputTokens,
  });
  if (holdRefusal) {
    addFinalRequestLog(ids.requestId, ids.start, logCtx, holdRefusal.status, {
      terminalStatus: "failed",
      closeReason: "non_stream",
    });
    return ollamaError(holdRefusal.status, "API key budget exceeded", holdRefusal.headers.get("retry-after"));
  }

  const headers = buildCaseInsensitiveHeaders(provider.headers, { "content-type": "application/json" });
  const apiKey = provider.apiKey?.trim();
  if (apiKey && apiKey !== "N/A" && apiKey !== "ollama") {
    headers.set("authorization", `Bearer ${apiKey}`);
  }
  injectOtlpTraceparent(headers, logCtx.otlpSpan?.traceparent);

  const timeoutMs = DEFAULT_DIRECT_TIMEOUT_MS;
  const fetchSignal = AbortSignal.any([req.signal, AbortSignal.timeout(timeoutMs)]);
  const fetcher = (provider as EpxProviderConfig & { fetch?: typeof fetch }).fetch ?? fetch;

  let upstream: Response;
  try {
    upstream = await fetcher(targetUrl, {
      method: "POST",
      headers,
      body: serializedBody,
      signal: fetchSignal,
      redirect: "error",
    });
  } catch {
    if (req.signal.aborted) {
      settleDirectError(ids, logCtx, 499, true, "client_cancel");
      return ollamaError(499, "request cancelled");
    }
    settleDirectError(ids, logCtx, 502, true, "upstream_fetch_failed");
    return ollamaError(502, "upstream Ollama request failed");
  }

  if (!upstream.ok) {
    try { await readBoundedResponseBytes(upstream, { maxBytes: 64 * 1024, signal: req.signal }); } catch { /* ignore */ }
    settleDirectError(ids, logCtx, upstream.status, true, `upstream_http_${upstream.status}`);
    return ollamaError(upstream.status, "upstream request failed", upstream.headers.get("retry-after"));
  }

  const isStream = forwardedBody.stream !== false;
  if (isStream) {
    if (!upstream.body) {
      settleDirectError(ids, logCtx, 502, true, "empty_upstream_body");
      return ollamaError(502, "upstream returned an empty stream");
    }
    const stream = createDirectStreamRelay({
      upstreamBody: upstream.body,
      signal: req.signal,
      ids,
      logCtx,
      inspectUsage: line => tryParseUsageLine(line, extractOllamaUsage),
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": upstream.headers.get("content-type") ?? "application/x-ndjson" },
    });
  }

  let bodyBytes: Uint8Array<ArrayBuffer>;
  try {
    const read = await readBoundedResponseBytes(upstream, { maxBytes: MAX_DIRECT_NON_STREAM_BYTES, signal: req.signal });
    if (read.oversized) {
      settleDirectError(ids, logCtx, 502, true, "upstream_body_too_large");
      return ollamaError(502, "upstream response exceeded safe size limit");
    }
    bodyBytes = read.bytes;
  } catch {
    if (req.signal.aborted) {
      settleDirectError(ids, logCtx, 499, true, "client_cancel");
      return ollamaError(499, "request cancelled");
    }
    settleDirectError(ids, logCtx, 502, true, "upstream_read_failed");
    return ollamaError(502, "failed reading upstream response");
  }

  try {
    assertJsonNestingDepth(bodyBytes);
    const parsed = JSON.parse(new TextDecoder().decode(bodyBytes));
    const usage = extractOllamaUsage(parsed);
    if (usage) logCtx.usage = usage;
  } catch {
    // Keep raw bytes.
  }

  recordFirstOutput(logCtx, ids.start);
  addFinalRequestLog(ids.requestId, ids.start, logCtx, 200, {
    terminalStatus: "completed",
    closeReason: "non_stream",
  });
  return new Response(bodyBytes, {
    status: 200,
    headers: { "content-type": upstream.headers.get("content-type") ?? "application/json" },
  });
}

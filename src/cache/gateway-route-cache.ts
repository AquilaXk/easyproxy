import type { EpxConfig } from "../types";
import type { DataPlaneAdmission } from "../server/auth-cors";
import { addFinalRequestLog, type RequestLogContext } from "../server/request-log";
import {
  computeResponseCacheKey,
  getCachedGatewayResponse,
  parseResponseCacheDirective,
  putCachedGatewayResponse,
  resolveResponseCachePolicy,
  type CachedGatewayResponse,
} from "./response-cache";

type Rec = Record<string, unknown>;
const isRec = (value: unknown): value is Rec =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// WHY: Replay SSE in 16 KiB slices so cached streams exercise real chunked SSE framing without buffering overhead.
const SSE_REPLAY_CHUNK_BYTES = 16 * 1024;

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
export function buildCachedGatewayReplayResponse(cached: CachedGatewayResponse): Response {
  const headers = new Headers({
    "content-type": cached.contentType,
    "x-epx-cache-status": "HIT",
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

function wrapStreamResponseForCacheCapture(
  response: Response,
  cacheKey: string,
  config: EpxConfig,
): Response {
  const policy = resolveResponseCachePolicy(config.responseCache);
  const body = response.body;
  if (!body) return response;

  const contentType = response.headers.get("content-type") ?? "text/event-stream";
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let overflowed = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  const wrappedStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!reader) reader = body.getReader();
      try {
        const { done, value } = await reader.read();
        if (done) {
          if (!overflowed && totalBytes > 0) {
            const combined = new Uint8Array(totalBytes);
            let offset = 0;
            for (const c of chunks) {
              combined.set(c, offset);
              offset += c.byteLength;
            }
            putCachedGatewayResponse(
              cacheKey,
              { status: 200, contentType, body: combined },
              config.responseCache,
            );
          }
          chunks.length = 0;
          controller.close();
          return;
        }
        if (!overflowed) {
          if (totalBytes + value.byteLength <= policy.maxEntryBytes) {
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
 * exact-match response caching (both non-streaming JSON and SSE stream replay).
 * Preserves tenant isolation, `x-epx-cache: bypass|refresh`, `x-epx-cache-status: HIT|MISS|BYPASS`,
 * and `releaseHoldOnly()` accounting on cache HITs.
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

  // Only inspect JSON bodies when caching is opted in; preserve exact raw bytes for downstream dispatch.
  let rawBytes: ArrayBuffer;
  try {
    rawBytes = await req.arrayBuffer();
  } catch {
    return dispatch(req);
  }
  const makeReplayReq = () => new Request(req.url, {
    method: req.method,
    headers: new Headers(req.headers),
    body: rawBytes.slice(0),
    signal: req.signal,
  });

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(new TextDecoder().decode(rawBytes));
  } catch {
    return dispatch(makeReplayReq());
  }

  if (!isDeterministicInferenceRequest(parsedBody)) {
    return dispatch(makeReplayReq());
  }

  const modelSelector = String(parsedBody.model).trim();
  const tenantId = admission.kind === "configured" ? admission.keyId : admission.kind;
  const cacheKey = computeResponseCacheKey({
    endpoint,
    tenantId,
    credentialMaterial: credentialMaterialFromRequest(req, config, modelSelector),
    providerName: modelSelector.includes("/") ? modelSelector.slice(0, modelSelector.indexOf("/")) : (config.defaultProvider ?? "default"),
    modelId: modelSelector,
    payload: parsedBody,
  });

  if (!cacheKey) {
    return dispatch(makeReplayReq());
  }

  if (directive === "default") {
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
      return buildCachedGatewayReplayResponse(hit);
    }
  }

  const upstreamRes = await dispatch(makeReplayReq());
  if (upstreamRes.status !== 200 || !upstreamRes.body) {
    return upstreamRes;
  }

  const contentType = upstreamRes.headers.get("content-type") ?? "application/json";
  if (contentType.toLowerCase().includes("text/event-stream")) {
    return wrapStreamResponseForCacheCapture(upstreamRes, cacheKey, config);
  }

  const resBuf = await upstreamRes.arrayBuffer();
  const resBytes = new Uint8Array(resBuf);
  if (resBytes.byteLength > 0 && resBytes.byteLength <= policy.maxEntryBytes) {
    putCachedGatewayResponse(
      cacheKey,
      { status: 200, contentType, body: resBytes },
      config.responseCache,
    );
  }
  const headers = new Headers(upstreamRes.headers);
  headers.set("x-epx-cache-status", "MISS");
  return new Response(resBytes, { status: upstreamRes.status, headers });
}

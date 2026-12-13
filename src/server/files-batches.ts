import type { EpxConfig, EpxProviderConfig } from "../types";
import { formatErrorResponse } from "../bridge";
import { inspectAndApplyOutboundSecretGuard } from "../lib/outbound-secret-guard";
import { providerDestinationConfigError, providerDestinationResolvedError } from "../lib/destination-policy";
import { readBoundedResponseBytes } from "../lib/bounded-body";
import { injectOtlpTraceparent } from "../lib/trace-context";
import { isKeyInCooldown } from "../providers/api-key-cooldowns";
import { isProviderApiKeyPaused, ProviderApiKeyPausedError } from "../providers/api-key-pause";
import { resolveCurrentProviderApiKeyTransport } from "../providers/api-key-selection";
import { resolveProviderApiKey } from "../providers/key-store";
import { isRetiredGoogleAntigravity } from "../providers/retired-google-antigravity";
import type { EpxProviderTransport } from "../providers/xai-transport";
import { isOtlpTracingEnabled, startOtlpRequestSpan } from "../telemetry/otlp";
import { classifyUsageClient } from "../usage/client";
import { admissionScopeDenial } from "./admission-model-scope";
import { reservePreDispatchApiKeyHold } from "./api-key-budget-estimate";
import {
  admissionFields,
  isAllowedRequestOrigin,
  resolveApiAuth,
  withCors,
  type RequestPolicyView,
} from "./auth-cors";
import { isDraining } from "./lifecycle";
import { OUTBOUND_SECRET_BLOCKED_MESSAGE } from "./outbound-payload-hygiene";
import { addFinalRequestLog, markLocalRequestLogRefusal, nextRequestLogId, type RequestLogContext } from "./request-log";

// WHY: Bound upload/response buffers for /v1/files and /v1/batches so a single request cannot cause OOM.
const MAX_FILES_BATCHES_BODY_BYTES = 32 * 1024 * 1024;
// WHY: Chunked secret-guard scanning uses 2 MiB chunks with 256-byte overlap so secrets across boundaries never slip through.
const SECRET_SCAN_CHUNK_BYTES = 2 * 1024 * 1024;
const SECRET_SCAN_OVERLAP_BYTES = 256;
const FILES_BATCHES_TIMEOUT_MS = 120_000;
const SAFE_RESOURCE_ID_RE = /^[A-Za-z0-9_.-]{1,128}$/;

export type FilesBatchesRoute =
  | { kind: "files"; subPath: string; methods: readonly string[] }
  | { kind: "batches"; subPath: string; methods: readonly string[] };

/**
 * Strictly classify OpenAI-compatible `/v1/files` and `/v1/batches` routes, rejecting traversal or unknown subpaths.
 */
export function parseFilesBatchesRoute(pathname: string): FilesBatchesRoute | null {
  if (pathname === "/v1/files") return { kind: "files", subPath: "/files", methods: ["GET", "POST"] };
  if (pathname.startsWith("/v1/files/")) {
    const rest = pathname.slice("/v1/files/".length);
    const parts = rest.split("/");
    if (parts.length === 1 && SAFE_RESOURCE_ID_RE.test(parts[0]!)) {
      return { kind: "files", subPath: `/files/${parts[0]}`, methods: ["GET", "DELETE"] };
    }
    if (parts.length === 2 && SAFE_RESOURCE_ID_RE.test(parts[0]!) && parts[1] === "content") {
      return { kind: "files", subPath: `/files/${parts[0]}/content`, methods: ["GET"] };
    }
    return null;
  }
  if (pathname === "/v1/batches") return { kind: "batches", subPath: "/batches", methods: ["GET", "POST"] };
  if (pathname.startsWith("/v1/batches/")) {
    const rest = pathname.slice("/v1/batches/".length);
    const parts = rest.split("/");
    if (parts.length === 1 && SAFE_RESOURCE_ID_RE.test(parts[0]!)) {
      return { kind: "batches", subPath: `/batches/${parts[0]}`, methods: ["GET"] };
    }
    if (parts.length === 2 && SAFE_RESOURCE_ID_RE.test(parts[0]!) && parts[1] === "cancel") {
      return { kind: "batches", subPath: `/batches/${parts[0]}/cancel`, methods: ["POST"] };
    }
    return null;
  }
  return null;
}

function resolveUpstreamProvider(
  req: Request,
  url: URL,
  config: EpxConfig,
): { name: string; provider: EpxProviderConfig } | null {
  const requested = req.headers.get("x-easyproxy-provider")?.trim() || url.searchParams.get("provider")?.trim();
  const candidates = requested
    ? [requested]
    : [
        ...(config.defaultProvider ? [config.defaultProvider] : []),
        ...Object.keys(config.providers),
      ];
  for (const name of candidates) {
    if (isRetiredGoogleAntigravity(name)) continue;
    const provider = config.providers[name];
    if (!provider || provider.disabled === true) continue;
    if (provider.adapter !== "openai-chat" && provider.adapter !== "openai-responses") continue;
    if (provider.authMode === "oauth" || provider.authMode === "forward") continue;
    if (!provider.baseUrl?.trim()) continue;
    return { name, provider };
  }
  return null;
}

function resolvePoolApiKey(providerName: string, provider: EpxProviderConfig): string | undefined {
  const pool = provider.apiKeyPool;
  if (!pool || pool.length === 0 || pool.every(entry => entry.disabled)) return undefined;
  let coolingFallback: string | undefined;
  for (const entry of pool) {
    if (entry.disabled || !entry.key?.trim()) continue;
    const resolved = resolveProviderApiKey(entry.key)?.trim();
    if (!resolved || resolved === "N/A") continue;
    if (!isKeyInCooldown(providerName, entry.id)) return resolved;
    coolingFallback ??= resolved;
  }
  return coolingFallback;
}

function resolveFilesBatchesUpstreamAuth(
  config: EpxConfig,
  providerName: string,
  provider: EpxProviderConfig,
):
  | {
    readonly ok: true;
    readonly apiKey: string | undefined;
    readonly headers: Record<string, string> | undefined;
    readonly fetch?: typeof fetch;
  }
  | { readonly ok: false; readonly status: 403; readonly code: string; readonly message: string } {
  if (isProviderApiKeyPaused(provider)) {
    return {
      ok: false,
      status: 403,
      code: "provider_key_paused",
      message: new ProviderApiKeyPausedError().message,
    };
  }
  const rawRef = provider.apiKey?.trim();
  if (rawRef && rawRef !== "N/A") {
    const resolvedDirect = resolveProviderApiKey(rawRef)?.trim();
    if (!resolvedDirect) {
      return {
        ok: false,
        status: 403,
        code: "provider_key_unavailable",
        message: `API key reference could not be resolved for provider ${providerName}`,
      };
    }
  }
  let transport: EpxProviderTransport | null = null;
  try {
    transport = resolveCurrentProviderApiKeyTransport(config, providerName, provider) as EpxProviderTransport | null;
  } catch {
    transport = null;
  }
  if (transport) {
    const key = transport.apiKey?.trim();
    if (key && key !== "N/A") {
      return { ok: true, apiKey: key, headers: transport.headers, ...(transport.fetch ? { fetch: transport.fetch } : {}) };
    }
  }
  if (!rawRef) {
    const resolvedPoolKey = resolvePoolApiKey(providerName, provider);
    if (resolvedPoolKey) {
      return {
        ok: true,
        apiKey: resolvedPoolKey,
        headers: transport?.headers ?? provider.headers,
        ...(transport?.fetch ? { fetch: transport.fetch } : {}),
      };
    }
  }
  if (provider.keyOptional && (!rawRef || rawRef === "N/A")) {
    return {
      ok: true,
      apiKey: undefined,
      headers: transport?.headers ?? provider.headers,
      ...(transport?.fetch ? { fetch: transport.fetch } : {}),
    };
  }
  return {
    ok: false,
    status: 403,
    code: "provider_key_unavailable",
    message: `no active API key available for provider ${providerName}`,
  };
}

function buildUpstreamEndpointUrl(baseUrl: string, subPath: string, query: URLSearchParams): string {
  const parsed = new URL(baseUrl.trim());
  let path = parsed.pathname.replace(/\/+$/, "");
  if (path.endsWith("/responses")) path = path.slice(0, -"/responses".length);
  else if (path.endsWith("/chat/completions")) path = path.slice(0, -"/chat/completions".length);
  path = path.replace(/\/+$/, "");
  const versioned = /\/v\d+(?:alpha|beta)?$/i.test(path) ? path : `${path}/v1`;
  parsed.pathname = `${versioned}${subPath}`;
  const fwdParams = new URLSearchParams();
  for (const [k, v] of query.entries()) {
    if (k === "provider") continue;
    fwdParams.append(k, v);
  }
  parsed.search = fwdParams.toString();
  return parsed.toString();
}

export async function handleFilesBatchesRoute(
  req: Request,
  url: URL,
  route: FilesBatchesRoute,
  config: EpxConfig,
  policy: RequestPolicyView,
  requestMetricsLogContext: Partial<RequestLogContext>,
  runAdmittedHttpTurn: (
    req: Request,
    policy: RequestPolicyView,
    work: () => Promise<Response>,
    refusalLog?: { requestId: string; start: number; logCtx: RequestLogContext },
  ) => Promise<Response>,
): Promise<Response> {
  if (!route.methods.includes(req.method)) {
    const res = formatErrorResponse(405, "invalid_request_error", `method ${req.method} not allowed`);
    res.headers.set("Allow", route.methods.join(", "));
    return withCors(res, req, policy);
  }
  if (isDraining()) {
    return withCors(formatErrorResponse(503, "server_error", "server is shutting down"), req, policy);
  }
  const admission = resolveApiAuth(req, policy);
  if (!admission) {
    return withCors(formatErrorResponse(401, "authentication_error", "easyproxy API key required"), req, policy);
  }
  if (!isAllowedRequestOrigin(req, policy)) {
    return withCors(formatErrorResponse(403, "origin_rejected", "cross-origin data-plane request blocked"), req, policy);
  }

  const start = Date.now();
  const requestId = nextRequestLogId(start);
  const logCtx: RequestLogContext = {
    model: route.kind === "files" ? "files-api" : "batches-api",
    provider: "unknown",
    ...requestMetricsLogContext,
    client: classifyUsageClient(req.headers),
    ...admissionFields(admission),
    ...(isOtlpTracingEnabled(config)
      ? { otlpSpan: startOtlpRequestSpan(req, config, { method: req.method, pathname: url.pathname, protocol: route.kind }) }
      : {}),
  };

  return runAdmittedHttpTurn(req, policy, async () => {
    const resolved = resolveUpstreamProvider(req, url, config);
    if (!resolved) {
      logCtx.apiKeyBudgetLease?.releaseUnused();
      addFinalRequestLog(requestId, start, logCtx, 400, { closeReason: "non_stream" });
      return withCors(formatErrorResponse(400, "invalid_request_error", "No eligible OpenAI-compatible provider available for files/batches API"), req, policy);
    }

    const scopeDenial = admissionScopeDenial(config, admission, undefined, {
      providerName: resolved.name,
      modelId: undefined,
    });
    if (scopeDenial) {
      markLocalRequestLogRefusal(logCtx, "provider_not_allowed");
      logCtx.apiKeyBudgetLease?.releaseUnused();
      addFinalRequestLog(requestId, start, logCtx, 403, { closeReason: "non_stream" });
      return withCors(scopeDenial, req, policy);
    }

    logCtx.provider = resolved.name;

    let upstreamUrl: string;
    try {
      upstreamUrl = buildUpstreamEndpointUrl(resolved.provider.baseUrl, route.subPath, url.searchParams);
    } catch {
      logCtx.apiKeyBudgetLease?.releaseUnused();
      addFinalRequestLog(requestId, start, logCtx, 400, { closeReason: "non_stream" });
      return withCors(formatErrorResponse(400, "invalid_request_error", "Invalid upstream baseUrl"), req, policy);
    }

    const destProvider = { baseUrl: upstreamUrl, allowPrivateNetwork: resolved.provider.allowPrivateNetwork };
    const cfgErr = providerDestinationConfigError(resolved.name, destProvider);
    if (cfgErr) {
      logCtx.apiKeyBudgetLease?.releaseUnused();
      addFinalRequestLog(requestId, start, logCtx, 403, { closeReason: "non_stream" });
      return withCors(formatErrorResponse(403, "destination_blocked", cfgErr), req, policy);
    }
    const dnsErr = await providerDestinationResolvedError(resolved.name, destProvider);
    if (dnsErr) {
      logCtx.apiKeyBudgetLease?.releaseUnused();
      addFinalRequestLog(requestId, start, logCtx, 403, { closeReason: "non_stream" });
      return withCors(formatErrorResponse(403, "destination_blocked", dnsErr), req, policy);
    }

    const upstreamAuth = resolveFilesBatchesUpstreamAuth(config, resolved.name, resolved.provider);
    if (!upstreamAuth.ok) {
      markLocalRequestLogRefusal(logCtx, upstreamAuth.code);
      logCtx.errorCode = upstreamAuth.code;
      logCtx.apiKeyBudgetLease?.releaseUnused();
      addFinalRequestLog(requestId, start, logCtx, upstreamAuth.status, { closeReason: "non_stream" });
      return withCors(formatErrorResponse(upstreamAuth.status, "permission_error", upstreamAuth.message), req, policy);
    }

    let rawBodyBytes: Uint8Array<ArrayBuffer> | undefined;
    if (req.method === "POST") {
      const declaredLen = Number(req.headers.get("content-length") ?? "");
      if (Number.isFinite(declaredLen) && declaredLen > MAX_FILES_BATCHES_BODY_BYTES) {
        logCtx.apiKeyBudgetLease?.releaseUnused();
        addFinalRequestLog(requestId, start, logCtx, 413, { closeReason: "non_stream" });
        return withCors(formatErrorResponse(413, "invalid_request_error", "Request body exceeds files/batches byte limit"), req, policy);
      }
      try {
        const bodyRead = await readBoundedResponseBytes(req, {
          maxBytes: MAX_FILES_BATCHES_BODY_BYTES,
          signal: req.signal,
        });
        if (bodyRead.oversized) {
          logCtx.apiKeyBudgetLease?.releaseUnused();
          addFinalRequestLog(requestId, start, logCtx, 413, { closeReason: "non_stream" });
          return withCors(formatErrorResponse(413, "invalid_request_error", "Request body exceeds files/batches byte limit"), req, policy);
        }
        rawBodyBytes = bodyRead.bytes;
      } catch {
        logCtx.apiKeyBudgetLease?.releaseUnused();
        addFinalRequestLog(requestId, start, logCtx, req.signal.aborted ? 499 : 400, {
          closeReason: req.signal.aborted ? "client_cancel" : "non_stream",
        });
        return withCors(
          formatErrorResponse(req.signal.aborted ? 499 : 400, "invalid_request_error", req.signal.aborted ? "Request cancelled" : "Failed to read request body"),
          req,
          policy,
        );
      }

      // Outbound secret guard scan across the entire bounded upload (overlapping chunks prevent boundary splits).
      if (config.outboundSecretGuard && config.outboundSecretGuard.mode !== "off" && rawBodyBytes.byteLength > 0) {
        const decoder = new TextDecoder("utf-8", { fatal: false });
        if (config.outboundSecretGuard.mode === "redact" && rawBodyBytes.byteLength <= SECRET_SCAN_CHUNK_BYTES) {
          const textPayload = decoder.decode(rawBodyBytes);
          const guard = inspectAndApplyOutboundSecretGuard({ payload: textPayload }, config.outboundSecretGuard);
          if (guard.blocked) {
            markLocalRequestLogRefusal(logCtx, "outbound_secret_blocked");
            logCtx.apiKeyBudgetLease?.releaseUnused();
            addFinalRequestLog(requestId, start, logCtx, 400, { closeReason: "non_stream" });
            return withCors(formatErrorResponse(400, "invalid_request_error", OUTBOUND_SECRET_BLOCKED_MESSAGE), req, policy);
          }
          if (guard.redactions > 0 && guard.body && typeof (guard.body as { payload?: unknown }).payload === "string") {
            const encoded = new TextEncoder().encode((guard.body as { payload: string }).payload);
            const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
            copy.set(encoded);
            rawBodyBytes = copy;
          }
        } else {
          const step = SECRET_SCAN_CHUNK_BYTES - SECRET_SCAN_OVERLAP_BYTES;
          for (let offset = 0; offset < rawBodyBytes.byteLength; offset += step) {
            const end = Math.min(rawBodyBytes.byteLength, offset + SECRET_SCAN_CHUNK_BYTES);
            const textSample = decoder.decode(rawBodyBytes.subarray(offset, end));
            const guard = inspectAndApplyOutboundSecretGuard({ payload: textSample }, config.outboundSecretGuard);
            if (guard.blocked || (config.outboundSecretGuard.mode === "redact" && guard.redactions > 0)) {
              // Fail-closed if a large (>2 MiB) payload triggers redact mode where byte-offset rewriting could corrupt multipart boundaries.
              markLocalRequestLogRefusal(logCtx, "outbound_secret_blocked");
              logCtx.apiKeyBudgetLease?.releaseUnused();
              addFinalRequestLog(requestId, start, logCtx, 400, { closeReason: "non_stream" });
              return withCors(formatErrorResponse(400, "invalid_request_error", OUTBOUND_SECRET_BLOCKED_MESSAGE), req, policy);
            }
            if (end >= rawBodyBytes.byteLength) break;
          }
        }
      }

      // Mandatory pre-dispatch API key hold on mutating POST operations.
      const holdRefusal = await reservePreDispatchApiKeyHold({
        req,
        config,
        logCtx,
        providerName: resolved.name,
        modelId: logCtx.model,
        decodedBytes: rawBodyBytes.byteLength,
      });
      if (holdRefusal) {
        addFinalRequestLog(requestId, start, logCtx, holdRefusal.status, { closeReason: "non_stream" });
        return withCors(holdRefusal, req, policy);
      }
    }

    const headers = new Headers();
    const resolvedHeaders = upstreamAuth.headers ?? resolved.provider.headers;
    if (resolvedHeaders) {
      for (const [k, v] of Object.entries(resolvedHeaders)) {
        headers.set(k, v);
      }
    }
    const reqContentType = req.headers.get("content-type");
    if (reqContentType) headers.set("content-type", reqContentType);
    if (upstreamAuth.apiKey) {
      headers.set("authorization", `Bearer ${upstreamAuth.apiKey}`);
    }
    injectOtlpTraceparent(headers, logCtx.otlpSpan?.traceparent);

    const fetcher = upstreamAuth.fetch ?? (resolved.provider as EpxProviderTransport).fetch ?? fetch;
    let upstream: Response;
    try {
      upstream = await fetcher(upstreamUrl, {
        method: req.method,
        headers,
        ...(rawBodyBytes !== undefined ? { body: rawBodyBytes } : {}),
        signal: AbortSignal.any([req.signal, AbortSignal.timeout(FILES_BATCHES_TIMEOUT_MS)]),
        redirect: "error",
      });
    } catch {
      logCtx.apiKeyBudgetLease?.releaseHoldOnly();
      addFinalRequestLog(requestId, start, logCtx, req.signal.aborted ? 499 : 502, {
        terminalStatus: "failed",
        closeReason: req.signal.aborted ? "client_cancel" : "non_stream",
      });
      return withCors(
        formatErrorResponse(req.signal.aborted ? 499 : 502, "upstream_error", "Upstream files/batches request failed"),
        req,
        policy,
      );
    }

    let read: Awaited<ReturnType<typeof readBoundedResponseBytes>>;
    try {
      read = await readBoundedResponseBytes(upstream, {
        maxBytes: MAX_FILES_BATCHES_BODY_BYTES,
        signal: req.signal,
      });
    } catch {
      logCtx.apiKeyBudgetLease?.releaseHoldOnly();
      addFinalRequestLog(requestId, start, logCtx, req.signal.aborted ? 499 : 502, {
        terminalStatus: "failed",
        closeReason: req.signal.aborted ? "client_cancel" : "non_stream",
      });
      return withCors(
        formatErrorResponse(req.signal.aborted ? 499 : 502, "upstream_error", "Failed reading upstream files/batches response"),
        req,
        policy,
      );
    }
    if (read.oversized) {
      logCtx.apiKeyBudgetLease?.releaseHoldOnly();
      addFinalRequestLog(requestId, start, logCtx, 502, { terminalStatus: "failed", closeReason: "non_stream" });
      return withCors(formatErrorResponse(502, "upstream_error", "Upstream files/batches response exceeded safe size limit"), req, policy);
    }

    if (!upstream.ok) {
      logCtx.apiKeyBudgetLease?.releaseHoldOnly();
    }
    addFinalRequestLog(requestId, start, logCtx, upstream.status, {
      terminalStatus: upstream.ok ? "completed" : "failed",
      closeReason: "non_stream",
    });

    const outHeaders = new Headers();
    const ct = upstream.headers.get("content-type");
    if (ct) outHeaders.set("content-type", ct);
    const cd = upstream.headers.get("content-disposition");
    if (cd) outHeaders.set("content-disposition", cd);
    outHeaders.set("cache-control", "no-store");
    return withCors(new Response(read.bytes, { status: upstream.status, headers: outHeaders }), req, policy);
  }, { requestId, start, logCtx });
}

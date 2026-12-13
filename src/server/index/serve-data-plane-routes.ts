import type { Server } from "bun";
import type { ServeOptionsContext, ServerIngress } from "./serve-contract";
import { withRequestLogId, withMessagesRequestLogId } from "./startup-warnings";
import type { WsData } from "../ws-bridge";
import { formatErrorResponse } from "../../bridge";
import { isDraining, type ActiveTurnLease } from "../lifecycle";
import {
  addFinalRequestLog,
  httpStatusForRequestLogTerminal,
  nextRequestLogId,
  recordFirstOutput,
  type RequestLogContext,
  type RequestLogEntry,
} from "../request-log";
import { withDeterministicGatewayResponseCache } from "../../cache/gateway-route-cache";
import { responseWithDeferredRequestLog } from "../relay";
import {
  admissionFields,
  isAllowedRequestOrigin,
  isApiAuthRequired,
  resolveApiAuth,
  resolveResponsesApiAuth,
  type RequestPolicyView,
  withCors,
} from "../auth-cors";
import { captureAdmissionPolicy } from "../capture-admission-policy";
import {
  disableResponsesRequestTimeout,
  handleResponses,
  handleResponsesCompact,
} from "../responses";
import { handleClaudeCountTokens, handleClaudeMessages } from "../claude-messages";
import { handleChatCompletions } from "../chat-completions";
import { handleEmbeddings } from "../embeddings";
import { handleRerank } from "../rerank";
import { handleAudioSpeech } from "../audio-speech";
import { handleJsonDataPlaneRoute } from "./data-plane-routes";
import { isOtlpTracingEnabled, startOtlpRequestSpan } from "../../telemetry/otlp";
import { anthropicErrorResponse } from "../../claude/outbound";
import { handleImages } from "../images";
import { handleLive } from "../live";
import { handleAudioTranscriptions } from "../audio-transcriptions";
import { resolveAudioAdmission, TRANSCRIPTION_MODEL } from "../audio-upstream";
import { resolveAudioClient } from "../audio-client";
import { handleExternalLive } from "../audio-live";
import { handleSearch } from "../search";
import { handleContextHistory } from "../context-history";
import { contextEndpoint, contextRelayActivated } from "../../codex/context-compat";
import { classifyUsageClient } from "../../usage/client";
import { reasoningArchiveErrorResponse } from "../responses/reasoning-archive-error";
import { withGrokSessionIdentity } from "../../grok/session-identity";
import { withCallerSessionIdentity } from "../caller-session-identity";

export interface DataPlaneRouteParams {
  req: Request;
  url: URL;
  requestServer: Server<WsData>;
  policy: RequestPolicyView;
  ctx: ServeOptionsContext;
  ingress: ServerIngress;
  admissionOptions: { linkIngress: ReadonlySet<string> | undefined };
  requestMetricsLogContext: Partial<RequestLogContext>;
}

function handleV1ResponsesCompactRoute(p: DataPlaneRouteParams): Promise<Response> | Response {
  const { req, url, requestServer, policy, ctx, requestMetricsLogContext } = p;
  const { config, drainingResponse, runAdmittedHttpTurn } = ctx;
  if (isDraining()) return drainingResponse(req, policy);
  const admission = resolveResponsesApiAuth(req, policy);
  if (!admission) return withCors(formatErrorResponse(401, "authentication_error", "easyproxy API key required"), req, policy);
  if (!isAllowedRequestOrigin(req, policy)) {
    return withCors(formatErrorResponse(403, "origin_rejected", "cross-origin data-plane request blocked"), req, policy);
  }
  const start = Date.now();
  const requestId = nextRequestLogId(start);
  const logCtx: RequestLogContext = {
    model: "unknown",
    provider: "unknown",
    ...requestMetricsLogContext,
    client: classifyUsageClient(req.headers),
    ...admissionFields(admission),
    inboundProtocol: "responses",
    ...(isOtlpTracingEnabled(config) ? { otlpSpan: startOtlpRequestSpan(req, config, { method: req.method, pathname: url.pathname, protocol: "responses" }) } : {}),
  };
  const advisorAdmissionPolicy = captureAdmissionPolicy(config, admission, undefined, { loopbackListener: !isApiAuthRequired(policy) });
  return runAdmittedHttpTurn(req, policy, async turnAdmissionLease => {
    let response: Response;
    try {
      response = await handleResponsesCompact(req, config, logCtx, turnAdmissionLease, admission, {
        advisorAdmissionPolicy,
        onRequestBodyRead: () => disableResponsesRequestTimeout(req, requestServer),
      });
    } catch (error) {
      response = reasoningArchiveErrorResponse(error)
        ?? formatErrorResponse(500, "server_error", "Unexpected compact request failure");
    }
    addFinalRequestLog(requestId, start, logCtx, response.status,
      response.status === 499 ? { closeReason: "client_cancel" } : undefined);
    return withCors(response, req, policy);
  }, { requestId, start, logCtx });
}

function handleV1ImagesRoute(p: DataPlaneRouteParams): Promise<Response> | Response {
  const { req, url, requestServer, policy, ctx, requestMetricsLogContext } = p;
  const { config, drainingResponse, runAdmittedHttpTurn } = ctx;
  disableResponsesRequestTimeout(req, requestServer);
  if (isDraining()) return drainingResponse(req, policy);
  const admission = resolveApiAuth(req, policy);
  if (!admission) return withCors(formatErrorResponse(401, "authentication_error", "easyproxy API key required"), req, policy);
  if (!isAllowedRequestOrigin(req, policy)) {
    return withCors(formatErrorResponse(403, "origin_rejected", "cross-origin data-plane request blocked"), req, policy);
  }
  const start = Date.now();
  const requestId = nextRequestLogId(start);
  const logCtx: RequestLogContext = {
    model: "image_gen",
    provider: "unknown",
    ...requestMetricsLogContext,
    client: classifyUsageClient(req.headers),
    ...admissionFields(admission),
    ...(isOtlpTracingEnabled(config) ? { otlpSpan: startOtlpRequestSpan(req, config, { method: req.method, pathname: url.pathname, protocol: "images" }) } : {}),
  };
  const endpoint = url.pathname.endsWith("/edits") ? "edits" as const : "generations" as const;
  return runAdmittedHttpTurn(req, policy, async turnAdmissionLease => {
    const response = await handleImages(req, config, endpoint, logCtx, turnAdmissionLease, admission);
    addFinalRequestLog(requestId, start, logCtx, response.status, response.status === 499 ? { closeReason: "client_cancel" } : undefined);
    return withCors(response, req, policy);
  }, { requestId, start, logCtx });
}

async function handleV1ArtifactsRoute(p: DataPlaneRouteParams): Promise<Response> {
  const { req, url, policy } = p;
  const admission = resolveApiAuth(req, policy);
  if (!admission) return withCors(formatErrorResponse(401, "authentication_error", "easyproxy API key required"), req, policy);
  if (!isAllowedRequestOrigin(req, policy)) {
    return withCors(formatErrorResponse(403, "origin_rejected", "cross-origin data-plane request blocked"), req, policy);
  }
  let id: string;
  try {
    id = decodeURIComponent(url.pathname.slice("/v1/easyproxy/artifacts/".length));
  } catch {
    return withCors(formatErrorResponse(400, "invalid_request_error", "invalid artifact id encoding"), req, policy);
  }
  const { resolveArtifactPath } = await import("../../images/artifacts");
  const artifactPath = resolveArtifactPath(id);
  if (!artifactPath) return withCors(formatErrorResponse(404, "not_found", "artifact not found"), req, policy);
  const file = Bun.file(artifactPath);
  const ext = artifactPath.split(".").pop()?.toLowerCase();
  const contentType = ext === "png" ? "image/png"
    : ext === "jpg" || ext === "jpeg" ? "image/jpeg"
      : ext === "webp" ? "image/webp"
        : ext === "gif" ? "image/gif"
          : "application/octet-stream";
  return withCors(new Response(file, {
    status: 200,
    headers: {
      "content-type": contentType,
      "cache-control": "private, max-age=3600",
      "x-content-type-options": "nosniff",
    },
  }), req, policy);
}

function handleContextHistoryRoute(p: DataPlaneRouteParams): Promise<Response> | Response {
  const { req, url, policy, ctx, ingress, requestMetricsLogContext } = p;
  const { config, drainingResponse, linkPolicy, runAdmittedHttpTurn } = ctx;
  if (isDraining()) return drainingResponse(req, policy);
  const admission = resolveApiAuth(req, policy);
  if (!admission) return withCors(formatErrorResponse(401, "authentication_error", "easyproxy API key required"), req, policy);
  if (!isAllowedRequestOrigin(req, policy)) {
    return withCors(formatErrorResponse(403, "origin_rejected", "cross-origin data-plane request blocked"), req, policy);
  }
  const start = Date.now();
  const requestId = nextRequestLogId(start);
  const logCtx: RequestLogContext = {
    model: "context_history",
    provider: "unknown",
    ...requestMetricsLogContext,
    client: classifyUsageClient(req.headers),
    ...admissionFields(admission),
    ...(isOtlpTracingEnabled(config) ? { otlpSpan: startOtlpRequestSpan(req, config, { method: req.method, pathname: url.pathname, protocol: "context" }) } : {}),
  };
  return runAdmittedHttpTurn(req, policy, async turnAdmissionLease => {
    const response = await handleContextHistory(
      req, config, logCtx, contextEndpoint(url.pathname)!,
      turnAdmissionLease, admission, () => resolveApiAuth(req, ingress === "hub-link" ? linkPolicy() : policy),
    );
    addFinalRequestLog(requestId, start, logCtx, response.status,
      response.status === 499 ? { closeReason: "client_cancel" } : undefined);
    return withCors(response, req, policy);
  }, { requestId, start, logCtx });
}

function handleV1AlphaSearchRoute(p: DataPlaneRouteParams): Promise<Response> | Response {
  const { req, url, requestServer, policy, ctx, requestMetricsLogContext } = p;
  const { config, drainingResponse, runAdmittedHttpTurn } = ctx;
  disableResponsesRequestTimeout(req, requestServer);
  if (isDraining()) return drainingResponse(req, policy);
  const admission = resolveApiAuth(req, policy);
  if (!admission) return withCors(formatErrorResponse(401, "authentication_error", "easyproxy API key required"), req, policy);
  if (!isAllowedRequestOrigin(req, policy)) {
    return withCors(formatErrorResponse(403, "origin_rejected", "cross-origin data-plane request blocked"), req, policy);
  }
  const start = Date.now();
  const requestId = nextRequestLogId(start);
  const logCtx: RequestLogContext = {
    model: "web_search",
    provider: "unknown",
    ...requestMetricsLogContext,
    client: classifyUsageClient(req.headers),
    ...admissionFields(admission),
    ...(isOtlpTracingEnabled(config) ? { otlpSpan: startOtlpRequestSpan(req, config, { method: req.method, pathname: url.pathname, protocol: "search" }) } : {}),
  };
  return runAdmittedHttpTurn(req, policy, async turnAdmissionLease => {
    const response = await handleSearch(req, config, logCtx, turnAdmissionLease, admission);
    addFinalRequestLog(requestId, start, logCtx, response.status,
      response.status === 499 ? { closeReason: "client_cancel" } : undefined);
    return withCors(response, req, policy);
  }, { requestId, start, logCtx });
}

function handleV1ResponsesPostRoute(p: DataPlaneRouteParams): Promise<Response> | Response {
  const { req, url, requestServer, policy, ctx, requestMetricsLogContext } = p;
  const { config, drainingResponse, runAdmittedHttpTurn } = ctx;
  if (isDraining()) return drainingResponse(req, policy);
  const admission = resolveResponsesApiAuth(req, policy);
  if (!admission) return withCors(formatErrorResponse(401, "authentication_error", "easyproxy API key required"), req, policy);
  if (!isAllowedRequestOrigin(req, policy)) {
    return withCors(formatErrorResponse(403, "origin_rejected", "cross-origin data-plane request blocked"), req, policy);
  }
  const start = Date.now();
  const requestId = nextRequestLogId(start);
  const logCtx: RequestLogContext = {
    model: "unknown",
    provider: "unknown",
    ...requestMetricsLogContext,
    client: classifyUsageClient(req.headers),
    ...admissionFields(admission),
    inboundProtocol: "responses",
    ...(isOtlpTracingEnabled(config) ? { otlpSpan: startOtlpRequestSpan(req, config, { method: req.method, pathname: url.pathname, protocol: "responses" }) } : {}),
  };
  if (req.headers.get("x-easyproxy-grok") === "1") logCtx.surface = "grok";
  let logged = false;
  const finalizeNativePassthroughLog = (
    status: number,
    meta: Pick<RequestLogEntry, "terminalStatus" | "closeReason">,
  ) => {
    if (logged) return;
    logged = true;
    addFinalRequestLog(requestId, start, logCtx, status, meta);
  };
  const sessionReq = withCallerSessionIdentity(withGrokSessionIdentity(req), admission);
  const advisorAdmissionPolicy = captureAdmissionPolicy(config, admission, undefined, { loopbackListener: !isApiAuthRequired(policy) });
  return runAdmittedHttpTurn(sessionReq, policy, async turnAdmissionLease => {
    const response = await withDeterministicGatewayResponseCache({
      endpoint: "/v1/responses",
      req: sessionReq,
      config,
      admission,
      logCtx,
      requestId,
      start,
      dispatch: async effectiveReq => {
        let inner: Response;
        try {
          inner = await handleResponses(effectiveReq, config, logCtx, {
            turnAdmissionLease,
            admission,
            advisorAdmissionPolicy,
            onRequestBodyRead: () => disableResponsesRequestTimeout(req, requestServer),
            abortSignal: req.signal,
            comboSelectionKeepalive: {},
            onFirstOutput: () => recordFirstOutput(logCtx, start),
            onNativePassthroughTerminal: status => {
              finalizeNativePassthroughLog(httpStatusForRequestLogTerminal(status, logCtx), {
                terminalStatus: status,
                closeReason: "terminal",
              });
            },
            onNativePassthroughCancel: () => {
              finalizeNativePassthroughLog(499, { closeReason: "client_cancel" });
            },
          });
        } catch (error) {
          const archiveError = reasoningArchiveErrorResponse(error);
          if (archiveError) return responseWithDeferredRequestLog(archiveError, requestId, start, logCtx);
          finalizeNativePassthroughLog(
            req.signal.aborted ? 499 : 502,
            { closeReason: req.signal.aborted ? "client_cancel" : "non_stream" },
          );
          throw error;
        }
        return responseWithDeferredRequestLog(inner, requestId, start, logCtx);
      },
    });
    return withRequestLogId(withCors(response, req, policy), requestId);
  }, { requestId, start, logCtx });
}

async function handleV1MessagesPostRoute(p: DataPlaneRouteParams): Promise<Response> {
  const { req, url, requestServer, policy, ctx, ingress, requestMetricsLogContext } = p;
  const { config, drainingResponse, runAdmittedHttpTurn } = ctx;
  if (isDraining()) return drainingResponse(req, policy);
  const admission = resolveApiAuth(req, policy);
  if (!admission) {
    return withCors(anthropicErrorResponse(401, "easyproxy API key required", "authentication_error"), req, policy);
  }
  if (!isAllowedRequestOrigin(req, policy)) {
    return withCors(anthropicErrorResponse(403, "cross-origin data-plane request blocked", "permission_error"), req, policy);
  }
  const start = Date.now();
  const requestId = nextRequestLogId(start);
  const logCtx: RequestLogContext = {
    model: "unknown",
    provider: "unknown",
    ...requestMetricsLogContext,
    client: classifyUsageClient(req.headers),
    ...admissionFields(admission),
    inboundProtocol: "messages",
    ...(isOtlpTracingEnabled(config) ? { otlpSpan: startOtlpRequestSpan(req, config, { method: req.method, pathname: url.pathname, protocol: "messages" }) } : {}),
  };
  const sessionReq = withCallerSessionIdentity(req, admission);
  let ownsRequestLog = false;
  const claimRequestLog = (work: (lease: ActiveTurnLease) => Promise<Response>) =>
    (lease: ActiveTurnLease) => { ownsRequestLog = true; return work(lease); };
  const advisorAdmissionPolicy = captureAdmissionPolicy(config, admission, undefined, { loopbackListener: !isApiAuthRequired(policy) });
  const response = await runAdmittedHttpTurn(sessionReq, policy, claimRequestLog(async turnAdmissionLease => withCors(
    await withDeterministicGatewayResponseCache({
      endpoint: "/v1/messages",
      req: sessionReq,
      config,
      admission,
      logCtx,
      requestId,
      start,
      dispatch: effectiveReq => handleClaudeMessages(effectiveReq, config, logCtx, { requestId, start, turnAdmissionLease, admission, advisorAdmissionPolicy, onRequestBodyRead: () => disableResponsesRequestTimeout(req, requestServer) }, policy, { claudeIntercept: ingress === "claude-intercept" }),
    }),
    req,
    policy,
  )), { requestId, start, logCtx, onLogged: () => { ownsRequestLog = true; } });
  if (!ownsRequestLog) {
    logCtx.otlpSpan?.finish({ status: response.status, errorCode: logCtx.errorCode });
  }
  return ownsRequestLog ? withMessagesRequestLogId(response, requestId) : response;
}

async function handleV1ChatCompletionsRoute(p: DataPlaneRouteParams): Promise<Response> {
  const { req, url, requestServer, policy, ctx, requestMetricsLogContext } = p;
  const { config, drainingResponse, runAdmittedHttpTurn } = ctx;
  if (isDraining()) return drainingResponse(req, policy);
  const admission = resolveResponsesApiAuth(req, policy);
  if (!admission) return withCors(formatErrorResponse(401, "authentication_error", "easyproxy API key required"), req, policy);
  if (!isAllowedRequestOrigin(req, policy)) {
    return withCors(formatErrorResponse(403, "origin_rejected", "cross-origin data-plane request blocked"), req, policy);
  }
  const start = Date.now();
  const requestId = nextRequestLogId(start);
  const logCtx: RequestLogContext = {
    model: "unknown",
    provider: "unknown",
    ...requestMetricsLogContext,
    client: classifyUsageClient(req.headers),
    ...admissionFields(admission),
    inboundProtocol: "chat",
    ...(isOtlpTracingEnabled(config) ? { otlpSpan: startOtlpRequestSpan(req, config, { method: req.method, pathname: url.pathname, protocol: "chat" }) } : {}),
  };
  const sessionReq = withCallerSessionIdentity(req, admission);
  let ownsRequestLog = false;
  const advisorAdmissionPolicy = captureAdmissionPolicy(config, admission, undefined, { loopbackListener: !isApiAuthRequired(policy) });
  const response = await runAdmittedHttpTurn(sessionReq, policy, async turnAdmissionLease => {
    ownsRequestLog = true;
    return withCors(
      await withDeterministicGatewayResponseCache({
        endpoint: "/v1/chat/completions",
        req: sessionReq,
        config,
        admission,
        logCtx,
        requestId,
        start,
        dispatch: effectiveReq => handleChatCompletions(effectiveReq, config, logCtx, { requestId, start, turnAdmissionLease, admission, advisorAdmissionPolicy, onRequestBodyRead: () => disableResponsesRequestTimeout(req, requestServer) }),
      }),
      req,
      policy,
    );
  }, { requestId, start, logCtx, onLogged: () => { ownsRequestLog = true; } });
  if (!ownsRequestLog) {
    logCtx.otlpSpan?.finish({ status: response.status, errorCode: logCtx.errorCode });
  }
  return ownsRequestLog ? withRequestLogId(response, requestId) : response;
}

function handleV1AudioTranscriptionsRoute(p: DataPlaneRouteParams): Promise<Response> | Response {
  const { req, url, requestServer, policy, ctx, admissionOptions, requestMetricsLogContext } = p;
  const { config, drainingResponse, runAdmittedHttpTurn } = ctx;
  disableResponsesRequestTimeout(req, requestServer);
  if (isDraining()) return drainingResponse(req, policy);
  const admission = resolveAudioAdmission(req.headers, config, admissionOptions);
  if (!admission) return withCors(formatErrorResponse(401, "authentication_error", "easyproxy API key required"), req, policy);
  if (!isAllowedRequestOrigin(req, policy)) {
    return withCors(formatErrorResponse(403, "origin_rejected", "cross-origin audio request blocked"), req, policy);
  }
  const start = Date.now();
  const requestId = nextRequestLogId(start);
  const logCtx: RequestLogContext = {
    model: TRANSCRIPTION_MODEL,
    provider: "unknown",
    ...requestMetricsLogContext,
    client: classifyUsageClient(req.headers),
    ...admissionFields(admission),
    ...(isOtlpTracingEnabled(config) ? { otlpSpan: startOtlpRequestSpan(req, config, { method: req.method, pathname: url.pathname, protocol: "audio" }) } : {}),
  };
  return runAdmittedHttpTurn(req, policy, async lease => {
    const response = await handleAudioTranscriptions(req, config, logCtx, admission, lease);
    addFinalRequestLog(requestId, start, logCtx, response.status);
    return withCors(response, req, policy);
  }, { requestId, start, logCtx });
}

function handleV1LivePostRoute(p: DataPlaneRouteParams): Promise<Response> | Response {
  const { req, url, requestServer, policy, ctx, admissionOptions, requestMetricsLogContext } = p;
  const { config, drainingResponse, liveCallBindings, runAdmittedHttpTurn } = ctx;
  disableResponsesRequestTimeout(req, requestServer);
  if (isDraining()) return drainingResponse(req, policy);
  const audioClient = resolveAudioClient(req, config, false, admissionOptions);
  if (audioClient instanceof Response) return withCors(audioClient, req, policy);
  const admission = audioClient?.admission ?? resolveApiAuth(req, policy);
  if (!admission) return withCors(formatErrorResponse(401, "authentication_error", "easyproxy API key required"), req, policy);
  if (!isAllowedRequestOrigin(req, policy)) {
    return withCors(formatErrorResponse(403, "origin_rejected", "cross-origin data-plane request blocked"), req, policy);
  }
  const start = Date.now();
  const requestId = nextRequestLogId(start);
  const logCtx: RequestLogContext = {
    model: "gpt-live",
    provider: "unknown",
    ...requestMetricsLogContext,
    client: classifyUsageClient(req.headers),
    ...admissionFields(admission),
    ...(isOtlpTracingEnabled(config) ? { otlpSpan: startOtlpRequestSpan(req, config, { method: req.method, pathname: url.pathname, protocol: "live" }) } : {}),
  };
  return runAdmittedHttpTurn(req, policy, async turnAdmissionLease => {
    const response = audioClient
      ? await handleExternalLive(req, config, logCtx, { client: audioClient, lease: turnAdmissionLease, bindings: liveCallBindings })
      : await handleLive(req, config, logCtx, turnAdmissionLease, admission);
    addFinalRequestLog(
      requestId, start, logCtx, response.status,
      response.status === 499 ? { closeReason: "client_cancel" } : undefined,
    );
    return withCors(response, req, policy);
  }, { requestId, start, logCtx });
}

export async function dispatchDataPlaneHttpRoute(p: DataPlaneRouteParams): Promise<Response | undefined> {
  const { req, url, requestServer, policy, ctx, ingress, requestMetricsLogContext } = p;
  const { config, drainingResponse, runAdmittedHttpTurn } = ctx;

  if (url.pathname === "/v1/responses/compact" && req.method === "POST") return handleV1ResponsesCompactRoute(p);
  if (req.method === "POST" && (url.pathname === "/v1/images/generations" || url.pathname === "/v1/images/edits")) {
    return handleV1ImagesRoute(p);
  }
  if (req.method === "GET" && url.pathname.startsWith("/v1/easyproxy/artifacts/")) return handleV1ArtifactsRoute(p);
  if (contextEndpoint(url.pathname) !== undefined && req.method === "POST" && contextRelayActivated()) {
    return handleContextHistoryRoute(p);
  }
  if (url.pathname === "/v1/alpha/search" && req.method === "POST") return handleV1AlphaSearchRoute(p);
  if (url.pathname === "/v1/responses" && req.method === "POST") return handleV1ResponsesPostRoute(p);
  if (url.pathname === "/v1/messages/count_tokens" && req.method === "POST") {
    if (isDraining()) return drainingResponse(req, policy);
    const admission = resolveApiAuth(req, policy);
    if (!admission) {
      return withCors(anthropicErrorResponse(401, "easyproxy API key required", "authentication_error"), req, policy);
    }
    if (!isAllowedRequestOrigin(req, policy)) {
      return withCors(anthropicErrorResponse(403, "cross-origin data-plane request blocked", "permission_error"), req, policy);
    }
    return runAdmittedHttpTurn(req, policy, async () => withCors(
      await handleClaudeCountTokens(req, config, policy, { claudeIntercept: ingress === "claude-intercept" }),
      req,
      policy,
    ));
  }
  if (url.pathname === "/v1/messages" && req.method === "POST") return handleV1MessagesPostRoute(p);
  if (url.pathname === "/v1/chat/completions" && req.method === "POST") return handleV1ChatCompletionsRoute(p);
  if (url.pathname === "/v1/files" || url.pathname.startsWith("/v1/files/") || url.pathname === "/v1/batches" || url.pathname.startsWith("/v1/batches/")) {
    const { handleFilesBatchesRoute, parseFilesBatchesRoute } = await import("../files-batches");
    const fbRoute = parseFilesBatchesRoute(url.pathname);
    if (fbRoute) {
      return handleFilesBatchesRoute(req, url, fbRoute, config, policy, requestMetricsLogContext, runAdmittedHttpTurn);
    }
  }
  if ((url.pathname === "/v1/embeddings" || url.pathname === "/v1/rerank" || url.pathname === "/v1/audio/speech") && req.method === "POST") {
    const isRerank = url.pathname === "/v1/rerank";
    const isSpeech = url.pathname === "/v1/audio/speech";
    return handleJsonDataPlaneRoute({
      req,
      url,
      config,
      policy,
      isDraining,
      drainingResponse,
      nextRequestLogId,
      requestMetricsLogContext,
      runAdmittedHttpTurn,
      withRequestLogId,
      disableResponsesRequestTimeout: r => disableResponsesRequestTimeout(r, requestServer),
      protocol: isRerank ? "rerank" : isSpeech ? "audio" : "embeddings",
      originBlockedMessage: isSpeech ? "cross-origin audio request blocked" : "cross-origin data-plane request blocked",
      handler: isRerank ? handleRerank : isSpeech ? handleAudioSpeech : handleEmbeddings,
    });
  }
  if (url.pathname === "/v1/audio/transcriptions" && req.method === "POST") return handleV1AudioTranscriptionsRoute(p);
  if (req.method === "POST" && (url.pathname === "/v1/live" || url.pathname === "/v1/realtime/calls")) {
    return handleV1LivePostRoute(p);
  }
  return undefined;
}

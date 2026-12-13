import type { Server } from "bun";
import type { ServeOptionsContext, ServerIngress } from "./serve-contract";
import { REMOTE_WORKSPACE_PAIRING_BODY_LIMIT, readBoundedRequestText } from "./bounded-request";
import {
  LIVE_SIDEBAND_UPSTREAM_OPEN_TIMEOUT_MS,
  closeLiveSidebandBeforeUpgrade,
  openLiveSidebandUpstream,
} from "./live-sideband";
import { remoteWorkspaceEnabled } from "../../remote-control/workspace-activation";
import {
  buildResponsesWsData,
  selectForwardHeaders,
  type WsData,
} from "../ws-bridge";
import { websocketsEnabled } from "../../config";
import { tryReserveCodexWebSocket } from "../../codex/websocket-registry";
import { formatErrorResponse } from "../../bridge";
import {
  isDraining,
  registerTurn,
  tryAdmitTurn,
  unregisterTurn,
} from "../lifecycle";
import {
  addFinalRequestLog,
  nextRequestLogId,
  type RequestLogContext,
  type RequestLogEntry,
} from "../request-log";
import { sessionLaneIdFromRequest } from "../request-log-conversation";
import { mintConnectionReplayScope, releaseConnectionReplayScope } from "../../responses/state/connection-scope";
import {
  admissionFields,
  isAllowedRequestOrigin,
  isApiAuthRequired,
  resolveApiAuth,
  resolveContextPrincipal,
  resolveFilteredReplayPrincipal,
  resolveResponsesApiAuth,
  type RequestPolicyView,
  withCors,
} from "../auth-cors";
import { isOtlpTracingEnabled, startOtlpRequestSpan } from "../../telemetry/otlp";
import {
  parseLiveSidebandTarget,
  resolveLiveSidebandUpgrade,
} from "../live";
import { resolveAudioClient } from "../audio-client";
import { resolveDictationSocket } from "../audio-dictation";
import { resolveExternalLiveSocket } from "../audio-live";
import { EXTERNAL_CALL_PREFIX } from "../live-call-bindings";
import { clearableDeadline } from "../../lib/abort";
import { classifyUsageClient } from "../../usage/client";
import { classifyRequestPeer } from "../../lib/request-peer-scope";

export async function handleRemoteWorkspacePairRoute(
  req: Request,
  requestServer: Server<WsData>,
  ctx: ServeOptionsContext,
  ingress: ServerIngress,
): Promise<Response> {
  const { config, deps, loadRemoteWorkspaceRuntime } = ctx;
  if (!remoteWorkspaceEnabled(config)) {
    return Response.json({ error: "Remote Workspace is not enabled on this EasyProxy instance." }, { status: 404 });
  }
  if (req.headers.get("origin") !== null) {
    return Response.json({ error: "Remote Workspace device pairing does not accept browser-origin requests." }, {
      status: 403,
      headers: { "cache-control": "no-store" },
    });
  }
  const [{ remoteWorkspaceHubForConfig }, { RemoteWorkspacePairingRateLimitError }] = await Promise.all([
    loadRemoteWorkspaceRuntime(),
    import("../../remote-control/workspace-hub"),
  ]);
  if (ctx.remoteWorkspaceStopping) return Response.json({ error: "Remote Workspace is stopping." }, { status: 503 });
  const hub = deps.managementApi?.remoteWorkspaceHub ?? remoteWorkspaceHubForConfig(config);
  const peer = requestServer.requestIP(req)?.address ?? "unknown";
  const pairingSource = `${ingress}:${peer}`;
  const rateLimitResponse = (error: unknown): Response | null => {
    if (!(error instanceof RemoteWorkspacePairingRateLimitError)) return null;
    return Response.json({ error: "Remote Workspace pairing is temporarily rate limited." }, {
      status: 429,
      headers: {
        "cache-control": "no-store",
        "retry-after": String(error.retryAfterSeconds),
      },
    });
  };
  try {
    hub.assertPairingSourceAllowed(pairingSource);
  } catch (error) {
    const limited = rateLimitResponse(error);
    if (limited) return limited;
    throw error;
  }
  const declaredLength = Number(req.headers.get("content-length") ?? "0");
  if (!Number.isFinite(declaredLength) || declaredLength > REMOTE_WORKSPACE_PAIRING_BODY_LIMIT) {
    return Response.json({ error: "Remote Workspace pairing body is too large." }, { status: 413 });
  }
  const text = await readBoundedRequestText(req, REMOTE_WORKSPACE_PAIRING_BODY_LIMIT);
  if (text === null) return Response.json({ error: "Remote Workspace pairing body is too large." }, { status: 413 });
  if (ctx.remoteWorkspaceStopping) return Response.json({ error: "Remote Workspace is stopping." }, { status: 503 });
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return Response.json({ error: "Invalid Remote Workspace pairing request." }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return Response.json({ error: "Invalid Remote Workspace pairing request." }, { status: 400 });
  }
  const record = body as Record<string, unknown>;
  const required = ["code", "name", "platform", "publicKey", "roots"];
  const allowed = new Set([...required, "capabilities"]);
  if (required.some(key => !Object.hasOwn(record, key))
    || Object.keys(record).some(key => !allowed.has(key))) {
    return Response.json({ error: "Invalid Remote Workspace pairing request." }, { status: 400 });
  }
  try {
    const paired = hub.pairDevice(record, pairingSource);
    return Response.json(paired, { status: 201, headers: { "cache-control": "no-store" } });
  } catch (error) {
    const limited = rateLimitResponse(error);
    if (limited) return limited;
    const message = error instanceof Error ? error.message : "Remote Workspace pairing failed.";
    const conflict = /already in use|limit reached/i.test(message);
    return Response.json({ error: message }, {
      status: conflict ? 409 : 401,
      headers: { "cache-control": "no-store" },
    });
  }
}

export async function handleRemoteWorkspaceAgentUpgrade(
  req: Request,
  requestServer: Server<WsData>,
  ctx: ServeOptionsContext,
): Promise<Response> {
  const { config, deps, loadRemoteWorkspaceRuntime } = ctx;
  if (!remoteWorkspaceEnabled(config) || req.headers.get("origin") !== null) {
    return Response.json({ error: "Remote Workspace agent upgrade refused." }, { status: 403 });
  }
  const authorization = req.headers.get("authorization") ?? "";
  const match = /^Bearer (epxrw_[A-Za-z0-9_-]{43})$/.exec(authorization);
  if (!match) return Response.json({ error: "Remote Workspace device authentication required." }, { status: 401 });
  const { remoteWorkspaceHubForConfig } = await loadRemoteWorkspaceRuntime();
  const { RemoteWorkspaceHubAgentConnection } = await import("../../remote-control/workspace-agent-connection");
  if (ctx.remoteWorkspaceStopping) return Response.json({ error: "Remote Workspace is stopping." }, { status: 503 });
  const hub = deps.managementApi?.remoteWorkspaceHub ?? remoteWorkspaceHubForConfig(config);
  const device = hub.authenticateDeviceToken(match[1]!);
  if (!device) return Response.json({ error: "Remote Workspace device authentication failed." }, { status: 401 });
  const upgraded = requestServer.upgrade(req, {
    data: {
      kind: "remote-workspace-agent",
      remoteWorkspaceOpen: socket => {
        const connection = new RemoteWorkspaceHubAgentConnection({
          deviceId: device.id,
          devicePublicKey: device.publicKey,
          hubIdentity: hub.identity(),
          capabilities: device.capabilities,
          onCapabilities: capabilities => hub.updateDeviceCapabilities(device.id, capabilities),
          socket: {
            send: value => {
              if (socket.send(value) === 0) throw new Error("remote workspace socket send dropped");
            },
            close: (code, reason) => socket.close(code, reason),
          },
        });
        hub.attachConnection(device.id, connection);
        socket.data.remoteWorkspaceClose = () => hub.detachConnection(device.id, connection);
        return connection;
      },
    } satisfies WsData,
  });
  return upgraded
    ? undefined as unknown as Response
    : Response.json({ error: "Remote Workspace WebSocket upgrade failed." }, { status: 426 });
}

export function handleResponsesWebSocketUpgrade(
  req: Request,
  requestServer: Server<WsData>,
  policy: RequestPolicyView,
  ctx: ServeOptionsContext,
  ingress: ServerIngress,
): Response {
  const { config, drainingResponse, serverBusyResponse } = ctx;
  if (isDraining()) return drainingResponse(req, policy);
  const admission = resolveResponsesApiAuth(req, policy);
  if (!admission) {
    return withCors(formatErrorResponse(401, "authentication_error", "easyproxy API key required"), req, policy);
  }
  if (!isAllowedRequestOrigin(req, policy)) {
    return withCors(formatErrorResponse(403, "origin_rejected", "WebSocket upgrade blocked: non-local Origin"), req, policy);
  }
  if (!websocketsEnabled(config)) {
    return withCors(formatErrorResponse(426, "upgrade_required", "Responses WebSocket transport is disabled; use HTTP"), req, policy);
  }
  const websocketLease = tryReserveCodexWebSocket();
  if (!websocketLease) return serverBusyResponse(req, "Codex WebSockets", policy);
  const forwardHeaders = selectForwardHeaders(req.headers);
  const replayPrincipal = resolveFilteredReplayPrincipal(req, config, admission, forwardHeaders);
  const replayScope = admission.kind === "loopback" && resolveContextPrincipal(req, config, admission) === undefined
    ? mintConnectionReplayScope(req.headers.get("thread-id") ?? undefined)
    : undefined;
  if (requestServer.upgrade(req, {
    data: {
      ...buildResponsesWsData(
        forwardHeaders,
        admission,
        websocketLease,
        sessionLaneIdFromRequest(req.headers),
        classifyUsageClient(req.headers),
        replayPrincipal,
        replayScope,
      ),
      peerLocal: classifyRequestPeer(ingress, requestServer.requestIP?.(req)?.address, config.dashboardTrustedProxy, req.headers).local,
      loopbackListener: !isApiAuthRequired(policy),
    },
  })) return undefined as unknown as Response;
  releaseConnectionReplayScope(replayScope);
  websocketLease.release();
  return withCors(formatErrorResponse(426, "upgrade_required", "WebSocket upgrade failed"), req, policy);
}

export async function handleLiveSidebandWebSocketUpgrade(params: {
  req: Request;
  url: URL;
  requestServer: Server<WsData>;
  policy: RequestPolicyView;
  ctx: ServeOptionsContext;
  admissionOptions: { linkIngress: ReadonlySet<string> | undefined };
  requestMetricsLogContext: Partial<RequestLogContext>;
  liveSidebandTarget: ReturnType<typeof parseLiveSidebandTarget>;
  dictationSocket: boolean;
}): Promise<Response> {
  const {
    req, url, requestServer, policy, ctx, admissionOptions,
    requestMetricsLogContext, liveSidebandTarget, dictationSocket,
  } = params;
  const { config, deps, drainingResponse, liveCallBindings, serverBusyResponse } = ctx;
  if (isDraining()) return drainingResponse(req, policy);
  const audioClient = resolveAudioClient(req, config, dictationSocket, admissionOptions);
  if (audioClient instanceof Response) return withCors(audioClient, req, policy);
  if (!audioClient && liveSidebandTarget && "callId" in liveSidebandTarget
    && liveSidebandTarget.callId.startsWith(EXTERNAL_CALL_PREFIX)) {
    return withCors(formatErrorResponse(401, "authentication_error", "Live call requires its creator API key"), req, policy);
  }
  const admission = audioClient?.admission ?? resolveApiAuth(req, policy);
  if (!admission) return withCors(formatErrorResponse(401, "authentication_error", "easyproxy API key required"), req, policy);
  if (!isAllowedRequestOrigin(req, policy)) {
    return withCors(formatErrorResponse(403, "origin_rejected", "WebSocket upgrade blocked: non-local Origin"), req, policy);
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
  let liveRequestFinalized = false;
  const finalizeLiveRequest = (
    status: number,
    meta?: Pick<RequestLogEntry, "terminalStatus" | "closeReason">,
  ): void => {
    if (liveRequestFinalized) return;
    liveRequestFinalized = true;
    addFinalRequestLog(requestId, start, logCtx, status, meta);
  };
  const turnAdmissionLease = tryAdmitTurn(sessionLaneIdFromRequest(req.headers));
  if (!turnAdmissionLease) {
    finalizeLiveRequest(503);
    return serverBusyResponse(req, "active turns", policy);
  }
  const audioController = audioClient ? new AbortController() : undefined;
  if (audioController) registerTurn(audioController, turnAdmissionLease);
  const acquisition = audioController
    ? clearableDeadline(120_000, AbortSignal.any([req.signal, audioController.signal]))
    : undefined;
  const detachClientAbort = turnAdmissionLease.bindAbortSignal(req.signal);
  const releaseAcquisition = () => {
    detachClientAbort();
    acquisition?.clear();
    if (audioController) unregisterTurn(audioController);
    else turnAdmissionLease.release();
  };

  let resolved;
  try {
    resolved = dictationSocket && audioClient
      ? await resolveDictationSocket(audioClient, config, logCtx, turnAdmissionLease, acquisition?.signal)
      : liveSidebandTarget && audioClient
        ? await resolveExternalLiveSocket(audioClient, config, logCtx, liveSidebandTarget, { lease: turnAdmissionLease, bindings: liveCallBindings, signal: acquisition?.signal })
        : liveSidebandTarget
          ? await resolveLiveSidebandUpgrade(req, config, logCtx, liveSidebandTarget, turnAdmissionLease, admission)
          : formatErrorResponse(401, "authentication_error", "easyproxy API key required");
  } catch (error) {
    try { releaseAcquisition(); }
    finally {
      finalizeLiveRequest(req.signal.aborted ? 499 : 500,
        req.signal.aborted ? { closeReason: "client_cancel" } : undefined);
    }
    throw error;
  }
  if (acquisition?.signal.aborted) {
    const status = req.signal.aborted ? 499 : acquisition.didExpire() ? 504 : 503;
    try { if (!(resolved instanceof Response) && "finish" in resolved) resolved.finish(); }
    finally {
      try { releaseAcquisition(); }
      finally { finalizeLiveRequest(status, status === 499 ? { closeReason: "client_cancel" } : undefined); }
    }
    return withCors(formatErrorResponse(status,
      "upstream_error", acquisition.didExpire() ? "Audio connection timed out" : "Audio connection canceled"), req, policy);
  }
  if (resolved instanceof Response) {
    releaseAcquisition();
    finalizeLiveRequest(resolved.status);
    return withCors(resolved, req, policy);
  }

  const audio = "finish" in resolved ? resolved : undefined;
  const finish = audio ? (outcome?: number | "timeout" | "connect_error") => {
    try { audio.finish(outcome); }
    finally { releaseAcquisition(); }
  } : undefined;
  const discardUpgrade = () => {
    if (finish) finish();
    else releaseAcquisition();
  };
  if (req.signal.aborted) {
    try { discardUpgrade(); }
    finally { finalizeLiveRequest(499, { closeReason: "client_cancel" }); }
    return withCors(formatErrorResponse(499, "client_closed_request", "Audio connection canceled"), req, policy);
  }
  detachClientAbort();
  const upstreamHandshake = await openLiveSidebandUpstream(
    resolved.upstreamWsUrl,
    resolved.headers,
    (socketUrl, socketHeaders) => (deps.liveSidebandWebSocketFactory ?? ((u, h, protocols) => (
      new WebSocket(u, { headers: h, protocols } as unknown as string[])
    )))(socketUrl, socketHeaders, audio?.protocols),
    LIVE_SIDEBAND_UPSTREAM_OPEN_TIMEOUT_MS,
    req.signal,
  );
  if (!upstreamHandshake.ok) {
    if (upstreamHandshake.socket) closeLiveSidebandBeforeUpgrade(upstreamHandshake.socket, () => discardUpgrade());
    else discardUpgrade();
    finalizeLiveRequest(upstreamHandshake.status,
      upstreamHandshake.status === 499 ? { closeReason: "client_cancel" } : undefined);
    console.error("[live] sideband upstream handshake failed: " + upstreamHandshake.message);
    return withCors(
      formatErrorResponse(upstreamHandshake.status, upstreamHandshake.code, upstreamHandshake.message),
      req,
      policy,
    );
  }
  const handoffFailure = upstreamHandshake.handoff.failure();
  if (handoffFailure || upstreamHandshake.socket.readyState !== WebSocket.OPEN) {
    closeLiveSidebandBeforeUpgrade(upstreamHandshake.socket, () => discardUpgrade());
    const failure = handoffFailure ?? {
      status: 502,
      code: "upstream_error",
      message: "voice upstream closed before client upgrade",
    };
    finalizeLiveRequest(failure.status);
    return withCors(formatErrorResponse(failure.status, failure.code, failure.message), req, policy);
  }

  let upgraded = false;
  try {
    upgraded = requestServer.upgrade(req, {
      ...(audioClient?.protocol ? { headers: { "sec-websocket-protocol": audioClient.protocol } } : {}),
      data: {
        kind: "live-sideband",
        authContext: resolved.authContext,
        liveUpstream: upstreamHandshake.socket,
        liveUpstreamUrl: resolved.upstreamWsUrl,
        liveUpstreamHeaders: resolved.headers,
        liveUpstreamHandoff: upstreamHandshake.handoff,
        admission,
        liveUpstreamProtocols: audio?.protocols,
        liveValidateFrame: audio?.validateFrame,
        liveMaxSessionMs: audio?.maxSessionMs,
        liveFinalizationMs: audio?.finalizationMs,
        liveFinish: finish,
        liveAbortSignal: audioController?.signal,
        livePending: [],
        livePendingBytes: 0,
        liveOpened: true,
        liveTurnAdmissionLease: turnAdmissionLease,
      } satisfies WsData,
    });
  } catch {
    try { upstreamHandshake.handoff.take(); } catch { /* ignore */ }
    closeLiveSidebandBeforeUpgrade(upstreamHandshake.socket, () => discardUpgrade());
    finalizeLiveRequest(502);
    return withCors(formatErrorResponse(502, "upstream_error", "Audio WebSocket upgrade failed"), req, policy);
  }
  if (upgraded) {
    acquisition?.clear();
    finalizeLiveRequest(101);
    return undefined as unknown as Response;
  }
  try { upstreamHandshake.handoff.take(); } catch { /* ignore */ }
  closeLiveSidebandBeforeUpgrade(upstreamHandshake.socket, () => discardUpgrade());
  finalizeLiveRequest(426);
  return withCors(formatErrorResponse(426, "upgrade_required", "WebSocket upgrade failed"), req, policy);
}

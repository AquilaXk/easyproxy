import { messagesUnknownEndpointMessage } from "../../lib/messages-error-body";
import type { Server, ServerWebSocket } from "bun";
import {
  claudeInterceptRouteAllowed,
  trustedLoopbackForIngress,
  type ServeOptionsContext,
} from "./serve-contract";
import { handleCatalogRoute, handleHubStateRoute } from "./hub-catalog-routes";
import { handleModelsListingRoute } from "./models-route";
import { withDeterministicGatewayResponseCache } from "../../cache/gateway-route-cache";
import { isLinkManagementPath } from "../../link/management-routes";
import { takeRouteProof } from "../../link/route-proof";
import {
  GUI_PAIRING_EXCHANGE_BODY_LIMIT,
  REMOTE_WORKSPACE_PAIRING_BODY_LIMIT,
  readBoundedRequestText,
} from "./bounded-request";
import {
  LIVE_SIDEBAND_UPSTREAM_OPEN_TIMEOUT_MS,
  MAX_WS_FRAME_BYTES,
  WEBSOCKET_IDLE_TIMEOUT_SECONDS,
  attachLiveSidebandUpstream,
  closeLiveSideband,
  closeLiveSidebandBeforeUpgrade,
  enqueueLiveSidebandPendingFrame,
  exceedsLiveSidebandFrameByteLimit,
  openLiveSidebandUpstream,
  sendUpstreamFrame,
  webSocketFrameBytes,
} from "./live-sideband";
import {
  withRequestLogId,
  withMessagesRequestLogId,
} from "./startup-warnings";

import { remoteWorkspaceEnabled } from "../../remote-control/workspace-activation";
import { markActivity } from "../../lib/sidecar-tracker";
import {
  buildWarmupCompletionFrames,
  buildWsErrorFrame,
  selectForwardHeaders,
  sendJsonFrame,
  buildResponsesWsData,
  sendResponseToWebSocket,
  sendTextFrame,
  type WsData,
} from "../ws-bridge";
import { websocketsEnabled } from "../../config";
import { metricsExportEnabled } from "../../config/feature-flags";
import {
  registerCodexWebSocket,
  tryReserveCodexWebSocket,
  unregisterCodexWebSocket,
  updateCodexWebSocketAuthContext,
} from "../../codex/websocket-registry";
import {
  rootFallbackPayload,
  serveGuiFile,
  serveSessionBootstrap,
} from "../gui-static";
import {
  formatErrorResponse,
  type ResponsesTerminalStatus,
} from "../../bridge";
import {
  isDraining,
  registerTurn,
  tryAdmitTurn,
  unregisterTurn,
  type ActiveTurnLease,
} from "../lifecycle";
import {
  addFinalRequestLog,
  httpStatusForRequestLogTerminal,
  inspectResponseLogSsePayload,
  nextRequestLogId,
  recordFirstOutput,
  type RequestLogContext,
  type RequestLogEntry,
} from "../request-log";
import { sessionLaneIdFromRequest } from "../request-log-conversation";
import { mintConnectionReplayScope, releaseConnectionReplayScope } from "../../responses/state/connection-scope";
import { responseWithDeferredRequestLog } from "../relay";
import { getOutboundHygieneStats } from "../outbound-payload-hygiene";
import { getActiveTurnCount } from "../lifecycle";
import { createRequestMetricsOwner } from "../request-metrics";
import { cachedKiroQuotaMetricRows } from "../../providers/kiro-quota-metrics";
import {
  corsHeaders,
  managementCorsHeaders,
  isAllowedRequestOrigin,
  isAllowedManagementOrigin,
  isApiAuthRequired,
  isLoopbackHostname,
  markDashboardProxyPeer,
  markTrustedHubManagementRequest,
  jsonResponse,
  admissionFields,
  resolveApiAuth,
  resolveResponsesApiAuth,
  resolveFilteredReplayPrincipal,
  resolveContextPrincipal,
  type RequestPolicyView,
  withCors,
  withManagementCors,
} from "../auth-cors";
import { managementSessionIssuance } from "../management-auth";
import { captureAdmissionPolicy } from "../capture-admission-policy";
import {
  disableResponsesRequestTimeout,
  handleResponses,
  handleResponsesCompact,
} from "../responses";
import {
  handleClaudeCountTokens,
  handleClaudeMessages,
} from "../claude-messages";
import { handleChatCompletions } from "../chat-completions";
import { handleEmbeddings } from "../embeddings";
import { handleRerank } from "../rerank";
import { handleAudioSpeech } from "../audio-speech";
import { handleJsonDataPlaneRoute } from "./data-plane-routes";
import { isOtlpTracingEnabled, startOtlpRequestSpan } from "../../telemetry/otlp";
import { anthropicErrorResponse } from "../../claude/outbound";
import { handleImages } from "../images";
import {
  handleLive,
  logLiveSidebandFrame,
  parseLiveSidebandTarget,
  resolveLiveSidebandUpgrade,
} from "../live";
import { handleAudioTranscriptions } from "../audio-transcriptions";
import {
  resolveAudioAdmission,
  TRANSCRIPTION_MODEL,
} from "../audio-upstream";
import { resolveAudioClient } from "../audio-client";
import { resolveDictationSocket } from "../audio-dictation";
import {
  handleExternalLive,
  resolveExternalLiveSocket,
} from "../audio-live";
import {
  EXTERNAL_CALL_PREFIX,
} from "../live-call-bindings";
import { clearableDeadline } from "../../lib/abort";
import { handleSearch } from "../search";
import { handleContextHistory } from "../context-history";
import {
  codexCompatibleUrl,
  contextEndpoint,
  contextRelayActivated,
} from "../../codex/context-compat";
import {
  handleManagementAPI,
  VERSION,
  type ManagementApiDeps,
} from "../management-api";
import {
  issueGuiSession,
  managementPrincipal,
  requireManagementAuth,
} from "../management-auth";
import {
  HUB_RELAY_CREDENTIAL_PATH, HUB_RELAY_ENROLLMENT_ID_HEADER, HUB_RELAY_READ_PREFIX, hubRelayReadTarget,
} from "../../remote/hub-management-relay";
import { issueHubRelayCredential, revokeHubRelayCredential } from "../hub-relay-auth";
import { dispatchPassiveManagementRead } from "./passive-management-read";
import {
  LOCAL_ATTESTATION_CHALLENGE_HEADER,
  LOCAL_ATTESTATION_PROOF_HEADER,
  createLocalAttestationProof,
} from "../../lib/local-management-attestation";
import { SYSTEM_RESTART_CAPABILITY_VERSION } from "../../lib/system-restart-contract";
import { LOCAL_MANAGEMENT_NONCE_HEADER } from "../../lib/local-management-capability";
import { LOCAL_PROVIDER_RELOAD_CAPABILITY_VERSION } from "../../lib/local-provider-reload-contract";
import { LOCAL_ASIDE_SYNC_CAPABILITY_VERSION } from "../../lib/local-aside-sync-contract";
import {
  GUI_PAIR_CAPABILITY_VERSION,
  GUI_PAIR_PATH,
  DESKTOP_GUI_PAIR_PATH,
} from "../../lib/gui-pair-capability";
import {
  GuiPairingGrantRateLimitError,
  consumeGuiPairingGrant,
} from "../gui-session";
import { deliverGuiPairingGrant, GuiPairingIntentRequiredError } from "../gui-pair-delivery";
import { classifyUsageClient } from "../../usage/client";
import { isOllamaNativePath } from "../ollama-native-paths";
import { ollamaError } from "../ollama-inbound";
import { dispatchOllamaRoute } from "./ollama-routes";
import { isGeminiNativePath } from "../gemini-native-paths";
import { geminiError } from "../gemini-inbound";
import { dispatchGeminiRoute } from "./gemini-routes";

import { readyProtocolMetadata } from "../../remote/protocol";
import { homeInstanceId, stampServedBy } from "../../remote/served-by";
import { createWebsocketHandler } from "./websocket-handler";
import { reasoningArchiveErrorResponse } from "../responses/reasoning-archive-error";
import { withGrokSessionIdentity } from "../../grok/session-identity";
import { withCallerSessionIdentity } from "../caller-session-identity";
import { agentAssertionUnsupportedResponse, hasAgentAssertionAuthorization } from "../../lib/authorization-scheme";
import { runTurnStateCallerScope } from "../turn-state-handles";
import { classifyRequestPeer, runWithRequestPeer } from "../../lib/request-peer-scope";

export {
  claudeInterceptRouteAllowed,
  trustedLoopbackForIngress,
  type ServerIngress,
  type ServeOptionsContext,
} from "./serve-contract";

export function createServeOptions(ctx: ServeOptionsContext) {
  const {
    drainingResponse,
    ingressForServer,
    loopbackRouteAllowed,
    managementIngressRouteAllowed,
    linkRouteAllowed, onAuthenticatedCatalog,
    linkPolicy,
    packageTreeChangedResponse,
    serverBusyResponse,
    runAdmittedHttpTurn,
    config,
    inboundBodyLimitBytes,
    listenPort,
    liveCallBindings,
    loadRemoteWorkspaceRuntime,
    localAttestationSecret,
    loopbackPolicy,
    managementApiDeps,
    managementAuth,
    managementSessionControl,
    packageTreeIntegrity,
    readinessGate,
    deps,
    port,
  } = ctx;
  void port;
  const requestMetrics = metricsExportEnabled(config)
    ? createRequestMetricsOwner(Date.now() / 1000, cachedKiroQuotaMetricRows, {
      inflightTurns: getActiveTurnCount,
      hygieneSavedTokens: () => getOutboundHygieneStats().estimatedSavedTokens,
      hygieneSecretBlocks: () => getOutboundHygieneStats().secretBlocks,
    }) : undefined;
  const requestMetricsLogContext = requestMetrics ? { requestMetricsRecorder: requestMetrics } : {};
  const requestManagementApiDeps: ManagementApiDeps = {
    ...managementApiDeps,
    liveListenPort: () => ctx.boundPort ?? listenPort,
    ...(requestMetrics ? { requestMetrics: { snapshot: () => requestMetrics.snapshot() } } : {}),
  };
  const consumedRestartCapabilities = new Set<string>();
  const serveOptions = {
      development: false,
      reusePort: false,
      idleTimeout: 255,
      // Bun rejects an oversized body before `fetch` runs, so the listener has to be raised
      // with the admission limit or the opt-in would do nothing. Fixed at bind time: a live
      // `maxInboundBodyBytes` edit needs a restart, which the config doc states.
      maxRequestBodySize: inboundBodyLimitBytes,
      error(): Response {
        return formatErrorResponse(500, "internal_error", "internal server error");
      },
      async fetch(req: Request, requestServer: Server<WsData>, parsedUrl?: URL): Promise<Response> {
      const ingress = ingressForServer(requestServer);
      // Bind management-origin trust to the actual Bun listener object resolved above.
      // Neither Host nor any X-Forwarded-* header can manufacture this process-local mark.
      if (ingress === "hub-management" && config.runtimeRole === "hub") markTrustedHubManagementRequest(req);
      // #8338: the kernel-observed peer, so the configured standalone dashboard proxy can be verified.
      else if (ingress === "public" && config.dashboardTrustedProxy !== undefined) markDashboardProxyPeer(req, requestServer.requestIP(req)?.address);
      const requestUrl = parsedUrl ?? codexCompatibleUrl(req.url);
      const linkPolicyView = ingress === "hub-link" ? linkPolicy() : undefined;
      // The unauthenticated loopback listener (#1102) serves a fixed allowlist and nothing
      // else. Rejecting here, before any handler runs, is what keeps the surface from growing
      // silently when a route is added below.
      if (ingress === "unauthenticated-loopback" && !loopbackRouteAllowed(requestUrl, req)) {
        return withCors(
          formatErrorResponse(404, "not_found", messagesUnknownEndpointMessage(req)),
          req,
          loopbackPolicy(),
        );
      }
      if (ingress === "hub-link" && !linkRouteAllowed(requestUrl, req)) {
        return withCors(
          formatErrorResponse(404, "not_found", messagesUnknownEndpointMessage(req)),
          req,
          linkPolicyView!,
        );
      }
      // Tailscale Serve terminates only on this separately bound loopback socket. Reject before
      // dispatch so no data, readiness, health, WebSocket, or unknown-static handler can run.
      if (ingress === "hub-management" && !managementIngressRouteAllowed(requestUrl, req)) {
        return withCors(
          formatErrorResponse(404, "not_found", messagesUnknownEndpointMessage(req)),
          req,
          config,
        );
      }
      if (ingress === "claude-intercept" && !claudeInterceptRouteAllowed(requestUrl, req)) {
        return withCors(
          formatErrorResponse(404, "not_found", messagesUnknownEndpointMessage(req)),
          req,
          loopbackPolicy(),
        );
      }
      // Auth and CORS decisions below read `policy`, not `config`. For the public listener the
      // two are the same object, so its behaviour is unchanged; for the loopback listener the
      // view substitutes 127.0.0.1 as the bind address, which is what routes it through the
      // same code path a plain loopback bind has always taken — Host-header check included.
      // Routing, provider selection and response bodies keep using `config`.
      // The Claude intercept listener is loopback by construction (the CONNECT proxy binds
      // 127.0.0.1 and the request was rewritten onto a loopback origin), and its callers carry
      // Anthropic credentials, not easyproxy admission tokens — so it takes the loopback view too.
      const policy: RequestPolicyView = ingress === "hub-link"
        ? linkPolicyView!
        : ingress === "unauthenticated-loopback" || ingress === "claude-intercept" || ingress === "local-control"
          ? loopbackPolicy()
          : config;
      // Codex runtime agent assertion_only (Authorization: AgentAssertion) is refused before
      // admission or routing: it is never a bearer, never an admission secret, and no pool or
      // routed credential may stand in for it.
      if (hasAgentAssertionAuthorization(req.headers)) return withCors(agentAssertionUnsupportedResponse(), req, policy);
      if (ingress === "hub-link") {
        const admission = resolveApiAuth(req, policy);
        if (!admission) return withCors(formatErrorResponse(401, "authentication_error", "easyproxy API key required"), req, policy);
        if (requestUrl.pathname === "/v1/catalog" && requestUrl.search === "" && (req.method === "GET" || req.method === "HEAD")
          && admission.kind === "configured") onAuthenticatedCatalog(admission.keyId, takeRouteProof(req));
        // #6957: the Child's read-only view of this Home. Admitted by the link key above and by
        // the shared table in src/link/management-routes.ts; never reachable on another ingress.
        if (isLinkManagementPath(requestUrl.pathname)) {
          const { handleLinkManagementRequest } = await import("./link-management");
          return withCors(await handleLinkManagementRequest(
            req, requestUrl, config, requestManagementApiDeps, managementSessionControl,
            admission.kind === "configured" ? admission.keyId : undefined,
            () => { const current = resolveApiAuth(req, linkPolicy()); return current?.kind === "configured" ? current.keyId : undefined; },
          ), req, policy);
        }
      }
      const url = requestUrl;
      const admissionOptions = { linkIngress: policy.linkIngress?.allowedKeyIds };
      markActivity(`${req.method} ${url.pathname}`);

      // Readiness is exact-GET on the literal /readyz path. Compare the DECODED
      // pathname so an encoded variant like /readyz%2F (which decodes to
      // /readyz/) cannot bypass the exact-path rejection and reach the GUI
      // fallback (serveGuiFile decodes the pathname and would serve index.html
      // with 200). Malformed percent-sequences fall back to the raw pathname,
      // which still cannot match the exact literal below.
      let readyzPath: string | undefined;
      try {
        const decoded = decodeURIComponent(url.pathname);
        if (decoded === "/readyz" || decoded === "/readyz/") readyzPath = decoded;
      } catch { /* malformed encoding — not a readiness path */ }

      const packageTreeStatus = packageTreeIntegrity.status();
      if (!packageTreeStatus.ok && (
        url.pathname === "/healthz"
        || readyzPath !== undefined
        || url.pathname.startsWith("/v1/")
        || isOllamaNativePath(url.pathname)
        || isGeminiNativePath(url.pathname)
        || url.pathname === "/mcp"
      )) {
        const message = "EasyProxy package files changed while this proxy was running; it restarts on its own, or run 'epx restart' ('epx service restart' for a background service).";
        const fencedPort = ctx.boundPort ?? requestServer.port ?? listenPort;
        const fencedHealth = url.pathname === "/healthz";
        const fencedInstanceId = fencedHealth ? homeInstanceId() : undefined;
        const response = fencedHealth || readyzPath !== undefined
          ? jsonResponse({
              status: "restart_required",
              service: "easyproxy",
              version: VERSION,
              ...(fencedInstanceId ? { instanceId: fencedInstanceId } : {}),
              uptime: process.uptime(),
              pid: process.pid,
              port: fencedPort,
              // Identity stays attestable while readiness is fenced (#5496): the CLI can only
              // restart or stop what it can prove it owns, and an unverified 503 body is not proof.
              // installedVersion is what an in-place respawn will run from the replaced tree.
              ...(fencedHealth ? {
                restartCapability: SYSTEM_RESTART_CAPABILITY_VERSION,
                installedVersion: packageTreeIntegrity.installedVersion?.(),
              } : {}),
              error: { code: "package_tree_changed", message },
            }, 503, req, policy)
          : isOllamaNativePath(url.pathname)
            ? withCors(ollamaError(503, message), req, policy)
            : isGeminiNativePath(url.pathname)
              ? withCors(geminiError(503, message), req, policy)
              : packageTreeChangedResponse(req, policy, message);
        const headers = new Headers(response.headers);
        headers.set("Retry-After", "5");
        const challenge = fencedHealth ? req.headers.get(LOCAL_ATTESTATION_CHALLENGE_HEADER) : null;
        const proof = challenge ? createLocalAttestationProof(localAttestationSecret, challenge, process.pid, fencedPort) : null;
        if (proof) headers.set(LOCAL_ATTESTATION_PROOF_HEADER, proof);
        return new Response(response.body, { status: 503, headers });
      }

      if (req.method === "OPTIONS") {
        // /readyz is exact-GET only; OPTIONS (like POST and the trailing-slash
        // path) must answer the deterministic JSON 404, never the generic 204
        // preflight response that the SPA fallback would otherwise allow.
        if (readyzPath !== undefined) {
          return withCors(formatErrorResponse(404, "not_found", messagesUnknownEndpointMessage(req)), req, policy);
        }
        // The exact Ollama-compatible paths are data-plane routes and take data-plane CORS.
        const managementPreflight = url.pathname.startsWith("/api/") && !isOllamaNativePath(url.pathname);
        // Gemini routes are data-plane paths too (never under /api/), so they take the data-plane branch.
        const allowed = managementPreflight
          ? isAllowedManagementOrigin(req, config)
          : isAllowedRequestOrigin(req, policy);
        if (!allowed) {
          return new Response(null, { status: 403, headers: corsHeaders() });
        }
        return new Response(null, {
          status: 204,
          headers: managementPreflight ? managementCorsHeaders(req, config) : corsHeaders(req, policy),
        });
      }

      // An EPX-only executor exchanges one short-lived pairing code for a device-scoped
      // token. This is intentionally outside /api: management auth belongs to the browser
      // that created the grant, while the new device owns only that one-time code.
      if (url.pathname === "/remote-workspace/pair" && req.method === "POST") {
        if (!remoteWorkspaceEnabled(config)) {
          return Response.json({ error: "Remote Workspace is not enabled on this EasyProxy instance." }, { status: 404 });
        }
        // Browser JavaScript must use the authenticated dashboard route. Refusing Origin-bearing
        // requests leaves this exchange to an explicit EPX device process and avoids turning a
        // copied pairing code into a cross-site enrollment action.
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
        // A loopback socket alone cannot prove that Tailscale Serve supplied its identity header:
        // another local process can connect directly and forge it. Pairing therefore uses only the
        // kernel-observed peer on every listener; proxied management users intentionally share the
        // loopback bucket rather than gaining a header-rotation bypass.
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
          // Check the existing source block before reading or parsing an attacker-controlled body.
          // pairDevice checks again after the await and records only code-shaped authentication
          // failures, so malformed JSON cannot allocate one limiter entry per request.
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
        try { body = JSON.parse(text); }
        catch { return Response.json({ error: "Invalid Remote Workspace pairing request." }, { status: 400 }); }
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

      // Each executor holds one device-scoped bearer and opens one outbound WSS. The token is
      // authenticated only at upgrade and never enters ws.data; subsequent frames are bound to
      // the device identity and per-session signed E2EE handshake.
      if (url.pathname === "/remote-workspace/agent" && req.headers.get("upgrade")?.toLowerCase() === "websocket") {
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

      // Responses WebSocket (phase 120.2). Codex upgrades the same /v1/responses path; auth is
      // handshake-time only, so capture inbound headers and thread them into the pipeline.
      if (url.pathname === "/v1/responses" && req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        if (isDraining()) {
          return drainingResponse(req, policy);
        }
        const admission = resolveResponsesApiAuth(req, policy);
        if (!admission) {
          return withCors(formatErrorResponse(401, "authentication_error", "easyproxy API key required"), req, policy);
        }
        if (!isAllowedRequestOrigin(req, policy)) {
          return withCors(formatErrorResponse(403, "origin_rejected", "WebSocket upgrade blocked: non-local Origin"), req, policy);
        }
        // WS transport gate: Codex's built-in `openai` provider hardcodes supports_websockets=true,
        // so under Design B it always tries the WS transport first. When the feature is off, reject
        // the upgrade with 426 — codex-rs maps a connect-time UPGRADE_REQUIRED to a clean
        // session-scoped HTTP fallback (client.rs WebsocketStreamOutcome::FallbackToHttp) instead of
        // surfacing broken-pipe errors from sockets a "disabled" feature would otherwise accept.
        if (!websocketsEnabled(config)) {
          return withCors(formatErrorResponse(426, "upgrade_required", "Responses WebSocket transport is disabled; use HTTP"), req, policy);
        }
        const websocketLease = tryReserveCodexWebSocket();
        if (!websocketLease) return serverBusyResponse(req, "Codex WebSockets", policy);
        const forwardHeaders = selectForwardHeaders(req.headers);
        const replayPrincipal = resolveFilteredReplayPrincipal(req, config, admission, forwardHeaders);
        // An unidentified loopback caller gets a server-minted replay scope bound to this
        // socket and its handshake thread; a keyed caller keeps the durable principal path.
        const replayScope = admission.kind === "loopback" && resolveContextPrincipal(req, config, admission) === undefined
          ? mintConnectionReplayScope(req.headers.get("thread-id") ?? undefined)
          : undefined;
        // Upgrade on the server that RECEIVED this request, not the captured `server`
        // binding. They are the same object for the public listener, but the
        // unauthenticated loopback listener (#1102) is a second Bun.serve, and handing its
        // request to the public server's upgrade would fail or cross sockets.
        if (requestServer.upgrade(req, {
          data: { ...buildResponsesWsData(
            forwardHeaders,
            admission,
            websocketLease,
            sessionLaneIdFromRequest(req.headers),
            classifyUsageClient(req.headers), replayPrincipal, replayScope,
          ), peerLocal: classifyRequestPeer(ingress, requestServer.requestIP?.(req)?.address, config.dashboardTrustedProxy, req.headers).local, loopbackListener: !isApiAuthRequired(policy) },
        })) return undefined as unknown as Response;
        releaseConnectionReplayScope(replayScope);
        websocketLease.release();
        return withCors(formatErrorResponse(426, "upgrade_required", "WebSocket upgrade failed"), req, policy);
      }

      if (url.pathname === "/healthz" && req.method === "GET") {
        // service/pid/port let CLI liveness reject foreign 200s and verify pid identity.
        const healthPort = ctx.server.port ?? listenPort;
        // Opaque Home instance id (src/remote/served-by.ts); omitted until the identity exists.
        const instanceId = homeInstanceId();
        const response = jsonResponse({
          status: "ok",
          service: "easyproxy",
          version: VERSION,
          ...(instanceId ? { instanceId } : {}),
          uptime: process.uptime(),
          pid: process.pid,
          port: healthPort,
          restartCapability: SYSTEM_RESTART_CAPABILITY_VERSION,
          providerReloadCapability: LOCAL_PROVIDER_RELOAD_CAPABILITY_VERSION,
          asideSyncCapability: LOCAL_ASIDE_SYNC_CAPABILITY_VERSION,
          guiPairCapability: GUI_PAIR_CAPABILITY_VERSION,
        }, 200, req, policy);
        const challenge = req.headers.get(LOCAL_ATTESTATION_CHALLENGE_HEADER);
        if (challenge) {
          const proof = createLocalAttestationProof(localAttestationSecret, challenge, process.pid, healthPort);
          if (proof) response.headers.set(LOCAL_ATTESTATION_PROOF_HEADER, proof);
        }
        return response;
      }

      // Readiness: like /healthz this is exact GET and unauthenticated (so a client can
      // back off BEFORE knowing the admission token), but stricter than liveness. The
      // body carries only sanitized identity + the fixed status enum; the sync message,
      // warning text, catalog path, provider output, and account data are never exposed.
      // POST or "/readyz/" must NOT match (exact pathname + GET method): answer them
      // with a JSON 404 here so they can never be silently accepted by the GUI SPA
      // fallback (which would serve index.html with HTTP 200 once gui/dist exists).
      if (readyzPath !== undefined) {
        if (readyzPath !== "/readyz" || req.method !== "GET") {
          return withCors(formatErrorResponse(404, "not_found", messagesUnknownEndpointMessage(req)), req, policy);
        }
        // A draining proxy must never advertise ready: every data-plane branch
        // answers drainingResponse while isDraining() is set, but the one-shot
        // readiness gate is not mutated on shutdown (it is owned by the startup
        // sync). Report pending so `epx ready --wait` and external supervisors
        // keep polling instead of promoting a proxy that is draining.
        const status = isDraining() ? "pending" : readinessGate.getStatus();
        const body = {
          service: "easyproxy",
          version: VERSION,
          uptime: process.uptime(),
          pid: process.pid,
          port: ctx.boundPort ?? listenPort,
          status,
          ...readyProtocolMetadata(config, req),
        };
        if (status === "ready") {
          return jsonResponse(body, 200, req, policy);
        }
        // Pending/failed: 503 with a conservative Retry-After so well-behaved clients
        // (and `epx ready --wait`) back off instead of hot-looping.
        const resp = jsonResponse(body, 503, req, policy);
        const headers = new Headers(resp.headers);
        headers.set("Retry-After", "1");
        return new Response(resp.body, { status: 503, headers });
      }

      // Checked synchronously: an await here would delay every later route's admission capture.
      if (isOllamaNativePath(url.pathname)) {
        const native = await dispatchOllamaRoute(req, url, { config, policy, requestServer, requestMetricsLogContext, drainingResponse, runAdmittedHttpTurn });
        if (native) return native;
      }
      if (isGeminiNativePath(url.pathname)) {
        const native = await dispatchGeminiRoute(req, url, { config, policy, requestServer, requestMetricsLogContext, drainingResponse, runAdmittedHttpTurn });
        if (native) return native;
      }
      if (url.pathname === "/mcp") {
        const { handleMcpGatewayRoute } = await import("../mcp-gateway");
        return handleMcpGatewayRoute(req, config, policy, requestMetricsLogContext, runAdmittedHttpTurn);
      }

      if (url.pathname.startsWith("/api/")) {
        if (url.pathname === HUB_RELAY_CREDENTIAL_PATH && req.method === "DELETE") {
          return withManagementCors(revokeHubRelayCredential(managementAuth, req, config), req, config);
        }
        const localManagementAuth = {
          attestationSecret: localAttestationSecret,
          pid: process.pid,
          port: ctx.boundPort ?? requestServer.port ?? listenPort,
          consumedRestartCapabilities,
        };
        const apiAuthError = requireManagementAuth(req, managementAuth, config, localManagementAuth);
        if (apiAuthError) return withManagementCors(apiAuthError, req, config);
        // Which credential passed the gate, resolved from the same session table the
        // gate used. Consent-bearing routes need this: request headers are forgeable
        // by anything holding the admin token, the credential is not.
        const principal = managementPrincipal(req, managementAuth, config, localManagementAuth) ?? undefined;
        if (url.pathname === HUB_RELAY_CREDENTIAL_PATH) {
          const response = principal === "admin-token"
            || (principal === "gui-session" && managementSessionControl.isPaired(req, config))
            ? issueHubRelayCredential(managementAuth, req, config)
            : Response.json({ error: "hub relay enrollment authority required" }, { status: 403 });
          return withManagementCors(response, req, config);
        }
        if (url.pathname.startsWith(HUB_RELAY_READ_PREFIX + "/")) {
          const target = hubRelayReadTarget(req);
          if (config.runtimeRole !== "hub" || !target
            || (principal !== "hub-relay-read" && principal !== "gui-session" && principal !== "admin-token")) {
            return withManagementCors(Response.json({ error: "hub relay read refused" }, { status: 404 }), req, config);
          }
          const keyId = principal === "hub-relay-read" ? req.headers.get(HUB_RELAY_ENROLLMENT_ID_HEADER) : null;
          if (principal === "hub-relay-read" && !keyId) {
            return withManagementCors(Response.json({ error: "hub relay enrollment required" }, { status: 401 }), req, config);
          }
          const enrollment = keyId ? { keyId, stillAdmitted: () => managementPrincipal(req, managementAuth, config) === "hub-relay-read" } : undefined;
          const response = await dispatchPassiveManagementRead(req.method, target, config, requestManagementApiDeps, undefined, { enrollment });
          return withManagementCors(response, req, config);
        }
        if (url.pathname === GUI_PAIR_PATH || url.pathname === DESKTOP_GUI_PAIR_PATH) {
          if (url.pathname === DESKTOP_GUI_PAIR_PATH && (!trustedLoopbackForIngress(ingress, config.hostname ?? "127.0.0.1")
            || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(requestServer.requestIP(req)?.address ?? "")
            || localManagementAuth.port !== config.port)) return Response.json({ error: "desktop_authorization_required" }, { status: 403 });
          if (req.method !== "POST" || principal !== "gui-pair-capability" || !managementAuth.available) {
            return withManagementCors(Response.json({ error: "GUI pairing capability required" }, { status: 403 }), req, config);
          }
          try {
            const grant = deliverGuiPairingGrant(req, config, managementAuth);
            return withManagementCors(Response.json(grant, {
              status: 201,
              headers: { "Cache-Control": "no-store" },
            }), req, config);
          } catch (error) {
            const status = error instanceof GuiPairingGrantRateLimitError ? 429 : 403;
            return withManagementCors(Response.json({ error: "GUI pairing grant refused",
              ...(error instanceof GuiPairingIntentRequiredError ? { code: "local_pairing_intent_required" } : {}),
            }, {
              status,
              ...(status === 429 ? { headers: { "Retry-After": "60" } } : {}),
            }), req, config);
          }
        }
        const mgmtResponse = await handleManagementAPI(req, url, config, requestManagementApiDeps, principal, managementSessionControl, {
          trustedLoopback: trustedLoopbackForIngress(ingress, config.hostname ?? "127.0.0.1")
            && (!url.pathname.startsWith("/api/codex/desktop-compatibility/")
              || ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(requestServer.requestIP(req)?.address ?? "")),
          guiSessionIssuance: managementSessionIssuance(req, managementAuth),
        });
        // A local read capability authenticates the request; sign its single-use nonce so the
        // caller can tell this answer came from this process and not from whoever holds the port.
        const readNonce = principal === "local-read-capability" ? req.headers.get(LOCAL_MANAGEMENT_NONCE_HEADER) : null;
        const readProof = readNonce
          ? createLocalAttestationProof(localAttestationSecret, readNonce, process.pid, localManagementAuth.port) : null;
        if (mgmtResponse && readProof) {
          const headers = new Headers(mgmtResponse.headers);
          headers.set(LOCAL_ATTESTATION_PROOF_HEADER, readProof);
          const signed = new Response(mgmtResponse.body, { status: mgmtResponse.status, statusText: mgmtResponse.statusText, headers });
          return withManagementCors(signed, req, config);
        }
        if (mgmtResponse) return withManagementCors(mgmtResponse, req, config);
        return withManagementCors(formatErrorResponse(404, "not_found", messagesUnknownEndpointMessage(req)), req, config);
      }

      if (url.pathname === "/v1/catalog" && (req.method === "GET" || req.method === "HEAD")) {
        return handleCatalogRoute(req, policy);
      }

      if (url.pathname === "/v1/usage" && req.method === "GET") {
        const { handleHubUsage } = await import("../hub-usage");
        return handleHubUsage(req, config, policy);
      }

      if (url.pathname === "/v1/usage/windows" && req.method === "GET") {
        const { handleHubUsageWindows } = await import("../hub-usage-windows");
        return handleHubUsageWindows(req, config, policy);
      }

      if (url.pathname === "/v1/key/self" && req.method === "GET") {
        const { handleKeySelf } = await import("../key-self");
        return handleKeySelf(req, config, policy);
      }

      if (url.pathname === "/v1/hub-state" && (req.method === "GET" || req.method === "HEAD")) {
        return handleHubStateRoute(req, config, policy, ingress);
      }

      if (url.pathname === "/v1/models" && req.method === "GET") {
        return handleModelsListingRoute(req, url, policy, ctx);
      }

      // Remote compaction v1 (codex-rs with Feature::RemoteCompactionV2 off — the default).
      // Must be matched BEFORE the /v1/responses POST branch never sees it (distinct path) and
      // before the /v1/* 404 guard below.
      if (url.pathname === "/v1/responses/compact" && req.method === "POST") {
        if (isDraining()) {
          return drainingResponse(req, policy);
        }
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
          ...requestMetricsLogContext, client: classifyUsageClient(req.headers),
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

      if (
        req.method === "POST"
        && (url.pathname === "/v1/images/generations" || url.pathname === "/v1/images/edits")
      ) {
        disableResponsesRequestTimeout(req, requestServer);
        if (isDraining()) {
          return drainingResponse(req, policy);
        }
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
          ...requestMetricsLogContext, client: classifyUsageClient(req.headers),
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

      if (req.method === "GET" && url.pathname.startsWith("/v1/easyproxy/artifacts/")) {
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
        if (!artifactPath) {
          return withCors(formatErrorResponse(404, "not_found", "artifact not found"), req, policy);
        }
        const file = Bun.file(artifactPath);
        const ext = artifactPath.split(".").pop()?.toLowerCase();
        const contentType =
          ext === "png" ? "image/png"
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

      if (contextEndpoint(url.pathname) !== undefined && req.method === "POST" && contextRelayActivated()) {
        // No timeout disable here. The relay is a bounded JSON round trip that owns one deadline
        // from entry; removing the idle timeout first would let an unfinished body hold an
        // admitted turn slot indefinitely, before that deadline ever starts.
        if (isDraining()) {
          return drainingResponse(req, policy);
        }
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
          ...requestMetricsLogContext, client: classifyUsageClient(req.headers),
          ...admissionFields(admission),
          ...(isOtlpTracingEnabled(config) ? { otlpSpan: startOtlpRequestSpan(req, config, { method: req.method, pathname: url.pathname, protocol: "context" }) } : {}),
        };
        return runAdmittedHttpTurn(req, policy, async turnAdmissionLease => {
          const response = await handleContextHistory(req, config, logCtx, contextEndpoint(url.pathname)!,
            turnAdmissionLease, admission, () => resolveApiAuth(req, ingress === "hub-link" ? linkPolicy() : policy));
          addFinalRequestLog(requestId, start, logCtx, response.status,
            response.status === 499 ? { closeReason: "client_cancel" } : undefined);
          return withCors(response, req, policy);
        }, { requestId, start, logCtx });
      }

      if (url.pathname === "/v1/alpha/search" && req.method === "POST") {
        disableResponsesRequestTimeout(req, requestServer);
        if (isDraining()) {
          return drainingResponse(req, policy);
        }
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
          ...requestMetricsLogContext, client: classifyUsageClient(req.headers),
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

      if (url.pathname === "/v1/responses" && req.method === "POST") {
        if (isDraining()) {
          return drainingResponse(req, policy);
        }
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
          ...requestMetricsLogContext, client: classifyUsageClient(req.headers),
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
        // Capture at authentication: runAdmittedHttpTurn can wait for body capacity first (#7859).
        const advisorAdmissionPolicy = captureAdmissionPolicy(config, admission, undefined, { loopbackListener: !isApiAuthRequired(policy) });
        return runAdmittedHttpTurn(sessionReq, policy, async turnAdmissionLease => {
          let cacheHit = false;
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
          if (response.headers.get("x-epx-cache-status") === "HIT") cacheHit = true;
          void cacheHit;
          return withRequestLogId(withCors(response, req, policy), requestId);
        }, { requestId, start, logCtx });
      }

      // Anthropic Messages inbound (Claude Code). count_tokens FIRST (longer path).
      // Claude Code posts `/v1/messages?beta=true` — pathname match ignores the query (003 G9).
      if (url.pathname === "/v1/messages/count_tokens" && req.method === "POST") {
        if (isDraining()) {
          return drainingResponse(req, policy);
        }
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

      if (url.pathname === "/v1/messages" && req.method === "POST") {
        if (isDraining()) {
          return drainingResponse(req, policy);
        }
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
          ...requestMetricsLogContext, client: classifyUsageClient(req.headers),
          ...admissionFields(admission),
          inboundProtocol: "messages",
          ...(isOtlpTracingEnabled(config) ? { otlpSpan: startOtlpRequestSpan(req, config, { method: req.method, pathname: url.pathname, protocol: "messages" }) } : {}),
        };
        // Logging is finalized inside handleClaudeMessages (Responses-vocab tap on the
        // pre-translation stream + native passthrough callbacks) — do not re-wrap the
        // translated Anthropic stream here.
        const sessionReq = withCallerSessionIdentity(req, admission);
        // Entering the handler, or a logged refusal, means the final request log owns requestId.
        let ownsRequestLog = false;
        const claimRequestLog = (work: (lease: ActiveTurnLease) => Promise<Response>) =>
          (lease: ActiveTurnLease) => { ownsRequestLog = true; return work(lease); };
        // Capture at authentication: runAdmittedHttpTurn can wait for body capacity first (#7859).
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

      // OpenAI Chat Completions inbound (GitHub Copilot App / OpenAI-compatible clients).
      if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
        if (isDraining()) {
          return drainingResponse(req, policy);
        }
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
          ...requestMetricsLogContext, client: classifyUsageClient(req.headers),
          ...admissionFields(admission),
          inboundProtocol: "chat",
          ...(isOtlpTracingEnabled(config) ? { otlpSpan: startOtlpRequestSpan(req, config, { method: req.method, pathname: url.pathname, protocol: "chat" }) } : {}),
        };
        // `policy`, not `config`: this route is now served on the unauthenticated loopback
        // listener too (#4236), and only the receiving listener's view produces CORS headers
        // that match the admission decision made above.
        // Promote a caller `x-session-id` before admission, as Responses and Messages do (#6520):
        // the ChatGPT bridge forwards only canonical session headers, so the raw marker is lost.
        const sessionReq = withCallerSessionIdentity(req, admission);
        // Only expose an id when the handler or a logged refusal owns its history row.
        let ownsRequestLog = false;
        // Capture at authentication: runAdmittedHttpTurn can wait for body capacity first (#7859).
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

      if (url.pathname === "/v1/audio/transcriptions" && req.method === "POST") {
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
          ...requestMetricsLogContext, client: classifyUsageClient(req.headers),
          ...admissionFields(admission),
          ...(isOtlpTracingEnabled(config) ? { otlpSpan: startOtlpRequestSpan(req, config, { method: req.method, pathname: url.pathname, protocol: "audio" }) } : {}),
        };
        return runAdmittedHttpTurn(req, policy, async lease => {
          const response = await handleAudioTranscriptions(req, config, logCtx, admission, lease);
          addFinalRequestLog(requestId, start, logCtx, response.status);
          return withCors(response, req, policy);
        }, { requestId, start, logCtx });
      }

      // ChatGPT / Codex App voice (GPT‑Live / Frameless Bidi) + OpenAI Realtime call-create.
      // Clients hit either /v1/live (Frameless App) or /v1/realtime/calls (codex RealtimeCallClient /
      // public Realtime API). Sideband WS joins are handled just below.
      if (
        req.method === "POST"
        && (url.pathname === "/v1/live" || url.pathname === "/v1/realtime/calls")
      ) {
        disableResponsesRequestTimeout(req, requestServer);
        if (isDraining()) {
          return drainingResponse(req, policy);
        }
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
          ...requestMetricsLogContext, client: classifyUsageClient(req.headers),
          ...admissionFields(admission),
          ...(isOtlpTracingEnabled(config) ? { otlpSpan: startOtlpRequestSpan(req, config, { method: req.method, pathname: url.pathname, protocol: "live" }) } : {}),
        };
        return runAdmittedHttpTurn(req, policy, async turnAdmissionLease => {
          const response = audioClient
            ? await handleExternalLive(req, config, logCtx, { client: audioClient, lease: turnAdmissionLease, bindings: liveCallBindings })
            : await handleLive(req, config, logCtx, turnAdmissionLease, admission);
          addFinalRequestLog(
            requestId,
            start,
            logCtx,
            response.status,
            response.status === 499 ? { closeReason: "client_cancel" } : undefined,
          );
          return withCors(response, req, policy);
        }, { requestId, start, logCtx });
      }

      // Voice / Realtime WebSocket relay. Sideband joins: Frameless /v1/live/{callId};
      // Realtime v1 /v1/realtime?call_id= (or /v1/realtime/calls/{callId}). Standalone
      // sessions (codex-rs thread/realtime/start, WebSocket transport — the desktop voice
      // path): /v1/realtime?intent=quicksilver&model= and /v1/live?model=.
      // Transparent bidirectional relay.
      const liveSidebandTarget = req.headers.get("upgrade")?.toLowerCase() === "websocket"
        ? parseLiveSidebandTarget(url.pathname, url.searchParams, url.search.replace(/^\?/, ""))
        : null;
      const dictationSocket = url.pathname === "/v1/audio/transcriptions/stream"
        && req.headers.get("upgrade")?.toLowerCase() === "websocket";
      if (liveSidebandTarget || dictationSocket) {
        if (isDraining()) {
          return drainingResponse(req, policy);
        }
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
          ...requestMetricsLogContext, client: classifyUsageClient(req.headers),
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
          ? clearableDeadline(120_000, AbortSignal.any([req.signal, audioController.signal])) : undefined;
        const detachClientAbort = turnAdmissionLease.bindAbortSignal(req.signal); // detached at the dial; then close/CLOSED owns release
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
          (url, headers) => (deps.liveSidebandWebSocketFactory ?? ((socketUrl, socketHeaders, protocols) => (
            new WebSocket(socketUrl, { headers: socketHeaders, protocols } as unknown as string[])
          )))(url, headers, audio?.protocols),
          LIVE_SIDEBAND_UPSTREAM_OPEN_TIMEOUT_MS,
          req.signal,
        );
        if (!upstreamHandshake.ok) {
          if (upstreamHandshake.socket) {
            closeLiveSidebandBeforeUpgrade(upstreamHandshake.socket, () => discardUpgrade());
          } else {
            discardUpgrade();
          }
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
          try {
            upstreamHandshake.handoff.take();
          } catch {
            /* ignore */
          }
          closeLiveSidebandBeforeUpgrade(upstreamHandshake.socket, () => discardUpgrade());
          finalizeLiveRequest(502);
          return withCors(formatErrorResponse(502, "upstream_error", "Audio WebSocket upgrade failed"), req, policy);
        }
        if (upgraded) {
          acquisition?.clear();
          finalizeLiveRequest(101);
          return undefined as unknown as Response;
        }
        try {
          upstreamHandshake.handoff.take();
        } catch {
          /* ignore */
        }
        closeLiveSidebandBeforeUpgrade(upstreamHandshake.socket, () => discardUpgrade());
        finalizeLiveRequest(426);
        return withCors(formatErrorResponse(426, "upgrade_required", "WebSocket upgrade failed"), req, policy);
      }

      // Data-plane guard: unknown /v1/* and /v1beta/* paths must fail with JSON 404, never fall through to the
      // GUI static handler (extensionless paths would get index.html with HTTP 200 and codex-rs
      // endpoint clients — memories/*, realtime/* — would surface confusing
      // serde decode errors instead of a clean not-found).
      if (url.pathname.startsWith("/v1/") || url.pathname.startsWith("/v1beta/")) {
        return withCors(formatErrorResponse(404, "not_found", messagesUnknownEndpointMessage(req)), req, policy);
      }

      if (url.pathname === "/easyproxy-session") {
        if (req.method === "GET") {
          const session = issueGuiSession(req, config, managementAuth, {
            trustedTailscaleIngress: ingress === "hub-management",
          });
          return session
            ? withManagementCors(serveSessionBootstrap(session), req, config)
            : withManagementCors(new Response(null, { status: 401, headers: { "Cache-Control": "no-store" } }), req, config);
        }
        if (req.method === "POST") {
          // This endpoint is reachable WITHOUT a credential — that is the point of a pairing
          // exchange — so the body limit has to hold against a caller who controls the
          // framing. A declared Content-Length is a claim, not a bound: omit the header and
          // `Number(null ?? "0")` is 0, send `Transfer-Encoding: chunked` and there is no
          // header at all. Both used to pass the pre-check and land in `req.text()`, which
          // buffers whatever arrives. The post-check then measured a string the process had
          // already been forced to hold.
          //
          // So the declared length is only a cheap early reject, and the real bound is
          // applied while reading: stop at limit+1 bytes and never accumulate more.
          const declaredLength = Number(req.headers.get("content-length") ?? "0");
          if (!Number.isFinite(declaredLength) || declaredLength > GUI_PAIRING_EXCHANGE_BODY_LIMIT) {
            return withManagementCors(Response.json({ error: "pairing exchange body too large" }, { status: 413, headers: { "Cache-Control": "no-store" } }), req, config);
          }
          const bounded = await readBoundedRequestText(req, GUI_PAIRING_EXCHANGE_BODY_LIMIT);
          if (bounded === null) {
            return withManagementCors(Response.json({ error: "pairing exchange body too large" }, { status: 413, headers: { "Cache-Control": "no-store" } }), req, config);
          }
          const text = bounded;
          let body: unknown;
          try {
            body = JSON.parse(text);
          } catch {
            return withManagementCors(Response.json({ error: "invalid pairing exchange body" }, { status: 400, headers: { "Cache-Control": "no-store" } }), req, config);
          }
          if (!body || typeof body !== "object" || Array.isArray(body)
            || Object.keys(body as Record<string, unknown>).length !== 1
            || typeof (body as Record<string, unknown>).grant !== "string") {
            return withManagementCors(Response.json({ error: "invalid pairing exchange body" }, { status: 400, headers: { "Cache-Control": "no-store" } }), req, config);
          }
          const pairing = managementAuth.available
            ? consumeGuiPairingGrant(req, body, config, managementAuth, Date.now(), {
              ingress: ingress === "hub-management" ? "hub-management" : "public",
              peerAddress: requestServer.requestIP(req)?.address ?? null,
              tailscaleUser: ingress === "hub-management" ? req.headers.get("Tailscale-User-Login") : null,
              browserOrigin: req.headers.get("Origin") ?? "",
            })
            : null;
          if (pairing && "allowed" in pairing) {
            return withManagementCors(Response.json({ error: "pairing exchange refused" }, {
              status: 429,
              headers: { "Cache-Control": "no-store", "Retry-After": String(pairing.retryAfterSeconds) },
            }), req, config);
          }
          return pairing
            ? withManagementCors(serveSessionBootstrap(pairing), req, config)
            : withManagementCors(new Response(null, { status: 401, headers: { "Cache-Control": "no-store" } }), req, config);
        }
        return withCors(formatErrorResponse(404, "not_found", messagesUnknownEndpointMessage(req)), req, policy);
      }
      const guiSessionCandidate = req.method === "GET" && (url.pathname === "/" || !url.pathname.includes("."))
        ? issueGuiSession(req, config, managementAuth, {
          trustedTailscaleIngress: ingress === "hub-management",
        })
        : null;
      const guiFile = serveGuiFile(
        url.pathname,
        undefined,
        guiSessionCandidate ?? undefined,
        config.runtimeRole ?? "standalone",
        isApiAuthRequired(policy),
      );
      if (guiFile) return guiFile;
      if (url.pathname === "/" && req.method === "GET") {
        return jsonResponse(rootFallbackPayload());
      }

      return withCors(formatErrorResponse(404, "not_found", messagesUnknownEndpointMessage(req)), req, config);
    },
    websocket: createWebsocketHandler(ctx, requestMetrics),
  } as const;
  const routeFetch = serveOptions.fetch;
  // x-easyproxy-served-by on GET /v1/models, whichever branch answered (src/remote/served-by.ts).
  // Each request runs with its own caller slot, which admission fills for turn-state handle binding.
  // Each request also carries its peer snapshot (listener + kernel-observed address), read by local-only providers.
  return { ...serveOptions, fetch: (req: Request, requestServer: Server<WsData>): Promise<Response> => runWithRequestPeer(
    classifyRequestPeer(ingressForServer(requestServer), requestServer.requestIP?.(req)?.address, config.dashboardTrustedProxy, req.headers), () => runTurnStateCallerScope(async () => { const requestUrl = codexCompatibleUrl(req.url); return stampServedBy(req.method, requestUrl.pathname, await routeFetch(req, requestServer, requestUrl)); })) } as const;
}

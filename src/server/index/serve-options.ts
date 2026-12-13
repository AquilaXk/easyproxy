import type { Server } from "bun";
import { messagesUnknownEndpointMessage } from "../../lib/messages-error-body";
import {
  claudeInterceptRouteAllowed,
  trustedLoopbackForIngress,
  type ServeOptionsContext,
  type ServerIngress,
} from "./serve-contract";
import { handleCatalogRoute, handleHubStateRoute } from "./hub-catalog-routes";
import { handleModelsListingRoute } from "./models-route";
import { isLinkManagementPath } from "../../link/management-routes";
import { takeRouteProof } from "../../link/route-proof";
import { GUI_PAIRING_EXCHANGE_BODY_LIMIT, readBoundedRequestText } from "./bounded-request";
import { markActivity } from "../../lib/sidecar-tracker";
import type { WsData } from "../ws-bridge";
import { metricsExportEnabled } from "../../config/feature-flags";
import { rootFallbackPayload, serveGuiFile, serveSessionBootstrap } from "../gui-static";
import { formatErrorResponse } from "../../bridge";
import { getActiveTurnCount, isDraining } from "../lifecycle";
import type { RequestLogContext } from "../request-log";
import { getOutboundHygieneStats } from "../outbound-payload-hygiene";
import { createRequestMetricsOwner } from "../request-metrics";
import { cachedKiroQuotaMetricRows } from "../../providers/kiro-quota-metrics";
import {
  corsHeaders,
  isAllowedManagementOrigin,
  isAllowedRequestOrigin,
  isApiAuthRequired,
  jsonResponse,
  managementCorsHeaders,
  markDashboardProxyPeer,
  markTrustedHubManagementRequest,
  resolveApiAuth,
  type RequestPolicyView,
  withCors,
  withManagementCors,
} from "../auth-cors";
import {
  issueGuiSession,
  managementPrincipal,
  managementSessionIssuance,
  requireManagementAuth,
} from "../management-auth";
import { parseLiveSidebandTarget } from "../live";
import { codexCompatibleUrl } from "../../codex/context-compat";
import { handleManagementAPI, VERSION, type ManagementApiDeps } from "../management-api";
import {
  HUB_RELAY_CREDENTIAL_PATH,
  HUB_RELAY_ENROLLMENT_ID_HEADER,
  HUB_RELAY_READ_PREFIX,
  hubRelayReadTarget,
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
import { GuiPairingGrantRateLimitError, consumeGuiPairingGrant } from "../gui-session";
import { deliverGuiPairingGrant, GuiPairingIntentRequiredError } from "../gui-pair-delivery";
import { isOllamaNativePath } from "../ollama-native-paths";
import { ollamaError } from "../ollama-inbound";
import { dispatchOllamaRoute } from "./ollama-routes";
import { isGeminiNativePath } from "../gemini-native-paths";
import { geminiError } from "../gemini-inbound";
import { dispatchGeminiRoute } from "./gemini-routes";
import { readyProtocolMetadata } from "../../remote/protocol";
import { homeInstanceId, stampServedBy } from "../../remote/served-by";
import { createWebsocketHandler } from "./websocket-handler";
import { agentAssertionUnsupportedResponse, hasAgentAssertionAuthorization } from "../../lib/authorization-scheme";
import { runTurnStateCallerScope } from "../turn-state-handles";
import { classifyRequestPeer, runWithRequestPeer } from "../../lib/request-peer-scope";
import {
  handleLiveSidebandWebSocketUpgrade,
  handleRemoteWorkspaceAgentUpgrade,
  handleRemoteWorkspacePairRoute,
  handleResponsesWebSocketUpgrade,
} from "./serve-live-routes";
import { dispatchDataPlaneHttpRoute } from "./serve-data-plane-routes";

export {
  claudeInterceptRouteAllowed,
  trustedLoopbackForIngress,
  type ServerIngress,
  type ServeOptionsContext,
} from "./serve-contract";

function decodeReadyzPath(pathname: string): string | undefined {
  try {
    const decoded = decodeURIComponent(pathname);
    if (decoded === "/readyz" || decoded === "/readyz/") return decoded;
  } catch {
    /* malformed encoding — not a readiness path */
  }
  return undefined;
}

function handlePackageTreeFence(
  req: Request,
  url: URL,
  readyzPath: string | undefined,
  requestServer: Server<WsData>,
  policy: RequestPolicyView,
  ctx: ServeOptionsContext,
): Response | undefined {
  const { packageTreeIntegrity, listenPort, localAttestationSecret, packageTreeChangedResponse } = ctx;
  const packageTreeStatus = packageTreeIntegrity.status();
  if (packageTreeStatus.ok) return undefined;
  if (!(
    url.pathname === "/healthz"
    || readyzPath !== undefined
    || url.pathname.startsWith("/v1/")
    || isOllamaNativePath(url.pathname)
    || isGeminiNativePath(url.pathname)
    || url.pathname === "/mcp"
  )) {
    return undefined;
  }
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

function handleOptionsPreflight(
  req: Request,
  url: URL,
  readyzPath: string | undefined,
  policy: RequestPolicyView,
  config: ServeOptionsContext["config"],
): Response {
  if (readyzPath !== undefined) {
    return withCors(formatErrorResponse(404, "not_found", messagesUnknownEndpointMessage(req)), req, policy);
  }
  const managementPreflight = url.pathname.startsWith("/api/") && !isOllamaNativePath(url.pathname);
  const allowed = managementPreflight
    ? isAllowedManagementOrigin(req, config)
    : isAllowedRequestOrigin(req, policy);
  if (!allowed) return new Response(null, { status: 403, headers: corsHeaders() });
  return new Response(null, {
    status: 204,
    headers: managementPreflight ? managementCorsHeaders(req, config) : corsHeaders(req, policy),
  });
}

function handleHealthzRoute(
  req: Request,
  policy: RequestPolicyView,
  ctx: ServeOptionsContext,
): Response {
  const healthPort = ctx.server.port ?? ctx.listenPort;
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
    const proof = createLocalAttestationProof(ctx.localAttestationSecret, challenge, process.pid, healthPort);
    if (proof) response.headers.set(LOCAL_ATTESTATION_PROOF_HEADER, proof);
  }
  return response;
}

function handleReadyzRoute(
  req: Request,
  readyzPath: string,
  policy: RequestPolicyView,
  ctx: ServeOptionsContext,
): Response {
  if (readyzPath !== "/readyz" || req.method !== "GET") {
    return withCors(formatErrorResponse(404, "not_found", messagesUnknownEndpointMessage(req)), req, policy);
  }
  const status = isDraining() ? "pending" : ctx.readinessGate.getStatus();
  const body = {
    service: "easyproxy",
    version: VERSION,
    uptime: process.uptime(),
    pid: process.pid,
    port: ctx.boundPort ?? ctx.listenPort,
    status,
    ...readyProtocolMetadata(ctx.config, req),
  };
  if (status === "ready") return jsonResponse(body, 200, req, policy);
  const resp = jsonResponse(body, 503, req, policy);
  const headers = new Headers(resp.headers);
  headers.set("Retry-After", "1");
  return new Response(resp.body, { status: 503, headers });
}

async function handleManagementApiPrefix(params: {
  req: Request;
  url: URL;
  requestServer: Server<WsData>;
  ctx: ServeOptionsContext;
  ingress: ServerIngress;
  requestManagementApiDeps: ManagementApiDeps;
  consumedRestartCapabilities: Set<string>;
}): Promise<Response> {
  const { req, url, requestServer, ctx, ingress, requestManagementApiDeps, consumedRestartCapabilities } = params;
  const { config, listenPort, localAttestationSecret, managementAuth, managementSessionControl } = ctx;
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
      || localManagementAuth.port !== config.port)) {
      return Response.json({ error: "desktop_authorization_required" }, { status: 403 });
    }
    if (req.method !== "POST" || principal !== "gui-pair-capability" || !managementAuth.available) {
      return withManagementCors(Response.json({ error: "GUI pairing capability required" }, { status: 403 }), req, config);
    }
    try {
      const grant = deliverGuiPairingGrant(req, config, managementAuth);
      return withManagementCors(Response.json(grant, { status: 201, headers: { "Cache-Control": "no-store" } }), req, config);
    } catch (error) {
      const status = error instanceof GuiPairingGrantRateLimitError ? 429 : 403;
      return withManagementCors(Response.json({
        error: "GUI pairing grant refused",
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

async function handleEasyproxySessionRoute(
  req: Request,
  requestServer: Server<WsData>,
  policy: RequestPolicyView,
  ctx: ServeOptionsContext,
  ingress: ServerIngress,
): Promise<Response> {
  const { config, managementAuth } = ctx;
  if (req.method === "GET") {
    const session = issueGuiSession(req, config, managementAuth, {
      trustedTailscaleIngress: ingress === "hub-management",
    });
    return session
      ? withManagementCors(serveSessionBootstrap(session), req, config)
      : withManagementCors(new Response(null, { status: 401, headers: { "Cache-Control": "no-store" } }), req, config);
  }
  if (req.method === "POST") {
    const declaredLength = Number(req.headers.get("content-length") ?? "0");
    if (!Number.isFinite(declaredLength) || declaredLength > GUI_PAIRING_EXCHANGE_BODY_LIMIT) {
      return withManagementCors(Response.json({ error: "pairing exchange body too large" }, { status: 413, headers: { "Cache-Control": "no-store" } }), req, config);
    }
    const bounded = await readBoundedRequestText(req, GUI_PAIRING_EXCHANGE_BODY_LIMIT);
    if (bounded === null) {
      return withManagementCors(Response.json({ error: "pairing exchange body too large" }, { status: 413, headers: { "Cache-Control": "no-store" } }), req, config);
    }
    let body: unknown;
    try {
      body = JSON.parse(bounded);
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

export function createServeOptions(ctx: ServeOptionsContext) {
  const {
    drainingResponse,
    ingressForServer,
    loopbackRouteAllowed,
    managementIngressRouteAllowed,
    linkRouteAllowed,
    onAuthenticatedCatalog,
    linkPolicy,
    runAdmittedHttpTurn,
    config,
    inboundBodyLimitBytes,
    listenPort,
    loopbackPolicy,
    managementApiDeps,
    managementAuth,
    managementSessionControl,
    port,
  } = ctx;
  void port;
  const requestMetrics = metricsExportEnabled(config)
    ? createRequestMetricsOwner(Date.now() / 1000, cachedKiroQuotaMetricRows, {
        inflightTurns: getActiveTurnCount,
        hygieneSavedTokens: () => getOutboundHygieneStats().estimatedSavedTokens,
        hygieneSecretBlocks: () => getOutboundHygieneStats().secretBlocks,
      })
    : undefined;
  const requestMetricsLogContext: Partial<RequestLogContext> = requestMetrics ? { requestMetricsRecorder: requestMetrics } : {};
  const requestManagementApiDeps: ManagementApiDeps = {
    ...managementApiDeps,
    liveListenPort: () => ctx.boundPort ?? listenPort,
    ...(requestMetrics ? { requestMetrics: { snapshot: () => requestMetrics.snapshot() } } : {}),
  };
  const consumedRestartCapabilities = new Set<string>();

  async function routeFetch(req: Request, requestServer: Server<WsData>, parsedUrl?: URL): Promise<Response> {
    const ingress = ingressForServer(requestServer);
    if (ingress === "hub-management" && config.runtimeRole === "hub") markTrustedHubManagementRequest(req);
    else if (ingress === "public" && config.dashboardTrustedProxy !== undefined) {
      markDashboardProxyPeer(req, requestServer.requestIP(req)?.address);
    }
    const requestUrl = parsedUrl ?? codexCompatibleUrl(req.url);
    const linkPolicyView = ingress === "hub-link" ? linkPolicy() : undefined;

    if (ingress === "unauthenticated-loopback" && !loopbackRouteAllowed(requestUrl, req)) {
      return withCors(formatErrorResponse(404, "not_found", messagesUnknownEndpointMessage(req)), req, loopbackPolicy());
    }
    if (ingress === "hub-link" && !linkRouteAllowed(requestUrl, req)) {
      return withCors(formatErrorResponse(404, "not_found", messagesUnknownEndpointMessage(req)), req, linkPolicyView!);
    }
    if (ingress === "hub-management" && !managementIngressRouteAllowed(requestUrl, req)) {
      return withCors(formatErrorResponse(404, "not_found", messagesUnknownEndpointMessage(req)), req, config);
    }
    if (ingress === "claude-intercept" && !claudeInterceptRouteAllowed(requestUrl, req)) {
      return withCors(formatErrorResponse(404, "not_found", messagesUnknownEndpointMessage(req)), req, loopbackPolicy());
    }

    const policy: RequestPolicyView = ingress === "hub-link"
      ? linkPolicyView!
      : ingress === "unauthenticated-loopback" || ingress === "claude-intercept" || ingress === "local-control"
        ? loopbackPolicy()
        : config;
    if (hasAgentAssertionAuthorization(req.headers)) return withCors(agentAssertionUnsupportedResponse(), req, policy);
    if (ingress === "hub-link") {
      const admission = resolveApiAuth(req, policy);
      if (!admission) return withCors(formatErrorResponse(401, "authentication_error", "easyproxy API key required"), req, policy);
      if (requestUrl.pathname === "/v1/catalog" && requestUrl.search === "" && (req.method === "GET" || req.method === "HEAD")
        && admission.kind === "configured") {
        onAuthenticatedCatalog(admission.keyId, takeRouteProof(req));
      }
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
    const readyzPath = decodeReadyzPath(url.pathname);
    const fenced = handlePackageTreeFence(req, url, readyzPath, requestServer, policy, ctx);
    if (fenced) return fenced;
    if (req.method === "OPTIONS") return handleOptionsPreflight(req, url, readyzPath, policy, config);

    if (url.pathname === "/remote-workspace/pair" && req.method === "POST") {
      return handleRemoteWorkspacePairRoute(req, requestServer, ctx, ingress);
    }
    if (url.pathname === "/remote-workspace/agent" && req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      return handleRemoteWorkspaceAgentUpgrade(req, requestServer, ctx);
    }
    if (url.pathname === "/v1/responses" && req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      return handleResponsesWebSocketUpgrade(req, requestServer, policy, ctx, ingress);
    }
    if (url.pathname === "/healthz" && req.method === "GET") return handleHealthzRoute(req, policy, ctx);
    if (readyzPath !== undefined) return handleReadyzRoute(req, readyzPath, policy, ctx);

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
      return handleManagementApiPrefix({ req, url, requestServer, ctx, ingress, requestManagementApiDeps, consumedRestartCapabilities });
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

    const dataPlane = await dispatchDataPlaneHttpRoute({
      req, url, requestServer, policy, ctx, ingress, admissionOptions, requestMetricsLogContext,
    });
    if (dataPlane) return dataPlane;

    const liveSidebandTarget = req.headers.get("upgrade")?.toLowerCase() === "websocket"
      ? parseLiveSidebandTarget(url.pathname, url.searchParams, url.search.replace(/^\?/, ""))
      : null;
    const dictationSocket = url.pathname === "/v1/audio/transcriptions/stream"
      && req.headers.get("upgrade")?.toLowerCase() === "websocket";
    if (liveSidebandTarget || dictationSocket) {
      return handleLiveSidebandWebSocketUpgrade({
        req, url, requestServer, policy, ctx, admissionOptions, requestMetricsLogContext, liveSidebandTarget, dictationSocket,
      });
    }

    if (url.pathname.startsWith("/v1/") || url.pathname.startsWith("/v1beta/")) {
      return withCors(formatErrorResponse(404, "not_found", messagesUnknownEndpointMessage(req)), req, policy);
    }
    if (url.pathname === "/easyproxy-session") {
      return handleEasyproxySessionRoute(req, requestServer, policy, ctx, ingress);
    }

    const guiSessionCandidate = req.method === "GET" && (url.pathname === "/" || !url.pathname.includes("."))
      ? issueGuiSession(req, config, managementAuth, { trustedTailscaleIngress: ingress === "hub-management" })
      : null;
    const guiFile = serveGuiFile(
      url.pathname,
      undefined,
      guiSessionCandidate ?? undefined,
      config.runtimeRole ?? "standalone",
      isApiAuthRequired(policy),
    );
    if (guiFile) return guiFile;
    if (url.pathname === "/" && req.method === "GET") return jsonResponse(rootFallbackPayload());
    return withCors(formatErrorResponse(404, "not_found", messagesUnknownEndpointMessage(req)), req, config);
  }

  return {
    development: false,
    reusePort: false,
    idleTimeout: 255,
    maxRequestBodySize: inboundBodyLimitBytes,
    error(): Response {
      return formatErrorResponse(500, "internal_error", "internal server error");
    },
    fetch: (req: Request, requestServer: Server<WsData>): Promise<Response> => runWithRequestPeer(
      classifyRequestPeer(ingressForServer(requestServer), requestServer.requestIP?.(req)?.address, config.dashboardTrustedProxy, req.headers),
      () => runTurnStateCallerScope(async () => {
        const requestUrl = codexCompatibleUrl(req.url);
        return stampServedBy(req.method, requestUrl.pathname, await routeFetch(req, requestServer, requestUrl));
      }),
    ),
    websocket: createWebsocketHandler(ctx, requestMetrics),
  } as const;
}

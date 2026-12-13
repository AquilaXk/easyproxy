import type { EpxConfig } from "../../types/config";
import type { ServerIngress } from "./serve-contract";
import { withRemoteCatalogKeyId } from "./bounded-request";
import { formatErrorResponse } from "../../bridge";
import { VERSION } from "../management-api";
import {
  isAllowedRequestOrigin,
  resolveApiAuth,
  type RequestPolicyView,
  withCors,
} from "../auth-cors";

export async function handleCatalogRoute(
  req: Request,
  policy: RequestPolicyView,
): Promise<Response> {
  const admission = resolveApiAuth(req, policy);
  if (!admission) return withCors(formatErrorResponse(401, "authentication_error", "easyproxy API key required"), req, policy);
  if (!isAllowedRequestOrigin(req, policy)) {
    return withCors(formatErrorResponse(403, "origin_rejected", "cross-origin data-plane request blocked"), req, policy);
  }
  const { serializePersistedCatalog, persistedCodexVersion, MAX_REMOTE_CATALOG_BYTES } = await import("../catalog-download");
  const serialized = await serializePersistedCatalog();
  if (serialized.body === null) {
    return withCors(
      new Response(JSON.stringify({
        error: { type: "invalid_request_error", code: "catalog_not_found", message: "no materialized catalog is available" },
      }), {
        status: 404,
        headers: { "content-type": "application/json" },
      }),
      req,
      policy,
    );
  }
  if (serialized.bytes !== undefined && serialized.bytes > MAX_REMOTE_CATALOG_BYTES) {
    return withCors(
      new Response(JSON.stringify({
        error: { type: "server_error", code: "catalog_too_large", message: "catalog exceeds the maximum served size" },
      }), {
        status: 507,
        headers: { "content-type": "application/json" },
      }),
      req,
      policy,
    );
  }
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "cache-control": "no-store",
  };
  const version = await persistedCodexVersion();
  if (version) headers["x-easyproxy-codex-version"] = version;
  if (serialized.bytes !== undefined) headers["content-length"] = String(serialized.bytes);
  return withRemoteCatalogKeyId(
    withCors(
      new Response(req.method === "HEAD" ? null : serialized.body, { status: 200, headers }),
      req,
      policy,
    ),
    admission,
  );
}

export async function handleHubStateRoute(
  req: Request,
  config: EpxConfig,
  policy: RequestPolicyView,
  ingress: ServerIngress,
): Promise<Response> {
  const admission = resolveApiAuth(req, policy);
  if (!admission) return withCors(formatErrorResponse(401, "authentication_error", "easyproxy API key required"), req, policy);
  if (!isAllowedRequestOrigin(req, policy)) {
    return withCors(formatErrorResponse(403, "origin_rejected", "cross-origin data-plane request blocked"), req, policy);
  }
  if (config.runtimeRole !== "hub" && ingress !== "hub-link") {
    return withCors(
      new Response(JSON.stringify({
        error: {
          type: "invalid_request_error",
          code: "hub_state_not_a_hub",
          message: "hub state is served only by a host whose runtimeRole is hub",
        },
      }), { status: 404, headers: { "content-type": "application/json" } }),
      req,
      policy,
    );
  }
  const { buildHubState } = await import("../hub-state");
  const { MAX_HUB_STATE_BYTES } = await import("../../remote/hub-state");
  const { oauthLoginSummary } = await import("../../oauth");
  const body = JSON.stringify(buildHubState(config, oauthLoginSummary(true), VERSION));
  const bytes = Buffer.byteLength(body);
  if (bytes > MAX_HUB_STATE_BYTES) {
    return withCors(
      new Response(JSON.stringify({
        error: { type: "server_error", code: "hub_state_too_large", message: "hub state exceeds the maximum served size" },
      }), { status: 507, headers: { "content-type": "application/json" } }),
      req,
      policy,
    );
  }
  return withCors(
    new Response(req.method === "HEAD" ? null : body, {
      status: 200,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
        "content-length": String(bytes),
      },
    }),
    req,
    policy,
  );
}

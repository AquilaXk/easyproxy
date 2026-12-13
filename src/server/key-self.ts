import type { EpxConfig } from "../types";
import { formatErrorResponse } from "../bridge";
import { isAllowedRequestOrigin, resolveApiAuth, withCors, type RequestPolicyView } from "./auth-cors";
import { projectApiKeyBudgetDto } from "./management/api-key-budget-dto";

/**
 * Least-privilege self-inspection endpoint (`GET /v1/key/self`).
 *
 * Returns non-secret metadata, configured scope/limits, and live budget usage strictly
 * for the authenticated virtual key. Never discloses raw key secrets, pending rotation
 * secrets, or any other configured key.
 */
function safeKeyPrefix(rawKey: string): string {
  // Never disclose the entire secret for short custom keys; standard epx_data_* keys (>= 24 chars) keep the 17-char prefix.
  const visible = rawKey.length > 20 ? 17 : Math.min(8, Math.max(0, Math.floor(rawKey.length / 2)));
  return `${rawKey.slice(0, visible)}...`;
}

export function handleKeySelf(req: Request, config: EpxConfig, policy: RequestPolicyView): Response {
  const admission = resolveApiAuth(req, policy);
  if (!admission) {
    return withCors(formatErrorResponse(401, "authentication_error", "easyproxy API key required"), req, policy);
  }
  if (!isAllowedRequestOrigin(req, policy)) {
    return withCors(formatErrorResponse(403, "origin_rejected", "cross-origin data-plane request blocked"), req, policy);
  }

  const reply = (body: unknown, status = 200) => withCors(
    Response.json(body, {
      status,
      headers: { "cache-control": "no-store" },
    }),
    req,
    policy,
  );

  if (admission.kind === "configured") {
    const entry = config.apiKeys?.find((k) => k.id === admission.keyId);
    if (!entry) {
      return withCors(formatErrorResponse(401, "authentication_error", "easyproxy API key required"), req, policy);
    }
    return reply({
      mode: "configured",
      key: {
        id: entry.id,
        name: entry.name,
        prefix: safeKeyPrefix(entry.key),
        createdAt: entry.createdAt,
        ...(entry.loopbackOnly ? { loopbackOnly: true } : {}),
        ...(entry.allowedProviders ? { allowedProviders: [...entry.allowedProviders] } : {}),
        ...(entry.allowedModels ? { allowedModels: [...entry.allowedModels] } : {}),
        ...(entry.allowMeteredComboTargets ? { allowMeteredComboTargets: true } : {}),
        ...projectApiKeyBudgetDto(entry),
      },
    });
  }

  return reply({
    mode: admission.kind,
    key: null,
  });
}

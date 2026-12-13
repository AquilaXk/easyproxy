import type { EpxConfig } from "../../types";
import { baseProviderLabel } from "../../providers/label";
import { getAccountSet } from "../../oauth/store";
import { anthropicRefusalCredentialIsCurrent } from "../../oauth/anthropic-account-refusal";
import { configuredAnthropicInstance } from "../../providers/anthropic-instance";
import { isAnthropicBillingFailure } from "../../providers/anthropic-billing-refusal";
import { anthropicRoutingFor, formatAnthropicProviderForLog } from "../../oauth/anthropic-routing";
import { oauthAccountLogLabel } from "../../codex/account-label";
import { isGenericFailoverProvider, rotateGenericOAuthAccountOn429 } from "../../oauth/generic-account-failover";

/**
 * The generic OAuth pool's counterpart of `cooledPoolAccountLabel`. Its 429 names one account
 * through `accountLogLabel`, but the per-request account budget can end the pool's own rotation
 * before the last refused account is recorded.
 */
export function cooledGenericOAuthAccountLabel(
  config: EpxConfig, providerName: string, modelId: string, label: string | undefined, retryAfter: string | undefined,
): string | undefined {
  const provider = config.providers[providerName];
  if (!label || !provider || !isGenericFailoverProvider(providerName, provider)) return undefined;
  const base = baseProviderLabel(providerName);
  const matches = getAccountSet(providerName)?.accounts.filter(account =>
    oauthAccountLogLabel(account.id, base) === label) ?? [];
  return matches.length === 1
    && rotateGenericOAuthAccountOn429(config, providerName, matches[0]!.id, retryAfter, Date.now(), modelId, false)
    ? label : undefined;
}

/**
 * A 402 credit-balance refusal names one Anthropic OAuth account -- the evidence the pool already
 * accepts on a 403 -- so cool it under the pool's entitlement backoff and spare the target only
 * while a sibling is eligible.
 */
export function creditRefusedAnthropicAccountLabel(
  config: EpxConfig, providerName: string, modelId: string, label: string | undefined,
  message: string, code: string | null | undefined, response: Response,
): string | undefined {
  const instance = configuredAnthropicInstance(config, providerName);
  if (!label || !instance || config.providers[providerName]?.authMode !== "oauth"
    || !isAnthropicBillingFailure(402, message, code)) return undefined;
  const routing = anthropicRoutingFor(instance);
  const matches = getAccountSet(instance)?.accounts.filter(account =>
    formatAnthropicProviderForLog(instance, account.id) === label) ?? [];
  return matches.length === 1
    && anthropicRefusalCredentialIsCurrent(response, instance, matches[0]!.id)
    && routing.recordAnthropicAccountRefusal(config, matches[0]!.id, 403, null)
    && routing.getEligibleAnthropicAccounts(Date.now(), modelId).length > 0
    ? label : undefined;
}

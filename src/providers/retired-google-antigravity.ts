import { isPassiveRead } from "../lib/passive-read";

/**
 * The `google-antigravity` OAuth provider is gone. Google's Antigravity terms (section 6) forbid
 * using the OAuth tokens Antigravity issues in third-party software and repurposing its harness
 * as a raw model proxy. Existing configs and stored accounts are left alone: a leftover provider
 * row is treated as unsupported, never routed, and can still be removed.
 */

export const RETIRED_GOOGLE_ANTIGRAVITY_PROVIDER = "google-antigravity";
/** The registry alias the provider answered to, so a leftover `agy/<model>` selector gets the same answer. */
export const RETIRED_GOOGLE_ANTIGRAVITY_ALIAS = "agy";

export const RETIRED_GOOGLE_ANTIGRAVITY_GUIDE_URL = "https://aquilaxk.github.io/easyproxy/guides/api-key-catalog/#antigravity-cli-acp-local";

export const RETIRED_GOOGLE_ANTIGRAVITY_MESSAGE =
  `${RETIRED_GOOGLE_ANTIGRAVITY_PROVIDER} was removed because Google's Antigravity terms forbid using its OAuth tokens in third-party software. `
  + "Stored accounts are untouched and can be deleted with `epx account remove google-antigravity <id> --yes`. "
  + `Use the official Antigravity CLI (antigravity-acp, ${RETIRED_GOOGLE_ANTIGRAVITY_GUIDE_URL}) or a Gemini API key instead.`;

export function isRetiredGoogleAntigravity(providerName: string | undefined): boolean {
  return providerName === RETIRED_GOOGLE_ANTIGRAVITY_PROVIDER;
}

let warned = false;

/**
 * Load boundary for a leftover provider row. The row stays in the file with every field intact,
 * but it loads disabled, so routing, discovery, quota and refresh skip it, and enabling it again
 * in the dashboard cannot bring it back. The reason is logged once per process.
 */
export function disableRetiredGoogleAntigravityProvider(parsed: unknown): void {
  const providers = parsed !== null && typeof parsed === "object" ? (parsed as { providers?: unknown }).providers : undefined;
  if (providers === null || typeof providers !== "object") return;
  const row = (providers as Record<string, unknown>)[RETIRED_GOOGLE_ANTIGRAVITY_PROVIDER];
  if (row === null || typeof row !== "object" || Array.isArray(row)) return;
  (row as Record<string, unknown>).disabled = true;
  if (warned || isPassiveRead()) return;
  warned = true;
  console.warn(`[easyproxy] ${RETIRED_GOOGLE_ANTIGRAVITY_MESSAGE}`);
}

const RETIRED_PROTOCOL_ROLLOUT_KEYS = ["antigravityDirect", "geminiNativeAntigravity"] as const;

/**
 * An older config may still carry the two rollout switches that belonged to the removed provider.
 * The strict `protocols` schema would reject them, so they are dropped before validation.
 */
export function withoutRetiredProtocolRolloutKeys(protocols: unknown): unknown {
  if (protocols === null || typeof protocols !== "object" || Array.isArray(protocols)) return protocols;
  const { rollout, ...rest } = protocols as Record<string, unknown>;
  if (rollout === null || typeof rollout !== "object" || Array.isArray(rollout)) return protocols;
  const kept = Object.fromEntries(Object.entries(rollout)
    .filter(([key]) => !(RETIRED_PROTOCOL_ROLLOUT_KEYS as readonly string[]).includes(key)));
  return { ...rest, rollout: kept };
}

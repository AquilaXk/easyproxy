import { isMainThread } from "node:worker_threads";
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

/** Stable reason code the dashboard translates; `unsupportedMessage` carries the English text for other clients. */
export const RETIRED_GOOGLE_ANTIGRAVITY_REASON = "retired-google-antigravity";

export const RETIRED_GOOGLE_ANTIGRAVITY_MESSAGE =
  `${RETIRED_GOOGLE_ANTIGRAVITY_PROVIDER} was removed because Google's Antigravity terms forbid using its OAuth tokens in third-party software. `
  + "Stored accounts are kept and can be deleted with `epx account remove google-antigravity <id> --yes`. "
  + `Use the official Antigravity CLI (antigravity-acp, ${RETIRED_GOOGLE_ANTIGRAVITY_GUIDE_URL}) or a Gemini API key instead.`;

/** Thrown by routing for a leftover row. Handlers show its text to the caller as written. */
export class RetiredProviderError extends Error {
  constructor(message = RETIRED_GOOGLE_ANTIGRAVITY_MESSAGE) {
    super(message);
    this.name = "RetiredProviderError";
  }
}

export function isRetiredGoogleAntigravity(providerName: string | undefined): boolean {
  return providerName === RETIRED_GOOGLE_ANTIGRAVITY_PROVIDER;
}

let warned = false;

/** The web-search sidecar backend id that ran on the retired provider's credentials. */
const RETIRED_WEB_SEARCH_BACKEND = "gemini";

function plainRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** The global and the Claude Code web-search sidecar blocks of a raw or loaded config. */
function webSearchSidecarBlocks(config: unknown): Record<string, unknown>[] {
  const root = plainRecord(config);
  const blocks = [plainRecord(root?.webSearchSidecar), plainRecord(plainRecord(root?.claudeCode)?.webSearchSidecar)];
  return blocks.filter((block): block is Record<string, unknown> => block !== undefined);
}

/** True when a sidecar block still names the retired backend (it was disabled at load, never re-routed). */
export function usesRetiredWebSearchBackend(config: unknown): boolean {
  return webSearchSidecarBlocks(config).some(block => block.backend === RETIRED_WEB_SEARCH_BACKEND);
}

/**
 * Load boundary for what the removed provider left behind. A leftover provider row stays in the
 * file with every field intact, but it loads disabled, so routing, discovery, quota and refresh
 * skip it, and enabling it again in the dashboard cannot bring it back. A web-search sidecar that
 * named the retired backend loads switched off: `resolveSidecarBackend` would otherwise send the
 * search queries to the default OpenAI backend, a different provider than the operator chose.
 * The reason is logged once per process: a worker thread loads the config too, but only the main
 * thread speaks, so one `epx start` prints it once.
 */
export function disableRetiredGoogleAntigravityProvider(parsed: unknown): void {
  const providers = plainRecord(plainRecord(parsed)?.providers);
  const row = plainRecord(providers?.[RETIRED_GOOGLE_ANTIGRAVITY_PROVIDER]);
  if (row) row.disabled = true;
  const sidecars = webSearchSidecarBlocks(parsed).filter(block => block.backend === RETIRED_WEB_SEARCH_BACKEND);
  for (const block of sidecars) block.enabled = false;
  if ((!row && sidecars.length === 0) || warned || !isMainThread || isPassiveRead()) return;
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

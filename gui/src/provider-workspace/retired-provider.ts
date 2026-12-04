/** The `unsupportedReason` code the server sends for the removed google-antigravity provider. */
export const RETIRED_PROVIDER_REASON = "retired-google-antigravity";

export const RETIRED_PROVIDER_GUIDE_URL = "https://aquilaxk.github.io/easyproxy/guides/api-key-catalog/#antigravity-cli-acp-local";

/** A leftover row of a removed provider: shown for cleanup only, never usable again. */
export function isRetiredProvider(item: { unsupportedReason?: string }): boolean {
  return item.unsupportedReason === RETIRED_PROVIDER_REASON;
}

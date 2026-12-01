import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { getProviderRegistryEntry } from "../providers/registry";
import type { EpxProviderConfig } from "../types";
import {
  classifyIpLiteral,
  classifyIpv4Address,
  classifyIpv6Address,
  EXPLICIT_ZERO_MAPPED_PREFIX,
  normalizeIpHost,
  parseIpv6Hextets,
  type IpDestinationKind,
} from "./ip-classification";

const BLOCKED_METADATA_HOSTS = new Set([
  "instance-data.ec2.internal",
  "metadata.azure.internal",
  "metadata.google.internal",
]);

export type DestinationKind = IpDestinationKind | "hostname" | "localhost";

interface DestinationAssessment {
  kind: DestinationKind;
  detail: string;
}

const normalizeHostname = normalizeIpHost;
const classifyIpv4 = classifyIpv4Address;
const classifyIpv6 = classifyIpv6Address;
const ipv6Hextets = parseIpv6Hextets;

/**
 * True when this DNS answer may pass the `allowBenchmarkAddresses` opt-in.
 *
 * Ordinary benchmark answers (IPv4 `198.18/19`, canonical `::ffff:198.18.0.27`, and the NAT64
 * form) already carry `detail: "benchmark address"` and pass through the first branch. The
 * second branch adds ONLY the explicit-zero spelling (`::ffff:0:c612:1b`), and only when its
 * embedded quad is itself a benchmark address — so a public, loopback, private, or metadata-looking
 * tail is refused (see #2812).
 */
function isBenchmarkDnsAnswer(address: string, assessment: DestinationAssessment | null): boolean {
  if (assessment?.kind === "private" && assessment.detail === "benchmark address") return true;
  if (isIP(address) !== 6) return false;
  if (assessment?.kind !== "private" || assessment.detail !== "non-global address") return false;
  const hextets = ipv6Hextets(normalizeHostname(address));
  if (!hextets) return false;
  if (!EXPLICIT_ZERO_MAPPED_PREFIX.every((group, index) => hextets[index] === group)) return false;
  const hi = hextets[6]!;
  const lo = hextets[7]!;
  const embedded = classifyIpv4(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
  return embedded.kind === "private" && embedded.detail === "benchmark address";
}

/**
 * Mihomo (Clash.Meta) fake-IP DNS answers IPv6 queries from `fdfe:dcba:9876::/48` — its
 * documented default `fake-ip-range6` (#3462). That prefix sits inside ULA `fc00::/7`, so
 * `classifyIpv6` reports it as a private-network address and, unlike the IPv4 benchmark
 * range, nothing about the address itself marks it synthetic. The exception is therefore
 * narrower than the benchmark one: exact /48 match, DNS answers only (a literal URL still
 * rejects), and only behind the `allowMihomoIpv6FakeIp` opt-in that the outbound caller
 * derives from a scheme-matched proxy it then binds the request to.
 */
const MIHOMO_IPV6_FAKE_IP_PREFIX = [0xfdfe, 0xdcba, 0x9876] as const;

function isMihomoIpv6FakeIpAnswer(address: string, assessment: DestinationAssessment | null): boolean {
  if (assessment?.kind !== "private" || assessment.detail !== "private-network address") return false;
  if (isIP(address) !== 6) return false;
  const hextets = ipv6Hextets(normalizeHostname(address));
  if (!hextets) return false;
  return MIHOMO_IPV6_FAKE_IP_PREFIX.every((group, index) => hextets[index] === group);
}

/** Classify a literal IPv4/IPv6 host string, or return null for non-IP hostnames. */
export function classifyIpAddress(host: string): UrlDestinationAssessment | null {
  return classifyIpLiteral(host);
}

function classifyResolvedAddress(address: string, family?: number): DestinationAssessment | null {
  const literal = classifyIpLiteral(address);
  if (literal) return literal;
  const ipKind = isIP(address) || (family === 4 || family === 6 ? family : 0);
  if (ipKind === 4) return classifyIpv4(address);
  if (ipKind === 6) return classifyIpv6(normalizeHostname(address));
  return null;
}

function assessDestination(baseUrl: string): DestinationAssessment | null {
  try {
    const parsed = new URL(baseUrl.trim());
    const hostname = normalizeHostname(parsed.hostname);
    if (!hostname) return null;
    if (BLOCKED_METADATA_HOSTS.has(hostname)) return { kind: "metadata", detail: "blocked metadata endpoint" };
    if (hostname === "localhost" || hostname.endsWith(".localhost")) {
      return { kind: "localhost", detail: "localhost destination" };
    }
    const ipKind = isIP(hostname);
    if (ipKind === 4) return classifyIpv4(hostname);
    if (ipKind === 6) return classifyIpv6(hostname);
    return { kind: "hostname", detail: "hostname destination" };
  } catch {
    return null;
  }
}

function registryAllowsPrivateNetwork(name: string): boolean {
  return getProviderRegistryEntry(name)?.allowPrivateNetworkByDefault === true;
}

function normalizedCanonicalEndpoint(value: string): string | null {
  try {
    const parsed = new URL(value.trim());
    if (parsed.username || parsed.password || parsed.hash) return null;
    parsed.pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

/**
 * Config-time Fake-IP allowance for the one overridable OAuth provider whose canonical
 * Google endpoint is known to sit behind Clash/Mihomo transparent DNS in the field.
 *
 * Antigravity permits a custom base URL, so provider identity alone is not authority:
 * adapter, auth mode, and the normalized final base URL must still match the registry seed.
 * Custom destinations therefore keep the ordinary fail-closed SSRF policy.
 */
function registryAllowsBenchmarkDnsAtWriteTime(
  name: string,
  provider: Pick<EpxProviderConfig, "baseUrl"> & Partial<Pick<EpxProviderConfig, "adapter" | "authMode">>,
): boolean {
  if (name !== "google-antigravity") return false;
  const entry = getProviderRegistryEntry(name);
  if (
    !entry
    || entry.authKind !== "oauth"
    || entry.allowBaseUrlOverride !== true
    || provider.adapter !== entry.adapter
    || provider.authMode !== "oauth"
  ) return false;
  const configured = normalizedCanonicalEndpoint(provider.baseUrl);
  const canonical = normalizedCanonicalEndpoint(entry.baseUrl);
  return configured !== null && configured === canonical;
}

/**
 * OAuth registry entries that opt into `allowBaseUrlOverride` send bearer credentials to a
 * user-configured endpoint (review findings, PR #2109 / PR #2110): a cleartext `http:`
 * override would expose the OAuth token on the wire. `https:` is therefore required for
 * every non-local destination. Loopback/localhost/private relays keep working over
 * `http:` because they already sit behind the explicit `allowPrivateNetwork` opt-in
 * enforced by {@link providerDestinationConfigError}. Keyed/local providers (Ollama,
 * vLLM, LM Studio, LiteLLM, Moonshot, Qwen, Alibaba) are untouched: they are not
 * `authKind: "oauth"`, so this check never fires for them.
 */
function registrySendsOAuthToOverriddenBaseUrl(name: string): boolean {
  const entry = getProviderRegistryEntry(name);
  return entry?.authKind === "oauth" && entry.allowBaseUrlOverride === true;
}

export function providerSecureTransportConfigError(
  name: string,
  provider: Pick<EpxProviderConfig, "baseUrl" | "allowPrivateNetwork">,
): string | null {
  if (!registrySendsOAuthToOverriddenBaseUrl(name)) return null;
  let parsed: URL;
  try {
    parsed = new URL(provider.baseUrl.trim());
  } catch {
    return null; // invalid URLs are providerBaseUrlConfigError's concern
  }
  if (parsed.protocol !== "http:") return null;
  const assessment = assessDestination(provider.baseUrl);
  // Classify FIRST, then consult the opt-in. `allowPrivateNetwork` says "this destination is
  // intentionally local", which is a statement about the address, not a waiver of transport
  // security — reading it before classification let `http://attacker.example` with the opt-in
  // set carry an OAuth bearer in cleartext to a public host.
  if (!assessment) return null;
  const local = assessment.kind === "localhost"
    || assessment.kind === "loopback"
    || assessment.kind === "private";
  if (local && providerAllowsPrivateNetwork(name, provider)) {
    // A genuinely local relay over http stays reachable through the explicit opt-in; the
    // private-network gate still governs whether it may be reached at all.
    return null;
  }
  return "baseUrl must use https: this provider sends OAuth credentials to its endpoint, and http is allowed only for loopback/private relays";
}

/**
 * Whether a provider may reach loopback/private addresses.
 *
 * Two sources, and both have to be consulted at every boundary: the operator's explicit
 * `allowPrivateNetwork`, and the registry's `allowPrivateNetworkByDefault` for entries that are
 * local BY DEFINITION (Ollama, vLLM, LM Studio, LiteLLM). Config validation already read both;
 * outbound discovery read only the first, so a stock Ollama entry passed validation and was then
 * refused at the fetch (#758).
 *
 * This grants nothing new. Metadata, link-local and unspecified destinations are rejected before
 * this is consulted, and a provider without either source still cannot reach a private address.
 */
export function providerAllowsPrivateNetwork(
  name: string,
  provider: Pick<EpxProviderConfig, "allowPrivateNetwork">,
): boolean {
  return provider.allowPrivateNetwork === true || registryAllowsPrivateNetwork(name);
}

export function providerDestinationConfigError(name: string, provider: Pick<EpxProviderConfig, "baseUrl" | "allowPrivateNetwork">): string | null {
  const secureTransportError = providerSecureTransportConfigError(name, provider);
  if (secureTransportError) return secureTransportError;
  const assessment = assessDestination(provider.baseUrl);
  if (!assessment) return null;
  if (assessment.kind === "public" || assessment.kind === "hostname") return null;
  if (assessment.kind === "metadata") return "baseUrl targets a blocked metadata endpoint";
  if (assessment.kind === "link-local" || assessment.kind === "unspecified") {
    return `baseUrl targets a blocked ${assessment.detail}`;
  }
  if (providerAllowsPrivateNetwork(name, provider)) return null;
  return `baseUrl points to a ${assessment.detail}; set allowPrivateNetwork:true only for intentionally local/self-hosted providers`;
}

export function assertProviderDestinationAllowed(name: string, provider: Pick<EpxProviderConfig, "baseUrl" | "allowPrivateNetwork">): void {
  const error = providerDestinationConfigError(name, provider);
  if (error) throw new Error(`provider ${name} ${error}`);
}

/**
 * Async companion to {@link providerDestinationConfigError} for hostname destinations:
 * resolves A/AAAA records and classifies every address, so a hostname that points at
 * loopback/private/metadata space is caught at provider write time (review finding,
 * PR #96 — the sync path must stay literal-only because the router hot path and
 * config load are synchronous). DNS failures return null: config-time validation is
 * advisory and must not hard-fail offline startups. DNS rebinding after validation is
 * a recorded residual for this loopback proxy (devlog 260712_pr_batch_landing 000).
 *
 * `allowBenchmarkAddresses` remains the explicit caller opt-in used by canonical ChatGPT
 * Codex. Canonical Google Antigravity receives the same 198.18.0.0/15 DNS-answer exception
 * only when its adapter/auth/base URL still match the registry seed. Every other non-public
 * answer — including custom Antigravity destinations and mixed benchmark + private/metadata
 * sets — still fails.
 */
export async function providerDestinationResolvedError(
  name: string,
  provider: Pick<EpxProviderConfig, "baseUrl" | "allowPrivateNetwork">
    & Partial<Pick<EpxProviderConfig, "adapter" | "authMode">>,
  options?: { allowBenchmarkAddresses?: boolean },
): Promise<string | null> {
  const syncError = providerDestinationConfigError(name, provider);
  if (syncError) return syncError;
  let hostname: string;
  try {
    hostname = normalizeHostname(new URL(provider.baseUrl.trim()).hostname);
  } catch {
    return null;
  }
  if (!hostname || isIP(hostname) !== 0 || hostname === "localhost" || hostname.endsWith(".localhost")) {
    return null; // literals and localhost are fully handled by the sync path
  }
  const allowPrivateNetwork = providerAllowsPrivateNetwork(name, provider);
  const allowBenchmarkAddresses = options?.allowBenchmarkAddresses === true
    || registryAllowsBenchmarkDnsAtWriteTime(name, provider);
  let addresses: { address: string }[];
  try {
    addresses = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    return null; // unresolvable now ≠ malicious; the provider simply won't connect
  }
  for (const { address } of addresses) {
    const assessment = classifyResolvedAddress(address);
    if (!assessment) {
      return `baseUrl hostname ${hostname} resolves to an unsafe address (${address})`;
    }
    if (assessment.kind === "public") continue;
    // Always deny metadata, link-local, and unspecified targets even for private-network opt-ins.
    if (assessment.kind === "metadata") return `baseUrl hostname ${hostname} resolves to a blocked metadata endpoint (${address})`;
    if (assessment.kind === "link-local" || assessment.kind === "unspecified") {
      return `baseUrl hostname ${hostname} resolves to a blocked ${assessment.detail} (${address})`;
    }
    if (allowPrivateNetwork && (assessment.kind === "loopback" || assessment.kind === "private")) {
      continue;
    }
    // Clash fake-IP only: 198.18/19 benchmark detail. Mixed dangerous sets still reject.
    if (allowBenchmarkAddresses && isBenchmarkDnsAnswer(address, assessment)) {
      continue;
    }
    return `baseUrl hostname ${hostname} resolves to a ${assessment.detail} (${address}); set allowPrivateNetwork:true only for intentionally local/self-hosted providers`;
  }
  return null;
}

export interface UrlDestinationAssessment {
  kind: DestinationKind;
  detail: string;
}

export class DestinationDnsResolutionError extends Error {
  override readonly name = "DestinationDnsResolutionError";
}

/**
 * Synchronous literal URL destination assessment — classifies the hostname
 * without DNS resolution. Returns null for unparseable URLs.
 */
export function assessUrlDestination(url: string): UrlDestinationAssessment | null {
  return assessDestination(url);
}

/**
 * Async DNS-resolved URL safety check. By default, rejects every non-public
 * address. Provider diagnostics may explicitly admit loopback/private answers;
 * metadata, link-local, and unspecified addresses remain unconditionally denied.
 * Returns the validated addresses so direct callers can pin the connect peer and
 * avoid a second, rebindable resolution. DNS failures remain fail-closed here;
 * the provider proxy wrapper alone may recognize that typed failure and degrade.
 *
 * `allowBenchmarkAddresses` is an explicit outbound-only opt-in for Clash/Surge/
 * Mihomo fake-IP DNS (IANA benchmark space 198.18.0.0/15, credit #1748): a hostname
 * answer in that range is accepted without marking the destination private, so the
 * caller can keep the hostname on its configured HTTP(S) proxy path. It applies to
 * resolved answers only — a literal 198.18.x URL still rejects — and mixed answers
 * that include any other non-public address still fail. Callers that do not pass it
 * (image and Lab fetch) keep rejecting benchmark space.
 */
export async function resolvePublicAddresses(
  url: string,
  options?: string | {
    context?: string;
    allowPrivateNetwork?: boolean;
    allowBenchmarkAddresses?: boolean;
    /** Mihomo IPv6 fake-IP (`fdfe:dcba:9876::/48`) DNS answers; see `isMihomoIpv6FakeIpAnswer`. */
    allowMihomoIpv6FakeIp?: boolean;
  },
): Promise<{
  hostname: string;
  addresses: { address: string; family: number }[];
  privateNetwork: boolean;
}> {
  const context = typeof options === "string"
    ? `${options.trim() || "image"} URL`
    : options?.context?.trim() || "image URL";
  const privateNetworkAllowed = typeof options === "object" && options?.allowPrivateNetwork === true;
  const benchmarkAllowed = typeof options === "object" && options?.allowBenchmarkAddresses === true;
  const mihomoIpv6Allowed = typeof options === "object" && options?.allowMihomoIpv6FakeIp === true;
  let hostname: string;
  try {
    hostname = normalizeHostname(new URL(url.trim()).hostname);
  } catch {
    throw new Error(`${context} is not a valid URL`);
  }
  if (!hostname) throw new Error(`${context} has no hostname`);
  const literalAssessment = assessDestination(url);
  let privateNetwork = false;
  if (literalAssessment && literalAssessment.kind !== "public" && literalAssessment.kind !== "hostname") {
    const allowedPrivateLiteral = privateNetworkAllowed
      && (literalAssessment.kind === "localhost"
        || literalAssessment.kind === "loopback"
        || literalAssessment.kind === "private");
    if (!allowedPrivateLiteral) throw new Error(`${context} targets ${literalAssessment.detail}`);
    privateNetwork = true;
  }
  // Literal public IPs: no DNS round-trip; pin the literal itself.
  const literalKind = isIP(hostname);
  if (literalKind !== 0) {
    return { hostname, addresses: [{ address: hostname, family: literalKind }], privateNetwork };
  }
  let addresses: { address: string; family: number }[];
  try {
    addresses = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    // If DNS fails, we can't verify — fail-closed (unlike provider config-time validation,
    // this is a runtime fetch to an untrusted URL, so be conservative).
    throw new DestinationDnsResolutionError(`${context} hostname ${hostname} could not be resolved`);
  }
  if (addresses.length === 0) {
    throw new DestinationDnsResolutionError(`${context} hostname ${hostname} could not be resolved`);
  }
  const validatedAddresses: { address: string; family: number }[] = [];
  for (const { address, family } of addresses) {
    // Prefer classifying from the address string itself — do not trust a mislabeled
    // resolver `family` that could skip IPv4/IPv6 private checks.
    const ipKind = isIP(address) || (family === 4 || family === 6 ? family : 0);
    const assessment = classifyResolvedAddress(address, family);
    if (!assessment || assessment.kind !== "public") {
      // Hostname → 198.18.0.0/15 under the explicit opt-in is Clash/Surge/Mihomo
      // fake-IP DNS, not a LAN provider. Accept it without allowPrivateNetwork and
      // do not mark the destination private, so the caller's HTTP(S)_PROXY path
      // still applies (credit #1748).
      if (
        (benchmarkAllowed && isBenchmarkDnsAnswer(address, assessment))
        || (mihomoIpv6Allowed && isMihomoIpv6FakeIpAnswer(address, assessment))
      ) {
        validatedAddresses.push({ address, family: ipKind === 4 || ipKind === 6 ? ipKind : (family || 4) });
        continue;
      }
      const allowedPrivateAddress = privateNetworkAllowed
        && assessment
        && (assessment.kind === "loopback" || assessment.kind === "private");
      if (!allowedPrivateAddress) {
        throw new Error(`${context} hostname ${hostname} resolves to ${assessment?.detail ?? "an unsafe address"} (${address})`);
      }
      privateNetwork = true;
    }
    validatedAddresses.push({ address, family: ipKind === 4 || ipKind === 6 ? ipKind : (family || 4) });
  }
  return { hostname, addresses: validatedAddresses, privateNetwork };
}

/**
 * Void assertion wrapper around {@link resolvePublicAddresses} for call sites
 * that only need the safety check.
 */
export async function assertUrlResolvesPublic(url: string): Promise<void> {
  await resolvePublicAddresses(url);
}
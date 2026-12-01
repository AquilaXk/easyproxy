import { slimOutboundCodexHistory } from "./history-slim";
import type { PhysicalSendRecovery } from "../../lib/request-execution-budget";
import type { NativeResponseControl } from "./native-response-control";
import { codexWsCallerKey, codexWsIncrementalUploadEnabled } from "./codex-ws-incremental";
import { PROVIDER_HEADER_DEADLINE as HEADER_DEADLINE, type ProviderHeaderDeadline as HeaderDeadline } from "../../lib/provider-admission-wait";
import type { CodexWsPreOutputRefusalHold } from "./codex-ws-wire";
import type { Server } from "bun";
import {
  codexWsUpstreamFetch,
  currentBunRuntimeIdentity,
  shouldUseCodexWsUpstream,
  type BunRuntimeGateInput,
} from "./ws-upstream";
import type { EpxProviderConfig } from "../../types";
import type { WsData } from "../ws-bridge";
import {
  requestPacingMaxConcurrentRequests,
  sendTrackingRequestSlot,
  trackProviderRequestSlotBody,
  waitForProviderRequestSlot,
  type ProviderRequestSlot,
} from "../../providers/request-pacing";
import { withUpstreamHttpVersion } from "../../lib/upstream-http-version";
import { providerTlsFetch } from "../../lib/provider-tls-profile";
import { inheritPassiveKeyProof, markPassiveKeyTransparent } from "../../lib/passive-key-fetch-proof";
import type { CodexWsQuotaObserver } from "./codex-ws-metadata";
import { configuredOutboundFetch, resolveProxyRoute, type ProxyEnvMap } from "../../lib/proxy-env";
import { isLoopbackUrl, rewriteUpstream } from "../../plugins/upstream-hooks";
import {
  describeProviderEgressForLog,
  bindProviderSocketRoute,
  markEgressTransparentExecutor,
  providerEgressSendInit,
  providerEgressIsExplicit,
  resolveProviderEgress,
  type ProviderEgressBinding,
} from "../../lib/provider-egress";
import { redactSecretString } from "../../lib/redact";
import { outboundCredentials } from "../../lib/outbound-credential-registry";
import { compressUpstreamRequestBody, isCanonicalCodexResponsesUrl } from "./request-compression";
import { redeemOutboundTurnState, TURN_STATE_BINDING_INIT, turnStateBinding } from "../turn-state-handles";
import { EXECUTOR_PHYSICAL_SEND_RECEIPT, inheritAdapterSupportExecutor, markPhysicalSendReceiptExecutor, registerAdapterSupportExecutor } from "../../lib/executor-physical-send-receipt";

export { withUpstreamHttpVersion };

const egressWebsocketDowngradeWarned = new Set<string>();
/** A provider name is configuration-controlled, so the notice set is bounded like any cache. */
const EGRESS_DOWNGRADE_NOTICE_LIMIT = 64;
const pacingWebsocketDowngradeWarned = new Set<string>();
/**
 * Marks an init whose provider egress route an outer physical-send boundary already decided.
 *
 * Own symbol keys survive object spread, so the mark travels through the rebuild a
 * `dispatchOverride` performs, and an unknown symbol on a `RequestInit` is inert at the wire.
 */
const EGRESS_DECIDED = Symbol.for("easyproxy.provider-egress.decided");
const UPSTREAM_REWRITTEN = Symbol.for("easyproxy.plugins.upstream-rewritten");
// Survives queued credential rebuilds and executor replacement without importing budget owners.
const PHYSICAL_DISPATCH = Symbol.for("easyproxy.physical-dispatch");
// Final destination and headers after plugin rewrites and queued rebuilds, for observers that
// must attribute a response to the credential that actually reached the wire.
const PHYSICAL_SEND_OBSERVER = Symbol.for("easyproxy.physical-send-observer");
const PHYSICAL_SEND_GUARD = Symbol.for("easyproxy.physical-send-guard");
export type AccountAutoPauseObserver = ((response: Response) => Promise<Response>) & {
  physical?: (sameDestination: boolean, headers: Headers, destination: string) => void;
};
/** Init fragment that reports the final send of the observer's attempt; empty when nothing observes. */
export function physicalSendObserverInit(observer: AccountAutoPauseObserver | undefined, target: string, onPhysicalSend?: () => void,
  onFinalSend?: (sameDestination: boolean, headers: Headers) => void): Record<symbol, unknown> {
  const physical = observer?.physical;
  let noted = false;
  return physical || onPhysicalSend || onFinalSend ? { [PHYSICAL_SEND_OBSERVER]: (destination: string, headers: Headers) => {
    if (onPhysicalSend && !noted) { onPhysicalSend(); noted = true; }
    physical?.(destination === target, headers, destination);
    onFinalSend?.(destination === target, headers);
  } } : {};
}
export function physicalSendGuardInit(guard: (destination: string, headers: Headers) => void): Record<symbol, unknown> {
  return { [PHYSICAL_SEND_GUARD]: guard };
}
// One WS attempt and its HTTP fallback are one logical physical-send receipt.
const WS_FALLBACK_RECEIPT = Symbol.for("easyproxy.ws-fallback-receipt");

/**
 * Announce once, per provider, that an explicit egress route moved this provider off the
 * WebSocket fast lane.
 *
 * The WebSocket upstream selects its proxy from the process environment when it dials, so it
 * cannot carry a per-provider route. Serving the turn over HTTP/SSE honours the operator's
 * egress choice, which is the one that has to win — but a transport change the operator did
 * not ask for is exactly the kind of substitution this batch refuses to make silently, so it
 * is stated rather than merely done.
 */
function warnEgressWebsocketDowngradeOnce(providerName: string, egress: string): void {
  if (egressWebsocketDowngradeWarned.has(providerName)) return;
  if (egressWebsocketDowngradeWarned.size >= EGRESS_DOWNGRADE_NOTICE_LIMIT) return;
  egressWebsocketDowngradeWarned.add(providerName);
  console.warn(
    // The name is caller-controlled and can be token-shaped, so it is redacted and JSON-escaped
    // before it reaches a log, exactly as at the management error boundary.
    `[easyproxy] provider ${JSON.stringify(redactSecretString(providerName))} declares egress ${egress}; the WebSocket upstream `
    + "selects its proxy from the process environment and cannot carry a per-provider route, "
    + "so these turns are served over HTTP/SSE.",
  );
}

/** Test seam: the downgrade notice is once per provider per process, not once per request. */
export function __resetEgressWebsocketDowngradeNotices(): void {
  egressWebsocketDowngradeWarned.clear();
  pacingWebsocketDowngradeWarned.clear();
}

export function disableResponsesRequestTimeout(req: Request, server: Pick<Server<WsData>, "timeout"> | undefined): boolean {
  if (!server) return false;
  try {
    server.timeout(req, 0);
    return true;
  } catch {
    return false;
  }
}



export function safeHostLabel(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "upstream";
  }
}

/** Canonical origin (scheme + host) for failure-attribution keys: http and
 * https for the same host must not share one ledger entry (#914 review). */
export function safeOriginLabel(url: string): string {
  try {
    return new URL(url).origin.toLowerCase();
  } catch {
    return "upstream";
  }
}

/**
 * Check whether a target host should bypass Bun's keep-alive pool reuse.
 * Configured via the `EPX_FRESH_CONNECTION_HOSTS` environment variable (comma-separated).
 */
export function wantsFreshConnection(
  input: Parameters<typeof globalThis.fetch>[0],
  hostsEnv = process.env.EPX_FRESH_CONNECTION_HOSTS,
): boolean {
  if (!hostsEnv) return false;
  try {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const host = new URL(rawUrl).hostname.toLowerCase();
    const targets = hostsEnv
      .split(",")
      .map(h => h.trim().toLowerCase().replace(/^\.+/, ""))
      .filter(Boolean);
    for (const target of targets) {
      if (host === target || host.endsWith(`.${target}`)) return true;
    }
  } catch {
    /* unparseable target URL keeps default connection behavior */
  }
  return false;
}

const MAX_PRECONNECT_ORIGINS = 256;
const IDLE_PRECONNECT_THRESHOLD_MS = 30_000;
const PRECONNECT_COOLDOWN_MS = 30_000;
const NON_PUBLIC_HOSTNAME_SUFFIXES = [
  ".local", ".localdomain", ".internal", ".localhost", ".home.arpa",
  ".invalid", ".lan", ".home", ".corp", ".arpa",
] as const;

interface PreconnectOriginState {
  lastSeenAt: number;
  lastPreconnectAt: number;
}

const preconnectOriginStates = new Map<string, PreconnectOriginState>();

export type PreconnectGateResult =
  | { ok: true; origin: string }
  | {
    ok: false;
    reason:
      | "invalid-url"
      | "non-https"
      | "credentials-in-url"
      | "non-public-origin"
      | "provider-proxy"
      | "env-proxy"
      | "tls-profile"
      | "fresh-connection-host";
  };

const BLOCKED_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata",
  "metadata.goog",
  "instance-data",
]);

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || (part.length > 1 && part.startsWith("0"))) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets as [number, number, number, number];
}

function isPublicIpv4Tuple(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false;
  return true;
}

function parseIpv6Hextets(host: string): number[] | null {
  if (!host.includes(":")) return null;
  const parts = host.split("::");
  if (parts.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (token.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const ipv4 = parseIpv4Octets(token);
        if (!ipv4) return null;
        out.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else if (/^[0-9a-f]{1,4}$/.test(token)) {
        out.push(Number.parseInt(token, 16));
      } else {
        return null;
      }
    }
    return out;
  };
  const left = parseSide(parts[0]!);
  if (!left) return null;
  if (parts.length === 1) return left.length === 8 ? left : null;
  const right = parseSide(parts[1]!);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPublicIpv6Host(host: string): boolean {
  const h = parseIpv6Hextets(host);
  if (!h) return false;
  if (h.every(v => v === 0)) return false; // ::
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 1) return false; // ::1
  if (h[0] === 0xfd00 && h[1] === 0x0ec2 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 0x0254) return false; // AWS IMDS IPv6
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && (h[5] === 0xffff || h[5] === 0)) {
    return isPublicIpv4Tuple(h[6]! >> 8, h[6]! & 0xff, h[7]! >> 8, h[7]! & 0xff);
  }
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return isPublicIpv4Tuple(h[6]! >> 8, h[6]! & 0xff, h[7]! >> 8, h[7]! & 0xff);
  }
  if (h[0] === 0x2002) return isPublicIpv4Tuple(h[1]! >> 8, h[1]! & 0xff, h[2]! >> 8, h[2]! & 0xff); // 6to4
  if (h[0] === 0x2001 && h[1] === 0x0000) { // Teredo (XOR 0xffff)
    const c0 = (h[6]! ^ 0xffff) >> 8, c1 = (h[6]! ^ 0xffff) & 0xff;
    const c2 = (h[7]! ^ 0xffff) >> 8, c3 = (h[7]! ^ 0xffff) & 0xff;
    return isPublicIpv4Tuple(c0, c1, c2, c3);
  }
  if (h[0] === 0x2001 && (h[1] === 0x0db8 || h[1] === 0x0002 || (h[1]! >= 0x0010 && h[1]! <= 0x002f))) return false;
  if ((h[0]! & 0xfe00) === 0xfc00 || (h[0]! & 0xffc0) === 0xfe80 || (h[0]! & 0xff00) === 0xff00) return false;
  return (h[0]! & 0xe000) === 0x2000;
}

function isVerifiedPublicHostname(hostname: string): boolean {
  let host = hostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!host) return false;
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.includes("%")) return false;
  if (BLOCKED_METADATA_HOSTS.has(host)) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return false;
  const ipv4 = parseIpv4Octets(host);
  if (ipv4) return isPublicIpv4Tuple(ipv4[0], ipv4[1], ipv4[2], ipv4[3]);
  if (host.includes(":")) return isPublicIpv6Host(host);
  if (!host.includes(".")) return false;
  for (const suffix of NON_PUBLIC_HOSTNAME_SUFFIXES) {
    if (host.endsWith(suffix)) return false;
  }
  return true;
}

/**
 * 4-gate preconnect guard: requires (1) no provider or env proxy on route, (2) no custom
 * `tlsProfile` fingerprint, (3) host absent from `EPX_FRESH_CONNECTION_HOSTS`, and
 * (4) verified public HTTPS origin (fail-closed on http:, userinfo, loopback, private, metadata).
 */
export function evaluateSafePreconnectOrigin(
  input: Parameters<typeof globalThis.fetch>[0] | undefined,
  options: {
    provider: EpxProviderConfig;
    providerName?: string;
    hasTlsProfileTransport?: boolean;
    hostsEnv?: string;
    proxyEnv?: ProxyEnvMap;
  },
): PreconnectGateResult {
  if (options.hasTlsProfileTransport === true || options.provider.tlsProfile !== undefined) {
    return { ok: false, reason: "tls-profile" };
  }
  let parsed: URL;
  try {
    const rawUrl = typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input?.url;
    if (!rawUrl) return { ok: false, reason: "invalid-url" };
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "invalid-url" };
  }
  if (parsed.protocol !== "https:") return { ok: false, reason: "non-https" };
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, reason: "credentials-in-url" };
  }
  if (!isVerifiedPublicHostname(parsed.hostname)) {
    return { ok: false, reason: "non-public-origin" };
  }
  const origin = parsed.origin;
  if (wantsFreshConnection(origin, options.hostsEnv)) {
    return { ok: false, reason: "fresh-connection-host" };
  }
  try {
    const egress = resolveProviderEgress({
      providerName: options.providerName ?? "<unnamed provider>",
      provider: options.provider,
      url: origin,
    });
    if (egress.kind === "proxy") return { ok: false, reason: "provider-proxy" };
    if (egress.kind === "inherit" && resolveProxyRoute(new URL(origin), options.proxyEnv).kind !== "direct") {
      return { ok: false, reason: "env-proxy" };
    }
  } catch {
    return { ok: false, reason: "provider-proxy" };
  }
  return { ok: true, origin };
}

function touchPreconnectOriginState(origin: string): PreconnectOriginState {
  const existing = preconnectOriginStates.get(origin);
  if (existing) {
    preconnectOriginStates.delete(origin);
    preconnectOriginStates.set(origin, existing);
    return existing;
  }
  const created: PreconnectOriginState = { lastSeenAt: 0, lastPreconnectAt: 0 };
  preconnectOriginStates.set(origin, created);
  while (preconnectOriginStates.size > MAX_PRECONNECT_ORIGINS) {
    preconnectOriginStates.delete(preconnectOriginStates.keys().next().value!);
  }
  return created;
}

export function maybePreconnectIdleOrigin(
  input: Parameters<typeof globalThis.fetch>[0] | undefined,
  preconnectFn: typeof globalThis.fetch.preconnect | undefined,
  options: {
    provider: EpxProviderConfig;
    providerName?: string;
    hasTlsProfileTransport?: boolean;
    hostsEnv?: string;
    proxyEnv?: ProxyEnvMap;
    now?: number;
    requireIdleWindow?: boolean;
    preconnectInit?: Parameters<typeof globalThis.fetch.preconnect>[1];
  },
): boolean {
  if (typeof preconnectFn !== "function") return false;
  const gate = evaluateSafePreconnectOrigin(input, options);
  if (!gate.ok) return false;
  const now = options.now ?? Date.now();
  const state = touchPreconnectOriginState(gate.origin);
  const wasSeenBefore = state.lastSeenAt > 0;
  const idleElapsed = wasSeenBefore ? now - state.lastSeenAt : 0;
  const cooldownElapsed = state.lastPreconnectAt > 0 ? now - state.lastPreconnectAt : PRECONNECT_COOLDOWN_MS;
  state.lastSeenAt = now;
  if (options.requireIdleWindow !== false && (!wasSeenBefore || idleElapsed < IDLE_PRECONNECT_THRESHOLD_MS)) {
    return false;
  }
  if (cooldownElapsed < PRECONNECT_COOLDOWN_MS) return false;
  state.lastPreconnectAt = now;
  try {
    preconnectFn(gate.origin, options.preconnectInit);
    return true;
  } catch {
    return false;
  }
}

export function resetPreconnectOriginStatesForTests(): void {
  preconnectOriginStates.clear();
}



export interface PaceAwareFetch {
  waitForPacing?: (signal?: AbortSignal) => Promise<ProviderRequestSlot | undefined>;
  unpacedFetch?: typeof globalThis.fetch;
  fetchWithPacingSlot?: (slot: ProviderRequestSlot | undefined, input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => Promise<Response>;
}

export type ProviderFetch = typeof globalThis.fetch & PaceAwareFetch;

/**
 * Apply the physical-send connection policy to whichever fetch actually performs the send.
 *
 * The executor `providerFetch` builds is not the only physical boundary. A `dispatchOverride`
 * that revalidates credentials re-reads `route.provider.fetch` at send time -- reselection can
 * install a different provider transport after this wrapper was constructed -- and then calls
 * that fetch directly instead of the supplied executor. Keeping the policy inside the executor
 * alone therefore left every provider-scoped transport reusing a pooled socket for a host the
 * operator had named in `EPX_FRESH_CONNECTION_HOSTS` (#4992). The policy belongs around the
 * selected fetch so it follows the selection rather than the construction.
 *
 * Idempotent on purpose: an override that hands the send back to the supplied executor passes
 * through here twice, and both passes derive the same headers from the same wire URL.
 */
export function sendWithConnectionPolicy(
  physicalFetch: typeof globalThis.fetch,
  rawInput: Parameters<typeof globalThis.fetch>[0],
  init?: RequestInit,
  egress?: ProviderEgressBinding,
): Promise<Response> {
  let input = rawInput;
  let headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  // Plugin rewrites (src/plugins/upstream-hooks.ts) run here, after the caller chose between
  // the Codex WebSocket and HTTP, and before the connection and egress decisions below so
  // those follow the rewritten destination. Nested passes rewrite once, like the egress mark.
  // A rewrite onto this machine's loopback dials directly: a proxy chosen for the provider
  // (per-provider or HTTP_PROXY) cannot reach a local sidecar. The WebSocket dial does the same.
  const rewriteDone = (init as Record<symbol, unknown> | undefined)?.[UPSTREAM_REWRITTEN] === true;
  let redirectedToLoopback = false;
  if (!rewriteDone) {
    const original = input instanceof Request ? input.url : String(input);
    const target = rewriteUpstream(original, headers, "http");
    headers = target.headers as Headers;
    if (target.url !== original) {
      redirectedToLoopback = isLoopbackUrl(target.url);
      input = input instanceof Request ? new Request(target.url, input) : target.url;
    }
  }
  const fresh = wantsFreshConnection(input);
  if (fresh) {
    headers.set("Connection", "close");
  }
  // Decided here, against the destination this send is actually going to, and around whichever
  // executor was just selected. A `dispatchOverride` that rebuilds a queued request can change
  // both the upstream host and the provider transport after the wrapper was constructed, so a
  // route resolved at construction could be applied to a different host than it was decided for.
  // These calls nest: an override decides with its own binding and then hands the send to the
  // executor `providerFetch` supplied, which is another one of these. The outermost caller holds
  // the reselected provider and the rebuilt destination, so it decides and marks the init; the
  // inner pass honours that mark rather than recomputing from a stale closure.
  const alreadyDecided = (init as Record<symbol, unknown> | undefined)?.[EGRESS_DECIDED] === true;
  const decide = egress !== undefined && !alreadyDecided && !redirectedToLoopback;
  const egressInit = redirectedToLoopback
    ? { proxy: false as const }
    : decide ? providerEgressSendInit(egress, physicalFetch, input) : {};
  // Bun can reset large native Codex string uploads before receiving headers while
  // the identical UTF-8 buffer succeeds. Convert only at the final HTTP send so
  // WebSocket selection still sees the serialized string and no retry is added.
  // Opt-in compression (#7247) takes precedence at the same boundary and also yields bytes. Every
  // retry and HTTP fallback re-enters here with the caller's original string, so each send derives
  // its own coded bytes; `headers` is already this send's private copy.
  const target = input instanceof Request ? input.url : String(input);
  const body = init?.body;
  const compressed = compressUpstreamRequestBody(target, body, headers);
  if (compressed) {
    headers.set("Content-Encoding", compressed.encoding);
    headers.delete("Content-Length");
  }
  const largeCodexBody = !compressed && typeof body === "string"
    && isCanonicalCodexResponsesUrl(target)
    && Buffer.byteLength(body, "utf8") >= 1024 * 1024;
  const sendInit: RequestInit = {
    ...init,
    ...(compressed ? { body: compressed.body } : largeCodexBody ? { body: Buffer.from(body, "utf8") } : {}),
    headers,
    redirect: "manual",
    ...(fresh ? { keepalive: false } : {}),
    ...egressInit,
    ...(decide || redirectedToLoopback ? { [EGRESS_DECIDED]: true } : {}),
    ...{ [UPSTREAM_REWRITTEN]: true },
  };
  (init as Record<symbol, ((destination: string, headers: Headers) => void) | undefined> | undefined)?.[PHYSICAL_SEND_GUARD]?.(target, headers);
  // Final headers, after plugin rewrites: an upstream can only echo what it received here, so the
  // request log refuses any diagnostic that repeats one of these values (see request-log-terminal-status).
  outboundCredentials().remember(headers);
  const signal = sendInit.signal ?? (input instanceof Request ? input.signal : undefined);
  if (signal?.aborted) return Promise.reject(signal.reason);
  (init as Record<symbol, ((body: BodyInit | null | undefined) => void) | undefined> | undefined)?.[PHYSICAL_DISPATCH]?.(body);
  (init as Record<symbol, ((destination: string, headers: Headers) => void) | undefined> | undefined)?.[PHYSICAL_SEND_OBSERVER]?.(target, headers);
  return physicalFetch(input, sendInit);
}

interface CodexWsExecutor { provider: EpxProviderConfig; http: typeof globalThis.fetch }
const codexWsExecutors = new WeakMap<object, CodexWsExecutor>();
const codexWsExecutor = (send: (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => Promise<Response>, binding: CodexWsExecutor) => {
  codexWsExecutors.set(send, binding);
  return send as typeof globalThis.fetch;
};
/**
 * Set for the executor a `dispatchOverride` receives on the WS branch: it must not get HTTP-only
 * send policy. `provider` is the one WS eligibility was checked against; a dispatch-time
 * replacement was not, so it sends through `http` (the same fallback) instead.
 */
export const codexWsExecutorBinding = (execute: unknown): CodexWsExecutor | undefined =>
  typeof execute === "function" ? codexWsExecutors.get(execute) : undefined;

/**
 * Trusted caller key for pooled Codex WS reuse (codexWsCallerKey), taken from data-plane admission
 * and never from the request body. A combo attempt has stripped provisional credentials, so it
 * carries the principal captured at admission, matching request-prepare and core-combo; otherwise
 * `contextPrincipal` resolves it (resolveContextPrincipal).
 */
export function codexWsAdmittedCaller(
  replayPrincipal: Readonly<{ clientPrincipalId: string | undefined }> | undefined,
  contextPrincipal: () => string | undefined,
): string | undefined {
  return codexWsCallerKey(replayPrincipal ? replayPrincipal.clientPrincipalId : contextPrincipal());
}

export interface ProviderFetchOptions {
  /** Shared request-owner admission for another physical send after a proxy delta refusal. */
  captureCodexWsRecovery?: () => PhysicalSendRecovery | undefined;
  /**
   * Observes the body of a Codex WS recovery send after its own permit admitted it. Never books
   * a send: the recovery permit already did. Wired to the replay guard so it judges the full frame
   * that actually left rather than the delta it replaced (#8453).
   */
  onRecoveryPhysicalDispatch?: (body: BodyInit | null | undefined) => void;
  accountAutoPause?: (name: string, provider: EpxProviderConfig, headers: Headers) => AccountAutoPauseObserver | undefined;
  /**
   * Keep this send on HTTP even where the WebSocket upstream would normally be selected.
   *
   * Set by a caller replacing an HTTP stream that already failed: a WS create frame is a
   * different send on a different transport, and the replacement has to be the same kind of
   * exchange the client is already reading.
   */
  httpOnly?: boolean;
  nativeControl?: NativeResponseControl;
  providerName?: string;
  modelId?: string;
  /** One pacing slot was acquired immediately before this fetch wrapper was created. */
  pacingSlotAcquired?: boolean;
  pacingSlot?: ProviderRequestSlot;
  /** A runTurn transport holds one concurrency lease across overlapping physical sends. */
  turnScopedPacing?: boolean;
  /** Captured selected-account observer, attached before the native WS send. */
  onCodexWsQuota?: CodexWsQuotaObserver;
  /** Synchronous admission at actual credential dispatch, after pacing/backoff. */
  beforeDispatch?: (headers: Headers) => void;
  /** One-shot receipt after final local HTTP admission, immediately before executor entry. */
  onPhysicalDispatch?: (body?: BodyInit | null) => void;
  /** Repeatable admission for native successor creates, after pacing and auth checks. */
  onContinuationDispatch?: (frame: { body: Record<string, unknown>; text: string }) => void;
  /**
   * Opt-in (#6969): let a Codex WebSocket send hold empty lifecycle frames so an authoritative
   * upstream refusal before any output settles as a replayable gateway status. Only a caller that
   * restores the projection afterwards (restoreCodexWsPreOutputRefusal) may set it.
   */
  preOutputRefusalHold?: CodexWsPreOutputRefusalHold;
  /**
   * Trusted admitted caller for a Codex WebSocket send (codexWsCallerKey). Pooled sockets and
   * incremental prefixes are scoped to it; absent means no caller may continue a prefix.
   */
  codexWsCaller?: string;
  /** Revalidate/rebuild a queued request at its physical send boundary, after pacing. */
  dispatchOverride?: (input: Parameters<typeof globalThis.fetch>[0], init: RequestInit, execute: typeof globalThis.fetch,
    reacquirePacing?: (provider: EpxProviderConfig, modelId?: string) => Promise<void>) => Promise<Response>;
}

/** Compose provider pacing and transport admission; receipts run only at executor entry. */
export function providerFetch(
  provider: EpxProviderConfig,
  runtime: BunRuntimeGateInput = currentBunRuntimeIdentity(),
  options: ProviderFetchOptions = {},
): ProviderFetch {
  const providerName = options.providerName ?? "<unnamed provider>";
  const customExecutor = (provider as EpxProviderConfig & { fetch?: typeof globalThis.fetch }).fetch;
  // The route is applied at the physical send (see `sendWithConnectionPolicy`). This binding is
  // only what that boundary needs to decide it.
  const egressBinding: ProviderEgressBinding = { providerName, provider };
  // Resolved per request, not once per wrapper: `providers.<name>.noProxy` is evaluated against
  // the destination, so two requests through the same executor can legitimately take different
  // routes. A malformed value throws and rejects the request rather than degrading to the
  // global proxy or to direct, either of which would read as success at the call site.
  const egressFor = (input: Parameters<typeof globalThis.fetch>[0]) => resolveProviderEgress({
    providerName,
    provider,
    url: typeof input === "string" ? input : input instanceof URL ? input : input.url,
  });
  // The built-in executor forwards its init to a transport that honours the proxy option.
  const configuredFetch = markEgressTransparentExecutor(Object.assign(
    (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => configuredOutboundFetch(input, init),
    { preconnect: globalThis.fetch.preconnect?.bind(globalThis.fetch) },
  ) as typeof globalThis.fetch);
  markPassiveKeyTransparent(configuredFetch);
  const base = customExecutor ?? configuredFetch;
  const transport = options.providerName ? providerTlsFetch(options.providerName, provider, base) : base;
  const preconnect = (...args: Parameters<typeof globalThis.fetch.preconnect>): void => {
    // 4-gate guard blocks proxy/tlsProfile/fresh-host/non-public preconnects.
    maybePreconnectIdleOrigin(args[0], base.preconnect, {
      provider,
      providerName,
      hasTlsProfileTransport: transport !== base,
      requireIdleWindow: false,
      preconnectInit: args[1],
    });
  };
  // Rebuilt dispatches must use the same physical-send boundary as ordinary HTTP sends.
  // Return the original 3xx so the response owner retains its retry/health/relay contract.
  //
  // Marked transparent because it forwards its init to a transport that honours the proxy
  // option. Leaving it unmarked would make an ordinary configured provider refuse its own route
  // on every overridden path, after the attempt had already been recorded — an override selects
  // `provider.fetch ?? execute`, and `execute` is this wrapper. It still carries the binding, so
  // an override that simply calls it gets the route decided rather than dropped; an override
  // that decided for itself has already marked the init and this pass defers to that decision.
  const dispatch = markEgressTransparentExecutor(Object.assign(
    (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) =>
      sendWithConnectionPolicy(transport, input, init, egressBinding),
    { preconnect },
  ) as typeof globalThis.fetch);
  inheritPassiveKeyProof(dispatch, transport);
  const httpFetch = Object.assign(
    async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit,
      reacquirePacing?: (provider: EpxProviderConfig, modelId?: string) => Promise<void>,
      // False only for the HTTP fallback of a WS send the override already wrapped: one logical send.
      override: ProviderFetchOptions["dispatchOverride"] | null = options.dispatchOverride) => {
      // Refuse before any dispatch side effect where that is sound. `beforeDispatch` commits
      // attempt accounting and consumes admission state, so a refusal firing after it would
      // charge an attempt for a send that never happens, and a throwing hook would mask the
      // egress error with an unrelated one.
      //
      // With no override, this input and `base` ARE the final destination and executor, so the
      // full decision can be made now. With an override, only the configured value is checked:
      // the override may rebuild against a different host and select a different transport, and
      // refusing on this destination would reject a request whose real route is fine.
      if (override) egressFor(input);
      else providerEgressSendInit(egressBinding, transport, input);
      maybePreconnectIdleOrigin(input, base.preconnect, {
        provider,
        providerName,
        hasTlsProfileTransport: transport !== base,
        requireIdleWindow: true,
      });
      // The hook inspects the outgoing headers and refuses the send by throwing; it is not a
      // mutator, and the copy it receives is deliberately not threaded onward. `Connection`
      // is decided inside `dispatch`, which runs after this, so the fresh-connection policy
      // wins regardless of what any caller or hook put in the header.
      init = slimOutboundCodexHistory(input, init);
      options.beforeDispatch?.(new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)));
      // No proxy option is attached here: a `dispatchOverride` may rebuild this request against
      // a different destination, so the route is decided at the physical send instead.
      const sharedReceipt = (init as Record<symbol, ((body: BodyInit | null | undefined) => void) | undefined> | undefined)?.[WS_FALLBACK_RECEIPT];
      const adapterReceipt = (init as Record<symbol, (() => void) | undefined> | undefined)?.[EXECUTOR_PHYSICAL_SEND_RECEIPT];
      let notified = false;
      const dispatchInit = { ...withUpstreamHttpVersion(input, init, provider), timeout: 0,
        ...(options.onPhysicalDispatch || adapterReceipt || sharedReceipt ? { [PHYSICAL_DISPATCH]: (body: BodyInit | null | undefined) => {
          if (sharedReceipt) sharedReceipt(body);
          else if (!notified) {
            adapterReceipt?.();
            options.onPhysicalDispatch?.(body);
            notified = true;
          }
        } } : {}),
      };
      return override
        ? override(input, dispatchInit, dispatch, reacquirePacing)
        : dispatch(input, dispatchInit);
    },
    { preconnect },
  );
  // ChatGPT Codex backend: streaming turns ride the responses_websockets
  // transport (measured ~3s faster TTFT than the SSE POST queue); everything
  // else keeps the provider's HTTP fetch. See ws-upstream.ts for the details.
  const unobserved = async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit,
    reacquirePacing?: (provider: EpxProviderConfig, modelId?: string) => Promise<void>) => {
    // Turn-state handles are redeemed here, at the send, where the admitted caller, the provider and
    // the outbound account are all settled; a handle bound to anything else is not forwarded.
    const sendHeaders = (sent?: RequestInit) => new Headers(sent?.headers ?? (input instanceof Request ? input.headers : undefined));
    init = redeemOutboundTurnState(init, turnStateBinding(providerName, sendHeaders(init)));
    const upstreamWebsocket = provider.upstreamWebsocket;
    if (!options.httpOnly && typeof input === "string" && init
      && shouldUseCodexWsUpstream(input, init, runtime, upstreamWebsocket)) {
      const keyedPacing = provider.requestPacing?.enabled
        && (provider.requestPacing.keys || provider.requestPacing.keySelection === "round-robin");
      if (keyedPacing || (options.providerName && requestPacingMaxConcurrentRequests(provider, options.modelId) > 0)) {
        if (!pacingWebsocketDowngradeWarned.has(providerName)
          && pacingWebsocketDowngradeWarned.size < EGRESS_DOWNGRADE_NOTICE_LIMIT) {
          pacingWebsocketDowngradeWarned.add(providerName);
          console.warn(`[easyproxy] provider ${JSON.stringify(redactSecretString(providerName))} requires guarded request pacing; serving over HTTP/SSE.`);
        }
        return httpFetch(input, init, reacquirePacing);
      }
      const egress = egressFor(input);
      const explicitWsProxy = codexWsIncrementalUploadEnabled()
        && input === "https://chatgpt.com/backend-api/codex/responses"
        && !(provider as EpxProviderConfig & { fetch?: unknown }).fetch
        && egress.kind === "proxy" && egress.transport === "http" ? egress.proxyUrl : undefined;
      if (providerEgressIsExplicit(egress) && !explicitWsProxy) {
        warnEgressWebsocketDowngradeOnce(providerName, describeProviderEgressForLog(egress));
        return httpFetch(input, init, reacquirePacing);
      }
      // The fallback has to be the same HTTP fetch the non-WS branch would have
      // used, protocol pin included: a WS turn that falls back is serving the
      // request over HTTP, and dropping the provider's `upstreamHttpVersion`
      // there would silently negotiate a transport the operator ruled out.
      let notified = false;
      const recoverPhysicalSend = codexWsIncrementalUploadEnabled() && isCanonicalCodexResponsesUrl(input) && options.codexWsCaller
        ? options.captureCodexWsRecovery?.() : undefined;
      let recoveryDispatch: ((body: BodyInit | null | undefined) => void) | undefined;
      const notifyOnce = (body: BodyInit | null | undefined): void => {
        if (recoveryDispatch) { recoveryDispatch(body); return; }
        if (notified) return;
        (init as Record<symbol, (() => void) | undefined>)[EXECUTOR_PHYSICAL_SEND_RECEIPT]?.();
        options.onPhysicalDispatch?.(body);
        notified = true;
      };
      const fallback = ((url: Parameters<typeof globalThis.fetch>[0], fallbackInit?: RequestInit) =>
        httpFetch(url, { ...fallbackInit, [WS_FALLBACK_RECEIPT]: notifyOnce } as RequestInit, reacquirePacing, null)) as typeof globalThis.fetch;
      // History slimming runs on the final URL and init of every WS send, including an init a
      // dispatchOverride rebuilt, so an override never re-expands the outbound history.
      const finalWsInit = (url: Parameters<typeof globalThis.fetch>[0], wsInit: RequestInit): RequestInit =>
        codexWsIncrementalUploadEnabled() ? (slimOutboundCodexHistory(url, wsInit) ?? wsInit) : wsInit;
      const wsSend = codexWsExecutor((url: Parameters<typeof globalThis.fetch>[0], wsInit?: RequestInit) => codexWsUpstreamFetch(String(url),
        { ...finalWsInit(url, wsInit ?? init), [TURN_STATE_BINDING_INIT]: turnStateBinding(providerName, sendHeaders(wsInit ?? init)) } as RequestInit,
        fallback, runtime, options.onCodexWsQuota, options.beforeDispatch, options.nativeControl,
        async () => { (await waitForPacing(init.signal ?? undefined))?.release(); }, notifyOnce, options.preOutputRefusalHold,
        options.onContinuationDispatch, explicitWsProxy, options.codexWsCaller,
        async (send, estimatedInputTokens) => recoverPhysicalSend ? recoverPhysicalSend(async dispatch => {
          // The recovery frame is a fresh physical start: its own permit (#8149 send ceiling)
          // is claimed first, then the replay guard records the full frame that left (#8453).
          recoveryDispatch = body => { dispatch(); options.onRecoveryPhysicalDispatch?.(body); };
          try { await send(); } finally { recoveryDispatch = undefined; }
        }, estimatedInputTokens) : false, options.providerName),
        { provider, http: markEgressTransparentExecutor(fallback) });
      // A WS frame is a physical send like any other, so it runs the same override: that is where a
      // key-auth send is committed to its attempt row and the send budget is rebound to the
      // credential that left. Without it a key-auth WS turn logged `sendCount: 0`.
      return options.dispatchOverride ? options.dispatchOverride(input, init, wsSend, reacquirePacing) : wsSend(input, init);
    }
    return httpFetch(input, init, reacquirePacing);
  };
  const unpaced = async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit,
    reacquirePacing?: (provider: EpxProviderConfig, modelId?: string) => Promise<void>) => {
    const observe = options.accountAutoPause?.(providerName, provider,
      new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)));
    const observedInit = observe?.physical
      ? { ...init, ...physicalSendObserverInit(observe, input instanceof Request ? input.url : String(input)) } : init;
    const response = await unobserved(input, observedInit, reacquirePacing);
    return observe ? observe(response) : response;
  };
  let pacingSlotAcquired = options.pacingSlotAcquired === true;
  const waitForPacing = async (signal?: AbortSignal): Promise<ProviderRequestSlot | undefined> => {
    if (pacingSlotAcquired) {
      pacingSlotAcquired = false;
      if (!options.pacingSlot && requestPacingMaxConcurrentRequests(provider, options.modelId) > 0) {
        throw new Error("A pre-acquired concurrency slot must be passed to providerFetch");
      }
      // Cursor RunSSE and BidiAppend can overlap. The runTurn owner releases this slot when
      // the whole turn finishes; transferring it to RunSSE's body would admit another turn
      // while a BidiAppend from this one is still active.
      if (!options.pacingSlot?.released) return options.turnScopedPacing ? undefined : options.pacingSlot;
    }
    if (options.providerName) {
      return waitForProviderRequestSlot(options.providerName, provider, options.modelId, signal,
        options.turnScopedPacing && options.pacingSlot?.leased && !options.pacingSlot.released
          ? { concurrency: false } : undefined);
    }
    if (requestPacingMaxConcurrentRequests(provider, options.modelId) > 0) {
      throw new Error("A provider name is required for request concurrency pacing");
    }
  };
  const fetchWithPacingSlot = async (slot: ProviderRequestSlot | undefined, input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const reacquirePacing = async (refreshed: EpxProviderConfig, modelId?: string) => {
      if (options.turnScopedPacing) throw new Error("Cannot replace a turn-scoped pacing lease during dispatch");
      if (!options.providerName) throw new Error("Refreshed dispatch requires a named pacing owner");
      slot?.release();
      slot = undefined;
      const deadline = (init as Record<symbol, HeaderDeadline> | undefined)?.[HEADER_DEADLINE];
      deadline?.pause();
      try {
        slot = await waitForProviderRequestSlot(providerName, refreshed, modelId, deadline?.clientSignal ?? init?.signal ?? undefined);
      } finally { deadline?.resume(); }
    };
    try {
      const response = await unpaced(input, init, reacquirePacing);
      return trackProviderRequestSlotBody(slot, response);
    } catch (error) {
      slot?.release();
      throw error;
    }
  };
  const wrapped = async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) =>
    fetchWithPacingSlot(await waitForPacing(init?.signal ?? undefined), input, init);
  // The returned wrapper forwards its init down to `dispatch`, which applies the route at the
  // physical send. Adapters that hand this executor back as `provider.fetch` (Cursor does)
  // therefore still carry a per-provider route instead of being refused as opaque.
  const paceAware = Object.assign(wrapped, {
    preconnect,
    waitForPacing,
    fetchWithPacingSlot,
    unpacedFetch: markPhysicalSendReceiptExecutor(Object.assign(unpaced, { preconnect }) as typeof globalThis.fetch),
  });
  markEgressTransparentExecutor(paceAware as unknown as typeof globalThis.fetch);
  if (customExecutor === undefined && transport === base && !options.dispatchOverride) bindProviderSocketRoute(paceAware, providerName, provider);
  const { onPhysicalDispatch, dispatchOverride, beforeDispatch, accountAutoPause, ...supportOptions } = options;
  if (onPhysicalDispatch || dispatchOverride || beforeDispatch || accountAutoPause) {
    let support: ProviderFetch | undefined;
    const getSupport = () => support ??= providerFetch(provider, runtime, {
      ...supportOptions,
      httpOnly: true,
      // Preparation can borrow a live lease across several sends. Only inference can
      // transfer the attempt's lease to a body; attempt cleanup owns unsent leases.
      turnScopedPacing: options.turnScopedPacing || !!options.pacingSlot,
    });
    registerAdapterSupportExecutor(paceAware as ProviderFetch, getSupport);
    registerAdapterSupportExecutor(paceAware.unpacedFetch, () => getSupport().unpacedFetch ?? getSupport());
  }
  return markPhysicalSendReceiptExecutor(paceAware as ProviderFetch);
}



/**
 * Wrap a provider fetch so `onDispatch` fires immediately before the send, not before pacing.
 *
 * `fetchWithHeaderTimeout` awaits `waitForPacing` and only then calls the executor, so a caller
 * that signals at the call site records a dispatch even when a rejected pacing wait means nothing
 * reached the network. That matters when the signal bounds later recovery: the request would lose
 * its fallback on the strength of a send that never happened.
 *
 * The pacing surface is preserved deliberately. `waitForPacing` and `unpacedFetch` are read off
 * the executor by `fetchWithHeaderTimeout`, so a plain function wrapper would silently drop
 * provider pacing and double-send the slot.
 */
export function storedPoolReplayDispatchNotifier(
  executor: ProviderFetch,
  onDispatch: (() => void) | undefined,
): ProviderFetch {
  if (!onDispatch) return executor;
  let notified = false;
  const notifyOnce = (): void => {
    if (notified) return;
    notified = true;
    onDispatch();
  };
  const notifyWithSlot = (slot: ProviderRequestSlot | undefined): void => {
    try { notifyOnce(); } catch (error) { slot?.release(); throw error; }
  };
  const unpacedSource = executor.unpacedFetch ?? executor;
  const unpaced = Object.assign(
    (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
      notifyOnce();
      return unpacedSource(input, init);
    },
    { preconnect: unpacedSource.preconnect },
  ) as ProviderFetch["unpacedFetch"];
  const wrapped = async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    if (executor.fetchWithPacingSlot) {
      const slot = await executor.waitForPacing?.(init?.signal ?? undefined);
      notifyWithSlot(slot);
      return executor.fetchWithPacingSlot(slot, input, init);
    }
    return sendTrackingRequestSlot(await executor.waitForPacing?.(init?.signal ?? undefined), () => unpaced!(input, init));
  };
  if (unpaced) inheritAdapterSupportExecutor(unpaced, unpacedSource);
  const notifying = Object.assign(wrapped, {
    preconnect: executor.preconnect,
    waitForPacing: executor.waitForPacing,
    unpacedFetch: unpaced,
    ...(executor.fetchWithPacingSlot ? { fetchWithPacingSlot: (slot: ProviderRequestSlot | undefined, input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
      notifyWithSlot(slot);
      return executor.fetchWithPacingSlot!(slot, input, init);
    } } : {}),
  }) as ProviderFetch;
  return inheritAdapterSupportExecutor(notifying, executor);
}

/**
 * Fetch through the header deadline with redirects always manual.
 * @param _manualRedirect Ignored; retained for call compatibility. Even false uses manual.
 */
export async function fetchWithHeaderTimeout(
  url: string,
  init: Omit<RequestInit, "signal">,
  abortSignal: AbortSignal,
  timeoutMs: number,
  preferIdentityEncoding = false,
  executor: typeof globalThis.fetch = globalThis.fetch,
  // Retained for existing callers; credential-bearing transport no longer opts out.
  _manualRedirect = false,
): Promise<Response> {
  const pacing = executor as ProviderFetch;
  const slot = pacing.waitForPacing ? await pacing.waitForPacing(abortSignal) : undefined;
  const fetchExecutor = pacing.unpacedFetch ?? executor;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new AbortController();
    const deadline: HeaderDeadline = {
      clientSignal: abortSignal,
      pause() { if (timer) clearTimeout(timer); timer = undefined; },
      resume() {
        this.pause();
        // A non-positive budget disables the header deadline: a local upstream (LM Studio, Ollama)
        // can stay silent for minutes during prompt prefill, so the request is bounded only by the
        // caller's own abort signal. See resolveConnectTimeoutMs in src/stall-timeout.ts.
        if (timeoutMs <= 0) return;
        timer = setTimeout(() => {
          if (!timeout.signal.aborted) timeout.abort(new DOMException("Timeout elapsed", "TimeoutError"));
        }, timeoutMs);
      },
    };
    deadline.resume();
    const headers = new Headers(init.headers);
    // Compressed SSE can be held until the decompressor has a complete block. Streaming calls
    // default to identity for low-latency frame delivery, while an explicit caller choice wins.
    if (preferIdentityEncoding && !headers.has("accept-encoding")) {
      headers.set("accept-encoding", "identity");
    }
    const dispatchInit = {
      ...init,
      headers,
      // Never replay provider credentials or request bodies to a redirect destination.
      // Preserve the 3xx for the owner's existing response/health policy (#914, #1471).
      redirect: "manual" as const,
      signal: AbortSignal.any([abortSignal, timeout.signal]),
      [HEADER_DEADLINE]: deadline,
      timeout: 0,
    };
    return pacing.fetchWithPacingSlot
      ? await pacing.fetchWithPacingSlot(slot, url, dispatchInit)
      : await sendTrackingRequestSlot(slot, () => fetchExecutor(url, dispatchInit));
  } finally {
    if (timer) clearTimeout(timer);
    if (!slot?.bodyTracked) slot?.release();
  }
}

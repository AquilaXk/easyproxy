/**
 * Import-free IPv4/IPv6 literal parser and SSRF destination classifier.
 *
 * Shared between `src/lib/destination-policy.ts` and transport leaves such as
 * `src/server/responses/fetch-helpers.ts` so both enforce identical IPv4/IPv6
 * public-destination rules without pulling config or DNS dependencies into
 * transport-only modules.
 */

export type IpDestinationKind =
  | "public"
  | "loopback"
  | "private"
  | "link-local"
  | "unspecified"
  | "metadata";

export interface IpDestinationAssessment {
  kind: IpDestinationKind;
  detail: string;
}

// WHY: packed big-endian uint32 constants for blocked cloud metadata IPv4 endpoints (100.100.100.200, 169.254.169.254, 169.254.170.2).
const IPV4_META_ALIBABA = 0x646464c8;
const IPV4_META_IMDS = 0xa9fea9fe;
const IPV4_META_ECS = 0xa9feaa02;

const BLOCKED_METADATA_IPV6_HEXTETS: readonly (readonly number[])[] = [
  // fd00:ec2::254 (AWS IPv6 IMDS)
  [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254],
];

const IPV4_MAPPED_PREFIX = [0, 0, 0, 0, 0, 0xffff] as const;
const IPV4_COMPATIBLE_PREFIX = [0, 0, 0, 0, 0, 0] as const;
/** RFC 6052 §2.1 well-known NAT64 prefix, 64:ff9b::/96, as its six leading hextets. */
export const NAT64_WELL_KNOWN_PREFIX = [0x64, 0xff9b, 0, 0, 0, 0] as const;
/** Explicit-zero mapped prefix `::ffff:0:0:0/96` (reserved; non-public). */
export const EXPLICIT_ZERO_MAPPED_PREFIX = [0, 0, 0, 0, 0xffff, 0] as const;

export function normalizeIpHost(hostname: string): string {
  const trimmed = hostname.trim().toLowerCase().replace(/\.+$/, "");
  return trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
}

export function stripIpv6Zone(hostname: string): { bare: string; hasZone: boolean } {
  const idx = hostname.indexOf("%");
  if (idx === -1) return { bare: hostname, hasZone: false };
  return { bare: hostname.slice(0, idx), hasZone: true };
}

function parseIpv4Uint32(hostname: string): number {
  const len = hostname.length;
  if (len < 7 || len > 15) return -1;
  let ip = 0;
  let octet = 0;
  let digits = 0;
  let dots = 0;
  for (let i = 0; i < len; i += 1) {
    const ch = hostname.charCodeAt(i);
    if (ch === 46) {
      if (digits === 0 || dots === 3) return -1;
      ip = ((ip << 8) | octet) >>> 0;
      octet = 0;
      digits = 0;
      dots += 1;
    } else {
      const d = ch - 48;
      if (d < 0 || d > 9) return -1;
      if (digits === 1 && octet === 0) return -1;
      octet = octet * 10 + d;
      digits += 1;
      if (digits > 3 || octet > 255) return -1;
    }
  }
  if (dots !== 3 || digits === 0) return -1;
  return ((ip << 8) | octet) >>> 0;
}

export function parseIpv4Octets(hostname: string): [number, number, number, number] | null {
  const ip = parseIpv4Uint32(hostname);
  if (ip < 0) return null;
  return [(ip >>> 24) & 0xff, (ip >>> 16) & 0xff, (ip >>> 8) & 0xff, ip & 0xff];
}

function classifyIpv4Uint32(ip: number): IpDestinationAssessment {
  if (ip === IPV4_META_ALIBABA || ip === IPV4_META_IMDS || ip === IPV4_META_ECS) {
    return { kind: "metadata", detail: "blocked metadata endpoint" };
  }
  const first = ip >>> 24;
  if (first === 127) return { kind: "loopback", detail: "loopback address" };
  // 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10 (CGNAT)
  if (first === 10 || (ip >>> 20) === 0xac1 || (ip >>> 16) === 0xc0a8 || (ip >>> 22) === 0x191) {
    return { kind: "private", detail: "private-network address" };
  }
  if ((ip >>> 16) === 0xa9fe) return { kind: "link-local", detail: "link-local address" };
  if (first === 0) return { kind: "unspecified", detail: "unspecified address" };
  // Reserved / non-public ranges: protocol-assignment, documentation, benchmark, multicast, future.
  const top24 = ip >>> 8;
  if (top24 === 0xc00000 || top24 === 0xc00002) return { kind: "private", detail: "reserved address" };
  if ((ip >>> 17) === 0x6309) return { kind: "private", detail: "benchmark address" };
  if (top24 === 0xc63364 || top24 === 0xcb0071) return { kind: "private", detail: "documentation address" };
  if (first >= 224) return { kind: "private", detail: "multicast/reserved address" };
  return { kind: "public", detail: "public IP" };
}

export function classifyIpv4Octets(a: number, b: number, c: number, d: number): IpDestinationAssessment {
  const ip = (((a & 0xff) << 24) | ((b & 0xff) << 16) | ((c & 0xff) << 8) | (d & 0xff)) >>> 0;
  return classifyIpv4Uint32(ip);
}

export function classifyIpv4Address(hostname: string): IpDestinationAssessment {
  const ip = parseIpv4Uint32(normalizeIpHost(hostname));
  if (ip < 0) return { kind: "private", detail: "non-global address" };
  return classifyIpv4Uint32(ip);
}

/** Expand an IPv6 literal (without brackets or `%zone`) into its eight 16-bit hextets. */
export function parseIpv6Hextets(hostname: string): number[] | null {
  if (!hostname.includes(":")) return null;
  const halves = hostname.split("::");
  if (halves.length > 2) return null;
  const parseGroups = (part: string, allowDottedTail: boolean): number[] | null => {
    if (!part) return [];
    const pieces = part.split(":");
    const out: number[] = [];
    for (let i = 0; i < pieces.length; i += 1) {
      const piece = pieces[i]!;
      if (piece.includes(".")) {
        if (!allowDottedTail || i !== pieces.length - 1) return null;
        const ip = parseIpv4Uint32(piece);
        if (ip < 0) return null;
        out.push((ip >>> 16) & 0xffff, ip & 0xffff);
      } else if (/^[0-9a-f]{1,4}$/i.test(piece)) {
        out.push(Number.parseInt(piece, 16));
      } else {
        return null;
      }
    }
    return out;
  };
  const hasCompression = halves.length === 2;
  const head = parseGroups(halves[0] ?? "", !hasCompression);
  const tail = hasCompression ? parseGroups(halves[1] ?? "", true) : [];
  if (!head || !tail) return null;
  if (!hasCompression) return head.length === 8 ? head : null;
  const fill = 8 - head.length - tail.length;
  if (fill < 1) return null;
  return [...head, ...Array<number>(fill).fill(0), ...tail];
}

function hextetsMatchPrefix(hextets: readonly number[], prefix: readonly number[]): boolean {
  for (let i = 0; i < prefix.length; i += 1) {
    if (hextets[i] !== prefix[i]) return false;
  }
  return true;
}

function classifyEmbeddedIpv4(hi: number, lo: number): IpDestinationAssessment {
  return classifyIpv4Uint32((((hi & 0xffff) << 16) | (lo & 0xffff)) >>> 0);
}

function finalizeZoneScoped(assessment: IpDestinationAssessment, hasZone: boolean): IpDestinationAssessment {
  if (hasZone && assessment.kind === "public") {
    return { kind: "private", detail: "zone-scoped address" };
  }
  return assessment;
}

function classifyIpv6Hextets(hextets: readonly number[], hasZone: boolean): IpDestinationAssessment {
  if (BLOCKED_METADATA_IPV6_HEXTETS.some(blocked => hextetsMatchPrefix(hextets, blocked))) {
    return { kind: "metadata", detail: "blocked metadata endpoint" };
  }
  // IPv4-mapped IPv6 ::ffff:0:0/96 (both dotted and hex forms, compressed or expanded).
  if (hextetsMatchPrefix(hextets, IPV4_MAPPED_PREFIX)) {
    return finalizeZoneScoped(classifyEmbeddedIpv4(hextets[6]!, hextets[7]!), hasZone);
  }
  // NAT64 (RFC 6052): well-known 64:ff9b::/96 wraps an IPv4 peer; local-use 64:ff9b:1::/48 stays non-global.
  if (hextetsMatchPrefix(hextets, NAT64_WELL_KNOWN_PREFIX)) {
    return finalizeZoneScoped(classifyEmbeddedIpv4(hextets[6]!, hextets[7]!), hasZone);
  }
  if (hextets.every((group, index) => group === (index === 7 ? 1 : 0))) {
    return { kind: "loopback", detail: "loopback address" };
  }
  if (hextets.every(group => group === 0)) {
    return { kind: "unspecified", detail: "unspecified address" };
  }
  // Deprecated IPv4-compatible `::/96` is never public and must still preserve embedded
  // metadata/link-local/unspecified risks even under allowPrivateNetwork. Explicit-zero mapped
  // `::ffff:0:0:0/96` stays `non-global address` per #2810/#2812.
  if (hextetsMatchPrefix(hextets, IPV4_COMPATIBLE_PREFIX)) {
    const embedded = classifyEmbeddedIpv4(hextets[6]!, hextets[7]!);
    if (embedded.kind === "metadata" || embedded.kind === "link-local" || embedded.kind === "unspecified") {
      return embedded;
    }
    return { kind: "private", detail: "non-global address" };
  }

  const first = hextets[0]!;
  // Multicast ff00::/8, link-local fe80::/10, deprecated site-local fec0::/10, ULA fc00::/7.
  if (first >= 0xff00) return { kind: "private", detail: "multicast address" };
  if (first >= 0xfe80 && first <= 0xfebf) return { kind: "link-local", detail: "link-local address" };
  if (first >= 0xfec0 && first <= 0xfeff) return { kind: "private", detail: "site-local address" };
  if (first >= 0xfc00 && first <= 0xfdff) return { kind: "private", detail: "private-network address" };
  // 6to4 (RFC 3056, 2002::/16) embeds IPv4 in hextets[1..2]; preserve high-risk kinds, never public.
  if (first === 0x2002) {
    const embedded = classifyEmbeddedIpv4(hextets[1]!, hextets[2]!);
    if (embedded.kind === "metadata" || embedded.kind === "link-local" || embedded.kind === "unspecified" || embedded.kind === "loopback") {
      return embedded;
    }
    return { kind: "private", detail: "6to4 address" };
  }
  if (first === 0x2001) {
    const second = hextets[1]!;
    // Teredo (RFC 4380, 2001:0000::/32) embeds obfuscated client IPv4 in hextets[6..7] XOR 0xffff.
    if (second === 0x0000) {
      const embedded = classifyEmbeddedIpv4(hextets[6]! ^ 0xffff, hextets[7]! ^ 0xffff);
      if (embedded.kind === "metadata" || embedded.kind === "link-local" || embedded.kind === "unspecified" || embedded.kind === "loopback") {
        return embedded;
      }
      return { kind: "private", detail: "Teredo address" };
    }
    // Documentation 2001:db8::/32, benchmarking 2001:2::/48, ORCHID 2001:10::/28 & 2001:20::/28.
    if (second === 0x0db8) return { kind: "private", detail: "documentation address" };
    if (second === 0x0002 && hextets[2] === 0x0000) return { kind: "private", detail: "benchmark address" };
    if (second >= 0x0010 && second <= 0x002f) return { kind: "private", detail: "reserved address" };
  }
  // Only global unicast 2000::/3 (without a local zone id) is treated as a public peer.
  if (first >= 0x2000 && first <= 0x3fff) {
    return finalizeZoneScoped({ kind: "public", detail: "public IP" }, hasZone);
  }
  return { kind: "private", detail: "non-global address" };
}

export function classifyIpv6Address(hostname: string): IpDestinationAssessment {
  // Normalize brackets/case and strip any `%zone` before hextet expansion so expanded, mixed,
  // or zone-scoped forms (`0:0:0:0:0:ffff:7f00:1`, `fd00:0ec2::254`, `fe80::1%en0`) cannot bypass checks.
  const { bare, hasZone } = stripIpv6Zone(normalizeIpHost(hostname));
  const hextets = parseIpv6Hextets(bare);
  if (!hextets) return { kind: "private", detail: "non-global address" };
  return classifyIpv6Hextets(hextets, hasZone);
}

/** Classify a literal IPv4/IPv6 string (including optional brackets or IPv6 `%zone`), or return null for hostnames. */
export function classifyIpLiteral(host: string): IpDestinationAssessment | null {
  const normalized = normalizeIpHost(host);
  if (!normalized) return null;
  const ipv4 = parseIpv4Uint32(normalized);
  if (ipv4 >= 0) return classifyIpv4Uint32(ipv4);
  const { bare, hasZone } = stripIpv6Zone(normalized);
  const hextets = parseIpv6Hextets(bare);
  if (hextets) return classifyIpv6Hextets(hextets, hasZone);
  return null;
}

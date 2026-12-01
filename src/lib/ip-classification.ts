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

const BLOCKED_METADATA_IPV4 = new Set([
  "100.100.100.200",
  "169.254.169.254",
  "169.254.170.2",
]);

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

export function parseIpv4Octets(hostname: string): [number, number, number, number] | null {
  const parts = hostname.split(".");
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

export function classifyIpv4Octets(a: number, b: number, c: number, d: number): IpDestinationAssessment {
  if (BLOCKED_METADATA_IPV4.has(`${a}.${b}.${c}.${d}`)) {
    return { kind: "metadata", detail: "blocked metadata endpoint" };
  }
  if (a === 127) return { kind: "loopback", detail: "loopback address" };
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) {
    return { kind: "private", detail: "private-network address" };
  }
  if (a === 169 && b === 254) return { kind: "link-local", detail: "link-local address" };
  if (a === 0) return { kind: "unspecified", detail: "unspecified address" };
  // Reserved / non-public ranges: protocol-assignment, documentation, benchmark, multicast, future.
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return { kind: "private", detail: "reserved address" };
  if (a === 198 && (b === 18 || b === 19)) return { kind: "private", detail: "benchmark address" };
  if (a === 198 && b === 51 && c === 100) return { kind: "private", detail: "documentation address" };
  if (a === 203 && b === 0 && c === 113) return { kind: "private", detail: "documentation address" };
  if (a >= 224) return { kind: "private", detail: "multicast/reserved address" };
  return { kind: "public", detail: "public IP" };
}

export function classifyIpv4Address(hostname: string): IpDestinationAssessment {
  const normalized = normalizeIpHost(hostname);
  if (BLOCKED_METADATA_IPV4.has(normalized)) return { kind: "metadata", detail: "blocked metadata endpoint" };
  const octets = parseIpv4Octets(normalized);
  if (!octets) return { kind: "private", detail: "non-global address" };
  return classifyIpv4Octets(octets[0], octets[1], octets[2], octets[3]);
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
        const octets = parseIpv4Octets(piece);
        if (!octets) return null;
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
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
  return classifyIpv4Octets((hi >> 8) & 255, hi & 255, (lo >> 8) & 255, lo & 255);
}

function finalizeZoneScoped(assessment: IpDestinationAssessment, hasZone: boolean): IpDestinationAssessment {
  if (hasZone && assessment.kind === "public") {
    return { kind: "private", detail: "zone-scoped address" };
  }
  return assessment;
}

export function classifyIpv6Address(hostname: string): IpDestinationAssessment {
  // Normalize brackets/case and strip any `%zone` before hextet expansion so expanded, mixed,
  // or zone-scoped forms (`0:0:0:0:0:ffff:7f00:1`, `fd00:0ec2::254`, `fe80::1%en0`) cannot bypass checks.
  const { bare, hasZone } = stripIpv6Zone(normalizeIpHost(hostname));
  const hextets = parseIpv6Hextets(bare);
  if (!hextets) return { kind: "private", detail: "non-global address" };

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

/** Classify a literal IPv4/IPv6 string (including optional brackets or IPv6 `%zone`), or return null for hostnames. */
export function classifyIpLiteral(host: string): IpDestinationAssessment | null {
  const normalized = normalizeIpHost(host);
  if (!normalized) return null;
  const ipv4 = parseIpv4Octets(normalized);
  if (ipv4) return classifyIpv4Octets(ipv4[0], ipv4[1], ipv4[2], ipv4[3]);
  const { bare } = stripIpv6Zone(normalized);
  if (parseIpv6Hextets(bare)) return classifyIpv6Address(normalized);
  return null;
}

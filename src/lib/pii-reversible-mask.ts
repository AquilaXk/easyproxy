/**
 * Turn-scoped reversible PII masking (clean-room linear scanner + streaming restorer).
 *
 * Security invariants:
 * - Strictly opt-in (`enabled: true`).
 * - Linear-time scan with zero backtracking regexes; bounded input size, depth, and entity count.
 * - Reverse lookup table lives strictly in memory for the lifetime of a single turn and is
 *   wiped via `dispose()` as soon as the turn completes; raw PII is never logged or persisted.
 * - Payment card detection requires a valid Luhn checksum + known issuer prefix length so
 *   random IDs, hashes, and timestamps are not falsely masked.
 */

export type PiiEntityKind = "email" | "phone" | "card";

export interface EpxPiiMaskingConfig {
  enabled?: boolean;
  entities?: readonly PiiEntityKind[];
}

// WHY: cap scan size, recursion depth, and stored entity table so hostile payloads fail safe in linear time.
export const MAX_PII_MASK_INPUT_BYTES = 4 * 1024 * 1024;
export const MAX_PII_MASK_ENTITIES = 256;
export const MAX_PII_MASK_DEPTH = 32;
const MAX_PLACEHOLDER_LEN = 24;

const DEFAULT_ENTITIES: readonly PiiEntityKind[] = ["email", "phone", "card"];

export interface PiiStreamRestorer {
  push(chunk: string): string;
  flush(): string;
}

export interface PiiMaskTurnContext {
  readonly enabled: boolean;
  readonly entityCount: number;
  maskText(text: string): { text: string; maskedCount: number };
  maskPayloadStringsInPlace(payload: unknown): number;
  restoreText(text: string): string;
  createStreamRestorer(): PiiStreamRestorer;
  dispose(): void;
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isWordChar(code: number): boolean {
  return isAsciiAlpha(code) || isAsciiDigit(code) || code === 95;
}

function isEmailLocalChar(code: number): boolean {
  return isAsciiAlpha(code) || isAsciiDigit(code) || code === 46 || code === 95 || code === 37 || code === 43 || code === 45;
}

function isEmailDomainChar(code: number): boolean {
  return isAsciiAlpha(code) || isAsciiDigit(code) || code === 46 || code === 45;
}

/** Standard Luhn checksum for payment card validation. */
export function passesLuhnCheck(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    const d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    let val = d;
    if (shouldDouble) {
      val *= 2;
      if (val > 9) val -= 9;
    }
    sum += val;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function hasKnownCardPrefixAndLength(digits: string): boolean {
  const len = digits.length;
  const first = digits.charCodeAt(0) - 48;
  if (first === 4) return len === 13 || len === 16 || len === 19; // Visa
  if (first === 5 || first === 2) return len === 16; // Mastercard
  if (first === 3) return len === 14 || len === 15 || len === 16; // Amex / Diners / JCB
  if (first === 6) return len >= 16 && len <= 19; // Discover / UnionPay
  return false;
}

interface RawMatch {
  start: number;
  end: number;
  kind: PiiEntityKind;
}

function scanEmails(text: string, out: RawMatch[]): void {
  const len = text.length;
  let idx = text.indexOf("@");
  while (idx !== -1) {
    let left = idx - 1;
    while (left >= 0 && isEmailLocalChar(text.charCodeAt(left)) && idx - left <= 64) {
      left -= 1;
    }
    const localStart = left + 1;
    let right = idx + 1;
    while (right < len && isEmailDomainChar(text.charCodeAt(right)) && right - idx <= 253) {
      right += 1;
    }
    let domainEnd = right;
    // Trim trailing sentence punctuation (e.g., "alice@example.com.")
    while (domainEnd > idx + 1 && (text.charCodeAt(domainEnd - 1) === 46 || text.charCodeAt(domainEnd - 1) === 45)) {
      domainEnd -= 1;
    }
    const local = text.slice(localStart, idx);
    const domain = text.slice(idx + 1, domainEnd);
    const prevCode = localStart > 0 ? text.charCodeAt(localStart - 1) : -1;
    const nextCode = domainEnd < len ? text.charCodeAt(domainEnd) : -1;
    const lastDot = domain.lastIndexOf(".");
    const tld = lastDot > 0 ? domain.slice(lastDot + 1) : "";
    let tldValid = tld.length >= 2 && tld.length <= 24;
    if (tldValid) {
      for (let i = 0; i < tld.length; i += 1) {
        if (!isAsciiAlpha(tld.charCodeAt(i))) {
          tldValid = false;
          break;
        }
      }
    }
    const localValid = local.length >= 1
      && local.length <= 64
      && !local.startsWith(".")
      && !local.endsWith(".")
      && !local.includes("..");
    const domainValid = domain.length >= 4
      && !domain.startsWith(".")
      && !domain.startsWith("-")
      && !domain.includes("..")
      && tldValid;
    const boundaryOk = (prevCode === -1 || !isWordChar(prevCode))
      && (nextCode === -1 || !isWordChar(nextCode));
    if (localValid && domainValid && boundaryOk) {
      out.push({ start: localStart, end: domainEnd, kind: "email" });
      idx = text.indexOf("@", domainEnd);
      continue;
    }
    idx = text.indexOf("@", idx + 1);
  }
}

function scanCards(text: string, out: RawMatch[]): void {
  const len = text.length;
  let i = 0;
  while (i < len) {
    if (!isAsciiDigit(text.charCodeAt(i))) {
      i += 1;
      continue;
    }
    if (i > 0 && isWordChar(text.charCodeAt(i - 1))) {
      while (i < len && isAsciiDigit(text.charCodeAt(i))) i += 1;
      continue;
    }
    let j = i;
    let digits = "";
    let lastWasSep = false;
    while (j < len && digits.length <= 20) {
      const code = text.charCodeAt(j);
      if (isAsciiDigit(code)) {
        digits += text[j];
        lastWasSep = false;
        j += 1;
      } else if ((code === 32 || code === 45) && !lastWasSep && digits.length > 0 && j + 1 < len && isAsciiDigit(text.charCodeAt(j + 1))) {
        lastWasSep = true;
        j += 1;
      } else {
        break;
      }
    }
    const end = j;
    const nextCode = end < len ? text.charCodeAt(end) : -1;
    if (
      (nextCode === -1 || !isWordChar(nextCode))
      && hasKnownCardPrefixAndLength(digits)
      && passesLuhnCheck(digits)
    ) {
      out.push({ start: i, end, kind: "card" });
      i = end;
      continue;
    }
    i = Math.max(i + 1, end);
  }
}

function isIsoDateLike(raw: string): boolean {
  return raw.length === 10 && raw[4] === "-" && raw[7] === "-";
}

function scanPhones(text: string, out: RawMatch[]): void {
  const len = text.length;
  let i = 0;
  while (i < len) {
    const c = text.charCodeAt(i);
    const startsPlus = c === 43 && i + 1 < len && isAsciiDigit(text.charCodeAt(i + 1));
    const startsParen = c === 40 && i + 1 < len && isAsciiDigit(text.charCodeAt(i + 1));
    const startsDigit = isAsciiDigit(c);
    if (!startsPlus && !startsParen && !startsDigit) {
      i += 1;
      continue;
    }
    if (i > 0 && (isWordChar(text.charCodeAt(i - 1)) || text.charCodeAt(i - 1) === 46 || text.charCodeAt(i - 1) === 45)) {
      i += 1;
      continue;
    }
    let j = i;
    let digits = "";
    let separatorCount = 0;
    let openParens = 0;
    let dotCount = 0;
    while (j < len && j - i <= 24) {
      const code = text.charCodeAt(j);
      if (isAsciiDigit(code)) {
        digits += text[j];
        j += 1;
      } else if (j === i && code === 43) {
        j += 1;
      } else if (code === 40 && openParens === 0) {
        openParens += 1;
        separatorCount += 1;
        j += 1;
      } else if (code === 41 && openParens === 1) {
        openParens = 2;
        separatorCount += 1;
        j += 1;
      } else if (code === 45 || code === 32 || code === 46) {
        if (code === 46) dotCount += 1;
        separatorCount += 1;
        j += 1;
      } else {
        break;
      }
    }
    let end = j;
    while (end > i && !isAsciiDigit(text.charCodeAt(end - 1))) {
      end -= 1;
    }
    const raw = text.slice(i, end);
    const nextCode = end < len ? text.charCodeAt(end) : -1;
    const validBoundary = nextCode === -1 || (!isWordChar(nextCode) && nextCode !== 46 && nextCode !== 45);
    const validParens = openParens === 0 || openParens === 2;
    const hasExplicitPhoneFormat = startsPlus || (separatorCount >= 2 && dotCount < 3);
    if (
      validBoundary
      && validParens
      && hasExplicitPhoneFormat
      && digits.length >= 10
      && digits.length <= 15
      && !isIsoDateLike(raw)
    ) {
      out.push({ start: i, end, kind: "phone" });
      i = end;
      continue;
    }
    i += 1;
  }
}

function collectNonOverlappingMatches(text: string, enabledKinds: ReadonlySet<PiiEntityKind>): RawMatch[] {
  const candidates: RawMatch[] = [];
  if (enabledKinds.has("email")) scanEmails(text, candidates);
  if (enabledKinds.has("card")) scanCards(text, candidates);
  if (enabledKinds.has("phone")) scanPhones(text, candidates);
  if (candidates.length <= 1) return candidates;
  const priority: Record<PiiEntityKind, number> = { email: 0, card: 1, phone: 2 };
  candidates.sort((a, b) => (a.start - b.start) || (priority[a.kind] - priority[b.kind]) || (b.end - a.end));
  const accepted: RawMatch[] = [];
  let cursor = 0;
  for (const m of candidates) {
    if (m.start < cursor) continue;
    accepted.push(m);
    cursor = m.end;
  }
  return accepted;
}

function placeholderPrefixFor(kind: PiiEntityKind): string {
  switch (kind) {
    case "email": return "PII_EMAIL";
    case "phone": return "PII_PHONE";
    case "card": return "PII_CARD";
    default: {
      const _exhaustive: never = kind;
      return String(_exhaustive);
    }
  }
}

function replaceKnownTokens(text: string, reverse: ReadonlyMap<string, string>): string {
  if (reverse.size === 0 || !text.includes("[PII_")) return text;
  let out = "";
  let pos = 0;
  const len = text.length;
  while (pos < len) {
    const start = text.indexOf("[PII_", pos);
    if (start === -1) {
      out += text.slice(pos);
      break;
    }
    const close = text.indexOf("]", start + 5);
    if (close === -1 || close - start > MAX_PLACEHOLDER_LEN) {
      out += text.slice(pos, start + 5);
      pos = start + 5;
      continue;
    }
    const token = text.slice(start, close + 1);
    const original = reverse.get(token);
    if (original !== undefined) {
      out += text.slice(pos, start) + original;
      pos = close + 1;
    } else {
      out += text.slice(pos, start + 5);
      pos = start + 5;
    }
  }
  return out;
}

function trailingPartialTokenIndex(text: string): number {
  const startSearch = Math.max(0, text.length - MAX_PLACEHOLDER_LEN);
  const lastOpen = text.lastIndexOf("[");
  if (lastOpen === -1 || lastOpen < startSearch) return -1;
  const tail = text.slice(lastOpen);
  if (tail.includes("]")) return -1;
  if ("[PII_".startsWith(tail)) return lastOpen;
  if (tail.startsWith("[PII_")) return lastOpen;
  return -1;
}

/** Creates an isolated, turn-scoped reversible PII masking context. */
export function createPiiMaskTurnContext(config?: EpxPiiMaskingConfig): PiiMaskTurnContext {
  const enabled = config?.enabled === true;
  const enabledKinds = new Set<PiiEntityKind>(
    config?.entities && config.entities.length > 0 ? config.entities : DEFAULT_ENTITIES,
  );
  const forward = new Map<string, string>();
  const reverse = new Map<string, string>();
  const counters: Record<PiiEntityKind, number> = { email: 0, phone: 0, card: 0 };
  let disposed = false;

  const getOrCreateToken = (kind: PiiEntityKind, raw: string): string | null => {
    const key = `${kind}\0${raw}`;
    const existing = forward.get(key);
    if (existing !== undefined) return existing;
    if (reverse.size >= MAX_PII_MASK_ENTITIES) return null;
    counters[kind] += 1;
    const token = `[${placeholderPrefixFor(kind)}_${counters[kind]}]`;
    forward.set(key, token);
    reverse.set(token, raw);
    return token;
  };

  const maskText = (text: string): { text: string; maskedCount: number } => {
    if (!enabled || disposed || text.length === 0) return { text, maskedCount: 0 };
    if (Buffer.byteLength(text, "utf8") > MAX_PII_MASK_INPUT_BYTES) {
      return { text, maskedCount: 0 };
    }
    const matches = collectNonOverlappingMatches(text, enabledKinds);
    if (matches.length === 0) return { text, maskedCount: 0 };
    let out = "";
    let cursor = 0;
    let maskedCount = 0;
    for (const m of matches) {
      const raw = text.slice(m.start, m.end);
      const token = getOrCreateToken(m.kind, raw);
      if (token === null) continue;
      out += text.slice(cursor, m.start) + token;
      cursor = m.end;
      maskedCount += 1;
    }
    if (maskedCount === 0) return { text, maskedCount: 0 };
    out += text.slice(cursor);
    return { text: out, maskedCount };
  };

  const walkMask = (node: unknown, depth: number): number => {
    if (depth > MAX_PII_MASK_DEPTH || node === null || typeof node !== "object") return 0;
    let total = 0;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        const item = node[i];
        if (typeof item === "string") {
          const res = maskText(item);
          if (res.maskedCount > 0) {
            node[i] = res.text;
            total += res.maskedCount;
          }
        } else {
          total += walkMask(item, depth + 1);
        }
      }
      return total;
    }
    const obj = node as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      // Never mutate protocol routing identifiers or structural keys.
      if (key === "model" || key === "type" || key === "role" || key === "id" || key === "call_id" || key === "tool_use_id") {
        continue;
      }
      const val = obj[key];
      if (typeof val === "string") {
        const res = maskText(val);
        if (res.maskedCount > 0) {
          obj[key] = res.text;
          total += res.maskedCount;
        }
      } else {
        total += walkMask(val, depth + 1);
      }
    }
    return total;
  };

  const restoreText = (text: string): string => {
    if (disposed || reverse.size === 0 || text.length === 0) return text;
    return replaceKnownTokens(text, reverse);
  };

  return {
    enabled,
    get entityCount() {
      return reverse.size;
    },
    maskText,
    maskPayloadStringsInPlace(payload: unknown): number {
      if (!enabled || disposed) return 0;
      return walkMask(payload, 0);
    },
    restoreText,
    createStreamRestorer(): PiiStreamRestorer {
      let pending = "";
      return {
        push(chunk: string): string {
          if (disposed || reverse.size === 0) {
            const combined = pending + chunk;
            pending = "";
            return combined;
          }
          const combined = pending + chunk;
          const partialIdx = trailingPartialTokenIndex(combined);
          if (partialIdx !== -1) {
            const safe = combined.slice(0, partialIdx);
            pending = combined.slice(partialIdx);
            return replaceKnownTokens(safe, reverse);
          }
          pending = "";
          return replaceKnownTokens(combined, reverse);
        },
        flush(): string {
          if (pending.length === 0) return "";
          const tail = pending;
          pending = "";
          return disposed ? tail : replaceKnownTokens(tail, reverse);
        },
      };
    },
    dispose(): void {
      disposed = true;
      forward.clear();
      reverse.clear();
    },
  };
}

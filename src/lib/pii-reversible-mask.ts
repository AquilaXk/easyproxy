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

import { canWriteProperty } from "./mutable-json-copy";
import { carryPacedStream, pacedQueuingStrategy } from "./paced-stream";

export type PiiEntityKind = "email" | "phone" | "card";

export interface EpxPiiMaskingConfig {
  enabled?: boolean;
  entities?: readonly PiiEntityKind[];
}

// WHY: cap scan size, recursion depth, node count, and stored entity table so hostile payloads fail safe in linear time.
export const MAX_PII_MASK_INPUT_BYTES = 4 * 1024 * 1024;
export const MAX_PII_MASK_TOTAL_BYTES = 8 * 1024 * 1024;
export const MAX_PII_MASK_NODES = 50_000;
export const MAX_PII_MASK_ENTITIES = 256;
export const MAX_PII_MASK_DEPTH = 32;
const MAX_PLACEHOLDER_LEN = 24;
const BINARY_DATA_URL_PREFIX_RE = /^data:(?:image|audio|video|application\/(?:pdf|octet-stream))[^,]{0,128};base64,/i;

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

const MASK_DIGIT = 1 << 0;
const MASK_ALPHA = 1 << 1;
const MASK_WORD = 1 << 2;
const MASK_EMAIL_LOCAL = 1 << 3;
const MASK_EMAIL_DOMAIN = 1 << 4;

// WHY: pack all five PII ASCII character-class predicates into a single 128-byte L1-resident LUT.
const ASCII_CLASS = /* @__PURE__ */ (() => {
  const table = new Uint8Array(128);
  for (let c = 48; c <= 57; c += 1) {
    table[c] = MASK_DIGIT | MASK_WORD | MASK_EMAIL_LOCAL | MASK_EMAIL_DOMAIN;
  }
  for (let c = 65; c <= 90; c += 1) {
    table[c] = MASK_ALPHA | MASK_WORD | MASK_EMAIL_LOCAL | MASK_EMAIL_DOMAIN;
  }
  for (let c = 97; c <= 122; c += 1) {
    table[c] = MASK_ALPHA | MASK_WORD | MASK_EMAIL_LOCAL | MASK_EMAIL_DOMAIN;
  }
  table[95] = MASK_WORD | MASK_EMAIL_LOCAL; // '_'
  table[46] = MASK_EMAIL_LOCAL | MASK_EMAIL_DOMAIN; // '.'
  table[45] = MASK_EMAIL_LOCAL | MASK_EMAIL_DOMAIN; // '-'
  table[37] = MASK_EMAIL_LOCAL; // '%'
  table[43] = MASK_EMAIL_LOCAL; // '+'
  return table;
})();

// WHY: reusable 32-byte digit scratch buffer avoids per-digit string concatenation in sync card/phone scanners (max 21 card / 25 phone digits).
const DIGIT_BUF = new Uint8Array(32);

function isAsciiDigit(code: number): boolean {
  return (code & ~127) === 0 && (ASCII_CLASS[code]! & MASK_DIGIT) !== 0;
}

function isAsciiAlpha(code: number): boolean {
  return (code & ~127) === 0 && (ASCII_CLASS[code]! & MASK_ALPHA) !== 0;
}

function isWordChar(code: number): boolean {
  return (code & ~127) === 0 && (ASCII_CLASS[code]! & MASK_WORD) !== 0;
}

function isEmailLocalChar(code: number): boolean {
  return (code & ~127) === 0 && (ASCII_CLASS[code]! & MASK_EMAIL_LOCAL) !== 0;
}

function isEmailDomainChar(code: number): boolean {
  return (code & ~127) === 0 && (ASCII_CLASS[code]! & MASK_EMAIL_DOMAIN) !== 0;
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

function passesLuhnDigits(digits: Uint8Array, len: number): boolean {
  if (len < 13 || len > 19) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = len - 1; i >= 0; i -= 1) {
    let val = digits[i]!;
    if (shouldDouble) {
      val *= 2;
      if (val > 9) val -= 9;
    }
    sum += val;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function hasKnownCardPrefixAndLengthDigits(first: number, len: number): boolean {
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
    const localLen = idx - localStart;
    const domainStart = idx + 1;
    const domainLen = domainEnd - domainStart;
    if (localLen >= 1 && localLen <= 64 && domainLen >= 4) {
      const prevCode = localStart > 0 ? text.charCodeAt(localStart - 1) : -1;
      const nextCode = domainEnd < len ? text.charCodeAt(domainEnd) : -1;
      if (
        (prevCode === -1 || !isWordChar(prevCode))
        && (nextCode === -1 || !isWordChar(nextCode))
        && text.charCodeAt(localStart) !== 46
        && text.charCodeAt(idx - 1) !== 46
        && text.charCodeAt(domainStart) !== 46
        && text.charCodeAt(domainStart) !== 45
      ) {
        let localValid = true;
        for (let k = localStart + 1; k < idx; k += 1) {
          if (text.charCodeAt(k) === 46 && text.charCodeAt(k - 1) === 46) {
            localValid = false;
            break;
          }
        }
        if (localValid) {
          let lastDot = -1;
          let prevDot = false;
          let domainHasDoubleDot = false;
          for (let k = domainStart; k < domainEnd; k += 1) {
            if (text.charCodeAt(k) === 46) {
              if (prevDot) {
                domainHasDoubleDot = true;
                break;
              }
              prevDot = true;
              lastDot = k;
            } else {
              prevDot = false;
            }
          }
          if (!domainHasDoubleDot && lastDot > domainStart) {
            const tldStart = lastDot + 1;
            const tldLen = domainEnd - tldStart;
            if (tldLen >= 2 && tldLen <= 24) {
              let tldValid = true;
              for (let k = tldStart; k < domainEnd; k += 1) {
                if (!isAsciiAlpha(text.charCodeAt(k))) {
                  tldValid = false;
                  break;
                }
              }
              if (tldValid) {
                out.push({ start: localStart, end: domainEnd, kind: "email" });
                idx = text.indexOf("@", domainEnd);
                continue;
              }
            }
          }
        }
      }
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
    let digitCount = 0;
    let lastWasSep = false;
    let firstSepEnd = -1;
    while (j < len && digitCount <= 20) {
      const code = text.charCodeAt(j);
      if (isAsciiDigit(code)) {
        DIGIT_BUF[digitCount] = code - 48;
        digitCount += 1;
        lastWasSep = false;
        j += 1;
      } else if ((code === 32 || code === 45) && !lastWasSep && digitCount > 0 && j + 1 < len && isAsciiDigit(text.charCodeAt(j + 1))) {
        lastWasSep = true;
        if (firstSepEnd === -1) firstSepEnd = j + 1;
        j += 1;
      } else {
        break;
      }
    }
    const end = j;
    const nextCode = end < len ? text.charCodeAt(end) : -1;
    if (
      digitCount >= 13
      && (nextCode === -1 || !isWordChar(nextCode))
      && hasKnownCardPrefixAndLengthDigits(DIGIT_BUF[0]!, digitCount)
      && passesLuhnDigits(DIGIT_BUF, digitCount)
    ) {
      out.push({ start: i, end, kind: "card" });
      i = end;
      continue;
    }
    // If we bridged across a separator (e.g. "Order 1234 4532-0151-1283-0366"), resume at the
    // next digit group instead of skipping the entire span past a real card number.
    i = firstSepEnd !== -1 ? firstSepEnd : Math.max(i + 1, end);
  }
}

function isIsoDateOrTimestampLikeAt(text: string, start: number, end: number): boolean {
  const rawLen = end - start;
  if (rawLen < 10) return false;
  const s4 = text.charCodeAt(start + 4);
  const s7 = text.charCodeAt(start + 7);
  if ((s4 === 45 && s7 === 45) || (s4 === 47 && s7 === 47)) {
    const year = Number(text.slice(start, start + 4));
    const month = Number(text.slice(start + 5, start + 7));
    const day = Number(text.slice(start + 8, start + 10));
    if (year >= 1900 && year <= 2199 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      if (rawLen === 10) return true;
      const c10 = text.charCodeAt(start + 10);
      return c10 === 32 || c10 === 84 || c10 === 45; // ' ', 'T', '-'
    }
  }
  return false;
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
    const prev = i > 0 ? text.charCodeAt(i - 1) : -1;
    if (prev !== -1 && (isWordChar(prev) || prev === 46 || prev === 45 || prev === 58)) {
      i += 1;
      continue;
    }
    let j = i;
    let digitCount = 0;
    let separatorCount = 0;
    let openParens = 0;
    let dotCount = 0;
    while (j < len && j - i <= 24) {
      const code = text.charCodeAt(j);
      if (isAsciiDigit(code)) {
        DIGIT_BUF[digitCount] = code - 48;
        digitCount += 1;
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
    const nextCode = end < len ? text.charCodeAt(end) : -1;
    // Reject trailing ':' as well so timestamps like "2026-12-13 15:07:30" never match as phones.
    const validBoundary = nextCode === -1 || (!isWordChar(nextCode) && nextCode !== 46 && nextCode !== 45 && nextCode !== 58);
    const validParens = openParens === 0 || openParens === 2;
    const hasExplicitPhoneFormat = startsPlus || (separatorCount >= 2 && dotCount < 3);
    if (
      validBoundary
      && validParens
      && hasExplicitPhoneFormat
      && digitCount >= 10
      && digitCount <= 15
      && !isIsoDateOrTimestampLikeAt(text, i, end)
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

  const walkMask = (
    node: unknown,
    depth: number,
    visited: WeakSet<object>,
    budget: { nodes: number; bytes: number },
  ): number => {
    if (depth > MAX_PII_MASK_DEPTH || node === null || typeof node !== "object") return 0;
    if (visited.has(node) || budget.nodes >= MAX_PII_MASK_NODES || budget.bytes >= MAX_PII_MASK_TOTAL_BYTES) {
      return 0;
    }
    visited.add(node);
    const frozen = Object.isFrozen(node);
    let total = 0;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        budget.nodes += 1;
        if (budget.nodes > MAX_PII_MASK_NODES || budget.bytes >= MAX_PII_MASK_TOTAL_BYTES) break;
        const item = node[i];
        if (typeof item === "string") {
          if (BINARY_DATA_URL_PREFIX_RE.test(item)) continue;
          budget.bytes += item.length;
          if (budget.bytes > MAX_PII_MASK_TOTAL_BYTES) break;
          if (!frozen && canWriteProperty(node, i)) {
            const res = maskText(item);
            if (res.maskedCount > 0) {
              node[i] = res.text;
              total += res.maskedCount;
            }
          }
        } else {
          total += walkMask(item, depth + 1, visited, budget);
        }
      }
      return total;
    }
    const obj = node as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      budget.nodes += 1;
      if (budget.nodes > MAX_PII_MASK_NODES || budget.bytes >= MAX_PII_MASK_TOTAL_BYTES) break;
      // Never mutate protocol routing identifiers, binary media fields, or structural keys.
      if (
        key === "model"
        || key === "type"
        || key === "role"
        || key === "id"
        || key === "call_id"
        || key === "tool_use_id"
        || key === "file_data"
        || (key === "data" && (obj.type === "base64" || typeof obj.media_type === "string" || typeof obj.mimeType === "string"))
      ) {
        continue;
      }
      const val = obj[key];
      if (typeof val === "string") {
        if (BINARY_DATA_URL_PREFIX_RE.test(val)) continue;
        budget.bytes += val.length;
        if (budget.bytes > MAX_PII_MASK_TOTAL_BYTES) break;
        if (!frozen && canWriteProperty(obj, key)) {
          const res = maskText(val);
          if (res.maskedCount > 0) {
            obj[key] = res.text;
            total += res.maskedCount;
          }
        }
      } else {
        total += walkMask(val, depth + 1, visited, budget);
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
      return walkMask(payload, 0, new WeakSet<object>(), { nodes: 0, bytes: 0 });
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

const MAX_SSE_PII_LINE_BYTES = 4 * 1024 * 1024;

interface SseFrameRestoreState {
  protocol: "none" | "chat" | "anthropic" | "responses";
  lastAnthropicIndex: number;
  lastResponsesMeta?: {
    item_id?: unknown;
    output_index?: unknown;
    content_index?: unknown;
  };
}

function formatSseFrame(lines: readonly string[], eol: "\r\n" | "\n", includeBlankLine: boolean): string {
  const joined = lines.join(eol);
  return includeBlankLine ? `${joined}${eol}${eol}` : `${joined}${eol}`;
}

function formatSseDataLines(payload: string): string[] {
  return payload.split("\n").map(line => `data: ${line}`);
}

function buildResponsesSyntheticDelta(
  flushed: string,
  obj: Record<string, unknown> | undefined,
  state: SseFrameRestoreState,
): string {
  const payload: Record<string, unknown> = {
    type: "response.output_text.delta",
    delta: flushed,
  };
  const itemId = state.lastResponsesMeta?.item_id ?? obj?.item_id;
  const outputIndex = state.lastResponsesMeta?.output_index ?? obj?.output_index;
  const contentIndex = state.lastResponsesMeta?.content_index ?? obj?.content_index;
  if (itemId !== undefined) payload.item_id = itemId;
  if (outputIndex !== undefined) payload.output_index = outputIndex;
  if (contentIndex !== undefined) payload.content_index = contentIndex;
  return JSON.stringify(payload);
}

function buildSyntheticFlushFrame(
  flushed: string,
  state: SseFrameRestoreState,
  eol: "\r\n" | "\n",
  obj?: Record<string, unknown>,
  fallbackProtocol?: "chat",
): string {
  if (flushed.length === 0) return "";
  const protocol = state.protocol === "none" ? (fallbackProtocol ?? "none") : state.protocol;
  if (protocol === "anthropic") {
    const synthetic = JSON.stringify({
      type: "content_block_delta",
      index: state.lastAnthropicIndex,
      delta: { type: "text_delta", text: flushed },
    });
    return formatSseFrame(["event: content_block_delta", `data: ${synthetic}`], eol, true);
  }
  if (protocol === "responses") {
    const synthetic = buildResponsesSyntheticDelta(flushed, obj, state);
    return formatSseFrame(["event: response.output_text.delta", `data: ${synthetic}`], eol, true);
  }
  if (protocol === "chat") {
    const synthetic = JSON.stringify({
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { content: flushed }, finish_reason: null }],
    });
    return formatSseFrame([`data: ${synthetic}`], eol, true);
  }
  return "";
}

function responsesDeltaMetaChanged(
  prev: SseFrameRestoreState["lastResponsesMeta"],
  obj: Record<string, unknown>,
): boolean {
  if (!prev) return false;
  return (obj.item_id !== undefined && prev.item_id !== undefined && obj.item_id !== prev.item_id)
    || (obj.output_index !== undefined && prev.output_index !== undefined && obj.output_index !== prev.output_index)
    || (obj.content_index !== undefined && prev.content_index !== undefined && obj.content_index !== prev.content_index);
}

function transformSseFrameWithPiiRestore(
  frameLines: readonly string[],
  eol: "\r\n" | "\n",
  includeBlankLine: boolean,
  restorer: PiiStreamRestorer,
  ctx: PiiMaskTurnContext,
  state: SseFrameRestoreState,
): string {
  const nonDataLines: string[] = [];
  const dataPayloads: string[] = [];
  for (const line of frameLines) {
    if (line.startsWith("data:")) {
      dataPayloads.push(line.startsWith("data: ") ? line.slice(6) : line.slice(5));
    } else {
      nonDataLines.push(line);
    }
  }
  if (dataPayloads.length === 0) {
    return formatSseFrame(frameLines, eol, includeBlankLine);
  }
  const rawPayload = dataPayloads.join("\n");
  const trimmedPayload = rawPayload.trim();
  if (!trimmedPayload) {
    // Empty data: keepalive/heartbeat frames must pass through untouched without flushing pending tokens.
    return formatSseFrame(frameLines, eol, includeBlankLine);
  }
  if (trimmedPayload === "[DONE]") {
    const flushed = restorer.flush();
    const originalFrame = formatSseFrame([...nonDataLines, ...formatSseDataLines(rawPayload)], eol, includeBlankLine);
    const syntheticFrame = buildSyntheticFlushFrame(flushed, state, eol, undefined, "chat");
    return `${syntheticFrame}${originalFrame}`;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmedPayload);
  } catch {
    const restoredDataLines = dataPayloads.map(payload => `data: ${ctx.restoreText(payload)}`);
    return formatSseFrame([...nonDataLines, ...restoredDataLines], eol, includeBlankLine);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const restoredDataLines = dataPayloads.map(payload => `data: ${ctx.restoreText(payload)}`);
    return formatSseFrame([...nonDataLines, ...restoredDataLines], eol, includeBlankLine);
  }
  const obj = parsed as Record<string, unknown>;

  // OpenAI Chat Completions SSE chunk
  if (Array.isArray(obj.choices) && obj.choices.length === 1) {
    const choice = obj.choices[0] as Record<string, unknown> | undefined;
    if (choice && typeof choice === "object") {
      state.protocol = "chat";
      const delta = choice.delta as Record<string, unknown> | undefined;
      if (delta && typeof delta === "object" && typeof delta.content === "string") {
        let next = restorer.push(delta.content);
        if (choice.finish_reason !== null && choice.finish_reason !== undefined) {
          next += restorer.flush();
        }
        delta.content = next;
        return formatSseFrame([...nonDataLines, `data: ${ctx.restoreText(JSON.stringify(obj))}`], eol, includeBlankLine);
      }
      if (choice.finish_reason !== null && choice.finish_reason !== undefined) {
        const flushed = restorer.flush();
        if (flushed.length > 0) {
          choice.delta = { ...(delta && typeof delta === "object" ? delta : {}), content: flushed };
          return formatSseFrame([...nonDataLines, `data: ${ctx.restoreText(JSON.stringify(obj))}`], eol, includeBlankLine);
        }
      }
      if (delta && typeof delta === "object" && Array.isArray(delta.tool_calls)) {
        const syntheticFrame = buildSyntheticFlushFrame(restorer.flush(), state, eol);
        const restoredFrame = formatSseFrame(
          [...nonDataLines, ...formatSseDataLines(ctx.restoreText(rawPayload))],
          eol,
          includeBlankLine,
        );
        return `${syntheticFrame}${restoredFrame}`;
      }
    }
  }

  // Anthropic Messages SSE events
  if (obj.type === "content_block_delta" && obj.delta && typeof obj.delta === "object") {
    const delta = obj.delta as Record<string, unknown>;
    if (delta.type === "text_delta" && typeof delta.text === "string") {
      let prefixFrame = "";
      if (state.protocol === "anthropic" && typeof obj.index === "number" && obj.index !== state.lastAnthropicIndex) {
        prefixFrame = buildSyntheticFlushFrame(restorer.flush(), state, eol);
      }
      state.protocol = "anthropic";
      if (typeof obj.index === "number") state.lastAnthropicIndex = obj.index;
      delta.text = restorer.push(delta.text);
      return `${prefixFrame}${formatSseFrame([...nonDataLines, `data: ${ctx.restoreText(JSON.stringify(obj))}`], eol, includeBlankLine)}`;
    }
    const syntheticFrame = buildSyntheticFlushFrame(restorer.flush(), state, eol);
    const originalFrame = formatSseFrame(
      [...nonDataLines, ...formatSseDataLines(ctx.restoreText(rawPayload))],
      eol,
      includeBlankLine,
    );
    return `${syntheticFrame}${originalFrame}`;
  }
  if (
    obj.type === "content_block_stop"
    || obj.type === "message_delta"
    || obj.type === "message_stop"
    || obj.type === "content_block_start"
  ) {
    const flushed = restorer.flush();
    const originalFrame = formatSseFrame(
      [...nonDataLines, ...formatSseDataLines(ctx.restoreText(rawPayload))],
      eol,
      includeBlankLine,
    );
    if (flushed.length > 0) {
      const synthetic = JSON.stringify({
        type: "content_block_delta",
        index: state.lastAnthropicIndex,
        delta: { type: "text_delta", text: flushed },
      });
      const syntheticFrame = formatSseFrame(
        ["event: content_block_delta", `data: ${synthetic}`],
        eol,
        true,
      );
      return `${syntheticFrame}${originalFrame}`;
    }
    return originalFrame;
  }

  // OpenAI Responses SSE events
  if (obj.type === "response.output_text.delta" && typeof obj.delta === "string") {
    let prefixFrame = "";
    if (state.protocol === "responses" && responsesDeltaMetaChanged(state.lastResponsesMeta, obj)) {
      prefixFrame = buildSyntheticFlushFrame(restorer.flush(), state, eol);
    }
    state.protocol = "responses";
    state.lastResponsesMeta = {
      ...(obj.item_id !== undefined ? { item_id: obj.item_id } : {}),
      ...(obj.output_index !== undefined ? { output_index: obj.output_index } : {}),
      ...(obj.content_index !== undefined ? { content_index: obj.content_index } : {}),
    };
    obj.delta = restorer.push(obj.delta);
    return `${prefixFrame}${formatSseFrame([...nonDataLines, `data: ${ctx.restoreText(JSON.stringify(obj))}`], eol, includeBlankLine)}`;
  }
  if (typeof obj.type === "string" && obj.type.startsWith("response.")) {
    const flushed = restorer.flush();
    const originalFrame = formatSseFrame(
      [...nonDataLines, ...formatSseDataLines(ctx.restoreText(rawPayload))],
      eol,
      includeBlankLine,
    );
    if (flushed.length > 0) {
      const synthetic = buildResponsesSyntheticDelta(flushed, obj, state);
      const syntheticFrame = formatSseFrame(
        ["event: response.output_text.delta", `data: ${synthetic}`],
        eol,
        true,
      );
      return `${syntheticFrame}${originalFrame}`;
    }
    return originalFrame;
  }

  const restoredDataLines = dataPayloads.map(payload => `data: ${ctx.restoreText(payload)}`);
  return formatSseFrame([...nonDataLines, ...restoredDataLines], eol, includeBlankLine);
}

/**
 * Wraps a JSON or SSE HTTP response to transparently restore turn-scoped `[PII_*]`
 * placeholders across UTF-8, TCP chunk, and SSE token-delta boundaries, wiping the
 * in-memory table on EOF, cancel, or stream error. Returns `response` untouched when
 * no PII was masked or the response is non-2xx.
 */
export function wrapResponseWithPiiRestore(response: Response, ctx: PiiMaskTurnContext | undefined): Response {
  if (!ctx) return response;
  if (!ctx.enabled || ctx.entityCount === 0 || !response.ok || !response.body) {
    ctx.dispose();
    return response;
  }
  const isSse = (response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream");
  const restorer = ctx.createStreamRestorer();
  const decoder = new TextDecoder("utf-8", { ignoreBOM: false });
  const encoder = new TextEncoder();
  const source = response.body;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let lineBuffer = "";
  let frameLines: string[] = [];
  let frameBytes = 0;
  let frameEol: "\r\n" | "\n" = "\n";
  let lastEol: "\r\n" | "\n" = "\n";
  const sseState: SseFrameRestoreState = { protocol: "none", lastAnthropicIndex: 0 };
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    ctx.dispose();
  };
  const drainSseFrames = (text: string, eof: boolean): string => {
    lineBuffer += text;
    let out = "";
    let nlIdx = lineBuffer.indexOf("\n");
    while (nlIdx !== -1) {
      const rawLine = lineBuffer.slice(0, nlIdx);
      lineBuffer = lineBuffer.slice(nlIdx + 1);
      const hasCr = rawLine.endsWith("\r");
      const clean = hasCr ? rawLine.slice(0, -1) : rawLine;
      const lineEol: "\r\n" | "\n" = hasCr ? "\r\n" : "\n";
      lastEol = lineEol;
      if (clean.length === 0) {
        if (frameLines.length > 0) {
          if (hasCr) frameEol = "\r\n";
          out += transformSseFrameWithPiiRestore(frameLines, frameEol, true, restorer, ctx, sseState);
          frameLines = [];
          frameBytes = 0;
          frameEol = "\n";
        } else {
          out += lineEol;
        }
      } else {
        if (frameLines.length === 0) frameEol = lineEol;
        else if (hasCr) frameEol = "\r\n";
        frameLines.push(clean);
        frameBytes += clean.length + lineEol.length;
        if (frameBytes > MAX_SSE_PII_LINE_BYTES) {
          out += transformSseFrameWithPiiRestore(frameLines, frameEol, false, restorer, ctx, sseState);
          frameLines = [];
          frameBytes = 0;
          frameEol = "\n";
        }
      }
      nlIdx = lineBuffer.indexOf("\n");
    }
    if (!eof && lineBuffer.length > MAX_SSE_PII_LINE_BYTES) {
      if (frameLines.length > 0) {
        out += transformSseFrameWithPiiRestore(frameLines, frameEol, false, restorer, ctx, sseState);
        frameLines = [];
        frameBytes = 0;
        frameEol = "\n";
      }
      out += restorer.push(lineBuffer);
      lineBuffer = "";
    }
    if (eof) {
      if (lineBuffer.length > 0) {
        const hasCr = lineBuffer.endsWith("\r");
        const clean = hasCr ? lineBuffer.slice(0, -1) : lineBuffer;
        if (hasCr) frameEol = "\r\n";
        if (clean.length > 0) frameLines.push(clean);
        lineBuffer = "";
      }
      if (frameLines.length > 0) {
        out += transformSseFrameWithPiiRestore(frameLines, frameEol, false, restorer, ctx, sseState);
        frameLines = [];
        frameBytes = 0;
      }
      const tail = restorer.flush();
      if (tail.length > 0) {
        const needsSeparator = out.length > 0 && !out.endsWith(`${lastEol}${lastEol}`);
        const sep = needsSeparator ? (out.endsWith(lastEol) ? lastEol : `${lastEol}${lastEol}`) : "";
        const syntheticFrame = buildSyntheticFlushFrame(tail, sseState, lastEol);
        out += syntheticFrame ? `${sep}${syntheticFrame}` : tail;
      }
    }
    return out;
  };
  const restoredStream = carryPacedStream(source, new ReadableStream<Uint8Array>({
    start() {
      reader = source.getReader();
    },
    async pull(controller) {
      try {
        // Loop until we produce output or reach EOF; returning from pull() without enqueuing
        // stalls WHATWG ReadableStream readers indefinitely when buffering partial frames/tokens.
        for (;;) {
          const { done, value } = await reader!.read();
          if (done) {
            const tail = decoder.decode();
            const out = isSse
              ? drainSseFrames(tail, true)
              : (tail ? restorer.push(tail) : "") + restorer.flush();
            if (out.length > 0) controller.enqueue(encoder.encode(out));
            finish();
            controller.close();
            return;
          }
          const chunkText = decoder.decode(value, { stream: true });
          const restored = isSse ? drainSseFrames(chunkText, false) : restorer.push(chunkText);
          if (restored.length > 0) {
            controller.enqueue(encoder.encode(restored));
            return;
          }
        }
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    async cancel(reason) {
      finish();
      try {
        await reader?.cancel(reason);
      } catch {
        // Ignore upstream cancellation errors.
      }
    },
  }, pacedQueuingStrategy(source)));
  const headers = new Headers(response.headers);
  // Restored PII length differs from placeholder length, so any prior Content-Length is stale.
  headers.delete("content-length");
  return new Response(restoredStream, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

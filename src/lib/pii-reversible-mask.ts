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
    let firstSepEnd = -1;
    while (j < len && digits.length <= 20) {
      const code = text.charCodeAt(j);
      if (isAsciiDigit(code)) {
        digits += text[j];
        lastWasSep = false;
        j += 1;
      } else if ((code === 32 || code === 45) && !lastWasSep && digits.length > 0 && j + 1 < len && isAsciiDigit(text.charCodeAt(j + 1))) {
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
      (nextCode === -1 || !isWordChar(nextCode))
      && hasKnownCardPrefixAndLength(digits)
      && passesLuhnCheck(digits)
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

function isIsoDateOrTimestampLike(raw: string): boolean {
  if (raw.length < 10) return false;
  if ((raw[4] === "-" && raw[7] === "-") || (raw[4] === "/" && raw[7] === "/")) {
    const year = Number(raw.slice(0, 4));
    const month = Number(raw.slice(5, 7));
    const day = Number(raw.slice(8, 10));
    if (year >= 1900 && year <= 2199 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return raw.length === 10 || raw[10] === " " || raw[10] === "T" || raw[10] === "-";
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
    // Reject trailing ':' as well so timestamps like "2026-12-13 15:07:30" never match as phones.
    const validBoundary = nextCode === -1 || (!isWordChar(nextCode) && nextCode !== 46 && nextCode !== 45 && nextCode !== 58);
    const validParens = openParens === 0 || openParens === 2;
    const hasExplicitPhoneFormat = startsPlus || (separatorCount >= 2 && dotCount < 3);
    if (
      validBoundary
      && validParens
      && hasExplicitPhoneFormat
      && digits.length >= 10
      && digits.length <= 15
      && !isIsoDateOrTimestampLike(raw)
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

function transformSseLineWithPiiRestore(
  line: string,
  restorer: PiiStreamRestorer,
  ctx: PiiMaskTurnContext,
): string {
  const hasCr = line.endsWith("\r");
  const clean = hasCr ? line.slice(0, -1) : line;
  const eol = hasCr ? "\r" : "";
  if (!clean.startsWith("data:")) return line;
  const rawPayload = clean.slice(5).trimStart();
  if (!rawPayload || rawPayload === "[DONE]") {
    const flushed = restorer.flush();
    if (flushed.length > 0 && rawPayload === "[DONE]") {
      const synthetic = JSON.stringify({
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { content: flushed }, finish_reason: null }],
      });
      return `data: ${synthetic}${eol}\n\ndata: [DONE]${eol}`;
    }
    return line;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawPayload);
  } catch {
    return `${ctx.restoreText(clean)}${eol}`;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return `${ctx.restoreText(clean)}${eol}`;
  }
  const obj = parsed as Record<string, unknown>;

  // OpenAI Chat Completions SSE chunk
  if (Array.isArray(obj.choices) && obj.choices.length === 1) {
    const choice = obj.choices[0] as Record<string, unknown> | undefined;
    if (choice && typeof choice === "object") {
      const delta = choice.delta as Record<string, unknown> | undefined;
      if (delta && typeof delta === "object" && typeof delta.content === "string") {
        let next = restorer.push(delta.content);
        if (choice.finish_reason !== null && choice.finish_reason !== undefined) {
          next += restorer.flush();
        }
        delta.content = next;
        return `data: ${JSON.stringify(obj)}${eol}`;
      }
      if (choice.finish_reason !== null && choice.finish_reason !== undefined) {
        const flushed = restorer.flush();
        if (flushed.length > 0) {
          choice.delta = { ...(delta && typeof delta === "object" ? delta : {}), content: flushed };
          return `data: ${JSON.stringify(obj)}${eol}`;
        }
      }
    }
  }

  // Anthropic Messages SSE events
  if (obj.type === "content_block_delta" && obj.delta && typeof obj.delta === "object") {
    const delta = obj.delta as Record<string, unknown>;
    if (delta.type === "text_delta" && typeof delta.text === "string") {
      delta.text = restorer.push(delta.text);
      return `data: ${JSON.stringify(obj)}${eol}`;
    }
  }
  if (obj.type === "content_block_stop" || obj.type === "message_delta" || obj.type === "message_stop") {
    const flushed = restorer.flush();
    if (flushed.length > 0) {
      const synthetic = JSON.stringify({
        type: "content_block_delta",
        index: typeof obj.index === "number" ? obj.index : 0,
        delta: { type: "text_delta", text: flushed },
      });
      return `event: content_block_delta${eol}\ndata: ${synthetic}${eol}\n\ndata: ${ctx.restoreText(rawPayload)}${eol}`;
    }
    return `data: ${ctx.restoreText(rawPayload)}${eol}`;
  }

  // OpenAI Responses SSE events
  if (obj.type === "response.output_text.delta" && typeof obj.delta === "string") {
    obj.delta = restorer.push(obj.delta);
    return `data: ${JSON.stringify(obj)}${eol}`;
  }
  if (obj.type === "response.output_text.done" || obj.type === "response.completed") {
    const flushed = restorer.flush();
    const restoredDone = ctx.restoreText(rawPayload);
    if (flushed.length > 0) {
      const synthetic = JSON.stringify({
        type: "response.output_text.delta",
        delta: flushed,
      });
      return `event: response.output_text.delta${eol}\ndata: ${synthetic}${eol}\n\ndata: ${restoredDone}${eol}`;
    }
    return `data: ${restoredDone}${eol}`;
  }

  return `${ctx.restoreText(clean)}${eol}`;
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
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    ctx.dispose();
  };
  const drainSseLines = (text: string, eof: boolean): string => {
    lineBuffer += text;
    if (!eof && lineBuffer.length > MAX_SSE_PII_LINE_BYTES && !lineBuffer.includes("\n")) {
      const passthrough = restorer.push(lineBuffer);
      lineBuffer = "";
      return passthrough;
    }
    let out = "";
    let nlIdx = lineBuffer.indexOf("\n");
    while (nlIdx !== -1) {
      const line = lineBuffer.slice(0, nlIdx);
      lineBuffer = lineBuffer.slice(nlIdx + 1);
      out += `${transformSseLineWithPiiRestore(line, restorer, ctx)}\n`;
      nlIdx = lineBuffer.indexOf("\n");
    }
    if (eof && lineBuffer.length > 0) {
      out += transformSseLineWithPiiRestore(lineBuffer, restorer, ctx);
      lineBuffer = "";
    }
    if (eof) {
      const tail = restorer.flush();
      if (tail.length > 0) out += tail;
    }
    return out;
  };
  const restoredStream = new ReadableStream<Uint8Array>({
    start() {
      reader = source.getReader();
    },
    async pull(controller) {
      try {
        // Loop until we produce output or reach EOF; returning from pull() without enqueuing
        // stalls WHATWG ReadableStream readers indefinitely when buffering partial lines/tokens.
        for (;;) {
          const { done, value } = await reader!.read();
          if (done) {
            const tail = decoder.decode();
            const out = isSse
              ? drainSseLines(tail, true)
              : (tail ? restorer.push(tail) : "") + restorer.flush();
            if (out.length > 0) controller.enqueue(encoder.encode(out));
            finish();
            controller.close();
            return;
          }
          const chunkText = decoder.decode(value, { stream: true });
          const restored = isSse ? drainSseLines(chunkText, false) : restorer.push(chunkText);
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
  });
  const headers = new Headers(response.headers);
  // Restored PII length differs from placeholder length, so any prior Content-Length is stale.
  headers.delete("content-length");
  return new Response(restoredStream, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

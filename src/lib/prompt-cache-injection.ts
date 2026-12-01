/**
 * Anthropic Messages API prompt-cache breakpoint planner and volatile system-clock hygiene.
 *
 * Implements Anthropic's 4-breakpoint cap, monotonic non-increasing TTL ordering across
 * `tools -> system -> messages`, 20-block cache lookback spacing, Vertex legacy `@`-model TTL
 * compatibility, and turn-scoped reminder exclusion using copy-on-write JSON mutation.
 */
import { CopyOnWriteMutator } from "./mutable-json-copy";

export type PromptCacheInjectionTtl = "auto" | "5m" | "1h";

export interface PromptCacheInjectionConfig {
  enabled?: boolean;
  ttl?: PromptCacheInjectionTtl;
  stripVolatileSystemTimestamps?: boolean;
}

export interface PromptCacheInjectionResult {
  injectedBreakpoints: number;
  existingBreakpoints: number;
  normalizedTimestamps: number;
  body?: unknown;
}

export const MAX_ANTHROPIC_CACHE_BREAKPOINTS = 4;

const MAX_SCAN_DEPTH = 16;
const MAX_SCAN_NODES = 4_096;
const MIN_CACHEABLE_SECTION_CHARS = 2_048;
const MAX_CLOCK_TEXT_CHARS = 512 * 1024;
const MAX_SYSTEM_BLOCKS_SCAN = 32;
const MAX_MSG_SCAN = 32;
const MAX_PART_SCAN = 16;
const LOOKBACK_BLOCK_WINDOW = 20;

const SKIPPED_SCAN_KEYS = new Set(["cache_control", "input", "input_schema", "input_examples"]);
const VERTEX_NO_1H_SUFFIXES = [
  "claude-3-7-sonnet",
  "claude-3-5-sonnet-v2",
  "claude-3-5-sonnet",
  "claude-3-opus",
] as const;
const TURN_REMINDER_PREFIXES = ["<system-reminder>", "<ephemeral-reminder>", "<turn-context>"] as const;
const CACHEABLE_NON_TEXT_TYPES = new Set(["tool_result", "document", "image", "tool_use"]);
const CLOCK_SCOPE_WORDS = new Set(["current", "system", "local", "utc"]);

const enum TtlPrecedence {
  FiveMinute = 1,
  DefaultEphemeral = 2,
  OneHour = 3,
}

type Rec = Record<string, unknown>;

interface SectionBreakpoints {
  count: number;
  precedences: TtlPrecedence[];
  aborted: boolean;
}

interface BreakpointSlot {
  messageIdx: number;
  blockIdx: number | null;
  blockOrdinal: number;
  cumulativeChars: number;
  endsTurn: boolean;
}

function asRecord(value: unknown): Rec | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Rec)
    : undefined;
}

function precedenceOfTtl(ttl: unknown): TtlPrecedence {
  if (ttl === "1h") return TtlPrecedence.OneHour;
  if (ttl === undefined) return TtlPrecedence.DefaultEphemeral;
  return TtlPrecedence.FiveMinute;
}

function isDigitAt(text: string, idx: number): boolean {
  if (idx < 0 || idx >= text.length) return false;
  const code = text.charCodeAt(idx);
  return code >= 0x30 && code <= 0x39;
}

function hasIsoDateTimePrefix(value: string): boolean {
  if (value.length < 19) return false;
  const sep = value.charCodeAt(10);
  if (sep !== 0x54 && sep !== 0x20) return false;
  if (value.charCodeAt(4) !== 0x2d || value.charCodeAt(7) !== 0x2d) return false;
  if (value.charCodeAt(13) !== 0x3a || value.charCodeAt(16) !== 0x3a) return false;
  for (const pos of [0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18]) {
    if (!isDigitAt(value, pos)) return false;
  }
  return true;
}

function parseClockLabelPrefix(label: string): boolean {
  let cursor = label.trim().toLowerCase();
  if (cursor.startsWith("- ") || cursor.startsWith("* ")) {
    cursor = cursor.slice(2).trimStart();
  }
  const tokens = cursor.split(/\s+/).filter(Boolean);
  if (tokens.length < 2 || !CLOCK_SCOPE_WORDS.has(tokens[0]!)) return false;
  const tail = tokens.slice(1).join(" ");
  return (
    tail === "time"
    || tail === "datetime"
    || tail === "timestamp"
    || tail === "date time"
    || tail === "date and time"
    || tail === "date & time"
  );
}

function consumeOptionalTimestampTail(value: string, startPos: number): number {
  let pos = startPos;
  if (pos < value.length && value.charCodeAt(pos) === 0x2e) {
    let fracEnd = pos + 1;
    let fracDigits = 0;
    while (fracEnd < value.length && fracDigits < 9 && isDigitAt(value, fracEnd)) {
      fracEnd += 1;
      fracDigits += 1;
    }
    if (fracDigits === 0) return -1;
    pos = fracEnd;
  }

  while (pos < value.length && (value.charCodeAt(pos) === 0x20 || value.charCodeAt(pos) === 0x09)) {
    pos += 1;
  }
  if (pos >= value.length) return pos;

  const rest = value.slice(pos);
  const upperRest = rest.toUpperCase();
  if (upperRest.startsWith("UTC") || upperRest.startsWith("GMT")) {
    pos += 3;
  } else if (upperRest.startsWith("Z")) {
    pos += 1;
  } else if ((rest[0] === "+" || rest[0] === "-") && isDigitAt(rest, 1) && isDigitAt(rest, 2)) {
    if (rest[3] === ":" && isDigitAt(rest, 4) && isDigitAt(rest, 5)) {
      pos += 6;
    } else if (isDigitAt(rest, 3) && isDigitAt(rest, 4)) {
      pos += 5;
    } else {
      return -1;
    }
  } else {
    return -1;
  }

  while (pos < value.length && (value.charCodeAt(pos) === 0x20 || value.charCodeAt(pos) === 0x09)) {
    pos += 1;
  }
  return pos === value.length ? pos : -1;
}

function stripClockTimeFromLine(line: string): { line: string; changed: boolean } {
  const colonIdx = line.indexOf(":");
  if (colonIdx <= 0) return { line, changed: false };
  const label = line.slice(0, colonIdx);
  if (!parseClockLabelPrefix(label)) return { line, changed: false };

  let valStart = colonIdx + 1;
  while (valStart < line.length && (line.charCodeAt(valStart) === 0x20 || line.charCodeAt(valStart) === 0x09)) {
    valStart += 1;
  }
  const value = line.slice(valStart);
  if (!hasIsoDateTimePrefix(value)) return { line, changed: false };

  const consumed = consumeOptionalTimestampTail(value, 19);
  if (consumed === -1) return { line, changed: false };

  let trailingStart = value.length;
  while (trailingStart > 0 && (value.charCodeAt(trailingStart - 1) === 0x20 || value.charCodeAt(trailingStart - 1) === 0x09)) {
    trailingStart -= 1;
  }
  const trailingWs = value.slice(trailingStart);
  return {
    line: `${line.slice(0, valStart)}${value.slice(0, 10)}${trailingWs}`,
    changed: true,
  };
}

function stripVolatileClockText(text: string): { text: string; replacements: number } {
  if (text.length === 0 || text.length > MAX_CLOCK_TEXT_CHARS || !text.includes(":")) {
    return { text, replacements: 0 };
  }
  let hasTimestampMarker = false;
  for (let i = 0; i + 18 < text.length; i += 1) {
    if (text.charCodeAt(i + 4) === 0x2d && text.charCodeAt(i + 7) === 0x2d && hasIsoDateTimePrefix(text.slice(i, i + 19))) {
      hasTimestampMarker = true;
      break;
    }
  }
  if (!hasTimestampMarker) return { text, replacements: 0 };

  const lines = text.split("\n");
  let replacements = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const hasCr = rawLine.endsWith("\r");
    const core = hasCr ? rawLine.slice(0, -1) : rawLine;
    const stripped = stripClockTimeFromLine(core);
    if (stripped.changed) {
      lines[i] = hasCr ? `${stripped.line}\r` : stripped.line;
      replacements += 1;
    }
  }
  return replacements > 0 ? { text: lines.join("\n"), replacements } : { text, replacements: 0 };
}

function mutateField(
  mutator: CopyOnWriteMutator | undefined,
  trail: Array<{ container: Rec | unknown[]; key: string | number }>,
  leafObj: Rec,
  leafKey: string,
  nextValue: unknown,
): void {
  if (mutator) mutator.write(trail, nextValue);
  else leafObj[leafKey] = nextValue;
}

/**
 * Removes wall-clock time-of-day suffixes from dedicated timestamp lines inside `instructions`,
 * `system`, and `system`/`developer` message headers so prompt prefixes stay cache-stable.
 */
export function normalizeVolatileSystemTimestampsInPlace(body: Rec, mutator?: CopyOnWriteMutator): number {
  let normalizedCount = 0;

  if (typeof body.instructions === "string") {
    const res = stripVolatileClockText(body.instructions);
    if (res.replacements > 0) {
      mutateField(mutator, [{ container: body, key: "instructions" }], body, "instructions", res.text);
      normalizedCount += res.replacements;
    }
  }

  const rootAfterInstr = (mutator ? mutator.root : body) as Rec;
  if (typeof rootAfterInstr.system === "string") {
    const res = stripVolatileClockText(rootAfterInstr.system);
    if (res.replacements > 0) {
      mutateField(mutator, [{ container: rootAfterInstr, key: "system" }], rootAfterInstr, "system", res.text);
      normalizedCount += res.replacements;
    }
  } else if (Array.isArray(rootAfterInstr.system)) {
    const sysArr = rootAfterInstr.system;
    const cap = Math.min(sysArr.length, MAX_SYSTEM_BLOCKS_SCAN);
    for (let i = 0; i < cap; i += 1) {
      const block = asRecord(sysArr[i]);
      if (!block || block.type !== "text" || typeof block.text !== "string") continue;
      const res = stripVolatileClockText(block.text);
      if (res.replacements > 0) {
        mutateField(
          mutator,
          [{ container: rootAfterInstr, key: "system" }, { container: sysArr, key: i }, { container: block, key: "text" }],
          block,
          "text",
          res.text,
        );
        normalizedCount += res.replacements;
      }
    }
  }

  for (const field of ["messages", "input"] as const) {
    const startRoot = (mutator ? mutator.root : body) as Rec;
    const startList = startRoot[field];
    if (!Array.isArray(startList) || startList.length === 0) continue;

    const msgLimit = Math.min(startList.length, MAX_MSG_SCAN);
    for (let mIdx = 0; mIdx < msgLimit; mIdx += 1) {
      const curRoot = (mutator ? mutator.root : body) as Rec;
      const curList = curRoot[field];
      if (!Array.isArray(curList)) break;
      const msg = asRecord(curList[mIdx]);
      if (!msg || (msg.role !== "system" && msg.role !== "developer")) continue;

      if (typeof msg.content === "string") {
        const res = stripVolatileClockText(msg.content);
        if (res.replacements > 0) {
          mutateField(
            mutator,
            [{ container: curRoot, key: field }, { container: curList, key: mIdx }, { container: msg, key: "content" }],
            msg,
            "content",
            res.text,
          );
          normalizedCount += res.replacements;
        }
      } else if (Array.isArray(msg.content)) {
        const partLimit = Math.min(msg.content.length, MAX_PART_SCAN);
        for (let pIdx = 0; pIdx < partLimit; pIdx += 1) {
          const pRoot = (mutator ? mutator.root : body) as Rec;
          const pList = pRoot[field];
          if (!Array.isArray(pList)) break;
          const pMsg = asRecord(pList[mIdx]);
          if (!pMsg || !Array.isArray(pMsg.content)) break;
          const part = asRecord(pMsg.content[pIdx]);
          if (!part || typeof part.text !== "string") continue;

          const res = stripVolatileClockText(part.text);
          if (res.replacements > 0) {
            mutateField(
              mutator,
              [
                { container: pRoot, key: field },
                { container: pList, key: mIdx },
                { container: pMsg, key: "content" },
                { container: pMsg.content, key: pIdx },
                { container: part, key: "text" },
              ],
              part,
              "text",
              res.text,
            );
            normalizedCount += res.replacements;
          }
        }
      }
    }
  }

  return normalizedCount;
}

function scanSectionBreakpoints(root: unknown): SectionBreakpoints {
  const precedences: TtlPrecedence[] = [];
  let visited = 0;
  let aborted = false;

  const stack: Array<{ node: unknown; depth: number }> = root === undefined ? [] : [{ node: root, depth: 0 }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.depth > MAX_SCAN_DEPTH || visited >= MAX_SCAN_NODES) {
      aborted = true;
      break;
    }
    visited += 1;

    const current = frame.node;
    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i -= 1) {
        stack.push({ node: current[i], depth: frame.depth + 1 });
      }
      continue;
    }
    const obj = asRecord(current);
    if (!obj) continue;

    const cc = asRecord(obj.cache_control);
    if (cc) {
      precedences.push(precedenceOfTtl(cc.ttl));
    }

    const keys = Object.keys(obj);
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      const key = keys[i]!;
      if (SKIPPED_SCAN_KEYS.has(key)) continue;
      const val = obj[key];
      if (Array.isArray(val) || asRecord(val)) {
        stack.push({ node: val, depth: frame.depth + 1 });
      }
    }
  }

  return { count: precedences.length, precedences, aborted };
}

/** True for Vertex `@`-versioned legacy Claude 3.x models whose validator refuses `ttl: "1h"`. */
export function rejectsOneHourCacheTtl(model: unknown): boolean {
  if (typeof model !== "string") return false;
  const lower = model.trim().toLowerCase();
  const atPos = lower.indexOf("@");
  if (atPos < 0) return false;
  const baseId = lower.slice(0, atPos);
  return VERTEX_NO_1H_SUFFIXES.some(suffix => baseId.endsWith(suffix));
}

function isEligibleAnthropicMessagesPayload(body: Rec): boolean {
  if (!Array.isArray(body.messages) || body.messages.length === 0 || Array.isArray(body.input)) {
    return false;
  }
  if (typeof body.model === "string") {
    const lowerModel = body.model.trim().toLowerCase();
    if (lowerModel.includes("claude-2") || lowerModel.includes("claude-instant")) return false;
  }

  let confirmedAnthropic =
    typeof body.max_tokens === "number"
    || body.system !== undefined
    || asRecord(body.thinking) !== undefined;

  const limit = Math.min(body.messages.length, 64);
  for (let i = 0; i < limit; i += 1) {
    const msg = asRecord(body.messages[i]);
    if (!msg) return false;
    if (msg.role !== "user" && msg.role !== "assistant") return false;
    if (Array.isArray(msg.tool_calls) || msg.function_call !== undefined) return false;
    if (!confirmedAnthropic && Array.isArray(msg.content)) {
      const blockCap = Math.min(msg.content.length, 16);
      for (let b = 0; b < blockCap; b += 1) {
        const block = asRecord(msg.content[b]);
        if (block && (block.type === "tool_use" || block.type === "tool_result" || block.type === "thinking")) {
          confirmedAnthropic = true;
          break;
        }
      }
    }
  }

  return confirmedAnthropic;
}

function boundedSectionCharCount(root: unknown, charCap = 16_384): number {
  let chars = 0;
  let nodes = 0;
  const stack: Array<{ node: unknown; depth: number }> = [{ node: root, depth: 0 }];

  while (stack.length > 0 && chars < charCap && nodes < 512) {
    const { node, depth } = stack.pop()!;
    if (depth > 12) continue;
    nodes += 1;

    if (typeof node === "string") {
      chars += node.length;
      continue;
    }
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i -= 1) {
        stack.push({ node: node[i], depth: depth + 1 });
      }
      continue;
    }
    const obj = asRecord(node);
    if (obj) {
      for (const [k, v] of Object.entries(obj)) {
        chars += k.length;
        stack.push({ node: v, depth: depth + 1 });
      }
    }
  }

  return chars;
}

function isTurnScopedReminder(text: string): boolean {
  const leading = text.trimStart();
  return TURN_REMINDER_PREFIXES.some(prefix => leading.startsWith(prefix));
}

function selectCacheControlMarker(
  preferredTtl: PromptCacheInjectionTtl,
  downstreamMin: TtlPrecedence,
  upstreamMax: TtlPrecedence,
): Rec | null {
  if (downstreamMin > upstreamMax) return null;

  if (preferredTtl === "1h") {
    if (upstreamMax >= TtlPrecedence.OneHour) return { type: "ephemeral", ttl: "1h" };
    if (upstreamMax === TtlPrecedence.DefaultEphemeral) return { type: "ephemeral" };
    return downstreamMin <= TtlPrecedence.FiveMinute ? { type: "ephemeral", ttl: "5m" } : null;
  }

  if (preferredTtl === "5m") {
    return downstreamMin >= TtlPrecedence.OneHour
      ? { type: "ephemeral", ttl: "1h" }
      : { type: "ephemeral", ttl: "5m" };
  }

  return downstreamMin >= TtlPrecedence.OneHour
    ? { type: "ephemeral", ttl: "1h" }
    : { type: "ephemeral" };
}

function isCacheableBlock(block: Rec): boolean {
  const kind = block.type;
  if (kind === "thinking" || kind === "redacted_thinking") return false;
  if (kind === "text") {
    return typeof block.text === "string" && block.text.trim().length > 0 && !isTurnScopedReminder(block.text);
  }
  return typeof kind === "string" && CACHEABLE_NON_TEXT_TYPES.has(kind);
}

function charsAfterLastMessageBreakpoint(messages: unknown[]): number {
  let trailing = 0;
  for (const rawMsg of messages) {
    const msg = asRecord(rawMsg);
    if (!msg) continue;
    if (asRecord(msg.cache_control)) {
      trailing = 0;
      continue;
    }
    if (typeof msg.content === "string") {
      trailing += msg.content.length;
    } else if (Array.isArray(msg.content)) {
      for (const rawBlock of msg.content) {
        const block = asRecord(rawBlock);
        if (!block) continue;
        if (asRecord(block.cache_control)) {
          trailing = 0;
        } else if (trailing < MIN_CACHEABLE_SECTION_CHARS) {
          trailing += boundedSectionCharCount(block, MIN_CACHEABLE_SECTION_CHARS);
        }
      }
    }
  }
  return trailing;
}

function locateLastBreakpointAnchor(messages: unknown[]): { startMsgIdx: number; startBlockIdx: number } {
  for (let mIdx = messages.length - 1; mIdx >= 0; mIdx -= 1) {
    const msg = asRecord(messages[mIdx]);
    if (!msg) continue;
    if (asRecord(msg.cache_control)) {
      return { startMsgIdx: mIdx + 1, startBlockIdx: 0 };
    }
    if (Array.isArray(msg.content)) {
      for (let bIdx = msg.content.length - 1; bIdx >= 0; bIdx -= 1) {
        const block = asRecord(msg.content[bIdx]);
        if (block && asRecord(block.cache_control)) {
          return { startMsgIdx: mIdx, startBlockIdx: bIdx + 1 };
        }
      }
    }
  }
  return { startMsgIdx: 0, startBlockIdx: 0 };
}

function selectIntermediateLookbackTarget(
  slots: readonly BreakpointSlot[],
  tailSlot: BreakpointSlot,
  hadExistingMessageBreakpoints: boolean,
): BreakpointSlot | undefined {
  const preceding = slots.filter(slot => slot.messageIdx < tailSlot.messageIdx);
  if (preceding.length === 0) return undefined;

  if (tailSlot.blockOrdinal > LOOKBACK_BLOCK_WINDOW) {
    const closeToTail = preceding.filter(slot => tailSlot.blockOrdinal - slot.blockOrdinal < LOOKBACK_BLOCK_WINDOW);
    const tailPool = closeToTail.length > 0 ? closeToTail : preceding;
    const withinStart = tailPool.filter(slot => slot.blockOrdinal <= LOOKBACK_BLOCK_WINDOW);
    const startPool = withinStart.length > 0 ? withinStart : tailPool;
    const turnEnds = startPool.filter(slot => slot.endsTurn);
    const chosenPool = turnEnds.length > 0 ? turnEnds : startPool;
    return chosenPool[chosenPool.length - 1];
  }

  if (!hadExistingMessageBreakpoints) {
    const sizedTurns = preceding.filter(
      slot => slot.endsTurn && slot.cumulativeChars >= MIN_CACHEABLE_SECTION_CHARS,
    );
    if (sizedTurns.length > 0) {
      return sizedTurns[sizedTurns.length - 1];
    }
  }
  return undefined;
}

/**
 * Applies prompt-cache normalization and breakpoint injection over an Anthropic Messages request
 * body using copy-on-write mutation so caller objects remain untouched when unchanged.
 */
export function injectPromptCacheBreakpointsInPlace(
  body: unknown,
  config?: PromptCacheInjectionConfig,
): PromptCacheInjectionResult {
  const rootObj = asRecord(body);
  if (!rootObj) {
    return { injectedBreakpoints: 0, existingBreakpoints: 0, normalizedTimestamps: 0, body };
  }

  const cow = new CopyOnWriteMutator(rootObj);
  const normalizedTimestamps = config?.stripVolatileSystemTimestamps === true
    ? normalizeVolatileSystemTimestampsInPlace(rootObj, cow)
    : 0;
  let workingBody = cow.root as Rec;

  if (config?.enabled !== true || !isEligibleAnthropicMessagesPayload(workingBody)) {
    return { injectedBreakpoints: 0, existingBreakpoints: 0, normalizedTimestamps, body: workingBody };
  }
  if (asRecord(workingBody.cache_control)) {
    return { injectedBreakpoints: 0, existingBreakpoints: 1, normalizedTimestamps, body: workingBody };
  }

  const toolsScan = scanSectionBreakpoints(workingBody.tools);
  const systemScan = scanSectionBreakpoints(workingBody.system);
  const messagesScan = scanSectionBreakpoints(workingBody.messages);
  if (toolsScan.aborted || systemScan.aborted || messagesScan.aborted) {
    return { injectedBreakpoints: 0, existingBreakpoints: 0, normalizedTimestamps, body: workingBody };
  }

  const existingBreakpoints = toolsScan.count + systemScan.count + messagesScan.count;
  let freeSlots = MAX_ANTHROPIC_CACHE_BREAKPOINTS - existingBreakpoints;
  if (freeSlots <= 0) {
    return { injectedBreakpoints: 0, existingBreakpoints, normalizedTimestamps, body: workingBody };
  }

  const requestedTtl: PromptCacheInjectionTtl = config.ttl ?? "auto";
  const effectiveTtl: PromptCacheInjectionTtl =
    requestedTtl === "1h" && rejectsOneHourCacheTtl(workingBody.model) ? "5m" : requestedTtl;
  let injected = 0;

  // 1) Static `tools` declaration breakpoint.
  const toolsDownstreamMin = systemScan.precedences.includes(TtlPrecedence.OneHour)
    || messagesScan.precedences.includes(TtlPrecedence.OneHour)
    ? TtlPrecedence.OneHour
    : TtlPrecedence.FiveMinute;
  let toolsCeiling: TtlPrecedence = toolsScan.precedences.length > 0
    ? (Math.min(...toolsScan.precedences) as TtlPrecedence)
    : TtlPrecedence.OneHour;

  if (
    freeSlots > 0
    && toolsScan.count === 0
    && Array.isArray(workingBody.tools)
    && workingBody.tools.length > 0
    && boundedSectionCharCount(workingBody.tools, MIN_CACHEABLE_SECTION_CHARS) >= MIN_CACHEABLE_SECTION_CHARS
  ) {
    const toolsArr = workingBody.tools;
    for (let idx = toolsArr.length - 1; idx >= 0; idx -= 1) {
      const tool = asRecord(toolsArr[idx]);
      if (!tool || asRecord(tool.cache_control)) continue;
      const toolKind = typeof tool.type === "string" ? tool.type : "custom";
      if (toolKind !== "custom" && !("input_schema" in tool)) continue;

      const marker = selectCacheControlMarker(effectiveTtl, toolsDownstreamMin, TtlPrecedence.OneHour);
      if (marker) {
        cow.write(
          [{ container: workingBody, key: "tools" }, { container: toolsArr, key: idx }, { container: tool, key: "cache_control" }],
          marker,
        );
        workingBody = cow.root as Rec;
        toolsCeiling = precedenceOfTtl(marker.ttl);
        injected += 1;
        freeSlots -= 1;
      }
      break;
    }
  }

  // 2) Static `system` prompt breakpoint.
  const systemDownstreamMin = messagesScan.precedences.includes(TtlPrecedence.OneHour)
    ? TtlPrecedence.OneHour
    : TtlPrecedence.FiveMinute;
  let systemCeiling: TtlPrecedence = systemScan.precedences.length > 0
    ? (Math.min(toolsCeiling, ...systemScan.precedences) as TtlPrecedence)
    : toolsCeiling;

  if (
    freeSlots > 0
    && systemScan.count === 0
    && workingBody.system !== undefined
    && boundedSectionCharCount(workingBody.system, MIN_CACHEABLE_SECTION_CHARS) >= MIN_CACHEABLE_SECTION_CHARS
  ) {
    const marker = selectCacheControlMarker(effectiveTtl, systemDownstreamMin, toolsCeiling);
    if (marker) {
      if (typeof workingBody.system === "string" && !isTurnScopedReminder(workingBody.system)) {
        cow.write(
          [{ container: workingBody, key: "system" }],
          [{ type: "text", text: workingBody.system, cache_control: marker }],
        );
        workingBody = cow.root as Rec;
        systemCeiling = Math.min(systemCeiling, precedenceOfTtl(marker.ttl)) as TtlPrecedence;
        injected += 1;
        freeSlots -= 1;
      } else if (Array.isArray(workingBody.system)) {
        const sysArr = workingBody.system;
        for (let idx = sysArr.length - 1; idx >= 0; idx -= 1) {
          const block = asRecord(sysArr[idx]);
          if (!block || asRecord(block.cache_control)) continue;
          if (block.type === "text" && typeof block.text === "string"
              && block.text.trim().length > 0 && !isTurnScopedReminder(block.text)) {
            cow.write(
              [{ container: workingBody, key: "system" }, { container: sysArr, key: idx }, { container: block, key: "cache_control" }],
              marker,
            );
            workingBody = cow.root as Rec;
            systemCeiling = Math.min(systemCeiling, precedenceOfTtl(marker.ttl)) as TtlPrecedence;
            injected += 1;
            freeSlots -= 1;
            break;
          }
        }
      }
    }
  }

  // 3) Conversation `messages` rolling tail + 20-block lookback anchor.
  const messagesCeiling: TtlPrecedence = messagesScan.precedences.length > 0
    ? (Math.min(systemCeiling, ...messagesScan.precedences) as TtlPrecedence)
    : systemCeiling;

  if (
    freeSlots > 0
    && Array.isArray(workingBody.messages)
    && workingBody.messages.length > 0
    && (messagesScan.count === 0
      ? boundedSectionCharCount(workingBody.messages, MIN_CACHEABLE_SECTION_CHARS) >= MIN_CACHEABLE_SECTION_CHARS
      : charsAfterLastMessageBreakpoint(workingBody.messages) >= MIN_CACHEABLE_SECTION_CHARS)
  ) {
    const messagesArr = workingBody.messages;
    const { startMsgIdx, startBlockIdx } = locateLastBreakpointAnchor(messagesArr);

    const slots: BreakpointSlot[] = [];
    let blockOrdinal = 0;
    let cumulativeChars = 0;

    for (let mIdx = startMsgIdx; mIdx < messagesArr.length; mIdx += 1) {
      const msg = asRecord(messagesArr[mIdx]);
      if (!msg) continue;

      if (typeof msg.content === "string") {
        blockOrdinal += 1;
        cumulativeChars += msg.content.length;
        if (msg.content.trim().length > 0 && !isTurnScopedReminder(msg.content)) {
          slots.push({ messageIdx: mIdx, blockIdx: null, blockOrdinal, cumulativeChars, endsTurn: true });
        }
      } else if (Array.isArray(msg.content)) {
        const firstBlock = mIdx === startMsgIdx ? startBlockIdx : 0;
        let lastMsgSlotIdx = -1;
        for (let bIdx = firstBlock; bIdx < msg.content.length; bIdx += 1) {
          const rawBlock = msg.content[bIdx];
          blockOrdinal += 1;
          cumulativeChars += boundedSectionCharCount(rawBlock, MIN_CACHEABLE_SECTION_CHARS);
          const block = asRecord(rawBlock);
          if (block && isCacheableBlock(block)) {
            slots.push({ messageIdx: mIdx, blockIdx: bIdx, blockOrdinal, cumulativeChars, endsTurn: false });
            lastMsgSlotIdx = slots.length - 1;
          }
        }
        if (lastMsgSlotIdx >= 0) {
          slots[lastMsgSlotIdx]!.endsTurn = true;
        }
      }
    }

    const tailSlot = slots.length > 0 ? slots[slots.length - 1] : undefined;
    const tailMarker = tailSlot ? selectCacheControlMarker(effectiveTtl, TtlPrecedence.FiveMinute, messagesCeiling) : null;

    if (tailSlot && tailMarker) {
      const anchorSlot = freeSlots >= 2
        ? selectIntermediateLookbackTarget(slots, tailSlot, messagesScan.count > 0)
        : undefined;
      const anchorMarker = anchorSlot
        ? selectCacheControlMarker(effectiveTtl, precedenceOfTtl(tailMarker.ttl), messagesCeiling)
        : null;

      const writeMessageSlot = (slot: BreakpointSlot, marker: Rec): void => {
        const curRoot = cow.root as Rec;
        const curMsgs = curRoot.messages as unknown[];
        const curMsg = curMsgs[slot.messageIdx] as Rec;
        if (slot.blockIdx === null) {
          cow.write(
            [{ container: curRoot, key: "messages" }, { container: curMsgs, key: slot.messageIdx }, { container: curMsg, key: "content" }],
            [{ type: "text", text: curMsg.content, cache_control: marker }],
          );
        } else {
          const curContent = curMsg.content as unknown[];
          const curBlock = curContent[slot.blockIdx] as Rec;
          cow.write(
            [
              { container: curRoot, key: "messages" },
              { container: curMsgs, key: slot.messageIdx },
              { container: curMsg, key: "content" },
              { container: curContent, key: slot.blockIdx },
              { container: curBlock, key: "cache_control" },
            ],
            marker,
          );
        }
        workingBody = cow.root as Rec;
      };

      if (anchorSlot && anchorMarker) {
        writeMessageSlot(anchorSlot, anchorMarker);
        injected += 1;
        freeSlots -= 1;
      }
      if (freeSlots > 0) {
        writeMessageSlot(tailSlot, tailMarker);
        injected += 1;
        freeSlots -= 1;
      }
    }
  }

  return {
    injectedBreakpoints: injected,
    existingBreakpoints,
    normalizedTimestamps,
    body: cow.root,
  };
}

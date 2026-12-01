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
const VERTEX_NO_1H_MODELS = [
  "claude-3-7-sonnet",
  "claude-3-5-sonnet-v2",
  "claude-3-5-sonnet",
  "claude-3-opus",
] as const;
const TURN_REMINDER_TAGS = ["<system-reminder>", "<ephemeral-reminder>", "<turn-context>"] as const;
const CACHEABLE_NON_TEXT_BLOCK_TYPES = new Set(["tool_result", "document", "image", "tool_use"]);
const CLOCK_LINE_RE =
  /^(\s*(?:[-*]\s*)?(?:current|system|local|utc)\s+(?:date\s*(?:and|&)?\s*time|datetime|time|timestamp)\s*:\s*)(\d{4}-\d{2}-\d{2})[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:\s*(?:Z|UTC|GMT|[+-]\d{2}:?\d{2}))?(\s*)$/gim;

type Rec = Record<string, unknown>;
type TtlOrderRank = 1 | 1.5 | 2;

interface SectionStats {
  count: number;
  ranks: TtlOrderRank[];
  aborted: boolean;
}

interface BreakpointCandidate {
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

function rankForTtl(ttl: unknown): TtlOrderRank {
  if (ttl === "1h") return 2;
  if (ttl === undefined) return 1.5;
  return 1;
}

function redactWallClockTimestamps(text: string): { text: string; replacements: number } {
  if (
    text.length === 0
    || text.length > MAX_CLOCK_TEXT_CHARS
    || !/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/.test(text)
  ) {
    return { text, replacements: 0 };
  }
  let replacements = 0;
  const cleaned = text.replace(CLOCK_LINE_RE, (_all, prefix: string, isoDate: string, suffix: string) => {
    replacements += 1;
    return `${prefix}${isoDate}${suffix}`;
  });
  return { text: cleaned, replacements };
}

function writeField(
  root: Rec,
  mutator: CopyOnWriteMutator | undefined,
  trail: Array<{ container: Rec | unknown[]; key: string | number }>,
  leafContainer: Rec,
  leafKey: string,
  value: unknown,
): void {
  if (mutator) {
    mutator.write(trail, value);
  } else {
    void root;
    leafContainer[leafKey] = value;
  }
}

/**
 * Strips wall-clock time-of-day components from dedicated date/time lines inside `instructions`,
 * `system`, and leading `system`/`developer` message blocks so byte prefixes stabilize across seconds.
 */
export function normalizeVolatileSystemTimestampsInPlace(body: Rec, mutator?: CopyOnWriteMutator): number {
  let count = 0;

  if (typeof body.instructions === "string") {
    const res = redactWallClockTimestamps(body.instructions);
    if (res.replacements > 0) {
      writeField(body, mutator, [{ container: body, key: "instructions" }], body, "instructions", res.text);
      count += res.replacements;
    }
  }

  const rootAfterInstr = (mutator ? mutator.root : body) as Rec;
  if (typeof rootAfterInstr.system === "string") {
    const res = redactWallClockTimestamps(rootAfterInstr.system);
    if (res.replacements > 0) {
      writeField(
        rootAfterInstr,
        mutator,
        [{ container: rootAfterInstr, key: "system" }],
        rootAfterInstr,
        "system",
        res.text,
      );
      count += res.replacements;
    }
  } else if (Array.isArray(rootAfterInstr.system)) {
    const sysArr = rootAfterInstr.system;
    const cap = Math.min(sysArr.length, MAX_SYSTEM_BLOCKS_SCAN);
    for (let i = 0; i < cap; i += 1) {
      const block = asRecord(sysArr[i]);
      if (!block || block.type !== "text" || typeof block.text !== "string") continue;
      const res = redactWallClockTimestamps(block.text);
      if (res.replacements > 0) {
        writeField(
          rootAfterInstr,
          mutator,
          [{ container: rootAfterInstr, key: "system" }, { container: sysArr, key: i }, { container: block, key: "text" }],
          block,
          "text",
          res.text,
        );
        count += res.replacements;
      }
    }
  }

  for (const field of ["messages", "input"] as const) {
    const curRoot = (mutator ? mutator.root : body) as Rec;
    const list = curRoot[field];
    if (!Array.isArray(list) || list.length === 0) continue;

    const msgLimit = Math.min(list.length, MAX_MSG_SCAN);
    for (let mIdx = 0; mIdx < msgLimit; mIdx += 1) {
      const activeRoot = (mutator ? mutator.root : body) as Rec;
      const activeList = activeRoot[field];
      if (!Array.isArray(activeList)) break;
      const msg = asRecord(activeList[mIdx]);
      if (!msg || (msg.role !== "system" && msg.role !== "developer")) continue;

      if (typeof msg.content === "string") {
        const res = redactWallClockTimestamps(msg.content);
        if (res.replacements > 0) {
          writeField(
            activeRoot,
            mutator,
            [{ container: activeRoot, key: field }, { container: activeList, key: mIdx }, { container: msg, key: "content" }],
            msg,
            "content",
            res.text,
          );
          count += res.replacements;
        }
      } else if (Array.isArray(msg.content)) {
        const partLimit = Math.min(msg.content.length, MAX_PART_SCAN);
        for (let pIdx = 0; pIdx < partLimit; pIdx += 1) {
          const partRoot = (mutator ? mutator.root : body) as Rec;
          const partList = partRoot[field];
          if (!Array.isArray(partList)) break;
          const partMsg = asRecord(partList[mIdx]);
          if (!partMsg || !Array.isArray(partMsg.content)) break;
          const part = asRecord(partMsg.content[pIdx]);
          if (!part || typeof part.text !== "string") continue;

          const res = redactWallClockTimestamps(part.text);
          if (res.replacements > 0) {
            writeField(
              partRoot,
              mutator,
              [
                { container: partRoot, key: field },
                { container: partList, key: mIdx },
                { container: partMsg, key: "content" },
                { container: partMsg.content, key: pIdx },
                { container: part, key: "text" },
              ],
              part,
              "text",
              res.text,
            );
            count += res.replacements;
          }
        }
      }
    }
  }

  return count;
}

function collectSectionBreakpoints(root: unknown): SectionStats {
  const ranks: TtlOrderRank[] = [];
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
      ranks.push(rankForTtl(cc.ttl));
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

  return { count: ranks.length, ranks, aborted };
}

function isLegacyCachelessModel(model: unknown): boolean {
  if (typeof model !== "string") return false;
  const lower = model.trim().toLowerCase();
  return lower.length > 0 && (lower.includes("claude-2") || lower.includes("claude-instant"));
}

/**
 * True for Vertex `@`-versioned Claude 3.x models whose prompt-cache validator rejects `ttl: "1h"`.
 */
export function rejectsOneHourCacheTtl(model: unknown): boolean {
  if (typeof model !== "string") return false;
  const lower = model.trim().toLowerCase();
  const atIndex = lower.indexOf("@");
  if (atIndex < 0) return false;
  const baseId = lower.slice(0, atIndex);
  return VERTEX_NO_1H_MODELS.some(suffix => baseId.endsWith(suffix));
}

function isAnthropicMessagesWireBody(body: Rec): boolean {
  if (!Array.isArray(body.messages) || body.messages.length === 0) return false;
  if (Array.isArray(body.input)) return false;
  if (isLegacyCachelessModel(body.model)) return false;

  let hasAnthropicShape =
    typeof body.max_tokens === "number"
    || body.system !== undefined
    || asRecord(body.thinking) !== undefined;

  const limit = Math.min(body.messages.length, 64);
  for (let i = 0; i < limit; i += 1) {
    const msg = asRecord(body.messages[i]);
    if (!msg) return false;
    if (msg.role !== "user" && msg.role !== "assistant") return false;
    if (Array.isArray(msg.tool_calls) || msg.function_call !== undefined) return false;
    if (!hasAnthropicShape && Array.isArray(msg.content)) {
      const blockCap = Math.min(msg.content.length, 16);
      for (let b = 0; b < blockCap; b += 1) {
        const block = asRecord(msg.content[b]);
        if (block && (block.type === "tool_use" || block.type === "tool_result" || block.type === "thinking")) {
          hasAnthropicShape = true;
          break;
        }
      }
    }
  }

  return hasAnthropicShape;
}

function boundedCharLength(root: unknown, charCap = 16_384): number {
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
  return TURN_REMINDER_TAGS.some(tag => leading.startsWith(tag));
}

function buildCacheControlBlock(
  preferredTtl: PromptCacheInjectionTtl,
  downstreamFloorRank: 1 | 2,
  upstreamCeilingRank: TtlOrderRank,
): Rec | null {
  if (downstreamFloorRank > upstreamCeilingRank) {
    return downstreamFloorRank === 2 && upstreamCeilingRank === 1.5
      ? { type: "ephemeral" }
      : null;
  }

  if (preferredTtl === "1h") {
    if (upstreamCeilingRank >= 2) return { type: "ephemeral", ttl: "1h" };
    if (upstreamCeilingRank === 1.5) return { type: "ephemeral" };
    return downstreamFloorRank <= 1 ? { type: "ephemeral", ttl: "5m" } : null;
  }

  if (preferredTtl === "5m") {
    return downstreamFloorRank >= 2
      ? { type: "ephemeral", ttl: "1h" }
      : { type: "ephemeral", ttl: "5m" };
  }

  return downstreamFloorRank >= 2
    ? { type: "ephemeral", ttl: "1h" }
    : { type: "ephemeral" };
}

function isCacheableMessageBlock(block: Rec): boolean {
  const kind = block.type;
  if (kind === "thinking" || kind === "redacted_thinking") return false;
  if (kind === "text") {
    return typeof block.text === "string"
      && block.text.trim().length > 0
      && !isTurnScopedReminder(block.text);
  }
  return typeof kind === "string" && CACHEABLE_NON_TEXT_BLOCK_TYPES.has(kind);
}

function tailCharsSinceLastBreakpoint(messages: unknown[]): number {
  let trailingChars = 0;
  for (const item of messages) {
    const msg = asRecord(item);
    if (!msg) continue;
    if (asRecord(msg.cache_control)) {
      trailingChars = 0;
      continue;
    }
    if (typeof msg.content === "string") {
      trailingChars += msg.content.length;
    } else if (Array.isArray(msg.content)) {
      for (const rawBlock of msg.content) {
        const block = asRecord(rawBlock);
        if (!block) continue;
        if (asRecord(block.cache_control)) {
          trailingChars = 0;
        } else if (trailingChars < MIN_CACHEABLE_SECTION_CHARS) {
          trailingChars += boundedCharLength(block, MIN_CACHEABLE_SECTION_CHARS);
        }
      }
    }
  }
  return trailingChars;
}

function findLastBreakpointAnchor(messages: unknown[]): { startMsgIdx: number; startBlockIdx: number } {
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

  if (config?.enabled !== true || !isAnthropicMessagesWireBody(workingBody)) {
    return { injectedBreakpoints: 0, existingBreakpoints: 0, normalizedTimestamps, body: workingBody };
  }
  if (asRecord(workingBody.cache_control)) {
    return { injectedBreakpoints: 0, existingBreakpoints: 1, normalizedTimestamps, body: workingBody };
  }

  const toolsScan = collectSectionBreakpoints(workingBody.tools);
  const systemScan = collectSectionBreakpoints(workingBody.system);
  const messagesScan = collectSectionBreakpoints(workingBody.messages);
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

  // 1) Static `tools` section breakpoint.
  const toolsDownstreamFloor: 1 | 2 =
    systemScan.ranks.includes(2) || messagesScan.ranks.includes(2) ? 2 : 1;
  let minRankAfterTools: TtlOrderRank = toolsScan.ranks.length > 0
    ? (Math.min(...toolsScan.ranks) as TtlOrderRank)
    : 2;

  if (
    freeSlots > 0
    && toolsScan.count === 0
    && Array.isArray(workingBody.tools)
    && workingBody.tools.length > 0
    && boundedCharLength(workingBody.tools, MIN_CACHEABLE_SECTION_CHARS) >= MIN_CACHEABLE_SECTION_CHARS
  ) {
    const toolsArr = workingBody.tools;
    for (let idx = toolsArr.length - 1; idx >= 0; idx -= 1) {
      const tool = asRecord(toolsArr[idx]);
      if (!tool || asRecord(tool.cache_control)) continue;
      const toolKind = typeof tool.type === "string" ? tool.type : "custom";
      if (toolKind !== "custom" && !("input_schema" in tool)) continue;

      const cc = buildCacheControlBlock(effectiveTtl, toolsDownstreamFloor, 2);
      if (cc) {
        cow.write(
          [{ container: workingBody, key: "tools" }, { container: toolsArr, key: idx }, { container: tool, key: "cache_control" }],
          cc,
        );
        workingBody = cow.root as Rec;
        minRankAfterTools = rankForTtl(cc.ttl);
        injected += 1;
        freeSlots -= 1;
      }
      break;
    }
  }

  // 2) Static `system` section breakpoint.
  const systemDownstreamFloor: 1 | 2 = messagesScan.ranks.includes(2) ? 2 : 1;
  let minRankAfterSystem: TtlOrderRank = systemScan.ranks.length > 0
    ? (Math.min(minRankAfterTools, ...systemScan.ranks) as TtlOrderRank)
    : minRankAfterTools;

  if (
    freeSlots > 0
    && systemScan.count === 0
    && workingBody.system !== undefined
    && boundedCharLength(workingBody.system, MIN_CACHEABLE_SECTION_CHARS) >= MIN_CACHEABLE_SECTION_CHARS
  ) {
    const cc = buildCacheControlBlock(effectiveTtl, systemDownstreamFloor, minRankAfterTools);
    if (cc) {
      if (typeof workingBody.system === "string" && !isTurnScopedReminder(workingBody.system)) {
        cow.write(
          [{ container: workingBody, key: "system" }],
          [{ type: "text", text: workingBody.system, cache_control: cc }],
        );
        workingBody = cow.root as Rec;
        minRankAfterSystem = Math.min(minRankAfterSystem, rankForTtl(cc.ttl)) as TtlOrderRank;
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
              cc,
            );
            workingBody = cow.root as Rec;
            minRankAfterSystem = Math.min(minRankAfterSystem, rankForTtl(cc.ttl)) as TtlOrderRank;
            injected += 1;
            freeSlots -= 1;
            break;
          }
        }
      }
    }
  }

  // 3) Conversation `messages` rolling tail + lookback intermediate turn breakpoint.
  const minRankBeforeMessages: TtlOrderRank = messagesScan.ranks.length > 0
    ? (Math.min(minRankAfterSystem, ...messagesScan.ranks) as TtlOrderRank)
    : minRankAfterSystem;

  if (
    freeSlots > 0
    && Array.isArray(workingBody.messages)
    && workingBody.messages.length > 0
    && (messagesScan.count === 0
      ? boundedCharLength(workingBody.messages, MIN_CACHEABLE_SECTION_CHARS) >= MIN_CACHEABLE_SECTION_CHARS
      : tailCharsSinceLastBreakpoint(workingBody.messages) >= MIN_CACHEABLE_SECTION_CHARS)
  ) {
    const messagesArr = workingBody.messages;
    const { startMsgIdx, startBlockIdx } = findLastBreakpointAnchor(messagesArr);

    const candidates: BreakpointCandidate[] = [];
    let blockOrdinal = 0;
    let cumulativeChars = 0;

    for (let mIdx = startMsgIdx; mIdx < messagesArr.length; mIdx += 1) {
      const msg = asRecord(messagesArr[mIdx]);
      if (!msg) continue;

      if (typeof msg.content === "string") {
        blockOrdinal += 1;
        cumulativeChars += msg.content.length;
        if (msg.content.trim().length > 0 && !isTurnScopedReminder(msg.content)) {
          candidates.push({ messageIdx: mIdx, blockIdx: null, blockOrdinal, cumulativeChars, endsTurn: true });
        }
      } else if (Array.isArray(msg.content)) {
        const firstBlock = mIdx === startMsgIdx ? startBlockIdx : 0;
        let lastTurnCandidateIdx = -1;
        for (let bIdx = firstBlock; bIdx < msg.content.length; bIdx += 1) {
          const rawBlock = msg.content[bIdx];
          blockOrdinal += 1;
          cumulativeChars += boundedCharLength(rawBlock, MIN_CACHEABLE_SECTION_CHARS);
          const block = asRecord(rawBlock);
          if (block && isCacheableMessageBlock(block)) {
            candidates.push({ messageIdx: mIdx, blockIdx: bIdx, blockOrdinal, cumulativeChars, endsTurn: false });
            lastTurnCandidateIdx = candidates.length - 1;
          }
        }
        if (lastTurnCandidateIdx >= 0) {
          candidates[lastTurnCandidateIdx]!.endsTurn = true;
        }
      }
    }

    const tailTarget = candidates.length > 0 ? candidates[candidates.length - 1] : undefined;
    const tailCc = tailTarget ? buildCacheControlBlock(effectiveTtl, 1, minRankBeforeMessages) : null;

    if (tailTarget && tailCc) {
      let intermediateTarget: BreakpointCandidate | undefined;
      if (freeSlots >= 2) {
        const earlier = candidates.filter(c => c.messageIdx < tailTarget.messageIdx);
        if (tailTarget.blockOrdinal > LOOKBACK_BLOCK_WINDOW && earlier.length > 0) {
          const inTailLookback = earlier.filter(c => tailTarget.blockOrdinal - c.blockOrdinal < LOOKBACK_BLOCK_WINDOW);
          const step1 = inTailLookback.length > 0 ? inTailLookback : earlier;
          const inStartLookback = step1.filter(c => c.blockOrdinal <= LOOKBACK_BLOCK_WINDOW);
          const step2 = inStartLookback.length > 0 ? inStartLookback : step1;
          const turnBoundaryPool = step2.filter(c => c.endsTurn);
          const finalPool = turnBoundaryPool.length > 0 ? turnBoundaryPool : step2;
          intermediateTarget = finalPool[finalPool.length - 1];
        } else if (messagesScan.count === 0) {
          const sizedBoundaries = earlier.filter(
            c => c.endsTurn && c.cumulativeChars >= MIN_CACHEABLE_SECTION_CHARS,
          );
          if (sizedBoundaries.length > 0) {
            intermediateTarget = sizedBoundaries[sizedBoundaries.length - 1];
          }
        }
      }

      const attachBreakpoint = (target: BreakpointCandidate, cc: Rec): void => {
        const curRoot = cow.root as Rec;
        const curMsgs = curRoot.messages as unknown[];
        const curMsg = curMsgs[target.messageIdx] as Rec;
        if (target.blockIdx === null) {
          cow.write(
            [{ container: curRoot, key: "messages" }, { container: curMsgs, key: target.messageIdx }, { container: curMsg, key: "content" }],
            [{ type: "text", text: curMsg.content, cache_control: cc }],
          );
        } else {
          const curContent = curMsg.content as unknown[];
          const curBlock = curContent[target.blockIdx] as Rec;
          cow.write(
            [
              { container: curRoot, key: "messages" },
              { container: curMsgs, key: target.messageIdx },
              { container: curMsg, key: "content" },
              { container: curContent, key: target.blockIdx },
              { container: curBlock, key: "cache_control" },
            ],
            cc,
          );
        }
        workingBody = cow.root as Rec;
      };

      const intermediateCc = intermediateTarget
        ? buildCacheControlBlock(effectiveTtl, rankForTtl(tailCc.ttl) === 2 ? 2 : 1, minRankBeforeMessages)
        : null;
      if (intermediateTarget && intermediateCc) {
        attachBreakpoint(intermediateTarget, intermediateCc);
        injected += 1;
        freeSlots -= 1;
      }
      if (freeSlots > 0) {
        attachBreakpoint(tailTarget, tailCc);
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

/**
 * Outbound tool-output token efficiency pipeline:
 * 1. Linear-time ANSI CSI/OSC stripping and carriage-return line-overwrite folding.
 * 2. Stack-bounded RFC 8259 lexical JSON minification preserving numbers and duplicate keys.
 * 3. Diff/stack-trace-safe folding of repetitive lines, monotonic progress bars, and passing tests.
 * 4. Cross-turn identical non-error tool-output deduplication with unambiguous call-ID validation.
 * 5. Line-boundary and UTF-16 surrogate-pair-safe head/tail excerpt slicing.
 */
import { createHash } from "node:crypto";
import { CopyOnWriteMutator, type CopyOnWriteSegment } from "./mutable-json-copy";
import { compressStructuredCliOutput } from "./tool-output-structured";
export { compressGitDiffLossless, compressLsLongListing, compressTestRunnerPassingRuns, compressStructuredCliOutput } from "./tool-output-structured";

export interface ToolOutputCompressionConfig {
  enabled?: boolean;
  minChars?: number;
  headChars?: number;
  tailChars?: number;
  stripAnsi?: boolean;
  compactJson?: boolean;
  foldRepetitiveLines?: boolean;
  deduplicateIdentical?: boolean;
  dedupMinChars?: number;
}

export interface ToolOutputCompressionResult {
  compressedItems: number;
  savedChars: number;
  compactedJsonItems?: number;
  foldedLogItems?: number;
  deduplicatedItems?: number;
  estimatedSavedTokens?: number;
  body?: unknown;
}

import {
  MAX_COMPRESSIBLE_STRING_BYTES,
  MAX_FOLD_LINES,
  MAX_JSON_COMPACT_BYTES,
  MAX_JSON_NESTING_DEPTH,
  MIN_USEFUL_SAVINGS,
  hasHazardSignal,
  isStackTraceLine,
  skipAnyWs,
  withinStringBytesLimit,
} from "./tool-output-compression/constants";
import {
  compactJsonToolText,
  normalizeToolLogText,
  stripAnsiControlSequences,
} from "./tool-output-compression/ansi-json";
import {
  foldRepetitiveLogLines,
  groupGrepLikeFilePrefixes,
} from "./tool-output-compression/log-fold-grep";

export {
  MAX_COMPRESSIBLE_STRING_BYTES,
  MAX_JSON_COMPACT_BYTES,
  MAX_JSON_NESTING_DEPTH,
  MAX_FOLD_LINES,
  stripAnsiControlSequences,
  normalizeToolLogText,
  compactJsonToolText,
  foldRepetitiveLogLines,
  groupGrepLikeFilePrefixes,
};

const MAX_SCAN_ITEMS = 4_096;
const MAX_DEDUP_TRACKED = 512;
const DEFAULT_MIN_CHARS = 12_000;
const DEFAULT_HEAD_CHARS = 4_000;
const DEFAULT_TAIL_CHARS = 4_000;
const DEFAULT_DEDUP_MIN_CHARS = 512;
const SAFE_CALL_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const DEDUP_MARKER_PREFIX = "[easyproxy deduplicated tool output:";
const COMPRESSED_MARKER_FRAGMENT = "...[easyproxy compressed ";


interface DedupEntry {
  callId: string;
  canonicalText: string;
  wireChars: number;
}

interface WalkStats {
  compressedItems: number;
  savedChars: number;
  compactedJsonItems: number;
  foldedLogItems: number;
  deduplicatedItems: number;
  visited: number;
  resultIdCounts: Map<string, number>;
  assistantCallCounts: Map<string, number>;
  seenByDigest: Map<string, DedupEntry>;
}

function clampBound(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(raw)));
}

function alignExcerptBounds(text: string, headLimit: number, tailLimit: number): { headEnd: number; tailStart: number } {
  let headEnd = headLimit;
  if (headEnd > 0 && headEnd < text.length) {
    const lineBreak = text.lastIndexOf("\n", headEnd);
    if (lineBreak > 0 && lineBreak >= Math.floor(headEnd * 0.75)) {
      headEnd = lineBreak;
    } else {
      const code = text.charCodeAt(headEnd - 1);
      if (code >= 0xd800 && code <= 0xdbff) headEnd -= 1;
    }
  }

  let tailStart = tailLimit > 0 ? text.length - tailLimit : text.length;
  if (tailStart > 0 && tailStart < text.length) {
    const lineBreak = text.indexOf("\n", tailStart);
    if (lineBreak !== -1 && lineBreak + 1 < text.length && lineBreak + 1 <= tailStart + Math.floor(tailLimit * 0.25)) {
      tailStart = lineBreak + 1;
    } else {
      const code = text.charCodeAt(tailStart);
      if (code >= 0xdc00 && code <= 0xdfff) tailStart += 1;
    }
  }
  return { headEnd, tailStart };
}

function hasExplicitErrorFlags(container?: Record<string, unknown>): boolean {
  return container !== undefined
    && (container.is_error === true || container.status === "error" || container.status === "failed");
}

function startsWithJsonErrorObject(lead: string): boolean {
  if (!lead.startsWith("{")) return false;
  let cursor = skipAnyWs(lead, 1);
  if (lead.startsWith('"error"', cursor)) {
    cursor += 7;
  } else if (lead.startsWith('"is_error"', cursor)) {
    cursor += 10;
  } else {
    return false;
  }
  cursor = skipAnyWs(lead, cursor);
  if (cursor >= lead.length || lead.charCodeAt(cursor) !== 0x3a) return false;
  cursor = skipAnyWs(lead, cursor + 1);
  if (cursor >= lead.length) return false;
  const ch = lead.charCodeAt(cursor);
  return ch === 0x22 || ch === 0x7b || (ch === 0x74 && lead.startsWith("true", cursor));
}

function startsWithNonZeroExitHead(lead: string): boolean {
  if (lead.length < 11 || lead.slice(0, 4).toLowerCase() !== "exit") return false;
  let cursor = skipAnyWs(lead, 4);
  if (cursor === 4 || lead.slice(cursor, cursor + 4).toLowerCase() !== "code") return false;
  cursor = skipAnyWs(lead, cursor + 4);
  if (cursor >= lead.length || lead.charCodeAt(cursor) !== 0x3a) return false;
  cursor = skipAnyWs(lead, cursor + 1);
  if (cursor >= lead.length) return false;
  const code = lead.charCodeAt(cursor);
  return code >= 0x31 && code <= 0x39;
}

function isErrorLikeOutput(
  container: Record<string, unknown>,
  previewText: string,
  parentContainer?: Record<string, unknown>,
): boolean {
  if (hasExplicitErrorFlags(container) || hasExplicitErrorFlags(parentContainer)) return true;
  const lead = previewText.slice(0, 192).trimStart();
  if (!lead) return false;
  return (
    lead.startsWith("Error:")
    || lead.startsWith("error:")
    || lead.startsWith("ERROR:")
    || lead.startsWith("Traceback (most recent call last)")
    || lead.startsWith("Exception:")
    || lead.startsWith("Fatal:")
    || lead.startsWith("FAIL ")
    || lead.startsWith("[error]")
    || lead.startsWith("npm ERR!")
    || lead.startsWith("panic:")
    || startsWithJsonErrorObject(lead)
    || startsWithNonZeroExitHead(lead)
  );
}


function canonicalizeOutputText(
  raw: string,
  stripAnsi: boolean,
  compactJson: boolean,
  foldLines: boolean,
  skipFolding: boolean,
): { canonical: string; compactedJson: boolean; foldedLog: boolean } {
  let canonical = normalizeToolLogText(raw, stripAnsi);
  let compactedJson = false;
  let foldedLog = false;

  if (compactJson) {
    const res = compactJsonToolText(canonical);
    canonical = res.text;
    compactedJson = res.compacted;
  }
  if (!compactedJson && foldLines && !skipFolding) {
    const structured = compressStructuredCliOutput(canonical);
    if (structured.compressed) {
      canonical = structured.text;
      foldedLog = true;
    }
    const grouped = groupGrepLikeFilePrefixes(canonical);
    if (grouped.grouped) {
      canonical = grouped.text;
      foldedLog = true;
    }
    const res = foldRepetitiveLogLines(canonical);
    canonical = res.text;
    foldedLog = foldedLog || res.folded;
  }
  return { canonical, compactedJson, foldedLog };
}

function sliceHeadTailExcerpt(
  canonical: string,
  compactedJson: boolean,
  foldedLog: boolean,
  config: ToolOutputCompressionConfig,
): { text: string; compactedJson: boolean; foldedLog: boolean } {
  const minChars = clampBound(config.minChars, DEFAULT_MIN_CHARS, 512, 500_000);
  const headChars = clampBound(config.headChars, DEFAULT_HEAD_CHARS, 0, 100_000);
  const tailChars = clampBound(config.tailChars, DEFAULT_TAIL_CHARS, 0, 100_000);

  if (canonical.length <= minChars) return { text: canonical, compactedJson, foldedLog };
  if (headChars + tailChars + MIN_USEFUL_SAVINGS >= canonical.length) {
    return { text: canonical, compactedJson, foldedLog };
  }

  const { headEnd, tailStart } = alignExcerptBounds(canonical, headChars, tailChars);
  const omittedChars = tailStart - headEnd;
  if (omittedChars <= MIN_USEFUL_SAVINGS) {
    return { text: canonical, compactedJson, foldedLog };
  }

  const marker = `\n\n...[easyproxy compressed ${omittedChars} chars]...\n\n`;
  if (headEnd + (canonical.length - tailStart) + marker.length >= canonical.length) {
    return { text: canonical, compactedJson, foldedLog };
  }

  return {
    text: `${canonical.slice(0, headEnd)}${marker}${canonical.slice(tailStart)}`,
    compactedJson,
    foldedLog,
  };
}

export function compressToolOutputText(text: string, config?: ToolOutputCompressionConfig): string {
  if (!config?.enabled || !withinStringBytesLimit(text, MAX_COMPRESSIBLE_STRING_BYTES)) {
    return text;
  }
  const errLike = isErrorLikeOutput({}, text.slice(0, 256));
  const { canonical, compactedJson, foldedLog } = canonicalizeOutputText(
    text,
    config.stripAnsi !== false,
    config.compactJson !== false,
    config.foldRepetitiveLines !== false,
    errLike,
  );
  return sliceHeadTailExcerpt(canonical, compactedJson, foldedLog, config).text;
}

function countSafeId(map: Map<string, number>, rawId: unknown): void {
  if (typeof rawId === "string" && SAFE_CALL_ID_RE.test(rawId)) {
    map.set(rawId, (map.get(rawId) ?? 0) + 1);
  }
}

function indexToolCallIds(
  body: Record<string, unknown>,
  resultCounts: Map<string, number>,
  callCounts: Map<string, number>,
): void {
  let visited = 0;

  if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (visited >= MAX_SCAN_ITEMS) return;
      visited += 1;
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (rec.type === "function_call_output" || rec.type === "custom_tool_call_output") {
        countSafeId(resultCounts, rec.call_id);
      } else if (rec.type === "function_call" || rec.type === "custom_tool_call") {
        countSafeId(callCounts, rec.call_id);
      }
    }
  }

  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (visited >= MAX_SCAN_ITEMS) return;
      visited += 1;
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) continue;
      const rec = msg as Record<string, unknown>;
      if (rec.role === "tool") {
        countSafeId(resultCounts, rec.tool_call_id);
      } else if (rec.role === "assistant") {
        if (Array.isArray(rec.tool_calls)) {
          for (const tc of rec.tool_calls) {
            if (visited >= MAX_SCAN_ITEMS) return;
            visited += 1;
            if (tc && typeof tc === "object" && !Array.isArray(tc)) {
              countSafeId(callCounts, (tc as Record<string, unknown>).id);
            }
          }
        }
        if (Array.isArray(rec.content)) {
          for (const block of rec.content) {
            if (visited >= MAX_SCAN_ITEMS) return;
            visited += 1;
            if (block && typeof block === "object" && !Array.isArray(block)) {
              const bRec = block as Record<string, unknown>;
              if (bRec.type === "tool_use") countSafeId(callCounts, bRec.id);
            }
          }
        }
      } else if (rec.role === "user" && Array.isArray(rec.content)) {
        for (const block of rec.content) {
          if (visited >= MAX_SCAN_ITEMS) return;
          visited += 1;
          if (block && typeof block === "object" && !Array.isArray(block)) {
            const bRec = block as Record<string, unknown>;
            if (bRec.type === "tool_result") countSafeId(resultCounts, bRec.tool_use_id);
          }
        }
      }
    }
  }

  if (Array.isArray(body.contents)) {
    for (const turn of body.contents) {
      if (visited >= MAX_SCAN_ITEMS) return;
      visited += 1;
      if (!turn || typeof turn !== "object" || Array.isArray(turn)) continue;
      const parts = (turn as Record<string, unknown>).parts;
      if (!Array.isArray(parts)) continue;
      for (const part of parts) {
        if (visited >= MAX_SCAN_ITEMS) return;
        visited += 1;
        if (!part || typeof part !== "object" || Array.isArray(part)) continue;
        const pRec = part as Record<string, unknown>;
        if (pRec.functionCall && typeof pRec.functionCall === "object" && !Array.isArray(pRec.functionCall)) {
          countSafeId(callCounts, (pRec.functionCall as Record<string, unknown>).id);
        }
        if (pRec.functionResponse && typeof pRec.functionResponse === "object" && !Array.isArray(pRec.functionResponse)) {
          countSafeId(resultCounts, (pRec.functionResponse as Record<string, unknown>).id);
        }
      }
    }
  }
}

function hasUniqueCallId(callId: unknown, stats: WalkStats): callId is string {
  if (typeof callId !== "string" || !SAFE_CALL_ID_RE.test(callId)) return false;
  if (stats.resultIdCounts.get(callId) !== 1) return false;
  return (stats.assistantCallCounts.get(callId) ?? 0) <= 1;
}

function processFieldString(
  container: Record<string, unknown>,
  fieldKey: string,
  config: ToolOutputCompressionConfig,
  stats: WalkStats,
  callId: unknown,
  parentContainer: Record<string, unknown> | undefined,
  mutator: CopyOnWriteMutator,
  path: readonly CopyOnWriteSegment[],
): void {
  const original = container[fieldKey];
  if (typeof original !== "string" || !withinStringBytesLimit(original, MAX_COMPRESSIBLE_STRING_BYTES)) {
    return;
  }

  const errLike = isErrorLikeOutput(container, original.slice(0, 256), parentContainer);
  const { canonical, compactedJson, foldedLog } = canonicalizeOutputText(
    original,
    config.stripAnsi !== false,
    config.compactJson !== false,
    config.foldRepetitiveLines !== false,
    errLike,
  );

  let registeredDedup: DedupEntry | undefined;
  if (
    callId !== undefined
    && config.deduplicateIdentical !== false
    && hasUniqueCallId(callId, stats)
    && !original.startsWith(DEDUP_MARKER_PREFIX)
    && !original.includes(COMPRESSED_MARKER_FRAGMENT)
    && !errLike
    && !isErrorLikeOutput(container, canonical, parentContainer)
  ) {
    const dedupFloor = clampBound(config.dedupMinChars, DEFAULT_DEDUP_MIN_CHARS, 128, 500_000);
    if (canonical.length >= dedupFloor) {
      const digest = createHash("sha256").update(canonical).digest("hex");
      const existing = stats.seenByDigest.get(digest);
      if (existing && existing.callId !== callId && existing.canonicalText === canonical) {
        const placeholder = `${DEDUP_MARKER_PREFIX} identical to call_id=${existing.callId} (${existing.wireChars} chars)]`;
        if (original.length - placeholder.length >= MIN_USEFUL_SAVINGS) {
          mutator.write(path, placeholder);
          stats.compressedItems += 1;
          stats.deduplicatedItems += 1;
          stats.savedChars += original.length - placeholder.length;
          return;
        }
      } else if (!existing && stats.seenByDigest.size < MAX_DEDUP_TRACKED) {
        registeredDedup = { callId, canonicalText: canonical, wireChars: canonical.length };
        stats.seenByDigest.set(digest, registeredDedup);
      }
    }
  }

  const { text: compressed } = sliceHeadTailExcerpt(canonical, compactedJson, foldedLog, config);
  if (registeredDedup) {
    registeredDedup.wireChars = compressed !== original ? compressed.length : original.length;
  }
  if (compressed === original) return;

  mutator.write(path, compressed);
  const saved = Math.max(0, original.length - compressed.length);
  if (saved > 0) {
    stats.compressedItems += 1;
    stats.savedChars += saved;
    if (compactedJson) stats.compactedJsonItems += 1;
    if (foldedLog) stats.foldedLogItems += 1;
  }
}

function processBlockArray(
  blocks: unknown[],
  config: ToolOutputCompressionConfig,
  stats: WalkStats,
  callId: unknown,
  parentContainer: Record<string, unknown>,
  mutator: CopyOnWriteMutator,
  blocksPath: readonly CopyOnWriteSegment[],
): void {
  const allowDedup = callId !== undefined && blocks.length === 1;
  for (let i = 0; i < blocks.length; i += 1) {
    if (stats.visited >= MAX_SCAN_ITEMS) break;
    stats.visited += 1;
    const rawBlock = blocks[i];
    if (!rawBlock || typeof rawBlock !== "object" || Array.isArray(rawBlock)) continue;
    const block = rawBlock as Record<string, unknown>;
    if (block.type !== "input_text" && block.type !== "output_text" && block.type !== "text") continue;

    processFieldString(
      block,
      "text",
      config,
      stats,
      allowDedup ? callId : undefined,
      parentContainer,
      mutator,
      [...blocksPath, { container: blocks, key: i }, { container: block, key: "text" }],
    );
  }
}

export function compressResponsesToolOutputsInPlace(
  body: unknown,
  config?: ToolOutputCompressionConfig,
): ToolOutputCompressionResult {
  if (!config?.enabled || !body || typeof body !== "object" || Array.isArray(body)) {
    return {
      compressedItems: 0,
      savedChars: 0,
      compactedJsonItems: 0,
      foldedLogItems: 0,
      deduplicatedItems: 0,
      estimatedSavedTokens: 0,
      body,
    };
  }

  const root = body as Record<string, unknown>;
  const cow = new CopyOnWriteMutator(body);
  const stats: WalkStats = {
    compressedItems: 0,
    savedChars: 0,
    compactedJsonItems: 0,
    foldedLogItems: 0,
    deduplicatedItems: 0,
    visited: 0,
    resultIdCounts: new Map(),
    assistantCallCounts: new Map(),
    seenByDigest: new Map(),
  };

  if (config.deduplicateIdentical !== false) {
    indexToolCallIds(root, stats.resultIdCounts, stats.assistantCallCounts);
  }

  if (Array.isArray(root.input)) {
    for (let i = 0; i < root.input.length; i += 1) {
      if (stats.visited >= MAX_SCAN_ITEMS) break;
      stats.visited += 1;
      const item = root.input[i];
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (rec.type !== "function_call_output" && rec.type !== "custom_tool_call_output") continue;

      const basePath: CopyOnWriteSegment[] = [
        { container: root, key: "input" },
        { container: root.input, key: i },
        { container: rec, key: "output" },
      ];
      if (typeof rec.output === "string") {
        processFieldString(rec, "output", config, stats, rec.call_id, undefined, cow, basePath);
      } else if (Array.isArray(rec.output)) {
        processBlockArray(rec.output, config, stats, rec.call_id, rec, cow, basePath);
      }
    }
  }

  if (Array.isArray(root.messages)) {
    for (let i = 0; i < root.messages.length; i += 1) {
      if (stats.visited >= MAX_SCAN_ITEMS) break;
      stats.visited += 1;
      const msg = root.messages[i];
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) continue;
      const rec = msg as Record<string, unknown>;
      const msgPath: CopyOnWriteSegment[] = [
        { container: root, key: "messages" },
        { container: root.messages, key: i },
      ];

      if (rec.role === "tool") {
        const contentPath: CopyOnWriteSegment[] = [...msgPath, { container: rec, key: "content" }];
        if (typeof rec.content === "string") {
          processFieldString(rec, "content", config, stats, rec.tool_call_id, undefined, cow, contentPath);
        } else if (Array.isArray(rec.content)) {
          processBlockArray(rec.content, config, stats, rec.tool_call_id, rec, cow, contentPath);
        }
      } else if (rec.role === "user" && Array.isArray(rec.content)) {
        for (let j = 0; j < rec.content.length; j += 1) {
          if (stats.visited >= MAX_SCAN_ITEMS) break;
          stats.visited += 1;
          const block = rec.content[j];
          if (!block || typeof block !== "object" || Array.isArray(block)) continue;
          const bRec = block as Record<string, unknown>;
          if (bRec.type !== "tool_result") continue;

          const bPath: CopyOnWriteSegment[] = [
            ...msgPath,
            { container: rec, key: "content" },
            { container: rec.content, key: j },
            { container: bRec, key: "content" },
          ];
          if (typeof bRec.content === "string") {
            processFieldString(bRec, "content", config, stats, bRec.tool_use_id, undefined, cow, bPath);
          } else if (Array.isArray(bRec.content)) {
            processBlockArray(bRec.content, config, stats, bRec.tool_use_id, bRec, cow, bPath);
          }
        }
      }
    }
  }

  if (Array.isArray(root.contents)) {
    for (let i = 0; i < root.contents.length; i += 1) {
      if (stats.visited >= MAX_SCAN_ITEMS) break;
      stats.visited += 1;
      const turn = root.contents[i];
      if (!turn || typeof turn !== "object" || Array.isArray(turn)) continue;
      const tRec = turn as Record<string, unknown>;
      if (!Array.isArray(tRec.parts)) continue;
      const partsPath: CopyOnWriteSegment[] = [
        { container: root, key: "contents" },
        { container: root.contents, key: i },
        { container: tRec, key: "parts" },
      ];
      for (let j = 0; j < tRec.parts.length; j += 1) {
        if (stats.visited >= MAX_SCAN_ITEMS) break;
        stats.visited += 1;
        const part = tRec.parts[j];
        if (!part || typeof part !== "object" || Array.isArray(part)) continue;
        const pRec = part as Record<string, unknown>;
        const fnResp = pRec.functionResponse;
        if (!fnResp || typeof fnResp !== "object" || Array.isArray(fnResp)) continue;
        const fnRespRec = fnResp as Record<string, unknown>;
        const respObj = fnRespRec.response;
        if (!respObj || typeof respObj !== "object" || Array.isArray(respObj)) continue;
        const respRec = respObj as Record<string, unknown>;

        const respPath: CopyOnWriteSegment[] = [
          ...partsPath,
          { container: tRec.parts, key: j },
          { container: pRec, key: "functionResponse" },
          { container: fnRespRec, key: "response" },
        ];
        const hasError = respRec.error !== undefined || respRec.is_error === true;
        const errorHint = hasError ? { ...fnRespRec, is_error: true } : fnRespRec;
        const callId = typeof fnRespRec.id === "string" ? fnRespRec.id : undefined;
        const strKeys = Object.keys(respRec).filter(k => typeof respRec[k] === "string");
        const allowDedup = callId !== undefined && strKeys.length === 1;
        for (const k of strKeys) {
          processFieldString(
            respRec,
            k,
            config,
            stats,
            allowDedup ? callId : undefined,
            errorHint,
            cow,
            [...respPath, { container: respRec, key: k }],
          );
        }
      }
    }
  }

  return {
    compressedItems: stats.compressedItems,
    savedChars: stats.savedChars,
    compactedJsonItems: stats.compactedJsonItems,
    foldedLogItems: stats.foldedLogItems,
    deduplicatedItems: stats.deduplicatedItems,
    estimatedSavedTokens: Math.floor(stats.savedChars / 4),
    body: cow.root,
  };
}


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

export const MAX_COMPRESSIBLE_STRING_BYTES = 16 * 1024 * 1024;
export const MAX_JSON_COMPACT_BYTES = 512 * 1024;
export const MAX_JSON_NESTING_DEPTH = 64;
export const MAX_FOLD_LINES = 8_192;

const MAX_SCAN_ITEMS = 4_096;
const MAX_DEDUP_TRACKED = 512;
const MAX_CSI_BYTES = 256;
const MAX_OSC_BYTES = 4_096;
const DEFAULT_MIN_CHARS = 12_000;
const DEFAULT_HEAD_CHARS = 4_000;
const DEFAULT_TAIL_CHARS = 4_000;
const DEFAULT_DEDUP_MIN_CHARS = 512;
const MIN_USEFUL_SAVINGS = 64;
const MIN_JSON_COMPACT_SAVINGS = 32;

const SAFE_CALL_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const DEDUP_MARKER_PREFIX = "[easyproxy deduplicated tool output:";
const COMPRESSED_MARKER_FRAGMENT = "...[easyproxy compressed ";

// WHY: single compiled linear-time case-insensitive matcher avoids per-line `.toLowerCase()` allocation and 23 sequential scans in hasHazardSignal.
const HAZARD_SIGNAL_RE = /error|err!|warn|fail|panic|exception|assert|traceback|fatal|undefined reference|symbol\(s\) not found|unresolved|cannot find|collect2:|segfault|segmentation fault|killed|aborted|permission denied|non-zero|(?:^|[ \t\r\n])ld:|exit status[ \t\r\n]+[1-9]|exit code[ \t\r\n]*(?:[:=][ \t\r\n]*)?[1-9]/i;

const CHAR_MASK_DIGIT = 1 << 0;
const CHAR_MASK_HEX = 1 << 1;
const CHAR_MASK_HORIZ_WS = 1 << 2;
const CHAR_MASK_ANY_WS = 1 << 3;
const CHAR_MASK_WORD = 1 << 4;
const CHAR_MASK_CARGO_TARGET = 1 << 5;

// WHY: pack all ASCII character-class checks (digit, hex, horizontal/any whitespace, word, Cargo target) into one 128-byte LUT.
const ASCII_CHAR_MASK = /* @__PURE__ */ (() => {
  const table = new Uint8Array(128);
  for (let c = 0x30; c <= 0x39; c += 1) {
    table[c] = CHAR_MASK_DIGIT | CHAR_MASK_HEX | CHAR_MASK_WORD | CHAR_MASK_CARGO_TARGET;
  }
  for (let c = 0x41; c <= 0x5a; c += 1) {
    table[c] = CHAR_MASK_WORD | CHAR_MASK_CARGO_TARGET | (c <= 0x46 ? CHAR_MASK_HEX : 0);
  }
  for (let c = 0x61; c <= 0x7a; c += 1) {
    table[c] = CHAR_MASK_WORD | CHAR_MASK_CARGO_TARGET | (c <= 0x66 ? CHAR_MASK_HEX : 0);
  }
  table[0x5f] = CHAR_MASK_WORD | CHAR_MASK_CARGO_TARGET; // '_'
  table[0x20] = CHAR_MASK_HORIZ_WS | CHAR_MASK_ANY_WS; // ' '
  table[0x09] = CHAR_MASK_HORIZ_WS | CHAR_MASK_ANY_WS; // '\t'
  table[0x0a] = CHAR_MASK_ANY_WS; // '\n'
  table[0x0d] = CHAR_MASK_ANY_WS; // '\r'
  for (const ch of [0x3a, 0x3c, 0x3e, 0x2e, 0x2c, 0x2f, 0x2d]) {
    table[ch] |= CHAR_MASK_CARGO_TARGET;
  }
  return table;
})();

const BUILD_STEP_VERBS = new Set([
  "compiling",
  "building",
  "linking",
  "bundling",
  "transforming",
  "fetching",
  "downloading",
  "extracting",
  "uploading",
  "checking",
  "scanning",
  "processing",
  "installing",
  "unpacking",
  "copying",
  "generating",
]);

const REDRAW_UNIT_SUFFIXES = [
  "kb/s",
  "mb/s",
  "gb/s",
  "b/s",
  "kib",
  "mib",
  "gib",
  "ms",
  "kb",
  "mb",
  "gb",
  "tb",
  "s",
] as const;

const PASS_TRAILING_HAZARDS = [
  "FAILED",
  "FAIL",
  "SKIPPED",
  "SKIP",
  "TODO",
  "IGNORED",
  "XFAIL",
  "ERROR",
] as const;

const enum ContainerExpect {
  ObjFirstKeyOrEnd = 1,
  ObjKey = 2,
  ObjColon = 3,
  ObjValue = 4,
  ObjCommaOrEnd = 5,
  ArrFirstValOrEnd = 6,
  ArrValue = 7,
  ArrCommaOrEnd = 8,
}

type TestFamily =
  | "bun_vitest_mark"
  | "bun_ascii_pass"
  | "jest_vitest_file"
  | "cargo_test"
  | "pytest_verbose"
  | "pytest_dots"
  | "go_test_case"
  | "go_test_pkg";

interface ParsedProgress {
  skeleton: string;
  value: number;
}

interface PassingTestRunUnit {
  family: TestFamily;
  lineCount: number;
}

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

function withinStringBytesLimit(str: string, maxBytes: number): boolean {
  if (str.length === 0 || str.length > maxBytes) return false;
  return str.length * 3 <= maxBytes || Buffer.byteLength(str, "utf8") <= maxBytes;
}

/**
 * Strips ANSI CSI (`ESC [ ...`) and OSC (`ESC ] ... BEL/ST`) control sequences in O(n) single pass.
 */
export function stripAnsiControlSequences(input: string): string {
  const firstEsc = input.indexOf("\x1b");
  if (firstEsc === -1) return input;

  const chunks: string[] = [input.slice(0, firstEsc)];
  let pos = firstEsc;
  const len = input.length;

  while (pos < len) {
    if (input.charCodeAt(pos) !== 0x1b) {
      const nextEsc = input.indexOf("\x1b", pos);
      if (nextEsc === -1) {
        chunks.push(input.slice(pos));
        break;
      }
      chunks.push(input.slice(pos, nextEsc));
      pos = nextEsc;
      continue;
    }

    const codeAfter = pos + 1 < len ? input.charCodeAt(pos + 1) : -1;
    if (codeAfter === 0x5b) {
      const csiMax = Math.min(len, pos + MAX_CSI_BYTES);
      let cursor = pos + 2;
      while (cursor < csiMax) {
        const b = input.charCodeAt(cursor);
        if (b >= 0x20 && b <= 0x3f) {
          cursor += 1;
          continue;
        }
        break;
      }
      if (cursor < csiMax && cursor < len) {
        const finalByte = input.charCodeAt(cursor);
        if (finalByte >= 0x40 && finalByte <= 0x7e) {
          pos = cursor + 1;
          continue;
        }
      }
      pos += 2;
    } else if (codeAfter === 0x5d) {
      const oscMax = Math.min(len, pos + MAX_OSC_BYTES);
      let cursor = pos + 2;
      let closed = false;
      while (cursor < oscMax) {
        const ch = input.charCodeAt(cursor);
        if (ch === 0x0a || ch === 0x0d) break;
        if (ch === 0x07) {
          cursor += 1;
          closed = true;
          break;
        }
        if (ch === 0x1b && cursor + 1 < len && input.charCodeAt(cursor + 1) === 0x5c) {
          cursor += 2;
          closed = true;
          break;
        }
        cursor += 1;
      }
      pos = closed ? cursor : pos + 2;
    } else if (codeAfter === 0x0a || codeAfter === 0x0d) {
      pos += 1;
    } else {
      pos += codeAfter === -1 ? 1 : 2;
    }
  }

  return chunks.join("");
}

/**
 * Resolves carriage-return (`\r`) overwrites line-by-line and collapses excess blank runs (`\n{4,}`).
 */
export function normalizeToolLogText(input: string, stripAnsi: boolean): string {
  let text = stripAnsi ? stripAnsiControlSequences(input) : input;

  if (text.indexOf("\r") !== -1) {
    const normalizedLines: string[] = [];
    let start = 0;
    const len = text.length;
    while (start <= len) {
      const nl = text.indexOf("\n", start);
      const rawEnd = nl === -1 ? len : nl;
      let trimEnd = rawEnd;
      while (trimEnd > start && text.charCodeAt(trimEnd - 1) === 0x0d) {
        trimEnd -= 1;
      }
      const lastCr = text.lastIndexOf("\r", trimEnd - 1);
      const segmentStart = lastCr >= start ? lastCr + 1 : start;
      normalizedLines.push(text.slice(segmentStart, trimEnd));
      if (nl === -1) break;
      start = nl + 1;
    }
    text = normalizedLines.join("\n");
  }

  return text.indexOf("\n\n\n\n") === -1 ? text : text.replace(/\n{4,}/g, "\n\n\n");
}

function isHexChar(ch: number): boolean {
  return (ch & ~127) === 0 && (ASCII_CHAR_MASK[ch]! & CHAR_MASK_HEX) !== 0;
}

function skipWs(src: string, idx: number): number {
  while (idx < src.length && isAnyWsChar(src.charCodeAt(idx))) idx += 1;
  return idx;
}

function readJsonStringEnd(src: string, openQuoteIdx: number): number {
  let idx = openQuoteIdx + 1;
  while (idx < src.length) {
    const ch = src.charCodeAt(idx);
    if (ch === 0x22) return idx + 1;
    if (ch < 0x20) return -1;
    if (ch === 0x5c) {
      if (idx + 1 >= src.length) return -1;
      const esc = src.charCodeAt(idx + 1);
      if (
        esc === 0x22 || esc === 0x5c || esc === 0x2f
        || esc === 0x62 || esc === 0x66 || esc === 0x6e
        || esc === 0x72 || esc === 0x74
      ) {
        idx += 2;
        continue;
      }
      if (esc === 0x75) {
        if (idx + 5 >= src.length) return -1;
        for (let k = 2; k <= 5; k += 1) {
          if (!isHexChar(src.charCodeAt(idx + k))) return -1;
        }
        idx += 6;
        continue;
      }
      return -1;
    }
    idx += 1;
  }
  return -1;
}

function readJsonNumberEnd(src: string, start: number): number {
  let idx = start;
  const len = src.length;
  if (idx < len && src.charCodeAt(idx) === 0x2d) idx += 1;
  if (idx >= len) return -1;

  const lead = src.charCodeAt(idx);
  if (lead === 0x30) {
    idx += 1;
    if (idx < len) {
      const next = src.charCodeAt(idx);
      if (next >= 0x30 && next <= 0x39) return -1;
    }
  } else if (lead >= 0x31 && lead <= 0x39) {
    idx += 1;
    while (idx < len) {
      const d = src.charCodeAt(idx);
      if (d < 0x30 || d > 0x39) break;
      idx += 1;
    }
  } else {
    return -1;
  }

  if (idx < len && src.charCodeAt(idx) === 0x2e) {
    idx += 1;
    if (idx >= len) return -1;
    const fracLead = src.charCodeAt(idx);
    if (fracLead < 0x30 || fracLead > 0x39) return -1;
    idx += 1;
    while (idx < len) {
      const d = src.charCodeAt(idx);
      if (d < 0x30 || d > 0x39) break;
      idx += 1;
    }
  }

  if (idx < len) {
    const exp = src.charCodeAt(idx);
    if (exp === 0x65 || exp === 0x45) {
      idx += 1;
      if (idx < len && (src.charCodeAt(idx) === 0x2b || src.charCodeAt(idx) === 0x2d)) {
        idx += 1;
      }
      if (idx >= len) return -1;
      const expLead = src.charCodeAt(idx);
      if (expLead < 0x30 || expLead > 0x39) return -1;
      idx += 1;
      while (idx < len) {
        const d = src.charCodeAt(idx);
        if (d < 0x30 || d > 0x39) break;
        idx += 1;
      }
    }
  }

  return idx;
}

/**
 * Minifies RFC 8259 JSON objects/arrays strictly at lexical token level using slice-run emission
 * and a fixed-depth Uint8Array stack so keys, duplicate entries, and exact numeric tokens hold.
 */
function lexMinifyRfc8259Json(src: string, startPos: number, maxDepth: number): string | null {
  const len = src.length;
  if (startPos >= len) return null;

  const firstCh = src.charCodeAt(startPos);
  if (firstCh !== 0x7b && firstCh !== 0x5b) return null;

  const stack = new Uint8Array(maxDepth);
  let depth = 0;

  const pushContainer = (initialState: number): boolean => {
    if (depth >= maxDepth) return false;
    stack[depth] = initialState;
    depth += 1;
    return true;
  };

  if (!pushContainer(firstCh === 0x7b ? ContainerExpect.ObjFirstKeyOrEnd : ContainerExpect.ArrFirstValOrEnd)) {
    return null;
  }

  let runStart = startPos;
  const chunks: string[] = [];
  let pos = startPos + 1;

  while (depth > 0) {
    const wsStart = pos;
    pos = skipWs(src, pos);
    if (pos >= len) return null;
    if (pos > wsStart) {
      if (wsStart > runStart) chunks.push(src.slice(runStart, wsStart));
      runStart = pos;
    }

    const topIdx = depth - 1;
    const state = stack[topIdx]!;
    const ch = src.charCodeAt(pos);

    if (state === ContainerExpect.ObjFirstKeyOrEnd || state === ContainerExpect.ObjKey) {
      if (ch === 0x7d && state === ContainerExpect.ObjFirstKeyOrEnd) {
        depth -= 1;
        pos += 1;
        continue;
      }
      if (ch !== 0x22) return null;
      const strEnd = readJsonStringEnd(src, pos);
      if (strEnd === -1) return null;
      pos = strEnd;
      stack[topIdx] = ContainerExpect.ObjColon;
      continue;
    }

    if (state === ContainerExpect.ObjColon) {
      if (ch !== 0x3a) return null;
      pos += 1;
      stack[topIdx] = ContainerExpect.ObjValue;
      continue;
    }

    if (state === ContainerExpect.ObjCommaOrEnd) {
      if (ch === 0x7d) {
        depth -= 1;
        pos += 1;
        continue;
      }
      if (ch === 0x2c) {
        pos += 1;
        stack[topIdx] = ContainerExpect.ObjKey;
        continue;
      }
      return null;
    }

    if (state === ContainerExpect.ArrFirstValOrEnd && ch === 0x5d) {
      depth -= 1;
      pos += 1;
      continue;
    }

    if (state === ContainerExpect.ArrCommaOrEnd) {
      if (ch === 0x5d) {
        depth -= 1;
        pos += 1;
        continue;
      }
      if (ch === 0x2c) {
        pos += 1;
        stack[topIdx] = ContainerExpect.ArrValue;
        continue;
      }
      return null;
    }

    stack[topIdx] = state === ContainerExpect.ObjValue
      ? ContainerExpect.ObjCommaOrEnd
      : ContainerExpect.ArrCommaOrEnd;

    if (ch === 0x7b) {
      if (!pushContainer(ContainerExpect.ObjFirstKeyOrEnd)) return null;
      pos += 1;
    } else if (ch === 0x5b) {
      if (!pushContainer(ContainerExpect.ArrFirstValOrEnd)) return null;
      pos += 1;
    } else if (ch === 0x22) {
      const strEnd = readJsonStringEnd(src, pos);
      if (strEnd === -1) return null;
      pos = strEnd;
    } else if (ch === 0x74 && src.startsWith("true", pos)) {
      pos += 4;
    } else if (ch === 0x66 && src.startsWith("false", pos)) {
      pos += 5;
    } else if (ch === 0x6e && src.startsWith("null", pos)) {
      pos += 4;
    } else if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) {
      const numEnd = readJsonNumberEnd(src, pos);
      if (numEnd === -1) return null;
      pos = numEnd;
    } else {
      return null;
    }
  }

  const endPos = pos;
  if (skipWs(src, endPos) !== len) return null;
  if (endPos > runStart) chunks.push(src.slice(runStart, endPos));
  return chunks.length === 1 ? chunks[0]! : chunks.join("");
}

export function compactJsonToolText(input: string): { text: string; compacted: boolean } {
  if (!withinStringBytesLimit(input, MAX_JSON_COMPACT_BYTES)) {
    return { text: input, compacted: false };
  }

  const firstPos = skipWs(input, 0);
  if (firstPos >= input.length) {
    return { text: input, compacted: false };
  }
  const lead = input.charCodeAt(firstPos);
  if (lead !== 0x7b && lead !== 0x5b) {
    return { text: input, compacted: false };
  }
  if (
    firstPos === 0
    && input.indexOf("\n") === -1
    && input.indexOf("  ") === -1
    && input.indexOf("\t") === -1
    && input.indexOf("\r") === -1
    && input.indexOf(" ") === -1
  ) {
    return { text: input, compacted: false };
  }

  const compact = lexMinifyRfc8259Json(input, firstPos, MAX_JSON_NESTING_DEPTH);
  if (compact === null || input.length - compact.length < MIN_JSON_COMPACT_SAVINGS) {
    return { text: input, compacted: false };
  }
  return { text: compact, compacted: true };
}

function hasUnifiedDiffMarkers(text: string): boolean {
  if (
    text.startsWith("diff --git ")
    || text.startsWith("--- ")
    || text.startsWith("Index: ")
    || text.startsWith("@@ ")
  ) {
    return true;
  }
  return (
    text.includes("\ndiff --git ")
    || (text.includes("\n--- ") && text.includes("\n+++ "))
    || text.includes("\n@@ -")
  );
}

function isAsciiDigit(ch: number): boolean {
  return (ch & ~127) === 0 && (ASCII_CHAR_MASK[ch]! & CHAR_MASK_DIGIT) !== 0;
}

function isSpaceOrTab(ch: number): boolean {
  return (ch & ~127) === 0 && (ASCII_CHAR_MASK[ch]! & CHAR_MASK_HORIZ_WS) !== 0;
}

function isAnyWsChar(ch: number): boolean {
  return (ch & ~127) === 0 && (ASCII_CHAR_MASK[ch]! & CHAR_MASK_ANY_WS) !== 0;
}

function isAsciiWordChar(ch: number): boolean {
  return (ch & ~127) === 0 && (ASCII_CHAR_MASK[ch]! & CHAR_MASK_WORD) !== 0;
}

function isCargoTargetChar(ch: number): boolean {
  return (ch & ~127) === 0 && (ASCII_CHAR_MASK[ch]! & CHAR_MASK_CARGO_TARGET) !== 0;
}

function skipHorizWs(text: string, idx: number): number {
  let cursor = idx;
  while (cursor < text.length && isSpaceOrTab(text.charCodeAt(cursor))) cursor += 1;
  return cursor;
}

function skipAnyWs(text: string, idx: number): number {
  let cursor = idx;
  while (cursor < text.length && isAnyWsChar(text.charCodeAt(cursor))) cursor += 1;
  return cursor;
}

function hasHazardSignal(raw: string): boolean {
  const sample = raw.length > 4_096 ? raw.slice(0, 4_096) : raw;
  return HAZARD_SIGNAL_RE.test(sample);
}

function isStackTraceLine(line: string): boolean {
  const indent = skipHorizWs(line, 0);
  const rest = indent > 0 ? line.slice(indent) : line;
  if (indent > 0 && rest.startsWith("at ") && rest.length > 3 && !isAnyWsChar(rest.charCodeAt(3))) {
    return true;
  }
  if (rest.startsWith('File "')) {
    const closeQuote = rest.indexOf('"', 6);
    if (closeQuote > 6 && rest.startsWith(', line ', closeQuote + 1)) {
      const numStart = closeQuote + 8;
      if (numStart < rest.length && isAsciiDigit(rest.charCodeAt(numStart))) {
        return true;
      }
    }
  }
  return line.startsWith("Caused by:") || line.startsWith("Traceback (");
}

function parseRatioTokens(text: string, start: number, end: number): { step: number; total: number } | null {
  let pos = start;
  let stepDigits = 0;
  while (pos < end && isAsciiDigit(text.charCodeAt(pos))) {
    stepDigits += 1;
    pos += 1;
  }
  if (stepDigits < 1 || stepDigits > 6) return null;
  const step = Number(text.slice(start, pos));

  pos = skipAnyWs(text, pos);
  if (pos >= end || text.charCodeAt(pos) !== 0x2f) return null;
  pos = skipAnyWs(text, pos + 1);

  const totalStart = pos;
  let totalDigits = 0;
  while (pos < end && isAsciiDigit(text.charCodeAt(pos))) {
    totalDigits += 1;
    pos += 1;
  }
  if (totalDigits < 1 || totalDigits > 6 || pos !== end) return null;
  const total = Number(text.slice(totalStart, pos));
  return { step, total };
}

function isBuildVersionToken(token: string): boolean {
  let cursor = token.startsWith("v") ? 1 : 0;
  const dot1 = token.indexOf(".", cursor);
  if (dot1 <= cursor) return false;
  for (let i = cursor; i < dot1; i += 1) {
    if (!isAsciiDigit(token.charCodeAt(i))) return false;
  }
  cursor = dot1 + 1;
  let minorDigits = 0;
  while (cursor < token.length && isAsciiDigit(token.charCodeAt(cursor))) {
    minorDigits += 1;
    cursor += 1;
  }
  if (minorDigits === 0) return false;
  if (cursor < token.length && token.charCodeAt(cursor) === 0x2e) {
    cursor += 1;
    let patchDigits = 0;
    while (cursor < token.length && isAsciiDigit(token.charCodeAt(cursor))) {
      patchDigits += 1;
      cursor += 1;
    }
    if (patchDigits === 0) return false;
  }
  if (cursor < token.length && token.charCodeAt(cursor) === 0x2d) {
    cursor += 1;
    if (cursor >= token.length) return false;
    while (cursor < token.length) {
      const ch = token.charCodeAt(cursor);
      if (!isAsciiWordChar(ch) && ch !== 0x2e) return false;
      cursor += 1;
    }
  }
  return cursor === token.length;
}

function parseBuildStepLine(trimmed: string): ParsedProgress | null {
  const len = trimmed.length;
  const first = trimmed.charCodeAt(0);
  if (first === 0x5b || first === 0x28) {
    let closeIdx = -1;
    const scanMax = Math.min(len, 22);
    for (let i = 1; i < scanMax; i += 1) {
      const ch = trimmed.charCodeAt(i);
      if (ch === 0x5d || ch === 0x29) {
        closeIdx = i;
        break;
      }
    }
    if (closeIdx > 3) {
      const pair = parseRatioTokens(trimmed, 1, closeIdx);
      if (pair && pair.total >= 4 && pair.step >= 1 && pair.step <= pair.total) {
        const afterBracket = skipAnyWs(trimmed, closeIdx + 1);
        if (afterBracket > closeIdx + 1) {
          let wordEnd = afterBracket;
          while (wordEnd < len && isAsciiWordChar(trimmed.charCodeAt(wordEnd))) wordEnd += 1;
          const verb = trimmed.slice(afterBracket, wordEnd).toLowerCase();
          if (BUILD_STEP_VERBS.has(verb)) {
            return { skeleton: `build:${verb}/${pair.total}`, value: pair.step };
          }
        }
      }
    }
  }

  let verbEnd = 0;
  while (verbEnd < len && !isAnyWsChar(trimmed.charCodeAt(verbEnd))) verbEnd += 1;
  const verb = trimmed.slice(0, verbEnd).toLowerCase();
  if (!BUILD_STEP_VERBS.has(verb)) return null;

  const last = trimmed.charCodeAt(len - 1);
  if (last !== 0x5d && last !== 0x29) return null;
  let openIdx = -1;
  const backMin = Math.max(verbEnd + 2, len - 22);
  for (let i = len - 2; i >= backMin; i -= 1) {
    const ch = trimmed.charCodeAt(i);
    if (ch === 0x5b || ch === 0x28) {
      openIdx = i;
      break;
    }
  }
  if (openIdx <= verbEnd) return null;
  if (!isAnyWsChar(trimmed.charCodeAt(openIdx - 1))) return null;

  const pair = parseRatioTokens(trimmed, openIdx + 1, len - 1);
  if (!pair || pair.total < 4 || pair.step < 1 || pair.step > pair.total) return null;

  const middle = trimmed.slice(verbEnd, openIdx).trim();
  if (!middle) return null;
  const parts = middle.split(/\s+/);
  if (parts.length === 1 || (parts.length === 2 && isBuildVersionToken(parts[1]!))) {
    return { skeleton: `build:${verb}/${pair.total}`, value: pair.step };
  }
  return null;
}

function normalizeRedrawProgress(trimmed: string): ParsedProgress | null {
  let hasProgressToken = false;
  let ratioStep: number | null = null;
  let pctValue: number | null = null;
  let barFilled: number | null = null;
  let invalidRatio = false;

  const len = trimmed.length;
  const lower = trimmed.toLowerCase();
  const out: string[] = [];
  let runStart = 0;
  let i = 0;

  while (i < len) {
    const ch = trimmed.charCodeAt(i);

    if (ch === 0x5b) {
      const closeIdx = trimmed.indexOf("]", i + 1);
      const innerLen = closeIdx - (i + 1);
      if (closeIdx !== -1 && innerLen >= 5 && innerLen <= 40) {
        let validBar = true;
        let filled = 0;
        for (let k = i + 1; k < closeIdx; k += 1) {
          const code = trimmed.charCodeAt(k);
          if (code === 0x23 || code === 0x3d || code === 0x3e) {
            filled += 1;
          } else if (code !== 0x2e && code !== 0x2d && code !== 0x20 && code !== 0x09) {
            validBar = false;
            break;
          }
        }
        if (validBar) {
          hasProgressToken = true;
          if (barFilled === null) barFilled = filled;
          if (i > runStart) out.push(trimmed.slice(runStart, i));
          out.push("[<bar>]");
          i = closeIdx + 1;
          runStart = i;
          continue;
        }
      }
    }

    if (ch === 0x28 || ch === 0x5b || ch === 0x20) {
      let c = i + 1;
      const stepStart = c;
      let stepDigits = 0;
      while (c < len && isAsciiDigit(trimmed.charCodeAt(c))) {
        stepDigits += 1;
        c += 1;
      }
      if (stepDigits >= 1 && stepDigits <= 6) {
        const afterStep = skipAnyWs(trimmed, c);
        if (afterStep < len && trimmed.charCodeAt(afterStep) === 0x2f) {
          const totalStart = skipAnyWs(trimmed, afterStep + 1);
          let t = totalStart;
          let totalDigits = 0;
          while (t < len && isAsciiDigit(trimmed.charCodeAt(t))) {
            totalDigits += 1;
            t += 1;
          }
          const validPost =
            t === len
            || trimmed.charCodeAt(t) === 0x29
            || trimmed.charCodeAt(t) === 0x5d
            || isAnyWsChar(trimmed.charCodeAt(t));
          if (totalDigits >= 1 && totalDigits <= 6 && validPost) {
            const step = Number(trimmed.slice(stepStart, c));
            const total = Number(trimmed.slice(totalStart, t));
            if (total < 4 || step < 0 || step > total) {
              invalidRatio = true;
            } else {
              hasProgressToken = true;
              if (ratioStep === null) ratioStep = step;
              out.push(trimmed.slice(runStart, i + 1));
              out.push(`<step>/${total}`);
              i = t;
              runStart = i;
              continue;
            }
          }
        }
      }
    }

    if (isAsciiDigit(ch) && (i === 0 || !isAsciiWordChar(trimmed.charCodeAt(i - 1)))) {
      let c = i;
      let intDigits = 0;
      while (c < len && isAsciiDigit(trimmed.charCodeAt(c))) {
        intDigits += 1;
        c += 1;
      }
      let hasFrac = false;
      if (c < len && trimmed.charCodeAt(c) === 0x2e && c + 1 < len && isAsciiDigit(trimmed.charCodeAt(c + 1))) {
        hasFrac = true;
        c += 1;
        while (c < len && isAsciiDigit(trimmed.charCodeAt(c))) c += 1;
      }

      if (c < len && trimmed.charCodeAt(c) === 0x25 && intDigits >= 1 && intDigits <= 3) {
        const numeric = Number(trimmed.slice(i, c));
        if (numeric <= 100) {
          hasProgressToken = true;
          if (pctValue === null) pctValue = numeric;
          if (i > runStart) out.push(trimmed.slice(runStart, i));
          out.push("<pct>");
          i = c + 1;
          runStart = i;
          continue;
        }
      }

      const unitStart = skipAnyWs(lower, c);
      let matchedUnitEnd = -1;
      for (const suffix of REDRAW_UNIT_SUFFIXES) {
        if (lower.startsWith(suffix, unitStart)) {
          const endIdx = unitStart + suffix.length;
          if (endIdx === len || !isAsciiWordChar(lower.charCodeAt(endIdx))) {
            matchedUnitEnd = endIdx;
            break;
          }
        }
      }
      if (matchedUnitEnd !== -1 && (hasFrac || intDigits >= 1)) {
        if (i > runStart) out.push(trimmed.slice(runStart, i));
        out.push("<unit>");
        i = matchedUnitEnd;
        runStart = i;
        continue;
      }
    }

    i += 1;
  }

  if (!hasProgressToken || invalidRatio) return null;
  if (runStart < len) out.push(trimmed.slice(runStart));
  return {
    skeleton: `redraw:${out.join("")}`,
    value: ratioStep ?? pctValue ?? barFilled ?? 0,
  };
}

function classifyProgressLine(line: string): ParsedProgress | null {
  const trimmed = line.trim();
  if (trimmed.length < 16 || trimmed.length > 240) return null;

  const firstCode = trimmed.charCodeAt(0);
  if (firstCode === 0x2b || firstCode === 0x2d || firstCode === 0x40 || firstCode === 0x7c) {
    return null;
  }
  if (isStackTraceLine(line) || hasHazardSignal(trimmed)) {
    return null;
  }

  return parseBuildStepLine(trimmed) ?? normalizeRedrawProgress(trimmed);
}

function parseGoRunName(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("=== RUN")) return null;
  const nameStart = skipHorizWs(trimmed, 7);
  if (nameStart === 7 || nameStart >= trimmed.length) return null;
  for (let i = nameStart; i < trimmed.length; i += 1) {
    if (isAnyWsChar(trimmed.charCodeAt(i))) return null;
  }
  return trimmed.slice(nameStart);
}

function parseGoPassName(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("--- PASS:")) return null;
  const nameStart = skipHorizWs(trimmed, 9);
  if (nameStart === 9 || nameStart >= trimmed.length) return null;
  let nameEnd = nameStart;
  while (nameEnd < trimmed.length && !isAnyWsChar(trimmed.charCodeAt(nameEnd))) nameEnd += 1;
  if (nameEnd === nameStart) return null;
  const name = trimmed.slice(nameStart, nameEnd);
  if (nameEnd === trimmed.length) return name;

  const parenStart = skipHorizWs(trimmed, nameEnd);
  if (parenStart === nameEnd || trimmed.charCodeAt(parenStart) !== 0x28 || !trimmed.endsWith(")")) {
    return null;
  }
  const innerClose = trimmed.indexOf(")", parenStart + 1);
  return innerClose === trimmed.length - 1 ? name : null;
}

function endsWithPassHazardWord(trimmed: string): boolean {
  const upper = trimmed.toUpperCase();
  for (const word of PASS_TRAILING_HAZARDS) {
    if (upper.endsWith(word)) {
      const boundIdx = upper.length - word.length;
      if (boundIdx === 0 || !isAsciiWordChar(upper.charCodeAt(boundIdx - 1))) {
        return true;
      }
    }
  }
  return false;
}

function stripOptionalTrailingParenNotes(trimmed: string): string {
  if (!trimmed.endsWith(")")) return trimmed;
  const openIdx = trimmed.lastIndexOf("(");
  if (openIdx <= 0 || !isAnyWsChar(trimmed.charCodeAt(openIdx - 1))) return trimmed;
  const closeBeforeEnd = trimmed.indexOf(")", openIdx + 1);
  if (closeBeforeEnd !== trimmed.length - 1) return trimmed;
  return trimmed.slice(0, openIdx).trimEnd();
}

function stripTrailingPytestPercent(trimmed: string): string {
  if (!trimmed.endsWith("]")) return trimmed;
  const openIdx = trimmed.lastIndexOf("[");
  if (openIdx <= 0 || !isAnyWsChar(trimmed.charCodeAt(openIdx - 1))) return trimmed;
  const inner = trimmed.slice(openIdx + 1, -1).trim();
  if (!inner.endsWith("%") || inner.length < 2) return trimmed;
  for (let i = 0; i < inner.length - 1; i += 1) {
    if (!isAsciiDigit(inner.charCodeAt(i))) return trimmed;
  }
  return trimmed.slice(0, openIdx).trimEnd();
}

function isJestOrVitestSuiteFilename(pathToken: string): boolean {
  if (!pathToken || pathToken.length < 4) return false;
  const slashIdx = pathToken.lastIndexOf("/");
  const base = slashIdx === -1 ? pathToken : pathToken.slice(slashIdx + 1);
  if (!base) return false;
  const lastDot = base.lastIndexOf(".");
  if (lastDot <= 0 || lastDot === base.length - 1) return false;
  const ext = base.slice(lastDot + 1);
  if (ext === "js" || ext === "ts" || ext === "jsx" || ext === "tsx" || ext === "mjs" || ext === "cjs") {
    return true;
  }
  if (ext.length > 8) return false;
  for (let i = 0; i < ext.length; i += 1) {
    if (!isAsciiWordChar(ext.charCodeAt(i)) || ext.charCodeAt(i) === 0x5f) return false;
  }
  const stem = base.slice(0, lastDot);
  return stem.endsWith(".test") || stem.endsWith(".spec");
}

function isCargoPassLine(trimmed: string): boolean {
  if (!trimmed.startsWith("test") || !trimmed.endsWith("... ok")) return false;
  const bodyStart = skipHorizWs(trimmed, 4);
  const okIdx = trimmed.length - 6;
  if (bodyStart === 4 || bodyStart >= okIdx || !isSpaceOrTab(trimmed.charCodeAt(okIdx - 1))) {
    return false;
  }
  const middle = stripOptionalTrailingParenNotes(trimmed.slice(bodyStart, okIdx).trimEnd());
  if (!middle) return false;
  for (let i = 0; i < middle.length; i += 1) {
    if (!isCargoTargetChar(middle.charCodeAt(i))) return false;
  }
  return true;
}

function isPytestVerbosePassLine(trimmed: string): boolean {
  const withoutPct = stripTrailingPytestPercent(trimmed);
  if (!withoutPct.endsWith("PASSED")) return false;
  const beforePassed = withoutPct.slice(0, -6);
  if (beforePassed.length === withoutPct.length || !isSpaceOrTab(beforePassed.charCodeAt(beforePassed.length - 1))) {
    return false;
  }
  const nodeId = beforePassed.trimEnd();
  if (!nodeId || nodeId.indexOf(" ") !== -1 || nodeId.indexOf("\t") !== -1) return false;
  const sepIdx = nodeId.indexOf(".py::");
  return sepIdx > 0 && sepIdx + 5 < nodeId.length;
}

function isPytestDotsPassLine(trimmed: string): boolean {
  const withoutPct = stripTrailingPytestPercent(trimmed);
  let dotStart = withoutPct.length;
  while (dotStart > 0 && withoutPct.charCodeAt(dotStart - 1) === 0x2e) dotStart -= 1;
  if (withoutPct.length - dotStart < 3) return false;
  if (dotStart === 0 || !isSpaceOrTab(withoutPct.charCodeAt(dotStart - 1))) return false;
  const filePart = withoutPct.slice(0, dotStart).trimEnd();
  return filePart.length > 3 && filePart.endsWith(".py") && filePart.indexOf(" ") === -1 && filePart.indexOf("\t") === -1;
}

function isGoPkgPassLine(trimmed: string): boolean {
  if (!trimmed.startsWith("ok")) return false;
  const pkgStart = skipHorizWs(trimmed, 2);
  if (pkgStart === 2 || pkgStart >= trimmed.length) return false;
  let pkgEnd = pkgStart;
  while (pkgEnd < trimmed.length && !isAnyWsChar(trimmed.charCodeAt(pkgEnd))) pkgEnd += 1;
  const durStart = skipHorizWs(trimmed, pkgEnd);
  if (durStart === pkgEnd || durStart >= trimmed.length) return false;

  let durEnd = durStart;
  if (trimmed.startsWith("(cached)", durStart)) {
    durEnd = durStart + 8;
  } else {
    let digits = 0;
    while (durEnd < trimmed.length && isAsciiDigit(trimmed.charCodeAt(durEnd))) {
      digits += 1;
      durEnd += 1;
    }
    if (digits === 0) return false;
    if (durEnd < trimmed.length && trimmed.charCodeAt(durEnd) === 0x2e) {
      durEnd += 1;
      let frac = 0;
      while (durEnd < trimmed.length && isAsciiDigit(trimmed.charCodeAt(durEnd))) {
        frac += 1;
        durEnd += 1;
      }
      if (frac === 0) return false;
    }
    if (durEnd >= trimmed.length || trimmed.charCodeAt(durEnd) !== 0x73) return false;
    durEnd += 1;
  }

  if (durEnd === trimmed.length) return true;
  const covStart = skipHorizWs(trimmed, durEnd);
  return covStart > durEnd && trimmed.startsWith("coverage:", covStart);
}

function classifyPassingTestLine(lines: readonly string[], index: number): PassingTestRunUnit | null {
  const line = lines[index]!;
  if (line.length === 0 || line.length > 320 || line.indexOf("\x00") !== -1) return null;
  if (isStackTraceLine(line)) return null;

  if (index + 1 < lines.length) {
    const runName = parseGoRunName(line);
    if (runName !== null) {
      return parseGoPassName(lines[index + 1]!) === runName
        ? { family: "go_test_case", lineCount: 2 }
        : null;
    }
  }

  const trimmed = line.trim();
  if (!trimmed || trimmed.includes("✗") || trimmed.includes("×") || endsWithPassHazardWord(trimmed)) {
    return null;
  }

  const firstCh = trimmed.charCodeAt(0);
  if (firstCh === 0x2713 || firstCh === 0x2714) {
    const bodyStart = skipHorizWs(trimmed, 1);
    const bodyLen = trimmed.length - bodyStart;
    if (bodyStart > 1 && bodyLen >= 2 && bodyLen <= 261) {
      return { family: "bun_vitest_mark", lineCount: 1 };
    }
  }

  if (trimmed.startsWith("(pass)")) {
    const bodyStart = skipHorizWs(trimmed, 6);
    const bodyLen = trimmed.length - bodyStart;
    if (bodyStart > 6 && bodyLen >= 2 && bodyLen <= 261) {
      return { family: "bun_ascii_pass", lineCount: 1 };
    }
  }

  if (trimmed.startsWith("PASS")) {
    const pathStart = skipHorizWs(trimmed, 4);
    if (pathStart > 4) {
      const pathToken = stripOptionalTrailingParenNotes(trimmed.slice(pathStart));
      if (pathToken.indexOf(" ") === -1 && pathToken.indexOf("\t") === -1 && isJestOrVitestSuiteFilename(pathToken)) {
        return { family: "jest_vitest_file", lineCount: 1 };
      }
    }
  }

  if (isCargoPassLine(trimmed)) return { family: "cargo_test", lineCount: 1 };
  if (isPytestVerbosePassLine(trimmed)) return { family: "pytest_verbose", lineCount: 1 };
  if (isPytestDotsPassLine(trimmed)) return { family: "pytest_dots", lineCount: 1 };
  if (parseGoPassName(trimmed) !== null) return { family: "go_test_case", lineCount: 1 };
  if (isGoPkgPassLine(trimmed)) return { family: "go_test_pkg", lineCount: 1 };
  return null;
}

/**
 * Losslessly folds 3+ identical non-error lines, 4+ monotonic progress counter lines, and
 * 4+ consecutive passing test units while leaving unified diffs, stack traces, and errors intact.
 */
export function foldRepetitiveLogLines(input: string): { text: string; folded: boolean } {
  if (input.length < 160 || !input.includes("\n") || hasUnifiedDiffMarkers(input)) {
    return { text: input, folded: false };
  }

  let newlineCount = 0;
  for (let pos = input.indexOf("\n"); pos !== -1; pos = input.indexOf("\n", pos + 1)) {
    newlineCount += 1;
    if (newlineCount > MAX_FOLD_LINES) {
      return { text: input, folded: false };
    }
  }
  if (newlineCount < 2) return { text: input, folded: false };

  const lines = input.split("\n");
  const containsStackFrame = lines.some(l => isStackTraceLine(l));

  const outputLines: string[] = [];
  let changed = false;
  let idx = 0;

  while (idx < lines.length) {
    const line = lines[idx]!;
    const trimmed = line.trim();

    if (!containsStackFrame) {
      if (trimmed.length >= 4 && !hasHazardSignal(trimmed)) {
        let runEnd = idx + 1;
        while (runEnd < lines.length && lines[runEnd] === line) {
          runEnd += 1;
        }
        const runLength = runEnd - idx;
        if (runLength >= 3) {
          outputLines.push(line);
          outputLines.push(`[... repeated ${runLength - 1} more times]`);
          changed = true;
          idx = runEnd;
          continue;
        }
      }

      const startProgress = classifyProgressLine(line);
      if (startProgress !== null) {
        let runEnd = idx + 1;
        let lastVal = startProgress.value;
        while (runEnd < lines.length) {
          const nextProg = classifyProgressLine(lines[runEnd]!);
          if (nextProg === null || nextProg.skeleton !== startProgress.skeleton || nextProg.value < lastVal) {
            break;
          }
          lastVal = nextProg.value;
          runEnd += 1;
        }
        const runLength = runEnd - idx;
        if (runLength >= 4 && lastVal > startProgress.value) {
          outputLines.push(line);
          outputLines.push(`[... ${runLength - 2} intermediate progress lines folded]`);
          outputLines.push(lines[runEnd - 1]!);
          changed = true;
          idx = runEnd;
          continue;
        }
      }
    }

    const headPass = classifyPassingTestLine(lines, idx);
    if (headPass !== null) {
      const units: Array<{ start: number; end: number }> = [{ start: idx, end: idx + headPass.lineCount }];
      let cursor = idx + headPass.lineCount;
      while (cursor < lines.length) {
        const nextPass = classifyPassingTestLine(lines, cursor);
        if (nextPass === null || nextPass.family !== headPass.family) break;
        units.push({ start: cursor, end: cursor + nextPass.lineCount });
        cursor += nextPass.lineCount;
      }
      if (units.length >= 4) {
        const firstUnit = units[0]!;
        const lastUnit = units[units.length - 1]!;
        for (let k = firstUnit.start; k < firstUnit.end; k += 1) outputLines.push(lines[k]!);
        outputLines.push(`[... ${units.length - 2} intermediate passing tests folded]`);
        for (let k = lastUnit.start; k < lastUnit.end; k += 1) outputLines.push(lines[k]!);
        changed = true;
        idx = cursor;
        continue;
      }
    }

    outputLines.push(line);
    idx += 1;
  }

  if (!changed) return { text: input, folded: false };
  const foldedText = outputLines.join("\n");
  if (input.length - foldedText.length < MIN_USEFUL_SAVINGS) {
    return { text: input, folded: false };
  }
  return { text: foldedText, folded: true };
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

const GREP_PREFIX_RE = /^([^\s:][^:\n]{3,200}):(\d+(?::\d+)?:.*)$/;
const MIN_GREP_GROUP_LINES = 4;

/**
 * Losslessly groups consecutive grep/rg matches that repeat the same file path prefix
 * (`path/to/file.ts:42:match`) into a single file header (`path/to/file.ts:\n  42:match`).
 * Skips unified diffs, stack traces, and inputs that do not save at least MIN_USEFUL_SAVINGS chars.
 */
export function groupGrepLikeFilePrefixes(input: string): { text: string; grouped: boolean } {
  if (input.length < 256 || !input.includes(":")) return { text: input, grouped: false };
  if (input.includes("\ndiff --git ") || input.startsWith("diff --git ") || input.includes("\n@@ -")) {
    return { text: input, grouped: false };
  }
  const lines = input.split("\n");
  if (lines.length < MIN_GREP_GROUP_LINES || lines.length > MAX_FOLD_LINES) {
    return { text: input, grouped: false };
  }
  const out: string[] = [];
  let groupedAny = false;
  let i = 0;
  while (i < lines.length) {
    const firstMatch = GREP_PREFIX_RE.exec(lines[i]!);
    if (!firstMatch) {
      out.push(lines[i]!);
      i += 1;
      continue;
    }
    const file = firstMatch[1]!;
    if (file.includes("http://") || file.includes("https://") || file.startsWith("at ")) {
      out.push(lines[i]!);
      i += 1;
      continue;
    }
    let j = i + 1;
    const bodies: string[] = [firstMatch[2]!];
    while (j < lines.length) {
      const nextMatch = GREP_PREFIX_RE.exec(lines[j]!);
      if (!nextMatch || nextMatch[1] !== file) break;
      bodies.push(nextMatch[2]!);
      j += 1;
    }
    if (bodies.length >= MIN_GREP_GROUP_LINES) {
      groupedAny = true;
      out.push(`${file}:`);
      for (const body of bodies) out.push(`  ${body}`);
    } else {
      for (let k = i; k < j; k += 1) out.push(lines[k]!);
    }
    i = j;
  }
  if (!groupedAny) return { text: input, grouped: false };
  const candidate = out.join("\n");
  if (input.length - candidate.length < MIN_USEFUL_SAVINGS) {
    return { text: input, grouped: false };
  }
  return { text: candidate, grouped: true };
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

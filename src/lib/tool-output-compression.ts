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

const PROGRESS_HAZARD_RE =
  /(?:error|err!|warn|fail|panic|exception|assert|traceback|fatal|undefined reference|symbol\(s\) not found|unresolved|cannot find|collect2:|(?:\s|^)ld:|segfault|segmentation fault|killed|aborted|permission denied|non-zero|exit status\s+[1-9]|exit code\s*[:=]?\s*[1-9])/i;
const STACK_FRAME_RE = /^(?:\s+at\s+\S|\s*File\s+"[^"]+",\s+line\s+\d+|Caused by:|Traceback\s+\()/;
const BUILD_STEP_PREFIX_RE =
  /^[[(](\d{1,6})\s*\/\s*(\d{1,6})[\])]\s+(Compiling|Building|Linking|Bundling|Transforming|Fetching|Downloading|Extracting|Uploading|Checking|Scanning|Processing|Installing|Unpacking|Copying|Generating)\b/i;
const BUILD_STEP_VERB_RE =
  /^(Compiling|Building|Linking|Bundling|Transforming|Fetching|Downloading|Extracting|Uploading|Checking|Scanning|Processing|Installing|Unpacking|Copying|Generating)\s+\S+(?:\s+v?\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?)?\s+[[(](\d{1,6})\s*\/\s*(\d{1,6})[\])]$/i;

const PASS_TRAILING_HAZARD_RE = /\b(?:FAIL(?:ED)?|SKIP(?:PED)?|TODO|IGNORED|XFAIL|ERROR)\s*$/i;
const PASS_BUN_VITEST_MARK_RE = /^\s*(?:✓|✔)\s+\S.{1,260}$/;
const PASS_BUN_ASCII_RE = /^\s*\(pass\)\s+\S.{1,260}$/;
const PASS_JEST_FILE_RE = /^\s*PASS\s+(?:\S+\/)?\S+\.(?:(?:test|spec)\.[A-Za-z0-9]{1,8}|js|ts|jsx|tsx|mjs|cjs)(?:\s+\([^)]+\))?\s*$/;
const PASS_CARGO_TEST_RE = /^\s*test\s+[A-Za-z0-9_:<>.,/-]+(?:\s+\([^)]*\))?\s+\.\.\.\s+ok\s*$/;
const PASS_PYTEST_VERBOSE_RE = /^\s*\S+\.py::\S+\s+PASSED(?:\s+\[\s*\d+%\s*\])?\s*$/;
const PASS_PYTEST_DOTS_RE = /^\s*\S+\.py\s+\.{3,}\s*(?:\[\s*\d+%\s*\])?\s*$/;
const PASS_GO_RUN_RE = /^\s*===\s+RUN\s+(\S+)\s*$/;
const PASS_GO_PASS_RE = /^\s*---\s+PASS:\s+(\S+)(?:\s+\([^)]*\))?\s*$/;
const PASS_GO_PKG_RE = /^\s*ok\s+\S+\s+(?:\d+(?:\.\d+)?s|\(cached\))(?:\s+coverage:[^\r\n]*)?\s*$/;

const JSON_ERROR_HEAD_RE = /^\{\s*"(?:error|is_error)"\s*:\s*(?:true|"|\{)/;
const NONZERO_EXIT_HEAD_RE = /^exit\s+code\s*:\s*[1-9]/i;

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

function isJsonWs(ch: number): boolean {
  return ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d;
}

function isHexChar(ch: number): boolean {
  return (ch >= 0x30 && ch <= 0x39) || (ch >= 0x41 && ch <= 0x46) || (ch >= 0x61 && ch <= 0x66);
}

function skipWs(src: string, idx: number): number {
  while (idx < src.length && isJsonWs(src.charCodeAt(idx))) idx += 1;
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
 * Minifies RFC 8259 JSON objects/arrays strictly at lexical token level so formatting whitespace
 * is stripped while key ordering, duplicate keys, and exact numeric tokens remain untouched.
 */
function lexMinifyRfc8259Json(src: string, maxDepth: number): string | null {
  const len = src.length;
  let pos = skipWs(src, 0);
  if (pos >= len) return null;

  const firstCh = src.charCodeAt(pos);
  if (firstCh !== 0x7b && firstCh !== 0x5b) return null;

  const stack: number[] = [];
  const emitted: string[] = [];

  const pushContainer = (initialState: number, braceChar: string): boolean => {
    if (stack.length >= maxDepth) return false;
    stack.push(initialState);
    emitted.push(braceChar);
    return true;
  };

  if (firstCh === 0x7b) {
    if (!pushContainer(ContainerExpect.ObjFirstKeyOrEnd, "{")) return null;
  } else {
    if (!pushContainer(ContainerExpect.ArrFirstValOrEnd, "[")) return null;
  }
  pos += 1;

  while (stack.length > 0) {
    pos = skipWs(src, pos);
    if (pos >= len) return null;

    const topIdx = stack.length - 1;
    const state = stack[topIdx]!;
    const ch = src.charCodeAt(pos);

    if (state === ContainerExpect.ObjFirstKeyOrEnd || state === ContainerExpect.ObjKey) {
      if (ch === 0x7d && state === ContainerExpect.ObjFirstKeyOrEnd) {
        stack.pop();
        emitted.push("}");
        pos += 1;
        continue;
      }
      if (ch !== 0x22) return null;
      const strEnd = readJsonStringEnd(src, pos);
      if (strEnd === -1) return null;
      emitted.push(src.slice(pos, strEnd));
      pos = strEnd;
      stack[topIdx] = ContainerExpect.ObjColon;
      continue;
    }

    if (state === ContainerExpect.ObjColon) {
      if (ch !== 0x3a) return null;
      emitted.push(":");
      pos += 1;
      stack[topIdx] = ContainerExpect.ObjValue;
      continue;
    }

    if (state === ContainerExpect.ObjCommaOrEnd) {
      if (ch === 0x7d) {
        stack.pop();
        emitted.push("}");
        pos += 1;
        continue;
      }
      if (ch === 0x2c) {
        emitted.push(",");
        pos += 1;
        stack[topIdx] = ContainerExpect.ObjKey;
        continue;
      }
      return null;
    }

    if (state === ContainerExpect.ArrFirstValOrEnd && ch === 0x5d) {
      stack.pop();
      emitted.push("]");
      pos += 1;
      continue;
    }

    if (state === ContainerExpect.ArrCommaOrEnd) {
      if (ch === 0x5d) {
        stack.pop();
        emitted.push("]");
        pos += 1;
        continue;
      }
      if (ch === 0x2c) {
        emitted.push(",");
        pos += 1;
        stack[topIdx] = ContainerExpect.ArrValue;
        continue;
      }
      return null;
    }

    // Parsing a value inside an object slot or array slot.
    stack[topIdx] = state === ContainerExpect.ObjValue
      ? ContainerExpect.ObjCommaOrEnd
      : ContainerExpect.ArrCommaOrEnd;

    if (ch === 0x7b) {
      if (!pushContainer(ContainerExpect.ObjFirstKeyOrEnd, "{")) return null;
      pos += 1;
    } else if (ch === 0x5b) {
      if (!pushContainer(ContainerExpect.ArrFirstValOrEnd, "[")) return null;
      pos += 1;
    } else if (ch === 0x22) {
      const strEnd = readJsonStringEnd(src, pos);
      if (strEnd === -1) return null;
      emitted.push(src.slice(pos, strEnd));
      pos = strEnd;
    } else if (ch === 0x74 && src.startsWith("true", pos)) {
      emitted.push("true");
      pos += 4;
    } else if (ch === 0x66 && src.startsWith("false", pos)) {
      emitted.push("false");
      pos += 5;
    } else if (ch === 0x6e && src.startsWith("null", pos)) {
      emitted.push("null");
      pos += 4;
    } else if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) {
      const numEnd = readJsonNumberEnd(src, pos);
      if (numEnd === -1) return null;
      emitted.push(src.slice(pos, numEnd));
      pos = numEnd;
    } else {
      return null;
    }
  }

  pos = skipWs(src, pos);
  if (pos !== len) return null;
  return emitted.join("");
}

export function compactJsonToolText(input: string): { text: string; compacted: boolean } {
  const trimmed = input.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    return { text: input, compacted: false };
  }
  if (!withinStringBytesLimit(trimmed, MAX_JSON_COMPACT_BYTES)) {
    return { text: input, compacted: false };
  }

  const compact = lexMinifyRfc8259Json(trimmed, MAX_JSON_NESTING_DEPTH);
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

function classifyProgressLine(line: string): ParsedProgress | null {
  const trimmed = line.trim();
  if (trimmed.length < 16 || trimmed.length > 240) return null;

  const firstCode = trimmed.charCodeAt(0);
  if (firstCode === 0x2b || firstCode === 0x2d || firstCode === 0x40 || firstCode === 0x7c) {
    return null;
  }
  if (STACK_FRAME_RE.test(line) || PROGRESS_HAZARD_RE.test(trimmed)) {
    return null;
  }

  const leadMatch = BUILD_STEP_PREFIX_RE.exec(trimmed);
  if (leadMatch) {
    const step = Number(leadMatch[1]);
    const total = Number(leadMatch[2]);
    if (total >= 4 && step >= 1 && step <= total) {
      return { skeleton: `build:${leadMatch[3]!.toLowerCase()}/${total}`, value: step };
    }
  }

  const verbMatch = BUILD_STEP_VERB_RE.exec(trimmed);
  if (verbMatch) {
    const step = Number(verbMatch[2]);
    const total = Number(verbMatch[3]);
    if (total >= 4 && step >= 1 && step <= total) {
      return { skeleton: `build:${verbMatch[1]!.toLowerCase()}/${total}`, value: step };
    }
  }

  let hasProgressToken = false;
  let ratioStep: number | null = null;
  let pctValue: number | null = null;
  let barFilled: number | null = null;
  let invalidRatio = false;

  const skeleton = trimmed
    .replace(/\b(\d{1,3}(?:\.\d+)?)%/g, (full, numText: string) => {
      const numeric = Number(numText);
      if (numeric > 100) return full;
      hasProgressToken = true;
      if (pctValue === null) pctValue = numeric;
      return "<pct>";
    })
    .replace(
      /([([ ])(\d{1,6})\s*\/\s*(\d{1,6})([)\]\s]|$)/g,
      (full, pre: string, stepStr: string, totalStr: string, post: string) => {
        const step = Number(stepStr);
        const total = Number(totalStr);
        if (total < 4 || step < 0 || step > total) {
          invalidRatio = true;
          return full;
        }
        hasProgressToken = true;
        if (ratioStep === null) ratioStep = step;
        return `${pre}<step>/${total}${post}`;
      },
    )
    .replace(/\[([#=>.\-\s]{5,40})\]/g, (_full, inner: string) => {
      hasProgressToken = true;
      if (barFilled === null) {
        let filled = 0;
        for (let k = 0; k < inner.length; k += 1) {
          const code = inner.charCodeAt(k);
          if (code === 0x23 || code === 0x3d || code === 0x3e) filled += 1;
        }
        barFilled = filled;
      }
      return "[<bar>]";
    });

  if (!hasProgressToken || invalidRatio) return null;

  const normalized = skeleton.replace(
    /\b\d+(?:\.\d+)?\s*(?:ms|s|kb|mb|gb|tb|kib|mib|gib|b\/s|kb\/s|mb\/s|gb\/s)\b/gi,
    "<unit>",
  );
  return {
    skeleton: `redraw:${normalized}`,
    value: ratioStep ?? pctValue ?? barFilled ?? 0,
  };
}

function classifyPassingTestLine(lines: readonly string[], index: number): PassingTestRunUnit | null {
  const line = lines[index]!;
  if (line.length === 0 || line.length > 320 || line.indexOf("\x00") !== -1) return null;
  if (STACK_FRAME_RE.test(line)) return null;

  if (index + 1 < lines.length) {
    const goRun = PASS_GO_RUN_RE.exec(line);
    if (goRun) {
      const goPass = PASS_GO_PASS_RE.exec(lines[index + 1]!);
      if (goPass && goPass[1] === goRun[1]) {
        return { family: "go_test_case", lineCount: 2 };
      }
      return null;
    }
  }

  if (line.includes("✗") || line.includes("×") || PASS_TRAILING_HAZARD_RE.test(line)) {
    return null;
  }

  if (PASS_BUN_VITEST_MARK_RE.test(line)) return { family: "bun_vitest_mark", lineCount: 1 };
  if (PASS_BUN_ASCII_RE.test(line)) return { family: "bun_ascii_pass", lineCount: 1 };
  if (PASS_JEST_FILE_RE.test(line)) return { family: "jest_vitest_file", lineCount: 1 };
  if (PASS_CARGO_TEST_RE.test(line)) return { family: "cargo_test", lineCount: 1 };
  if (PASS_PYTEST_VERBOSE_RE.test(line)) return { family: "pytest_verbose", lineCount: 1 };
  if (PASS_PYTEST_DOTS_RE.test(line)) return { family: "pytest_dots", lineCount: 1 };
  if (PASS_GO_PASS_RE.test(line)) return { family: "go_test_case", lineCount: 1 };
  if (PASS_GO_PKG_RE.test(line)) return { family: "go_test_pkg", lineCount: 1 };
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
  const containsStackFrame = lines.some(l => STACK_FRAME_RE.test(l));

  const outputLines: string[] = [];
  let changed = false;
  let idx = 0;

  while (idx < lines.length) {
    const line = lines[idx]!;
    const trimmed = line.trim();

    if (!containsStackFrame) {
      if (trimmed.length >= 4 && !PROGRESS_HAZARD_RE.test(trimmed)) {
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
    || JSON_ERROR_HEAD_RE.test(lead)
    || NONZERO_EXIT_HEAD_RE.test(lead)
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
    const res = foldRepetitiveLogLines(canonical);
    canonical = res.text;
    foldedLog = res.folded;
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

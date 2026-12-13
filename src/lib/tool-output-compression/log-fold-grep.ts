import {
  MAX_COMPRESSIBLE_STRING_BYTES,
  MAX_FOLD_LINES,
  MIN_USEFUL_SAVINGS,
  hasHazardSignal,
  isAnyWsChar,
  isAsciiDigit,
  isAsciiWordChar,
  isCargoTargetChar,
  isSpaceOrTab,
  isStackTraceLine,
  skipAnyWs,
  skipHorizWs,
  withinStringBytesLimit,
} from "./constants";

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

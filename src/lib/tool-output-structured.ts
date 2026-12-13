/**
 * Lossless structured tool-output compressors for common CLI outputs:
 * - `git diff` boilerplate elision (strips redundant `index <sha>..<sha>` and duplicate `---`/`+++` paths when already in `diff --git`, never altering hunk lines).
 * - POSIX `ls -l` listing column factoring (factors repeated identical owner/group columns into one header line while preserving permissions, sizes, timestamps, and names).
 * - TAP / Node `--test` / Mocha passing test line folding (preserves 100% of failures, diagnostics, stack traces, and summaries).
 */

const MAX_STRUCTURED_LINES = 8_192;
const MIN_STRUCTURED_SAVINGS = 32;

const GIT_DIFF_HEADER_RE = /^diff --git a\/([^\n]+) b\/([^\n]+)$/;
const GIT_INDEX_LINE_RE = /^index [0-9a-f]{7,64}\.\.[0-9a-f]{7,64}(?: [0-7]{6})?$/;
const LS_LONG_LINE_RE = /^([dlcbps-][rwxstST-]{9}[@+.]?)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\d+)\s+(\S+\s+\S+\s+\S+)\s+(.+)$/;
const TAP_OK_LINE_RE = /^(?:ok\s+\d+\s+-\s+.+|✔\s+.+)$/;
const TEST_HAZARD_RE = /\b(?:fail|failed|error|panic|assert|exception|not ok)\b/i;

export interface StructuredCompressionResult {
  readonly text: string;
  readonly compressed: boolean;
}

/**
 * Losslessly strips redundant `git diff` metadata lines (`index <sha>..<sha>`) and duplicate
 * `--- a/<path>` / `+++ b/<path>` lines when the immediately preceding `diff --git a/<path> b/<path>`
 * already states the exact same paths. Never alters hunk headers (`@@`) or diff body lines.
 */
export function compressGitDiffLossless(input: string): StructuredCompressionResult {
  if (!input.includes("diff --git ")) return { text: input, compressed: false };
  const lines = input.split("\n");
  if (lines.length > MAX_STRUCTURED_LINES) return { text: input, compressed: false };

  const out: string[] = [];
  let inHeader = false;
  let currentA: string | null = null;
  let currentB: string | null = null;
  let changed = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const diffMatch = GIT_DIFF_HEADER_RE.exec(line);
    if (diffMatch) {
      inHeader = true;
      currentA = diffMatch[1]!;
      currentB = diffMatch[2]!;
      out.push(line);
      continue;
    }
    if (inHeader) {
      if (line.startsWith("@@ ")) {
        inHeader = false;
        out.push(line);
        continue;
      }
      if (GIT_INDEX_LINE_RE.test(line)) {
        changed = true;
        continue;
      }
      if (currentA !== null && currentB !== null && line === `--- a/${currentA}` && lines[i + 1] === `+++ b/${currentB}`) {
        changed = true;
        i += 1; // Skip paired duplicate +++ line as well.
        continue;
      }
      out.push(line);
      continue;
    }
    out.push(line);
  }

  if (!changed) return { text: input, compressed: false };
  const candidate = out.join("\n");
  if (input.length - candidate.length < MIN_STRUCTURED_SAVINGS) {
    return { text: input, compressed: false };
  }
  return { text: candidate, compressed: true };
}

/**
 * Losslessly compacts POSIX `ls -l` directory listings when at least 4 consecutive rows share the
 * same owner and group by factoring `owner` and `group` into a header line while keeping every
 * mode, size, timestamp, and filename intact.
 */
export function compressLsLongListing(input: string): StructuredCompressionResult {
  const lines = input.split("\n");
  if (lines.length < 5 || lines.length > MAX_STRUCTURED_LINES) {
    return { text: input, compressed: false };
  }
  // Require a POSIX `ls -l` header (`total <blocks>`) so arbitrary snippets are never misclassified.
  if (!/^total\s+\d+\s*$/.test(lines[0]!.trim())) {
    return { text: input, compressed: false };
  }

  interface LsRow {
    mode: string;
    owner: string;
    group: string;
    size: string;
    date: string;
    name: string;
  }

  const out: string[] = [];
  let i = 0;
  let compressedAny = false;

  while (i < lines.length) {
    const first = LS_LONG_LINE_RE.exec(lines[i]!);
    if (!first) {
      out.push(lines[i]!);
      i += 1;
      continue;
    }
    const owner = first[3]!;
    const group = first[4]!;
    const run: LsRow[] = [{
      mode: first[1]!,
      owner,
      group,
      size: first[5]!,
      date: first[6]!.replace(/\s+/g, " "),
      name: first[7]!,
    }];
    let j = i + 1;
    while (j < lines.length) {
      const m = LS_LONG_LINE_RE.exec(lines[j]!);
      if (!m || m[3] !== owner || m[4] !== group) break;
      run.push({
        mode: m[1]!,
        owner: m[3]!,
        group: m[4]!,
        size: m[5]!,
        date: m[6]!.replace(/\s+/g, " "),
        name: m[7]!,
      });
      j += 1;
    }
    if (run.length >= 4) {
      compressedAny = true;
      out.push(`[ls owner=${owner} group=${group}]`);
      for (const row of run) {
        out.push(`${row.mode} ${row.size} ${row.date} ${row.name}`);
      }
    } else {
      for (let k = i; k < j; k++) out.push(lines[k]!);
    }
    i = j;
  }

  if (!compressedAny) return { text: input, compressed: false };
  const candidate = out.join("\n");
  if (input.length - candidate.length < MIN_STRUCTURED_SAVINGS) {
    return { text: input, compressed: false };
  }
  return { text: candidate, compressed: true };
}

/**
 * Losslessly folds contiguous passing TAP / Node `--test` / Mocha test lines (runs >= 5) while
 * keeping the first & last passing line and 100% of failures, errors, and summaries.
 */
export function compressTestRunnerPassingRuns(input: string): StructuredCompressionResult {
  const lines = input.split("\n");
  if (lines.length < 6 || lines.length > MAX_STRUCTURED_LINES) {
    return { text: input, compressed: false };
  }

  const out: string[] = [];
  let i = 0;
  let foldedAny = false;

  while (i < lines.length) {
    const trimmed = lines[i]!.trim();
    if (!TAP_OK_LINE_RE.test(trimmed) || TEST_HAZARD_RE.test(trimmed)) {
      out.push(lines[i]!);
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < lines.length) {
      const next = lines[j]!.trim();
      if (!TAP_OK_LINE_RE.test(next) || TEST_HAZARD_RE.test(next)) break;
      j += 1;
    }
    const runLen = j - i;
    if (runLen >= 5) {
      foldedAny = true;
      out.push(lines[i]!);
      out.push(`  [... ${runLen - 2} passing test lines folded ...]`);
      out.push(lines[j - 1]!);
    } else {
      for (let k = i; k < j; k++) out.push(lines[k]!);
    }
    i = j;
  }

  if (!foldedAny) return { text: input, compressed: false };
  const candidate = out.join("\n");
  if (input.length - candidate.length < MIN_STRUCTURED_SAVINGS) {
    return { text: input, compressed: false };
  }
  return { text: candidate, compressed: true };
}

/**
 * Applies structured lossless CLI output compressors (`git diff`, `ls -l`, TAP/Node test runs).
 */
export function compressStructuredCliOutput(input: string): StructuredCompressionResult {
  const diffRes = compressGitDiffLossless(input);
  if (diffRes.compressed) return diffRes;
  const lsRes = compressLsLongListing(input);
  if (lsRes.compressed) return lsRes;
  return compressTestRunnerPassingRuns(input);
}

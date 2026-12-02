import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

export const RUST_POLICY_CRATES = [
  "native/epx-fs-lock",
  "native/epx-crypto-lite",
  "native/remote-workspace-helper",
  "native/epx-child",
  "desktop/src-tauri",
] as const;

export const NATIVE_RUST_CRATES = [
  "native/epx-fs-lock",
  "native/epx-crypto-lite",
  "native/remote-workspace-helper",
  "native/epx-child",
] as const;

export const POLICY_BLOCK_START =
  "# BEGIN EASYPROXY RUST LINT POLICY (managed by scripts/rust-lint-policy.ts)";
export const POLICY_BLOCK_END = "# END EASYPROXY RUST LINT POLICY";

const MAX_RS_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SCAN_DEPTH = 32;

export const CANONICAL_LINTS_BLOCK = `${POLICY_BLOCK_START}
[lints.rust]
unsafe_op_in_unsafe_fn = "deny"
unfulfilled_lint_expectations = "deny"

[lints.clippy]
all = { level = "warn", priority = -1 }
allow_attributes = "deny"
allow_attributes_without_reason = "deny"
disallowed_methods = "deny"
${POLICY_BLOCK_END}
`;

export const CANONICAL_CLIPPY_TOML = `# Managed by scripts/rust-lint-policy.ts. Do not edit per crate.
disallowed-methods = [
  { path = "std::fs::canonicalize", reason = "Resolves symlinks and Windows verbatim paths; prefer lexical or descriptor checks, or justify with #[expect(clippy::disallowed_methods, reason = ...)]." },
  { path = "std::path::Path::canonicalize", reason = "Resolves symlinks and Windows verbatim paths; prefer lexical or descriptor checks, or justify with #[expect(clippy::disallowed_methods, reason = ...)]." },
]
`;

export const CANONICAL_RUSTFMT_TOML = `# Managed by scripts/rust-lint-policy.ts. Do not edit per crate.
newline_style = "Unix"
`;

const EXPECTED_LINTS = {
  rust: {
    unsafe_op_in_unsafe_fn: "deny",
    unfulfilled_lint_expectations: "deny",
  },
  clippy: {
    all: { level: "warn", priority: -1 },
    allow_attributes: "deny",
    allow_attributes_without_reason: "deny",
    disallowed_methods: "deny",
  },
} as const;

export function syncCargoTomlLints(source: string): string {
  const normalized = source.replace(/\r\n/g, "\n");
  const startIdx = normalized.indexOf(POLICY_BLOCK_START);
  const endIdx = normalized.indexOf(POLICY_BLOCK_END);
  let base: string;
  if (startIdx !== -1 && endIdx !== -1 && endIdx >= startIdx) {
    const before = normalized.slice(0, startIdx).trimEnd();
    const after = normalized.slice(endIdx + POLICY_BLOCK_END.length).trimStart();
    base = [before, after].filter(Boolean).join("\n\n");
  } else {
    base = normalized.trimEnd();
  }
  return `${base}\n\n${CANONICAL_LINTS_BLOCK}`;
}

export interface ParsedRustAttr {
  line: number;
  raw: string;
}

function skipRawString(
  source: string,
  start: number,
  onNewline: () => void,
): number | null {
  const n = source.length;
  const ch = source[start];
  if (
    !(ch === "r" || ((ch === "b" || ch === "c") && source[start + 1] === "r")) ||
    isIdentChar(source[start - 1])
  ) {
    return null;
  }
  let cursor = ch === "r" ? start + 1 : start + 2;
  let hashes = 0;
  while (cursor < n && source[cursor] === "#") {
    hashes += 1;
    cursor += 1;
  }
  if (source[cursor] !== '"') return null;
  cursor += 1;
  while (cursor < n) {
    if (source[cursor] === "\n") onNewline();
    if (source[cursor] === '"') {
      let closeHashes = 0;
      while (closeHashes < hashes && source[cursor + 1 + closeHashes] === "#") {
        closeHashes += 1;
      }
      if (closeHashes === hashes) {
        return cursor + 1 + hashes;
      }
    }
    cursor += 1;
  }
  return cursor;
}

function skipQuotedString(
  source: string,
  start: number,
  onNewline: () => void,
): number | null {
  const n = source.length;
  const ch = source[start];
  const isQuoted =
    ch === '"' ||
    ((ch === "b" || ch === "c") && source[start + 1] === '"' && !isIdentChar(source[start - 1]));
  if (!isQuoted) return null;
  let cursor = ch === '"' ? start + 1 : start + 2;
  while (cursor < n) {
    if (source[cursor] === "\n") onNewline();
    if (source[cursor] === "\\") {
      if (source[cursor + 1] === "\n") onNewline();
      cursor += 2;
      continue;
    }
    if (source[cursor] === '"') {
      return cursor + 1;
    }
    cursor += 1;
  }
  return cursor;
}

function skipBlockComment(
  source: string,
  start: number,
  onNewline: () => void,
): number {
  const n = source.length;
  let depth = 1;
  let cursor = start + 2;
  while (cursor < n && depth > 0) {
    if (source[cursor] === "\n") onNewline();
    if (source[cursor] === "/" && source[cursor + 1] === "*") {
      depth += 1;
      cursor += 2;
    } else if (source[cursor] === "*" && source[cursor + 1] === "/") {
      depth -= 1;
      cursor += 2;
    } else {
      cursor += 1;
    }
  }
  return cursor;
}

/**
 * Single-pass Rust lexical scanner extracting outer/inner attributes (`#[...]` / `#![...]`)
 * while ignoring comments, string literals, raw strings, and char literals.
 */
export function scanRustAttributes(source: string): ParsedRustAttr[] {
  const attrs: ParsedRustAttr[] = [];
  const n = source.length;
  let i = 0;
  let line = 1;
  const countNewline = () => {
    line += 1;
  };

  while (i < n) {
    const ch = source[i];
    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }

    // Line comment
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i += 1;
      continue;
    }

    // Block comment (Rust supports nesting)
    if (ch === "/" && source[i + 1] === "*") {
      i = skipBlockComment(source, i, countNewline);
      continue;
    }

    // Raw string / raw byte string / raw C-string: r#*"..."#*
    const rawEnd = skipRawString(source, i, countNewline);
    if (rawEnd !== null) {
      i = rawEnd;
      continue;
    }

    // Standard / byte / C string literal
    const strEnd = skipQuotedString(source, i, countNewline);
    if (strEnd !== null) {
      i = strEnd;
      continue;
    }

    // Char literal (distinguish `'a'` / `'\n'` from lifetime `'a`)
    if (ch === "'" || (ch === "b" && source[i + 1] === "'" && !isIdentChar(source[i - 1]))) {
      const start = ch === "'" ? i + 1 : i + 2;
      if (source[start] === "\\" && start + 2 < n) {
        let end = start + 2;
        if (source[start + 1] === "x" || source[start + 1] === "u") {
          while (end < n && end < start + 12 && source[end] !== "'" && source[end] !== "\n") {
            end += 1;
          }
        }
        if (source[end] === "'") {
          i = end + 1;
          continue;
        }
      } else if (start + 1 < n && source[start] !== "\n" && source[start + 1] === "'") {
        i = start + 2;
        continue;
      }
    }

    // Attribute #[...] or #![...]
    if (
      ch === "#" &&
      (source[i + 1] === "[" || (source[i + 1] === "!" && source[i + 2] === "["))
    ) {
      const attrLine = line;
      const openIdx = source[i + 1] === "[" ? i + 1 : i + 2;
      let cursor = openIdx + 1;
      let bracketDepth = 1;
      while (cursor < n && bracketDepth > 0) {
        const c = source[cursor];
        if (c === "\n") {
          line += 1;
          cursor += 1;
          continue;
        }
        if (c === "/" && source[cursor + 1] === "/") {
          cursor += 2;
          while (cursor < n && source[cursor] !== "\n") cursor += 1;
          continue;
        }
        if (c === "/" && source[cursor + 1] === "*") {
          cursor = skipBlockComment(source, cursor, countNewline);
          continue;
        }
        const attrRawEnd = skipRawString(source, cursor, countNewline);
        if (attrRawEnd !== null) {
          cursor = attrRawEnd;
          continue;
        }
        const attrStrEnd = skipQuotedString(source, cursor, countNewline);
        if (attrStrEnd !== null) {
          cursor = attrStrEnd;
          continue;
        }
        if (c === "[") bracketDepth += 1;
        else if (c === "]") bracketDepth -= 1;
        cursor += 1;
      }
      attrs.push({ line: attrLine, raw: source.slice(i, cursor) });
      i = cursor;
      continue;
    }

    i += 1;
  }

  return attrs;
}

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

function collectRsFiles(dir: string, depth: number, out: string[]): void {
  if (!existsSync(dir)) return;
  if (depth > MAX_SCAN_DEPTH) {
    throw new Error(`Rust source directory depth exceeded limit (${MAX_SCAN_DEPTH}) at ${dir}`);
  }
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (entry.name === "target" || entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectRsFiles(full, depth + 1, out);
    } else if (entry.isFile() && entry.name.endsWith(".rs")) {
      out.push(full);
    }
  }
}

function hasNonEmptyExpectReason(compactAttr: string): boolean {
  const quoted = /\breason\s*=\s*"((?:[^"\\]|\\.)*)"/.exec(compactAttr);
  if (quoted) {
    return quoted[1]!.trim().length > 0;
  }
  const raw = /\breason\s*=\s*[bc]?r(#*)"([\s\S]*?)"\1/.exec(compactAttr);
  if (raw) {
    return raw[2]!.trim().length > 0;
  }
  return false;
}

export function checkRustSourceAttributes(filePath: string, source: string, rootDir: string): string[] {
  const rel = relative(rootDir, filePath).replace(/\\/g, "/");
  const issues: string[] = [];
  for (const attr of scanRustAttributes(source)) {
    const compact = attr.raw.replace(/\s+/g, " ").trim();
    if (
      /^#!?\[\s*allow\s*\(/i.test(compact) ||
      /^#!?\[\s*cfg_attr\s*\(.*,\s*allow\s*\(/i.test(compact)
    ) {
      issues.push(
        `${rel}:${attr.line}: bare allow attribute is forbidden; use #[expect(..., reason = "...")] (${compact})`,
      );
      continue;
    }
    if (/\bdisallowed_methods\b/.test(compact) && !hasNonEmptyExpectReason(compact)) {
      issues.push(
        `${rel}:${attr.line}: disallowed_methods expectation requires a non-empty reason = "..." (${compact})`,
      );
    }
  }
  return issues;
}

export function verifyRustPolicyRepo(
  rootDir: string,
  crates: readonly string[] = RUST_POLICY_CRATES,
): string[] {
  const issues: string[] = [];

  for (const crate of crates) {
    const crateDir = join(rootDir, crate);
    const cargoPath = join(crateDir, "Cargo.toml");
    const clippyPath = join(crateDir, "clippy.toml");
    const rustfmtPath = join(crateDir, "rustfmt.toml");

    if (!existsSync(cargoPath)) {
      issues.push(`${crate}/Cargo.toml is missing`);
      continue;
    }

    const cargoText = readFileSync(cargoPath, "utf8");
    const normalizedCargo = cargoText.replace(/\r\n/g, "\n");
    if (!normalizedCargo.includes(CANONICAL_LINTS_BLOCK)) {
      issues.push(`${crate}/Cargo.toml is missing canonical lint policy block`);
    }

    let parsedCargo: Record<string, unknown>;
    try {
      parsedCargo = Bun.TOML.parse(cargoText) as Record<string, unknown>;
    } catch (error) {
      issues.push(`${crate}/Cargo.toml failed TOML parse: ${String(error)}`);
      continue;
    }

    if (JSON.stringify(parsedCargo.lints) !== JSON.stringify(EXPECTED_LINTS)) {
      issues.push(`${crate}/Cargo.toml [lints] differs from canonical policy`);
    }

    if (!existsSync(clippyPath) || readFileSync(clippyPath, "utf8") !== CANONICAL_CLIPPY_TOML) {
      issues.push(`${crate}/clippy.toml is missing or drifted`);
    }

    if (!existsSync(rustfmtPath) || readFileSync(rustfmtPath, "utf8") !== CANONICAL_RUSTFMT_TOML) {
      issues.push(`${crate}/rustfmt.toml is missing or drifted`);
    }

    const files: string[] = [];
    const buildRs = join(crateDir, "build.rs");
    if (existsSync(buildRs)) files.push(buildRs);
    for (const sub of ["src", "tests", "benches", "examples"]) {
      collectRsFiles(join(crateDir, sub), 0, files);
    }
    for (const file of files) {
      const size = statSync(file).size;
      if (size > MAX_RS_FILE_BYTES) {
        issues.push(`${relative(rootDir, file)} exceeds ${MAX_RS_FILE_BYTES} bytes`);
        continue;
      }
      const rsText = readFileSync(file, "utf8");
      issues.push(...checkRustSourceAttributes(file, rsText, rootDir));
    }
  }

  return issues;
}

export function syncRustPolicyRepo(
  rootDir: string,
  crates: readonly string[] = RUST_POLICY_CRATES,
): string[] {
  const updated: string[] = [];
  for (const crate of crates) {
    const crateDir = join(rootDir, crate);
    if (!existsSync(join(crateDir, "Cargo.toml"))) {
      throw new Error(`Missing crate manifest: ${crate}/Cargo.toml`);
    }
    const cargoPath = join(crateDir, "Cargo.toml");
    const nextCargo = syncCargoTomlLints(readFileSync(cargoPath, "utf8"));
    Bun.TOML.parse(nextCargo);
    if (readFileSync(cargoPath, "utf8") !== nextCargo) {
      writeFileSync(cargoPath, nextCargo, "utf8");
      updated.push(`${crate}/Cargo.toml`);
    }

    const clippyPath = join(crateDir, "clippy.toml");
    if (!existsSync(clippyPath) || readFileSync(clippyPath, "utf8") !== CANONICAL_CLIPPY_TOML) {
      mkdirSync(crateDir, { recursive: true });
      writeFileSync(clippyPath, CANONICAL_CLIPPY_TOML, "utf8");
      updated.push(`${crate}/clippy.toml`);
    }

    const rustfmtPath = join(crateDir, "rustfmt.toml");
    if (!existsSync(rustfmtPath) || readFileSync(rustfmtPath, "utf8") !== CANONICAL_RUSTFMT_TOML) {
      mkdirSync(crateDir, { recursive: true });
      writeFileSync(rustfmtPath, CANONICAL_RUSTFMT_TOML, "utf8");
      updated.push(`${crate}/rustfmt.toml`);
    }
  }
  return updated;
}

export type RustPolicyCliMode = "help" | "sync" | "check" | "fmt-check" | "clippy";

export interface RustPolicyCliOptions {
  mode: RustPolicyCliMode;
  crates: readonly string[];
}

export function parseRustPolicyCliArgs(argv: readonly string[]): RustPolicyCliOptions {
  let mode: RustPolicyCliMode | null = null;
  let crateFilter: string | null = null;
  let nativeOnly = false;

  const setMode = (next: RustPolicyCliMode) => {
    if (mode !== null && mode !== next) {
      throw new Error(`Conflicting modes: --${mode} and --${next}`);
    }
    mode = next;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") continue;
    if (arg === "--help" || arg === "-h") {
      return { mode: "help", crates: RUST_POLICY_CRATES };
    }
    if (arg === "--check") {
      setMode("check");
      continue;
    }
    if (arg === "--fmt-check") {
      setMode("fmt-check");
      continue;
    }
    if (arg === "--clippy") {
      setMode("clippy");
      continue;
    }
    if (arg === "--native-only") {
      nativeOnly = true;
      continue;
    }
    if (arg === "--crate") {
      if (crateFilter !== null) {
        throw new Error("Duplicate --crate flag");
      }
      const value = argv[i + 1];
      if (!value || !RUST_POLICY_CRATES.includes(value as (typeof RUST_POLICY_CRATES)[number])) {
        throw new Error(
          `Unknown or missing --crate value. Valid crates: ${RUST_POLICY_CRATES.join(", ")}`,
        );
      }
      crateFilter = value;
      i += 1;
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }

  if (crateFilter !== null && nativeOnly) {
    throw new Error("Conflicting options: --crate and --native-only cannot be combined");
  }

  const crates = crateFilter !== null
    ? [crateFilter]
    : nativeOnly
      ? NATIVE_RUST_CRATES
      : RUST_POLICY_CRATES;

  return {
    mode: mode ?? "sync",
    crates,
  };
}

function printRustPolicyUsage(): void {
  console.log(
    "Usage: bun scripts/rust-lint-policy.ts [--check | --fmt-check | --clippy] [--native-only | --crate <path>]",
  );
}

function runCargoCommand(args: string[]): void {
  const result = Bun.spawnSync(["cargo", ...args], {
    stdout: "inherit",
    stderr: "inherit",
  });
  if (result.exitCode !== 0) {
    process.exit(result.exitCode || 1);
  }
}

if (import.meta.main) {
  let options: RustPolicyCliOptions;
  try {
    options = parseRustPolicyCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`[rust-lint-policy] ${error instanceof Error ? error.message : String(error)}`);
    printRustPolicyUsage();
    process.exit(1);
  }
  const rootDir = process.cwd();
  const selected = options.crates;

  switch (options.mode) {
    case "help":
      printRustPolicyUsage();
      break;
    case "fmt-check":
      for (const crate of selected) {
        runCargoCommand([
          "fmt",
          "--manifest-path",
          join(crate, "Cargo.toml"),
          "--all",
          "--",
          "--check",
        ]);
      }
      console.log(`Rust formatting matches shared rustfmt.toml across ${selected.length} crate(s).`);
      break;
    case "clippy":
      for (const crate of selected) {
        const cmd = [
          "clippy",
          "--locked",
          "--manifest-path",
          join(crate, "Cargo.toml"),
          "--all-targets",
        ];
        if (crate === "native/epx-child") {
          cmd.push("--features", "link-ws-test-gate");
        }
        cmd.push("--", "-D", "warnings");
        runCargoCommand(cmd);
      }
      console.log(`Rust clippy passed with -D warnings across ${selected.length} crate(s).`);
      break;
    case "check": {
      const issues = verifyRustPolicyRepo(rootDir, selected);
      if (issues.length > 0) {
        for (const issue of issues) console.error(`[rust-lint-policy] ${issue}`);
        console.error("Sync manifests with: bun run rust:policy");
        process.exit(1);
      }
      console.log(`Rust lint policy is synced and clean across ${selected.length} crate(s).`);
      break;
    }
    case "sync": {
      const updated = syncRustPolicyRepo(rootDir, selected);
      if (updated.length === 0) {
        console.log(`All ${selected.length} Rust crates already match the shared lint policy.`);
      } else {
        console.log(`Synced ${updated.length} file(s): ${updated.join(", ")}`);
      }
      break;
    }
    default: {
      const exhaustive: never = options.mode;
      throw new Error(`Unhandled mode: ${String(exhaustive)}`);
    }
  }
}

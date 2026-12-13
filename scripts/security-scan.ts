#!/usr/bin/env bun
/**
 * Security scan entry point shared by `bun run security:scan` and
 * .github/workflows/security-scan.yml, so local runs and CI use one config.
 *
 *   bun run security:scan                  Trivy, then Semgrep
 *   bun run security:scan --trivy-only
 *   bun run security:scan --semgrep-only
 *   bun run security:scan --sarif-dir out  also write out/trivy.sarif, out/semgrep.sarif
 *
 * Gate: any Trivy HIGH/CRITICAL finding left after .trivyignore, or any Semgrep
 * ERROR/HIGH/CRITICAL finding left after inline `nosemgrep` and .semgrepignore, exits 1.
 * Lower severities are summarised and never block. Exit 2 means a tool is missing or failed to run.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** Versions CI installs. tests/ci-workflows/security-scan-config.test.ts keeps the workflow in sync. */
export const TRIVY_VERSION = "0.76.2";
export const SEMGREP_VERSION = "1.187.0";

export const TRIVY_CONFIG_FILE = "trivy.yaml";
export const TRIVY_BLOCKING_SEVERITIES: readonly string[] = ["HIGH", "CRITICAL"];
export const SEMGREP_RULESETS: readonly string[] = [
  "p/default",
  "p/typescript",
  "p/rust",
  "p/github-actions",
  "p/secrets",
];
export const SEMGREP_BLOCKING_SEVERITIES: readonly string[] = ["ERROR", "HIGH", "CRITICAL"];

export interface SarifResult {
  suppressions?: unknown[];
  [key: string]: unknown;
}

export interface SarifRun {
  results?: SarifResult[];
  [key: string]: unknown;
}

export interface SarifLog {
  runs?: SarifRun[];
  [key: string]: unknown;
}

/**
 * Strip results silenced by inline `nosemgrep` comments from a Semgrep SARIF log.
 * GitHub code scanning ignores SARIF `suppressions` entries and opens alerts for them anyway,
 * so reviewed suppressions are removed before SARIF upload while every active result stays intact.
 */
export function dropSuppressedSarif(log: SarifLog): { log: SarifLog; dropped: number } {
  let dropped = 0;
  const runs = (Array.isArray(log.runs) ? log.runs : []).map(run => {
    if (!run || !Array.isArray(run.results)) return run;
    const results = run.results.filter(result => {
      const suppressed = result != null && Array.isArray(result.suppressions) && result.suppressions.length > 0;
      if (suppressed) dropped += 1;
      return !suppressed;
    });
    return { ...run, results };
  });
  return { log: { ...log, runs }, dropped };
}

const INSTALL_HINTS = {
  trivy: "brew install trivy",
  semgrep: "brew install semgrep",
} as const;
const MAX_LISTED_FINDINGS = 25;
const TOP_NON_BLOCKING_RULES = 5;

export interface ScanOptions {
  trivy: boolean;
  semgrep: boolean;
  sarifDir: string | null;
}

export interface Finding {
  severity: string;
  rule: string;
  location: string;
  message: string;
}

export interface ScanErrorBucket {
  /** Error category reported by the tool (for example "Timeout" or "PartialParsing"). */
  type: string;
  /** Total error entries of this type. */
  count: number;
  /** Number of unique file paths named by entries of this type (0 when no path metadata exists). */
  files: number;
}

export interface ScanSummary {
  counts: Record<string, number>;
  blocking: Finding[];
  /** Non-blocking findings per rule, most frequent first. */
  topRules: Array<[rule: string, count: number]>;
  /** Non-blocking scan errors grouped by type with unique-file counts, most frequent first. */
  errors: ScanErrorBucket[];
}

export function parseArgs(argv: readonly string[]): ScanOptions {
  const options: ScanOptions = { trivy: true, semgrep: true, sarifDir: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--trivy-only") options.semgrep = false;
    else if (arg === "--semgrep-only") options.trivy = false;
    else if (arg === "--sarif-dir") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error("--sarif-dir needs a directory");
      options.sarifDir = value;
      i += 1;
    } else throw new Error(`unknown argument: ${arg}`);
  }
  if (!options.trivy && !options.semgrep) throw new Error("--trivy-only and --semgrep-only cannot be combined");
  return options;
}

function normalizeSeverity(raw: string | undefined): string {
  const normalized = raw?.trim().toUpperCase();
  return normalized && normalized.length > 0 ? normalized : "UNKNOWN";
}

function tally(
  findings: readonly Finding[],
  blockingSeverities: readonly string[],
  errors: readonly ScanErrorBucket[] = [],
): ScanSummary {
  const counts: Record<string, number> = {};
  const ruleCounts = new Map<string, number>();
  const blocking: Finding[] = [];
  for (const finding of findings) {
    const severity = normalizeSeverity(finding.severity);
    counts[severity] = (counts[severity] ?? 0) + 1;
    if (blockingSeverities.includes(severity)) {
      blocking.push(severity === finding.severity ? finding : { ...finding, severity });
    } else {
      ruleCounts.set(finding.rule, (ruleCounts.get(finding.rule) ?? 0) + 1);
    }
  }
  const topRules = [...ruleCounts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, TOP_NON_BLOCKING_RULES);
  return { counts, blocking, topRules, errors: [...errors] };
}

type TrivyItem = {
  Severity?: string;
  Status?: string;
  VulnerabilityID?: string;
  ID?: string;
  RuleID?: string;
  PkgName?: string;
  InstalledVersion?: string;
  Title?: string;
  Message?: string;
  StartLine?: number;
  CauseMetadata?: { StartLine?: number };
};
type TrivyReport = {
  Results?: Array<{
    Target: string;
    Vulnerabilities?: TrivyItem[] | null;
    Misconfigurations?: TrivyItem[] | null;
    Secrets?: TrivyItem[] | null;
  }>;
};

function toTrivyFinding(target: string, item: TrivyItem): Finding {
  const line = item.StartLine ?? item.CauseMetadata?.StartLine;
  const pkg = item.PkgName ? ` ${item.PkgName}@${item.InstalledVersion ?? "?"}` : "";
  return {
    severity: normalizeSeverity(item.Severity),
    rule: item.VulnerabilityID ?? item.ID ?? item.RuleID ?? "unknown",
    location: `${target}${line ? `:${line}` : ""}${pkg}`,
    message: item.Title ?? item.Message ?? "",
  };
}

export function summarizeTrivy(report: TrivyReport): ScanSummary {
  const findings: Finding[] = [];
  for (const result of report.Results ?? []) {
    // Vulnerabilities carry patch-lifecycle Status values ("fixed", "affected", "will_not_fix", ...),
    // never "FAIL". Skip only explicitly "not_affected" entries; Misconfigurations filter by PASS/FAIL.
    for (const item of result.Vulnerabilities ?? []) {
      if (item.Status?.trim().toLowerCase() === "not_affected") continue;
      findings.push(toTrivyFinding(result.Target, item));
    }
    for (const item of result.Misconfigurations ?? []) {
      if (item.Status && item.Status.trim().toUpperCase() !== "FAIL") continue;
      findings.push(toTrivyFinding(result.Target, item));
    }
    for (const item of result.Secrets ?? []) {
      findings.push(toTrivyFinding(result.Target, item));
    }
  }
  return tally(findings, TRIVY_BLOCKING_SEVERITIES);
}

type SemgrepReport = {
  results?: Array<{
    check_id: string;
    path: string;
    start: { line: number };
    extra: { severity: string; message: string };
  }>;
  errors?: unknown[];
};

function normalizeErrorPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  return trimmed.length > 0 ? trimmed : null;
}

function extractSemgrepError(entry: unknown): { type: string; paths: string[] } {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { type: "Unknown", paths: [] };
  const record = entry as {
    type?: unknown;
    path?: unknown;
    spans?: unknown;
  };
  let type = "Unknown";
  const paths = new Set<string>();
  if (typeof record.type === "string" && record.type.trim().length > 0) {
    type = record.type.trim();
  } else if (Array.isArray(record.type)) {
    const tag = record.type[0];
    if (typeof tag === "string" && tag.trim().length > 0) type = tag.trim();
    const locations = record.type[1];
    if (Array.isArray(locations)) {
      for (const loc of locations) {
        if (loc && typeof loc === "object") {
          const p = normalizeErrorPath((loc as { path?: unknown }).path);
          if (p) paths.add(p);
        }
      }
    }
  }
  const directPath = normalizeErrorPath(record.path);
  if (directPath) paths.add(directPath);
  if (Array.isArray(record.spans)) {
    for (const span of record.spans) {
      if (span && typeof span === "object") {
        const p = normalizeErrorPath((span as { file?: unknown }).file);
        if (p) paths.add(p);
      }
    }
  }
  return { type, paths: [...paths] };
}

function summarizeSemgrepErrors(rawErrors: readonly unknown[] | undefined): ScanErrorBucket[] {
  const buckets = new Map<string, { count: number; files: Set<string> }>();
  for (const entry of rawErrors ?? []) {
    const { type, paths } = extractSemgrepError(entry);
    let bucket = buckets.get(type);
    if (!bucket) {
      bucket = { count: 0, files: new Set<string>() };
      buckets.set(type, bucket);
    }
    bucket.count += 1;
    for (const path of paths) bucket.files.add(path);
  }
  return [...buckets.entries()]
    .map(([type, bucket]) => ({ type, count: bucket.count, files: bucket.files.size }))
    .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));
}

export function summarizeSemgrep(report: SemgrepReport): ScanSummary {
  const findings: Finding[] = (report.results ?? []).map(result => ({
    severity: normalizeSeverity(result.extra.severity),
    rule: result.check_id.split(".").at(-1) ?? result.check_id,
    location: `${result.path}:${result.start.line}`,
    message: result.extra.message.split("\n")[0] ?? "",
  }));
  return tally(findings, SEMGREP_BLOCKING_SEVERITIES, summarizeSemgrepErrors(report.errors));
}

export function formatSummary(tool: string, summary: ScanSummary, elapsedMs: number): string {
  const counts = Object.entries(summary.counts).map(([severity, n]) => `${severity} ${n}`).join(", ") || "no findings";
  const lines = [`${tool}: ${counts} (${(elapsedMs / 1000).toFixed(1)}s)`];
  if (summary.blocking.length > 0) {
    lines.push(`${tool}: ${summary.blocking.length} blocking`);
    for (const finding of summary.blocking.slice(0, MAX_LISTED_FINDINGS)) {
      lines.push(`  ${finding.severity} ${finding.rule} ${finding.location} ${finding.message}`.trimEnd());
    }
    const hidden = summary.blocking.length - MAX_LISTED_FINDINGS;
    if (hidden > 0) lines.push(`  ... ${hidden} more`);
  }
  if (summary.topRules.length > 0) {
    lines.push(`${tool}: non-blocking, top rules: ${summary.topRules.map(([rule, n]) => `${rule} x${n}`).join(", ")}`);
  }
  if (summary.errors.length > 0) {
    const details = summary.errors.map(bucket =>
      bucket.files > 0
        ? `${bucket.type} x${bucket.count} (${bucket.files} ${bucket.files === 1 ? "file" : "files"})`
        : `${bucket.type} x${bucket.count}`,
    );
    lines.push(`${tool}: non-blocking scan errors: ${details.join(", ")}`);
  }
  return lines.join("\n");
}

class ScanToolError extends Error {}

function requireTool(name: keyof typeof INSTALL_HINTS): void {
  if (!Bun.which(name)) {
    throw new ScanToolError(`${name} is not installed. Install it with: ${INSTALL_HINTS[name]}`);
  }
}

function run(cmd: string[], cwd: string): void {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  if (!proc.success) throw new ScanToolError(`${cmd[0]} exited with ${proc.exitCode}`);
}

function version(cmd: string[]): string {
  const out = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  return /\d+\.\d+\.\d+/.exec(new TextDecoder().decode(out.stdout))?.[0] ?? "unknown";
}

function warnOnVersionDrift(tool: string, actual: string, pinned: string): void {
  if (actual !== pinned) console.warn(`${tool} ${actual} differs from the CI pin ${pinned}; results may differ from CI`);
}

function scanTrivy(root: string, workDir: string, sarifDir: string | null): ScanSummary {
  requireTool("trivy");
  warnOnVersionDrift("trivy", version(["trivy", "--version"]), TRIVY_VERSION);
  const reportPath = join(workDir, "trivy.json");
  run(["trivy", "fs", "--config", TRIVY_CONFIG_FILE, "--quiet", "--format", "json", "--output", reportPath, "."], root);
  if (sarifDir) {
    run(["trivy", "convert", "--format", "sarif", "--output", join(sarifDir, "trivy.sarif"), reportPath], root);
  }
  return summarizeTrivy(JSON.parse(readFileSync(reportPath, "utf8")) as TrivyReport);
}

function scanSemgrep(root: string, workDir: string, sarifDir: string | null): ScanSummary {
  requireTool("semgrep");
  warnOnVersionDrift("semgrep", version(["semgrep", "--version"]), SEMGREP_VERSION);
  const reportPath = join(workDir, "semgrep.json");
  const sarifPath = sarifDir ? join(sarifDir, "semgrep.sarif") : null;
  const cmd = [
    "semgrep", "scan", "--metrics=off", "--disable-version-check", "--quiet",
    "--output", join(workDir, "semgrep.txt"),
    "--json-output", reportPath,
  ];
  if (sarifPath) cmd.push("--sarif-output", sarifPath);
  for (const ruleset of SEMGREP_RULESETS) cmd.push("--config", ruleset);
  cmd.push(".");
  run(cmd, root);
  if (sarifPath) {
    const { log, dropped } = dropSuppressedSarif(JSON.parse(readFileSync(sarifPath, "utf8")) as SarifLog);
    writeFileSync(sarifPath, JSON.stringify(log), "utf8");
    const kept = (log.runs ?? []).reduce((sum, item) => sum + (item.results?.length ?? 0), 0);
    console.log(`semgrep sarif: dropped ${dropped} suppressed result(s), kept ${kept}`);
  }
  return summarizeSemgrep(JSON.parse(readFileSync(reportPath, "utf8")) as SemgrepReport);
}

function main(): number {
  let options: ScanOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`security-scan: ${(error as Error).message}`);
    console.error("usage: bun run security:scan [--trivy-only | --semgrep-only] [--sarif-dir <dir>]");
    return 2;
  }
  const root = resolve(import.meta.dir, "..");
  const workDir = mkdtempSync(join(tmpdir(), "epx-security-scan-"));
  const sarifDir = options.sarifDir ? resolve(options.sarifDir) : null;
  let blocked = false;
  try {
    if (sarifDir) mkdirSync(sarifDir, { recursive: true });
    const scans: Array<[string, () => ScanSummary]> = [];
    if (options.trivy) scans.push(["trivy", () => scanTrivy(root, workDir, sarifDir)]);
    if (options.semgrep) scans.push(["semgrep", () => scanSemgrep(root, workDir, sarifDir)]);
    for (const [tool, scan] of scans) {
      const startedAt = performance.now();
      const summary = scan();
      console.log(formatSummary(tool, summary, performance.now() - startedAt));
      if (summary.blocking.length > 0) blocked = true;
    }
  } catch (error) {
    console.error(`security-scan: ${(error as Error).message}`);
    return 2;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
  return blocked ? 1 : 0;
}

if (import.meta.main) process.exit(main());

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  SEMGREP_BLOCKING_SEVERITIES,
  SEMGREP_RULESETS,
  SEMGREP_VERSION,
  TRIVY_VERSION,
  dropSuppressedSarif,
  formatSummary,
  parseArgs,
  summarizeSemgrep,
  summarizeTrivy,
} from "../../scripts/security-scan";
import { repoPath } from "../helpers/repo-root";

const read = (path: string) => readFileSync(repoPath(path), "utf8");

describe("security-scan arguments", () => {
  test("defaults to both tools without SARIF output", () => {
    expect(parseArgs([])).toEqual({ trivy: true, semgrep: true, sarifDir: null });
  });

  test("selects one tool and a SARIF directory", () => {
    expect(parseArgs(["--trivy-only"])).toEqual({ trivy: true, semgrep: false, sarifDir: null });
    expect(parseArgs(["--semgrep-only", "--sarif-dir", "out"])).toEqual({ trivy: false, semgrep: true, sarifDir: "out" });
  });

  test("rejects conflicting, unknown, and incomplete arguments", () => {
    expect(() => parseArgs(["--trivy-only", "--semgrep-only"])).toThrow("cannot be combined");
    expect(() => parseArgs(["--severity"])).toThrow("unknown argument");
    expect(() => parseArgs(["--sarif-dir"])).toThrow("needs a directory");
    expect(() => parseArgs(["--sarif-dir", "--trivy-only"])).toThrow("needs a directory");
  });
});

describe("security-scan gating", () => {
  test("Trivy blocks on HIGH and CRITICAL across vulnerabilities (with real Trivy Status values), misconfigurations and secrets", () => {
    const summary = summarizeTrivy({
      Results: [
        { Target: "bun.lock", Vulnerabilities: [
          { Severity: "MEDIUM", Status: "fixed", VulnerabilityID: "GHSA-aaaa", PkgName: "left-pad", InstalledVersion: "1.0.0" },
          { Severity: "HIGH", Status: "fixed", VulnerabilityID: "CVE-2026-0001", PkgName: "evil", InstalledVersion: "2.0.0" },
          { Severity: "CRITICAL", Status: "affected", VulnerabilityID: "CVE-2026-0002", PkgName: "bad-pkg", InstalledVersion: "0.1.0" },
          { Severity: "HIGH", Status: "will_not_fix", VulnerabilityID: "CVE-2026-0003", PkgName: "stale", InstalledVersion: "3.0.0" },
          { Severity: "high", Status: "end_of_life", VulnerabilityID: "CVE-2026-0004", PkgName: "eol", InstalledVersion: "0.5.0" },
          { Severity: "CRITICAL", Status: "not_affected", VulnerabilityID: "CVE-2026-9999", PkgName: "safe", InstalledVersion: "1.0.0" },
        ] },
        { Target: "Dockerfile", Misconfigurations: [
          { Severity: "CRITICAL", Status: "FAIL", ID: "DS-9999", Title: "bad", CauseMetadata: { StartLine: 7 } },
          { Severity: "HIGH", Status: "fail", ID: "DS-9997", Title: "lower-fail", CauseMetadata: { StartLine: 8 } },
          { Severity: "HIGH", ID: "DS-9998", Title: "no-status", CauseMetadata: { StartLine: 9 } },
          { Severity: "HIGH", ID: "DS-0001", Status: "PASS" },
          { Severity: "CRITICAL", ID: "DS-0002", Status: "EXCEPTION" },
        ] },
        { Target: ".env", Secrets: [
          { Severity: "LOW", RuleID: "generic", StartLine: 2 },
          { Severity: "CRITICAL", RuleID: "private-key", StartLine: 5 },
        ] },
      ],
    });
    expect(summary.counts).toEqual({ MEDIUM: 1, HIGH: 5, CRITICAL: 3, LOW: 1 });
    expect(summary.blocking.map(f => f.rule)).toEqual([
      "CVE-2026-0001",
      "CVE-2026-0002",
      "CVE-2026-0003",
      "CVE-2026-0004",
      "DS-9999",
      "DS-9997",
      "DS-9998",
      "private-key",
    ]);
    expect(summary.blocking[3]!.severity).toBe("HIGH");
    expect(summary.blocking[0]!.location).toBe("bun.lock evil@2.0.0");
    expect(summary.blocking[4]!.location).toBe("Dockerfile:7");
    expect(summary.blocking[7]!.location).toBe(".env:5");
  });

  test("Trivy passes with no findings", () => {
    expect(summarizeTrivy({}).blocking).toEqual([]);
    expect(summarizeTrivy({ Results: [{ Target: "x", Vulnerabilities: null }] }).blocking).toEqual([]);
  });

  test("Semgrep blocks on ERROR, HIGH, and CRITICAL and summarises non-blocking rules and grouped errors", () => {
    expect(SEMGREP_BLOCKING_SEVERITIES).toEqual(["ERROR", "HIGH", "CRITICAL"]);
    const hit = (severity: string, id: string) => ({
      check_id: `a.b.${id}`, path: "src/x.ts", start: { line: 3 }, extra: { severity, message: "msg\nmore" },
    });
    const summary = summarizeSemgrep({
      results: [
        hit("ERROR", "err-rule"),
        hit("HIGH", "high-rule"),
        hit("high", "lower-high-rule"),
        hit("CRITICAL", "crit-rule"),
        hit("WARNING", "noisy"),
        hit("WARNING", "noisy"),
        hit("INFO", "quiet"),
        hit("MEDIUM", "med"),
        hit("LOW", "lo"),
      ],
      errors: [
        { type: "Timeout", path: "src/a.ts" },
        { type: "Timeout", path: "./src/a.ts" },
        { type: "Timeout", path: "././src/a.ts" },
        { type: "Timeout", path: ".\\src\\a.ts" },
        { type: "Timeout", path: "src/b.ts" },
        { type: ["PartialParsing", [{ path: ".github/workflows/release.yml" }, { path: ".github/workflows/release.yml" }]] },
        { type: ["PartialParsing", [{ path: ".github/workflows/release.yml" }]] },
        { type: "Syntax error", spans: [{ file: "src/c.ts" }] },
        {},
      ],
    });
    expect(summary.counts).toEqual({ ERROR: 1, HIGH: 2, CRITICAL: 1, WARNING: 2, INFO: 1, MEDIUM: 1, LOW: 1 });
    expect(summary.blocking.map(f => [f.severity, f.rule])).toEqual([
      ["ERROR", "err-rule"],
      ["HIGH", "high-rule"],
      ["HIGH", "lower-high-rule"],
      ["CRITICAL", "crit-rule"],
    ]);
    expect(summary.blocking[0]).toEqual({ severity: "ERROR", rule: "err-rule", location: "src/x.ts:3", message: "msg" });
    expect(summary.topRules).toEqual([["noisy", 2], ["lo", 1], ["med", 1], ["quiet", 1]]);
    expect(summary.errors).toEqual([
      { type: "Timeout", count: 5, files: 2 },
      { type: "PartialParsing", count: 2, files: 1 },
      { type: "Syntax error", count: 1, files: 1 },
      { type: "Unknown", count: 1, files: 0 },
    ]);
    expect(summarizeSemgrep({ results: [hit("WARNING", "w"), hit("MEDIUM", "m"), hit("LOW", "l")] }).blocking).toEqual([]);
  });

  test("summary lists blocking findings, caps the list, and formats grouped scan errors accurately", () => {
    const results = Array.from({ length: 30 }, (_, i) => ({
      check_id: `r.id${i}`, path: "f.ts", start: { line: i + 1 }, extra: { severity: "ERROR", message: "m" },
    }));
    const text = formatSummary("semgrep", summarizeSemgrep({
      results,
      errors: [
        { type: "Timeout", path: "src/a.ts" },
        { type: "Timeout", path: "src/b.ts" },
        { type: ["PartialParsing", [{ path: "scripts/x.ts" }]] },
        {},
      ],
    }), 1500);
    expect(text).toContain("semgrep: ERROR 30 (1.5s)");
    expect(text).toContain("semgrep: 30 blocking");
    expect(text).toContain("... 5 more");
    expect(text).toContain("semgrep: non-blocking scan errors: Timeout x2 (2 files), PartialParsing x1 (1 file), Unknown x1");
    expect(text).not.toContain("could not be parsed");
    expect(formatSummary("trivy", summarizeTrivy({}), 100)).toBe("trivy: no findings (0.1s)");
  });

  test("handles malformed or empty Semgrep error entries without crashing", () => {
    const summary = summarizeSemgrep({
      results: [],
      errors: [
        null,
        42,
        "oops",
        ["Timeout"],
        { type: ["", null], path: "   " },
        { type: ["PartialParsing", [null, { path: "" }, { path: "././" }]], spans: [null, { file: " " }] },
      ],
    });
    expect(summary.errors).toEqual([
      { type: "Unknown", count: 5, files: 0 },
      { type: "PartialParsing", count: 1, files: 0 },
    ]);
    expect(formatSummary("semgrep", summary, 50)).toContain("semgrep: non-blocking scan errors: Unknown x5, PartialParsing x1");
  });
});

describe("security-scan shared config", () => {
  const workflow = read(".github/workflows/security-scan.yml");

  test("the workflow installs the versions the script pins and runs the shared script", () => {
    expect(workflow).toContain(`version: v${TRIVY_VERSION}`);
    expect(workflow).toContain(`semgrep==${SEMGREP_VERSION}`);
    expect(workflow).toContain("bun run security:scan --trivy-only");
    expect(workflow).toContain("bun run security:scan --semgrep-only");
    expect(JSON.parse(read("package.json")).scripts["security:scan"]).toBe("bun scripts/security-scan.ts");
  });

  test("Semgrep rulesets live only in the script", () => {
    expect(SEMGREP_RULESETS.length).toBeGreaterThan(0);
    expect(workflow).not.toMatch(/p\/(default|typescript|rust|secrets|github-actions)/);
  });

  test("dropSuppressedSarif removes nosemgrep-suppressed entries while preserving active results", () => {
    const input = {
      version: "2.1.0",
      runs: [
        {
          tool: { driver: { name: "Semgrep" } },
          results: [
            { ruleId: "a", message: { text: "active" } },
            { ruleId: "b", suppressions: [] },
            { ruleId: "c", suppressions: [{ kind: "inSource", justification: "reviewed" }] },
            { ruleId: "d", suppressions: [{ kind: "external" }] },
          ],
        },
        { tool: { driver: { name: "Empty" } } },
      ],
    };
    const { log, dropped } = dropSuppressedSarif(input);
    expect(dropped).toBe(2);
    expect(log.runs?.[0]?.results?.map(r => r.ruleId)).toEqual(["a", "b"]);
    expect(log.runs?.[1]?.results).toBeUndefined();
    // Original object is not mutated in place.
    expect(input.runs[0]!.results).toHaveLength(4);
  });

  test("Trivy config includes devDependencies, points at the ignore file, and every ignore entry carries a reason", () => {
    const trivyConfig = Bun.YAML.parse(read("trivy.yaml")) as {
      ignorefile?: string;
      pkg?: { "include-dev-deps"?: boolean };
    };
    expect(trivyConfig.ignorefile).toBe(".trivyignore");
    expect(trivyConfig.pkg?.["include-dev-deps"]).toBe(true);
    const lines = read(".trivyignore").split("\n");
    lines.forEach((line, i) => {
      if (!line.trim() || line.startsWith("#")) return;
      const reasonAbove = lines.slice(0, i).reverse().find(prev => prev.trim() !== "");
      expect(reasonAbove?.startsWith("#")).toBe(true);
    });
  });

  test("Semgrep ignore skips generated Cursor protobuf bindings", () => {
    const ignores = read(".semgrepignore").split("\n").map(line => line.trim());
    expect(ignores).toContain("src/adapters/cursor/gen/");
  });
});

describe("SonarCloud scope and suppressions", () => {
  const raw = read("sonar-project.properties");
  const lines = raw.split("\n");

  // Java .properties semantics that matter here: a trailing backslash continues the value.
  const props = new Map<string, string>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim() || line.startsWith("#")) continue;
    let text = line;
    while (text.endsWith("\\")) text = text.slice(0, -1) + (lines[++i] ?? "").trim();
    const eq = text.indexOf("=");
    props.set(text.slice(0, eq).trim(), text.slice(eq + 1).trim());
  }
  const list = (key: string) => (props.get(key) ?? "").split(",").map(item => item.trim()).filter(Boolean);
  const globToRegExp = (glob: string) => new RegExp("^" + glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "\u0000")
    .replace(/\*\*/g, "\u0001")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\u0000/g, "(?:.*/)?")
    .replace(/\u0001/g, ".*") + "$");
  const excluded = (path: string) => list("sonar.exclusions").some(glob => globToRegExp(glob).test(path));

  test("does not set deprecated or ignored scanner properties", () => {
    for (const key of ["sonar.sources", "sonar.tests", "sonar.test.exclusions", "sonar.ws.timeout"]) {
      expect(props.has(key)).toBe(false);
    }
    expect(props.get("sonar.scanner.socketTimeout")).toBe("300");
  });

  test("excludes data blobs and every locale string table but keeps code", () => {
    expect(excluded("scripts/model-metadata.source.json")).toBe(true);
    expect(excluded("src/adapters/cursor/gen/agent_pb.ts")).toBe(true);
    const i18n = repoPath("gui/src/i18n");
    for (const name of readdirSync(i18n).filter(file => file.endsWith(".ts"))) {
      const lineCount = read(`gui/src/i18n/${name}`).split("\n").length;
      expect({ name, excluded: excluded(`gui/src/i18n/${name}`), table: lineCount > 1000 })
        .toEqual({ name, excluded: lineCount > 1000, table: lineCount > 1000 });
    }
    expect(excluded("gui/src/i18n/slices/ko.ts")).toBe(true);
    for (const code of ["src/server/index.ts", "gui/src/App.tsx", "scripts/security-scan.ts", "desktop/src-tauri/src/startup.rs", ".github/workflows/ci.yml", "Dockerfile"]) {
      expect(excluded(code)).toBe(false);
    }
  });

  test("reads the per-lane lcov reports and measures coverage on src/ only", () => {
    expect(props.get("sonar.javascript.lcov.reportPaths")).toBe("coverage/*/lcov.info");
    const uncovered = (path: string) => list("sonar.coverage.exclusions").some(glob => globToRegExp(glob).test(path));
    for (const path of ["scripts/test.ts", "gui/src/App.tsx", "desktop/src-tauri/src/startup.rs", "src/lib/types.d.mts"]) {
      expect(uncovered(path)).toBe(true);
    }
    for (const path of ["src/server/index.ts", "src/router.ts", "src/update/runtime-ownership.mjs"]) {
      expect(uncovered(path)).toBe(false);
    }
  });

  test("the SonarCloud workflow writes the lcov reports before the scan", () => {
    const steps = (Bun.YAML.parse(read(".github/workflows/sonarcloud.yml")) as {
      jobs: { sonarcloud: { steps: Array<{ name?: string; run?: string }> } };
    }).jobs.sonarcloud.steps;
    const coverageAt = steps.findIndex(step => step.run?.includes("--coverage-reporter=lcov") && step.run.includes("--coverage-dir=coverage"));
    const scanAt = steps.findIndex(step => step.name === "SonarCloud scan");
    expect(coverageAt).toBeGreaterThan(-1);
    expect(coverageAt).toBeLessThan(scanAt);
  });

  test("every ignore entry is rule-scoped, path-scoped, and carries a reason", () => {
    const ids = list("sonar.issue.ignore.multicriteria");
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      const rule = props.get(`sonar.issue.ignore.multicriteria.${id}.ruleKey`);
      const resource = props.get(`sonar.issue.ignore.multicriteria.${id}.resourceKey`);
      expect(rule).toMatch(/^[a-z]+:S\d+$/);
      expect(resource).toBeTruthy();
      expect(resource).not.toMatch(/^(\*\*|\*\*\/\*|src\/\*\*|gui\/src\/\*\*)$/);
      const at = lines.findIndex(line => line.startsWith(`sonar.issue.ignore.multicriteria.${id}.ruleKey=`));
      expect(lines[at - 1]?.startsWith("#")).toBe(true);
    }
    const declared = new Set(ids);
    for (const key of props.keys()) {
      const id = /^sonar\.issue\.ignore\.multicriteria\.([^.]+)\./.exec(key)?.[1];
      if (id) expect(declared.has(id)).toBe(true);
    }
  });

  test("scanned src/ files decode cleanly as UTF-8 and contain no literal U+FFFD replacement bytes", () => {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const offenders: string[] = [];
    const walk = (relDir: string) => {
      for (const entry of readdirSync(repoPath(relDir), { withFileTypes: true })) {
        const relPath = join(relDir, entry.name).replace(/\\/g, "/");
        if (entry.isDirectory()) {
          if (excluded(`${relPath}/placeholder.ts`)) continue;
          walk(relPath);
        } else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name)) {
          if (excluded(relPath)) continue;
          try {
            const text = decoder.decode(readFileSync(repoPath(relPath)));
            if (text.includes("\uFFFD")) offenders.push(`${relPath}: literal U+FFFD`);
          } catch {
            offenders.push(`${relPath}: invalid UTF-8`);
          }
        }
      }
    };
    walk("src");
    expect(offenders).toEqual([]);
  });
});

describe("scan workflow files", () => {
  test("parse as YAML (a stray `: ` in a plain run scalar breaks the whole workflow)", () => {
    for (const file of [".github/workflows/security-scan.yml", ".github/workflows/sonarcloud.yml"]) {
      const parsed = Bun.YAML.parse(read(file)) as { jobs?: Record<string, unknown> };
      expect(Object.keys(parsed.jobs ?? {}).length).toBeGreaterThan(0);
    }
  });
});

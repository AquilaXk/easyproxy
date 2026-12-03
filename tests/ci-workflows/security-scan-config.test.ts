import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  SEMGREP_RULESETS,
  SEMGREP_VERSION,
  TRIVY_VERSION,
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
  test("Trivy blocks on HIGH and CRITICAL across vulnerabilities, misconfigurations and secrets", () => {
    const summary = summarizeTrivy({
      Results: [
        { Target: "bun.lock", Vulnerabilities: [
          { Severity: "MEDIUM", VulnerabilityID: "GHSA-aaaa", PkgName: "left-pad", InstalledVersion: "1.0.0" },
          { Severity: "HIGH", VulnerabilityID: "CVE-2026-0001", PkgName: "evil", InstalledVersion: "2.0.0" },
        ] },
        { Target: "Dockerfile", Misconfigurations: [
          { Severity: "CRITICAL", ID: "DS-9999", Title: "bad", CauseMetadata: { StartLine: 7 } },
          { Severity: "HIGH", ID: "DS-0001", Status: "PASS" },
        ] },
        { Target: ".env", Secrets: [{ Severity: "LOW", RuleID: "generic", StartLine: 2 }] },
      ],
    });
    expect(summary.counts).toEqual({ MEDIUM: 1, HIGH: 1, CRITICAL: 1, LOW: 1 });
    expect(summary.blocking.map(f => f.rule)).toEqual(["CVE-2026-0001", "DS-9999"]);
    expect(summary.blocking[0]!.location).toBe("bun.lock evil@2.0.0");
    expect(summary.blocking[1]!.location).toBe("Dockerfile:7");
  });

  test("Trivy passes with no findings", () => {
    expect(summarizeTrivy({}).blocking).toEqual([]);
    expect(summarizeTrivy({ Results: [{ Target: "x", Vulnerabilities: null }] }).blocking).toEqual([]);
  });

  test("Semgrep blocks on ERROR only and summarises the rest", () => {
    const hit = (severity: string, id: string) => ({
      check_id: `a.b.${id}`, path: "src/x.ts", start: { line: 3 }, extra: { severity, message: "msg\nmore" },
    });
    const summary = summarizeSemgrep({
      results: [hit("ERROR", "bad-rule"), hit("WARNING", "noisy"), hit("WARNING", "noisy"), hit("INFO", "quiet")],
      errors: [{}, {}],
    });
    expect(summary.counts).toEqual({ ERROR: 1, WARNING: 2, INFO: 1 });
    expect(summary.blocking).toEqual([{ severity: "ERROR", rule: "bad-rule", location: "src/x.ts:3", message: "msg" }]);
    expect(summary.topRules).toEqual([["noisy", 2], ["quiet", 1]]);
    expect(summary.parseErrors).toBe(2);
    expect(summarizeSemgrep({ results: [hit("WARNING", "w")] }).blocking).toEqual([]);
  });

  test("summary lists blocking findings and caps the list", () => {
    const results = Array.from({ length: 30 }, (_, i) => ({
      check_id: `r.id${i}`, path: "f.ts", start: { line: i + 1 }, extra: { severity: "ERROR", message: "m" },
    }));
    const text = formatSummary("semgrep", summarizeSemgrep({ results }), 1500);
    expect(text).toContain("semgrep: ERROR 30 (1.5s)");
    expect(text).toContain("semgrep: 30 blocking");
    expect(text).toContain("... 5 more");
    expect(formatSummary("trivy", summarizeTrivy({}), 100)).toBe("trivy: no findings (0.1s)");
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

  test("Trivy config points at the ignore file and every ignore entry carries a reason", () => {
    expect(read("trivy.yaml")).toContain("ignorefile: .trivyignore");
    const lines = read(".trivyignore").split("\n");
    lines.forEach((line, i) => {
      if (!line.trim() || line.startsWith("#")) return;
      const reasonAbove = lines.slice(0, i).reverse().find(prev => prev.trim() !== "");
      expect(reasonAbove?.startsWith("#")).toBe(true);
    });
  });
});

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { selectCiLanes } from "../../scripts/ci/select-ci-lanes";
import { repoPath } from "../helpers/repo-root";

interface WorkflowStep {
  name?: string;
  uses?: string;
  if?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
  run?: string;
}

interface WorkflowJob {
  needs?: string | string[];
  if?: string;
  uses?: string;
  with?: Record<string, unknown>;
  steps?: WorkflowStep[];
}

interface ParsedWorkflow {
  on?: Record<string, unknown>;
  jobs?: Record<string, WorkflowJob>;
}

const readYaml = (path: string): ParsedWorkflow =>
  Bun.YAML.parse(readFileSync(repoPath(path), "utf8")) as ParsedWorkflow;

const needsOf = (job: WorkflowJob | undefined): string[] => {
  if (!job?.needs) return [];
  return Array.isArray(job.needs) ? job.needs : [job.needs];
};

describe("CI lane selection", () => {
  test("push, workflow_call, full_gate, and missing base fail closed to full", () => {
    expect(selectCiLanes({ eventName: "push", fullGateInput: false, changedFiles: ["README.md"] }))
      .toEqual({ full: true, crossPlatform: true, docs: true });
    expect(selectCiLanes({ eventName: "workflow_call", fullGateInput: false, changedFiles: ["README.md"] }))
      .toEqual({ full: true, crossPlatform: true, docs: true });
    expect(selectCiLanes({ eventName: "workflow_dispatch", fullGateInput: true, changedFiles: ["README.md"] }))
      .toEqual({ full: true, crossPlatform: true, docs: true });
    expect(selectCiLanes({ eventName: "pull_request", fullGateInput: false, changedFiles: null }))
      .toEqual({ full: true, crossPlatform: true, docs: true });
  });

  test("docs-only pull requests skip cross-platform and select docs", () => {
    expect(selectCiLanes({
      eventName: "pull_request",
      fullGateInput: false,
      changedFiles: ["docs-site/src/content/docs/index.mdx", "README.md"],
    })).toEqual({ full: false, crossPlatform: false, docs: true });
  });

  test("runtime/native/GUI pull requests select cross-platform and skip docs", () => {
    for (const file of [
      "src/router.ts",
      "gui/src/App.tsx",
      "desktop/src-tauri/src/main.rs",
      "native/epx-child/src/main.rs",
      "app/Sources/MenuBarCore/State.swift",
      "package.json",
      "tests/windows/smoke.test.ts",
      ".github/actions/apt-packages/action.yml",
    ]) {
      expect(
        selectCiLanes({ eventName: "pull_request", fullGateInput: false, changedFiles: [file] }),
        file,
      ).toEqual({ full: false, crossPlatform: true, docs: false });
    }
  });

  test("CI workflow edits and shared Bun setup action select both lanes", () => {
    for (const file of [".github/workflows/ci.yml", ".github/actions/setup-project-bun/action.yml"]) {
      expect(
        selectCiLanes({ eventName: "pull_request", fullGateInput: false, changedFiles: [file] }),
        file,
      ).toEqual({ full: false, crossPlatform: true, docs: true });
    }
  });

  test("non-lane metadata edits keep gates only", () => {
    expect(selectCiLanes({
      eventName: "pull_request",
      fullGateInput: false,
      changedFiles: ["TODO.md", "tests/lib/example.test.ts"],
    })).toEqual({ full: false, crossPlatform: false, docs: false });
  });
});

describe("CI and Release workflow wiring", () => {
  const ci = readYaml(".github/workflows/ci.yml");
  const release = readYaml(".github/workflows/release.yml");
  const depAudit = readYaml(".github/workflows/dependency-audit.yml");

  test("ci.yml supports workflow_call and its complete aggregator covers every other job", () => {
    expect(ci.on && "workflow_call" in ci.on).toBe(true);
    const jobs = ci.jobs ?? {};
    const jobIds = Object.keys(jobs);
    const nonAggregator = jobIds.filter(id => id !== "complete").sort();
    expect(needsOf(jobs.complete).slice().sort()).toEqual(nonAggregator);
    expect(jobs.complete?.if).toBe("always()");

    const step = jobs.complete?.steps?.[0];
    expect(step?.env?.SEL_CROSS_PLATFORM).toBe(`\${{ ${jobs["cross-platform"]?.if} }}`);
    expect(step?.env?.SEL_DOCS).toBe(`\${{ ${jobs.docs?.if} }}`);
    expect(step?.run).toContain('gate cross-platform "$SEL_CROSS_PLATFORM" "$CROSS_PLATFORM"');
    expect(step?.run).toContain('gate docs "$SEL_DOCS" "$DOCS"');
  });

  test("every ci.yml job that checks out code asserts inputs.ref when called via workflow_call", () => {
    const jobs = ci.jobs ?? {};
    for (const jobId of ["changes", "gates", "cross-platform", "docs"]) {
      const steps = jobs[jobId]?.steps ?? [];
      const checkout = steps.find(s => s.uses?.startsWith("actions/checkout@"));
      const assertSha = steps.find(s => s.uses === "./.github/actions/assert-sha");
      expect(checkout?.with?.ref, jobId).toBe("${{ inputs.ref || github.sha }}");
      expect(assertSha?.if, jobId).toBe("inputs.ref != ''");
      expect(assertSha?.with?.expected, jobId).toBe("${{ inputs.ref }}");
    }
  });

  test("release.yml gates publish-release on the reusable ci-gate and asserts source_sha in every downstream job", () => {
    const jobs = release.jobs ?? {};
    expect(jobs["ci-gate"]?.uses).toBe("./.github/workflows/ci.yml");
    expect(needsOf(jobs["ci-gate"])).toContain("verify");
    expect(jobs["ci-gate"]?.with).toEqual({
      ref: "${{ needs.verify.outputs.source_sha }}",
      full_gate: true,
    });
    expect(needsOf(jobs["publish-release"])).toContain("ci-gate");
    expect(needsOf(jobs["release-timing"])).toContain("ci-gate");

    for (const jobId of ["package-standalone", "package-desktop", "verify-release", "publish-release", "post-release-check"]) {
      const steps = jobs[jobId]?.steps ?? [];
      const assertSha = steps.find(s => s.uses === "./.github/actions/assert-sha");
      expect(assertSha?.with?.expected, jobId).toBe("${{ needs.verify.outputs.source_sha }}");
    }
  });

  test("Linux desktop apt installs in ci.yml and release.yml go through the bounded apt-packages action", () => {
    const ciApt = ci.jobs?.["cross-platform"]?.steps?.find(s => s.uses === "./.github/actions/apt-packages");
    const relApt = release.jobs?.["package-desktop"]?.steps?.find(s => s.uses === "./.github/actions/apt-packages");
    expect(ciApt?.with?.packages).toContain("libwebkit2gtk-4.1-dev");
    expect(ciApt?.with?.["archives-dir"]).toBe("~/apt-archives");
    expect(relApt?.with?.packages).toContain("libwebkit2gtk-4.1-dev");
    expect(relApt?.with?.packages).toContain("xvfb");

    const ciRaw = readFileSync(repoPath(".github/workflows/ci.yml"), "utf8");
    const relRaw = readFileSync(repoPath(".github/workflows/release.yml"), "utf8");
    expect(ciRaw).not.toContain("sudo apt-get");
    expect(relRaw).not.toContain("sudo apt-get");
  });

  test("dependency-audit.yml audits every Bun lockfile tree before failing", () => {
    const auditRun = depAudit.jobs?.["audit-bun"]?.steps?.find(s => s.run?.includes("bun audit"))?.run ?? "";
    for (const tree of [".", "gui", "desktop", "docs-site"]) {
      expect(auditRun).toContain(tree);
    }
    expect(auditRun).toContain("::group::bun audit");
    expect(auditRun).toContain("::error::bun audit");
  });
});

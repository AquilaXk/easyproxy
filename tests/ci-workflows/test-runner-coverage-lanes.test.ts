import { describe, expect, test } from "bun:test";
import { resolveBunTestPlan } from "../../scripts/test";
import { withLaneCoverageDirs } from "../../scripts/lib/coverage-lane-dirs";

const coverageDirOf = (args: string[]): string | undefined => {
  const joined = args.find(arg => arg.startsWith("--coverage-dir="));
  if (joined) return joined.slice("--coverage-dir=".length);
  const index = args.indexOf("--coverage-dir");
  return index === -1 ? undefined : args[index + 1];
};

describe("per-lane coverage directories", () => {
  test("a full coverage run writes each lane's lcov.info to its own directory", () => {
    const plan = resolveBunTestPlan(["--coverage", "--coverage-reporter=lcov", "--coverage-dir=coverage"]);
    expect(plan.length).toBeGreaterThan(1);
    const dirs = plan.map(lane => coverageDirOf(lane.args));
    expect(dirs.every(dir => dir?.startsWith("coverage/"))).toBe(true);
    expect(new Set(dirs).size).toBe(plan.length);
    expect(dirs[0]).toBe("coverage/parallel-suite");
  });

  test("the separate-argument form is rewritten too", () => {
    const lanes = withLaneCoverageDirs([
      { label: "parallel suite", args: ["--coverage", "--coverage-dir", "out", "./tests/"], timeoutMs: 1 },
      { label: "codex-shim.test.ts", args: ["--coverage-dir", "out", "./tests/x.test.ts"], timeoutMs: 1 },
    ]);
    expect(lanes[0]!.args).toEqual(["--coverage", "--coverage-dir", "out/parallel-suite", "./tests/"]);
    expect(lanes[1]!.args).toEqual(["--coverage-dir", "out/codex-shim", "./tests/x.test.ts"]);
  });

  test("runs without --coverage-dir keep their arguments", () => {
    const plan = resolveBunTestPlan(["--coverage"]);
    expect(plan.every(lane => coverageDirOf(lane.args) === undefined)).toBe(true);
    const lanes = [{ label: "suite", args: ["./tests/a.test.ts"], timeoutMs: 1 }];
    expect(withLaneCoverageDirs(lanes)).toEqual(lanes);
  });

  test("a single lane keeps the directory the caller chose", () => {
    const lanes = [{ label: "suite", args: ["--coverage-dir=out", "./tests/a.test.ts"], timeoutMs: 1 }];
    expect(withLaneCoverageDirs(lanes)).toEqual(lanes);
  });
});

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  changedSelectionFailure,
  createTestSummaryObserver,
  runTestLane,
  validateRequestedTestArgs,
  zeroSelectionFailure,
} from "../../scripts/test";
import { resolveInheritedTestRunLock, TEST_RUN_ID_ENV } from "../../scripts/test-run-lock";
import { repoPath, repoRoot } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

function runTestWrapper(args: string[]) {
  const result = Bun.spawnSync([process.execPath, repoPath("scripts", "test.ts"), ...args], {
    cwd: repoRoot(),
    env: {
      ...process.env,
      EPX_TEST_NO_QUEUE: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: SPAWN_BUDGET_MS,
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

describe("test runner zero-selection refusal and flag guards", () => {
  test("validateRequestedTestArgs rejects --filter and preserves -t/--test-name-pattern", () => {
    expect(() => validateRequestedTestArgs(["--filter=smoke", "tests/test-layout.test.ts"])).toThrow(
      /unsupported option --filter=smoke/,
    );
    expect(() => validateRequestedTestArgs(["--filter", "smoke"])).toThrow(
      /use -t <pattern> or --test-name-pattern <pattern>/,
    );
    expect(() => validateRequestedTestArgs(["-t", "smoke", "--", "--filter=pass-through"])).not.toThrow();
    expect(() => validateRequestedTestArgs(["--test-name-pattern", "--filter"])).not.toThrow();
  });

  test("changedSelectionFailure rejects 0 tests even when Bun touches files, preserving clean diff allowance", () => {
    expect(
      changedSelectionFailure(
        { comparisonRef: "main", comparisonCommit: "sha", changedFiles: ["src/router.ts"] },
        "Ran 0 tests across 1 file.",
      ),
    ).toContain("selected 0 tests across 1 file");
    expect(
      changedSelectionFailure(
        { comparisonRef: "HEAD", comparisonCommit: "sha", changedFiles: [] },
        "Ran 0 tests across 0 files.",
      ),
    ).toBeNull();
  });

  test("createTestSummaryObserver and zeroSelectionFailure distinguish 0-test false passes from skipped tests", () => {
    const emptyObs = createTestSummaryObserver();
    emptyObs.feed("stderr", "\n 0 pass\n 0 fail\nRan 0 tests across 1 file. [12.00ms]\n");
    emptyObs.flush();
    expect(zeroSelectionFailure(emptyObs.snapshot(), "suite")).toContain("ran 0 tests across 1 file");

    const noFileObs = createTestSummaryObserver();
    noFileObs.feed("stderr", "The following filters did not match any test files:\n bogus\n");
    noFileObs.flush();
    expect(zeroSelectionFailure(noFileObs.snapshot(), "suite")).toContain("did not match any test files");

    // Bun 1.4.4 on macOS appends the working directory to the same line.
    const noFileCwdObs = createTestSummaryObserver();
    noFileCwdObs.feed("stderr", 'The following filters did not match any test files in --cwd="/tmp/some dir/repo":\n bogus\n');
    noFileCwdObs.flush();
    expect(zeroSelectionFailure(noFileCwdObs.snapshot(), "suite")).toContain("did not match any test files");

    // Near-miss wording must not set the flag.
    const nearMissObs = createTestSummaryObserver();
    nearMissObs.feed("stderr", 'The following filters did not match any test files in somewhere:\nthe following filters did not match anything\n');
    nearMissObs.flush();
    expect(nearMissObs.snapshot().noFilesMatched).toBe(false);

    const regexMissObs = createTestSummaryObserver();
    regexMissObs.feed("stderr", 'error: regex "nope" matched 0 tests. Searched 1 file (skipping 2 tests) [12.00ms]\n');
    regexMissObs.flush();
    expect(zeroSelectionFailure(regexMissObs.snapshot(), "suite")).toContain("matched 0 tests");
    expect(zeroSelectionFailure(regexMissObs.snapshot(), "suite", { allowZeroSelection: true })).toContain("matched 0 tests");

    // Skipped platform tests (0 pass, N skip) still count as N ran tests and remain valid.
    const skipObs = createTestSummaryObserver();
    skipObs.feed("stdout", "Ran 0 tests across 0 files.\n");
    skipObs.feed("stderr", " 0 pass\n 5 skip\n 0 fail\nRan 5 tests across 1 file. [25.00ms]\n");
    skipObs.flush();
    expect(zeroSelectionFailure(skipObs.snapshot(), "suite")).toBeNull();
  });

  test("CLI subprocess refuses --filter, --pass-with-no-tests miss, --only miss, and empty file while passing skipped tests", () => {
    const dir = mkdtempSync(join(tmpdir(), "epx-zero-select-"));
    try {
      const emptyFile = join(dir, "empty.test.ts");
      const oneFile = join(dir, "one.test.ts");
      const skipFile = join(dir, "skip.test.ts");
      writeFileSync(emptyFile, "// intentionally empty test file\n");
      writeFileSync(oneFile, 'import { test, expect } from "bun:test";\ntest("ok", () => expect(1).toBe(1));\n');
      writeFileSync(skipFile, 'import { test } from "bun:test";\ntest.skip("windows-only", () => {});\n');

      const badFlag = runTestWrapper(["--filter=ok", oneFile]);
      expect(badFlag.exitCode).toBe(1);
      expect(badFlag.stderr).toContain("--filter=ok");

      const passNoTests = runTestWrapper(["--pass-with-no-tests", "nonexistent_nomatch_fixture_xyz"]);
      expect(passNoTests.exitCode).toBe(1);
      expect(passNoTests.stderr).toContain("did not match any test files");

      const passNoTestsRegex = runTestWrapper([
        "--pass-with-no-tests",
        "-t",
        "nonexistent_nomatch_regex_xyz",
        oneFile,
      ]);
      expect(passNoTestsRegex.exitCode).toBe(1);
      expect(passNoTestsRegex.stderr).toContain("matched 0 tests");

      const passNoTestsLongPattern = runTestWrapper([
        "--pass-with-no-tests",
        "--test-name-pattern=nonexistent_nomatch_regex_xyz",
        oneFile,
      ]);
      expect(passNoTestsLongPattern.exitCode).toBe(1);
      expect(passNoTestsLongPattern.stderr).toContain("matched 0 tests");

      const onlyMiss = runTestWrapper(["--only", oneFile]);
      expect(onlyMiss.exitCode).toBe(1);
      expect(onlyMiss.stderr).toContain("ran 0 tests");

      const emptyRes = runTestWrapper([emptyFile]);
      expect(emptyRes.exitCode).toBe(1);
      expect(emptyRes.stderr).toContain("ran 0 tests");

      const skipRes = runTestWrapper([skipFile]);
      expect(skipRes.exitCode).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, { timeout: SPAWN_BUDGET_MS * 2 });

  test("runTestLane refuses 0-test false passes even when capture=true", async () => {
    const dir = mkdtempSync(join(tmpdir(), "epx-zero-capture-"));
    try {
      const oneFile = join(dir, "one.test.ts");
      writeFileSync(oneFile, 'import { test, expect } from "bun:test";\ntest("ok", () => expect(1).toBe(1));\n');
      const stderrChunks: string[] = [];
      const runId = process.env[TEST_RUN_ID_ENV]!;
      const result = await runTestLane(
        {
          label: "captured-regex-miss",
          args: ["--isolate", "--parallel=1", "--pass-with-no-tests", "-t", "nonexistent_nomatch_regex_xyz", oneFile],
          timeoutMs: SPAWN_BUDGET_MS,
        },
        runId,
        resolveInheritedTestRunLock({ wrappedRunId: runId, env: process.env }),
        true,
        {
          stdout: () => {},
          stderr: (chunk) => { stderrChunks.push(chunk); },
        },
      );
      expect(result.exitCode).toBe(1);
      expect(stderrChunks.join("")).toContain("matched 0 tests");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, { timeout: SPAWN_BUDGET_MS * 2 });
});

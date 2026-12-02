import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureGit, fixtureGitEnv, initFixtureRepo } from "../helpers/git-fixture";
import { repoPath } from "../helpers/repo-root";
import {
  buildReleaseNotes,
  legacyChangelogRangeStart,
  parseAssociatedPulls,
  parseGitLog,
  selectReleaseBaseline,
} from "../../scripts/build-release-changelog";
import { WINDOWS_SIGNING_OUTCOME_SCHEMA } from "../../scripts/release-signing-footer";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("build-release-changelog unit contracts", () => {
  test("legacyChangelogRangeStart stays fail-closed without legacy mappings", () => {
    expect(legacyChangelogRangeStart("v0.1.0", "a".repeat(40), true)).toBeNull();
    expect(legacyChangelogRangeStart("v2.99.0", "b".repeat(40), true)).toBeNull();
    expect(legacyChangelogRangeStart("v2.99.0", undefined, false)).toBeNull();
  });

  test("selectReleaseBaseline picks reachable prior tag according to release channel", () => {
    expect(selectReleaseBaseline("0.1.0", [])).toBeNull();
    expect(selectReleaseBaseline("0.1.0", ["v0.1.0"])).toBeNull();

    const tags = [
      "v0.1.0",
      "v0.2.0-preview.20261201.1",
      "v0.2.0-preview.20261202.1",
      "v0.2.0",
      "v0.3.0-preview.20261203.1",
    ];
    expect(selectReleaseBaseline("0.3.0", tags)).toBe("v0.2.0");
    expect(selectReleaseBaseline("0.3.0-preview.20261204.1", tags)).toBe("v0.3.0-preview.20261203.1");
    expect(
      selectReleaseBaseline("0.3.0", tags, tag => tag !== "v0.2.0"),
    ).toBe("v0.1.0");
  });

  test("parseGitLog parses NUL-delimited 3-field records and rejects malformed streams", () => {
    const sha1 = "a".repeat(40);
    const sha2 = "b".repeat(40);
    const raw = `${sha1}\0feat: initial proxy\0body one\0${sha2}\0fix: harden listener\0body two\0`;
    expect(parseGitLog(raw)).toEqual([
      { sha: sha1, subject: "feat: initial proxy", body: "body one" },
      { sha: sha2, subject: "fix: harden listener", body: "body two" },
    ]);
    expect(parseGitLog("")).toEqual([]);

    expect(() => parseGitLog(`${sha1}\0feat: missing terminator\0body`)).toThrow("malformed release commit record");
    expect(() => parseGitLog(`${sha1}\0feat: bad field count\0`)).toThrow("malformed release commit record");
    expect(() => parseGitLog(`not-a-sha\0feat: bad sha\0body\0`)).toThrow("malformed release commit record");
    expect(() => parseGitLog(`${sha1}\0   \0body\0`)).toThrow("malformed release commit record");
  });

  test("parseAssociatedPulls validates array payloads and normalizes PR metadata", () => {
    expect(() => parseAssociatedPulls({ number: 1 })).toThrow("non-array JSON");
    expect(
      parseAssociatedPulls([
        {
          number: 42,
          title: "feat: routed fallback",
          merged_at: "2026-12-01T00:00:00Z",
          user: { login: "alice" },
          labels: [{ name: "enhancement" }, { name: "skip-changelog" }],
        },
        {
          number: 43,
          title: "wip: closed pr",
          merged_at: null,
          user: null,
          labels: [],
        },
      ]),
    ).toEqual([
      {
        number: 42,
        title: "feat: routed fallback",
        author: "alice",
        labels: ["enhancement", "skip-changelog"],
        merged: true,
      },
      {
        number: 43,
        title: "wip: closed pr",
        author: "unknown",
        labels: [],
        merged: false,
      },
    ]);
  });

  test("buildReleaseNotes covers commits, PRs, skip-changelog, sanitization, and signing footers", () => {
    const shaFeat = "1".repeat(40);
    const shaPr = "2".repeat(40);
    const shaSkip = "3".repeat(40);
    const shaRelease = "4".repeat(40);

    const unsignedNotes = buildReleaseNotes({
      version: "0.1.0",
      tags: [],
      npmMetadata: "",
      generatedNotes: "",
      repository: "AquilaXk/easyproxy",
      commits: [
        { sha: shaFeat, subject: "feat: escape @attacker [link] `code`", body: "", pulls: [] },
        {
          sha: shaPr,
          subject: "fix: wire retry bounds (#10)",
          body: "",
          pulls: [{ number: 10, title: "fix: wire retry bounds", author: "alice", labels: ["bug"], merged: true }],
        },
        {
          sha: shaSkip,
          subject: "chore: internal note",
          body: "",
          pulls: [{ number: 11, title: "chore: internal note", author: "bob", labels: ["skip-changelog"], merged: true }],
        },
        { sha: shaRelease, subject: "release: v0.1.0", body: "", pulls: [] },
      ],
      windowsSigning: {
        status: "unsigned",
        files: { standalone: "unsigned", desktop: "unsigned" },
      },
    });

    expect(unsignedNotes.errors).toEqual([]);
    expect(unsignedNotes.releasableCommitCount).toBe(3);
    expect(unsignedNotes.ignoredCommitCount).toBe(1);
    expect(unsignedNotes.body).not.toContain("Published to npm as");
    expect(unsignedNotes.body).toContain("## New Features");
    expect(unsignedNotes.body).toContain("## Bug Fixes");
    expect(unsignedNotes.body).toContain("@\u200battacker");
    expect(unsignedNotes.body).toContain("- Wire retry bounds (#10)");
    expect(unsignedNotes.body).toContain("- #10 fix: wire retry bounds @alice");
    expect(unsignedNotes.body).not.toContain("#11");
    expect(unsignedNotes.body).not.toContain("release: v0.1.0");
    expect(unsignedNotes.body).toContain("## Code signing");
    expect(unsignedNotes.body).toContain("**The Windows files in this release are not code-signed.**");

    const signedNotes = buildReleaseNotes({
      version: "0.2.0",
      tags: ["v0.1.0"],
      npmMetadata: "",
      generatedNotes: "",
      repository: "AquilaXk/easyproxy",
      commits: [{ sha: shaFeat, subject: "feat: add panel", body: "", pulls: [] }],
      windowsSigning: {
        status: "signed",
        files: { standalone: "signed", desktop: "signed" },
      },
    });

    expect(signedNotes.errors).toEqual([]);
    expect(signedNotes.baseline).toBe("v0.1.0");
    expect(signedNotes.body).toContain("compare/v0.1.0...v0.2.0");
    expect(signedNotes.body).toContain("Authenticode-signed with the SignPath Foundation certificate");
  });
});

describe("build-release-changelog CLI end-to-end", () => {
  test.skipIf(process.platform === "win32")(
    "builds changelog from git range, mock gh CLI, receipt, and Windows signing outcomes",
    () => {
      const work = createTempDir("epx-changelog-cli-");
      const originDir = join(work, "origin.git");
      const cloneDir = join(work, "repo");
      const binDir = join(work, "bin");
      const outcomesDir = join(work, "outcomes");
      const receiptPath = join(work, "release-receipt.json");
      const outPath = join(work, "release-notes.md");

      mkdirSync(originDir, { recursive: true });
      mkdirSync(cloneDir, { recursive: true });
      mkdirSync(binDir, { recursive: true });
      mkdirSync(outcomesDir, { recursive: true });

      const env = fixtureGitEnv({
        PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      });
      fixtureGit(originDir, env)("init", "--bare", "-q");
      const git = initFixtureRepo(cloneDir, env);
      git("remote", "add", "origin", originDir);

      writeFileSync(join(cloneDir, "proxy.ts"), "export const v = 1;\n");
      git("add", "proxy.ts");
      git("commit", "-m", "feat: initial proxy");
      const sha1 = git("rev-parse", "HEAD").trim();

      writeFileSync(join(cloneDir, "listener.ts"), "export const hardened = true;\n");
      git("add", "listener.ts");
      git("commit", "-m", "fix: harden listener");
      const sha2 = git("rev-parse", "HEAD").trim();
      git("push", "origin", "HEAD:main");

      const standaloneDigest = createHash("sha256").update("standalone-zip").digest("hex");
      const desktopDigest = createHash("sha256").update("desktop-msi").digest("hex");
      writeFileSync(
        receiptPath,
        JSON.stringify({
          version: "0.1.0",
          repo: "AquilaXk/easyproxy",
          sha: sha2,
          expectedFiles: 2,
          checksumsVerified: 2,
          signaturesVerified: 0,
          manifestPlatforms: [],
          assets: {
            "epx-0.1.0-bun-windows-x64.zip": standaloneDigest,
            "EasyProxy-0.1.0-windows-x64.msi": desktopDigest,
          },
        }),
      );
      writeFileSync(
        join(outcomesDir, "standalone.json"),
        JSON.stringify({
          schema: WINDOWS_SIGNING_OUTCOME_SCHEMA,
          kind: "standalone",
          signed: false,
          sha256: standaloneDigest,
          attempt: "1",
        }),
      );
      writeFileSync(
        join(outcomesDir, "desktop.json"),
        JSON.stringify({
          schema: WINDOWS_SIGNING_OUTCOME_SCHEMA,
          kind: "desktop",
          signed: false,
          sha256: desktopDigest,
          attempt: "1",
        }),
      );

      const ghShim = join(binDir, "gh");
      writeFileSync(
        ghShim,
        `#!/bin/sh
if [ "$1" = "api" ]; then
  case "$2" in
    repos/AquilaXk/easyproxy/commits/*/pulls)
      echo '[]'
      exit 0
      ;;
  esac
fi
echo "unexpected gh invocation: $*" >&2
exit 1
`,
      );
      chmodSync(ghShim, 0o755);

      const scriptPath = repoPath("scripts", "build-release-changelog.ts");

      const res = Bun.spawnSync(
        [
          process.execPath,
          scriptPath,
          "--version",
          "0.1.0",
          "--dist-tag",
          "latest",
          "--repository",
          "AquilaXk/easyproxy",
          "--target",
          sha2,
          "--out",
          outPath,
          "--windows-signing-outcomes",
          outcomesDir,
          "--release-receipt",
          receiptPath,
        ],
        {
          cwd: cloneDir,
          env,
          stdout: "pipe",
          stderr: "pipe",
        },
      );

      expect(res.exitCode, res.stderr.toString()).toBe(0);
      const rendered = readFileSync(outPath, "utf8");
      expect(rendered).toContain("## New Features");
      expect(rendered).toContain("## Bug Fixes");
      expect(rendered).toContain("## Changelog");
      expect(rendered).toContain(sha1.slice(0, 8));
      expect(rendered).toContain(sha2.slice(0, 8));
      expect(rendered).toContain("## Code signing");
      expect(rendered).toContain("**The Windows files in this release are not code-signed.**");
      expect(rendered).not.toContain("Published to npm as");

      const missingFlagRes = Bun.spawnSync(
        [process.execPath, scriptPath, "--version", "0.1.0"],
        {
          cwd: cloneDir,
          env,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(missingFlagRes.exitCode).not.toBe(0);
    },
  );
});

import { describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CANONICAL_CLIPPY_TOML,
  CANONICAL_RUSTFMT_TOML,
  RUST_POLICY_CRATES,
  checkRustSourceAttributes,
  parseRustPolicyCliArgs,
  syncCargoTomlLints,
  syncRustPolicyRepo,
  verifyRustPolicyRepo,
} from "../../scripts/rust-lint-policy";
import { repoRoot } from "../helpers/repo-root";

function withSyntheticCrates(run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "epx-rust-policy-"));
  try {
    for (const crate of RUST_POLICY_CRATES) {
      const dir = join(root, crate);
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(
        join(dir, "Cargo.toml"),
        `[package]\nname = "fixture-${crate.replace(/[^a-z0-9]/gi, "-")}"\nversion = "0.1.0"\nedition = "2024"\n`,
        "utf8",
      );
      writeFileSync(join(dir, "src", "lib.rs"), "pub fn ok() -> u8 { 1 }\n", "utf8");
    }
    syncRustPolicyRepo(root);
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("shared Rust lint policy", () => {
  test("all five workspace crates match canonical lint, clippy, and rustfmt policy", () => {
    expect(verifyRustPolicyRepo(repoRoot())).toEqual([]);
  });

  test("syncCargoTomlLints preserves existing sections and stays idempotent", () => {
    const sample = `[package]\nname = "demo"\nversion = "0.1.0"\n\n[profile.release]\nlto = "thin"\n`;
    const once = syncCargoTomlLints(sample);
    const twice = syncCargoTomlLints(once);
    expect(twice).toBe(once);
    expect(once).toContain(`name = "demo"`);
    expect(once).toContain(`lto = "thin"`);
    expect(once).toContain(`allow_attributes = "deny"`);
  });

  test("verifyRustPolicyRepo rejects drifted Cargo.toml, clippy.toml, and rustfmt.toml", () => {
    withSyntheticCrates((root) => {
      expect(verifyRustPolicyRepo(root)).toEqual([]);

      const targetCrate = RUST_POLICY_CRATES[0];
      writeFileSync(join(root, targetCrate, "rustfmt.toml"), "edition = \"2024\"\n", "utf8");
      const fmtDrift = verifyRustPolicyRepo(root);
      expect(fmtDrift.some((item) => item.includes(`${targetCrate}/rustfmt.toml`))).toBe(true);

      writeFileSync(join(root, targetCrate, "rustfmt.toml"), CANONICAL_RUSTFMT_TOML, "utf8");
      writeFileSync(join(root, targetCrate, "clippy.toml"), "disallowed-methods = []\n", "utf8");
      const clippyDrift = verifyRustPolicyRepo(root);
      expect(clippyDrift.some((item) => item.includes(`${targetCrate}/clippy.toml`))).toBe(true);

      writeFileSync(join(root, targetCrate, "clippy.toml"), CANONICAL_CLIPPY_TOML, "utf8");
      const originalCargo = readFileSync(join(root, targetCrate, "Cargo.toml"), "utf8");
      writeFileSync(
        join(root, targetCrate, "Cargo.toml"),
        originalCargo.replace(`disallowed_methods = "deny"`, `disallowed_methods = "warn"`),
        "utf8",
      );
      const cargoDrift = verifyRustPolicyRepo(root);
      expect(cargoDrift.some((item) => item.includes(`${targetCrate}/Cargo.toml`))).toBe(true);
    });
  });

  test("source attribute scanner forbids bare allow and unreasoned disallowed_methods expectations while ignoring strings and comments", () => {
    const cleanSample = `
      // #[allow(dead_code)]
      /* #[cfg_attr(unix, allow(unused))] */
      pub fn fixture_text() -> &'static str {
        let _a = "#[allow(dead_code)]";
        r##"#[allow(clippy::too_many_arguments)]"##
      }
      #[expect(clippy::disallowed_methods, reason = "explicit realpath check for symlink test")]
      pub fn ok_expect() {}
    `;
    expect(checkRustSourceAttributes("/tmp/repo/src/lib.rs", cleanSample, "/tmp/repo")).toEqual([]);

    const dirtySample = `
      #[allow(dead_code)]
      fn one() {}
      #![allow(unused)]
      #[cfg_attr(all(unix, not(test)), allow(dead_code))]
      fn two() {}
      #[expect(clippy::disallowed_methods)]
      fn three() {}
      #[expect(clippy::disallowed_methods, reason = "   ")]
      fn four() {}
      #[expect(
        dead_code, // comment containing ] and "
        reason = "still detected only if bare allow; ok with reason"
      )]
      #[expect(
        clippy::disallowed_methods,
        reason = r#"resolves symlink ] and " safely"#
      )]
      fn five() {}
    `;
    const issues = checkRustSourceAttributes("/tmp/repo/src/lib.rs", dirtySample, "/tmp/repo");
    expect(issues.length).toBe(5);
    expect(issues[0]).toContain("#[allow(dead_code)]");
    expect(issues[1]).toContain("#![allow(unused)]");
    expect(issues[2]).toContain("cfg_attr");
    expect(issues[3]).toContain("disallowed_methods");
    expect(issues[4]).toContain("disallowed_methods");
  });

  test("verifyRustPolicyRepo scans build.rs and CLI fails closed on unknown or conflicting flags", () => {
    expect(() => parseRustPolicyCliArgs(["--checkk"])).toThrow("Unknown option: --checkk");
    expect(() => parseRustPolicyCliArgs(["--check", "--clippy"])).toThrow("Conflicting modes");
    expect(() => parseRustPolicyCliArgs(["--crate", "desktop/src-tauri", "--native-only"])).toThrow(
      "Conflicting options",
    );
    expect(parseRustPolicyCliArgs(["--", "--clippy", "--native-only"])).toEqual({
      mode: "clippy",
      crates: RUST_POLICY_CRATES.slice(0, 4),
    });

    withSyntheticCrates((root) => {
      mkdirSync(join(root, "scripts"), { recursive: true });
      cpSync(
        join(repoRoot(), "scripts", "rust-lint-policy.ts"),
        join(root, "scripts", "rust-lint-policy.ts"),
      );
      writeFileSync(
        join(root, "desktop", "src-tauri", "build.rs"),
        "#[allow(dead_code)]\nfn main() {}\n",
        "utf8",
      );
      const buildIssues = verifyRustPolicyRepo(root);
      expect(buildIssues.some((item) => item.includes("desktop/src-tauri/build.rs"))).toBe(true);

      // Drift Cargo.toml and verify unknown flag exits non-zero without mutating manifests.
      const driftedCargo = join(root, "native", "epx-fs-lock", "Cargo.toml");
      writeFileSync(driftedCargo, "[package]\nname = \"drifted\"\nversion = \"0.1.0\"\n", "utf8");
      const unknownFlag = Bun.spawnSync(
        [process.execPath, "scripts/rust-lint-policy.ts", "--checkk"],
        { cwd: root, stdout: "pipe", stderr: "pipe" },
      );
      expect(unknownFlag.exitCode).toBe(1);
      expect(readFileSync(driftedCargo, "utf8")).not.toContain("BEGIN EASYPROXY RUST LINT POLICY");

      const help = Bun.spawnSync(
        [process.execPath, "scripts/rust-lint-policy.ts", "--help"],
        { cwd: root, stdout: "pipe", stderr: "pipe" },
      );
      expect(help.exitCode).toBe(0);
      expect(readFileSync(driftedCargo, "utf8")).not.toContain("BEGIN EASYPROXY RUST LINT POLICY");
    });
  });

  test("CLI --check exits non-zero when a copied crate fixture drifts", () => {
    withSyntheticCrates((root) => {
      mkdirSync(join(root, "scripts"), { recursive: true });
      cpSync(
        join(repoRoot(), "scripts", "rust-lint-policy.ts"),
        join(root, "scripts", "rust-lint-policy.ts"),
      );
      writeFileSync(
        join(root, "native", "epx-child", "src", "lib.rs"),
        "#[allow(dead_code)]\npub fn bad() {}\n",
        "utf8",
      );
      const res = Bun.spawnSync([process.execPath, "scripts/rust-lint-policy.ts", "--check"], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(res.exitCode).toBe(1);
      expect(res.stderr.toString()).toContain("bare allow attribute is forbidden");
    });
  });
});

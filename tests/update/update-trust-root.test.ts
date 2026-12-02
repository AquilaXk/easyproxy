import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoPath } from "../helpers/repo-root";
import {
  defaultUpdateTrustRootPaths,
  generateUpdateTrustRoot,
  parseRootPublicKeyInput,
  parseUpdateTrustRootArgs,
  readRootPublicKeyFile,
  runGenerateUpdateTrustRootCli,
} from "../../scripts/generate-update-trust-root";
import { decodePublicKey } from "../../src/update/minisign.mjs";
import { EMBEDDED_ROOT_SHA256 } from "../../src/update/update-trust-anchor.mjs";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeOfflineMinisignFixture(seedId = 0x22, seedKey = 0x33): { rawText: string; box: string } {
  const packet = Buffer.concat([Buffer.from("Ed"), Buffer.alloc(8, seedId), Buffer.alloc(32, seedKey)]).toString("base64");
  const rawText = `untrusted comment: offline root\n${packet}\n`;
  return { rawText, box: Buffer.from(rawText, "utf8").toString("base64") };
}

function createIsolatedTrustRootRepo(pubkey: string): { root: string; paths: ReturnType<typeof defaultUpdateTrustRootPaths> } {
  const root = makeTempDir("epx-trust-root-cli-");
  mkdirSync(join(root, "desktop/src-tauri"), { recursive: true });
  mkdirSync(join(root, "src/update"), { recursive: true });
  writeFileSync(
    join(root, "desktop/src-tauri/tauri.conf.json"),
    JSON.stringify({ plugins: { updater: { pubkey } } }, null, 2),
  );
  return { root, paths: defaultUpdateTrustRootPaths(root) };
}

describe("generated update trust root", () => {
  const realConfig = JSON.parse(readFileSync(repoPath("desktop/src-tauri/tauri.conf.json"), "utf8"));
  const realPubkey: string = realConfig.plugins.updater.pubkey;

  test("separates the pinned offline root key from the updater release key and generates identical resource bytes", () => {
    const defaultGenerated = generateUpdateTrustRoot(realConfig);
    const defaultRoot = JSON.parse(defaultGenerated);
    const releaseKey = decodePublicKey(Buffer.from(realPubkey, "base64").toString("utf8"));
    expect(defaultRoot.schema).toBe("epx.update.root/1");
    expect(defaultRoot.revision).toBe(1);
    expect(defaultRoot.rootKeys[0].keyId).toBe(releaseKey.fingerprint);
    expect(defaultRoot.rootKeys[0].publicKey).toBe(realPubkey);
    expect(defaultRoot.releaseKeys[0].keyId).toBe(releaseKey.fingerprint);
    expect(defaultRoot.channels).toEqual(["latest", "preview", "nightly"]);

    const pinnedRootBox = readRootPublicKeyFile(repoPath("src/update/root-public-key.pub"));
    const rootKey = decodePublicKey(Buffer.from(pinnedRootBox, "base64").toString("utf8"));
    const generated = generateUpdateTrustRoot(realConfig, { rootPublicKey: pinnedRootBox });
    const root = JSON.parse(generated);
    expect(root.schema).toBe("epx.update.root/1");
    expect(root.revision).toBe(1);
    expect(root.rootKeys[0].keyId).toBe(rootKey.fingerprint);
    expect(root.rootKeys[0].publicKey).toBe(pinnedRootBox);
    expect(root.releaseKeys[0].keyId).toBe(releaseKey.fingerprint);
    expect(root.releaseKeys[0].publicKey).toBe(realPubkey);
    expect(root.rootKeys[0].keyId).not.toBe(root.releaseKeys[0].keyId);
    expect(root.rootKeys[0].publicKey).not.toBe(root.releaseKeys[0].publicKey);
    expect(root.channels).toEqual(["latest", "preview", "nightly"]);
    expect(readFileSync(repoPath("src/update/trust-root.json"), "utf8")).toBe(generated);
    expect(readFileSync(repoPath("desktop/src-tauri/update-trust-root.json"), "utf8")).toBe(generated);
    expect(EMBEDDED_ROOT_SHA256).toBe(createHash("sha256").update(generated).digest("hex"));
  });

  test("rejects absent, malformed and noncanonical public keys", () => {
    expect(() => generateUpdateTrustRoot({})).toThrow();
    expect(() => generateUpdateTrustRoot({ plugins: { updater: { pubkey: "!" } } })).toThrow();
    expect(() => generateUpdateTrustRoot({ plugins: { updater: { pubkey: "YQ" } } })).toThrow();
    expect(() => generateUpdateTrustRoot(realConfig, { rootPublicKey: "" })).toThrow();
    expect(() => generateUpdateTrustRoot(realConfig, { rootPublicKey: "A".repeat(4097) })).toThrow();
  });

  test("supports separating rootKeys from releaseKeys when an offline rootPublicKey is supplied", () => {
    const { box: offlineBox } = makeOfflineMinisignFixture();
    const root = JSON.parse(generateUpdateTrustRoot(realConfig, { rootPublicKey: offlineBox }));
    expect(root.rootKeys[0].publicKey).toBe(offlineBox);
    expect(root.releaseKeys[0].publicKey).toBe(realPubkey);
    expect(root.rootKeys[0].keyId).not.toBe(root.releaseKeys[0].keyId);
  });

  test("parses CLI arguments strictly and rejects invalid combinations", () => {
    const { box } = makeOfflineMinisignFixture();
    expect(parseUpdateTrustRootArgs([])).toEqual({ check: false, rootPublicKey: undefined, rootPublicKeyFile: undefined });
    expect(parseUpdateTrustRootArgs(["--check"])).toEqual({ check: true, rootPublicKey: undefined, rootPublicKeyFile: undefined });
    expect(parseUpdateTrustRootArgs(["--root-public-key", box])).toEqual({
      check: false,
      rootPublicKey: box,
      rootPublicKeyFile: undefined,
    });
    expect(parseUpdateTrustRootArgs([`--root-public-key=${box}`, "--check"])).toEqual({
      check: true,
      rootPublicKey: box,
      rootPublicKeyFile: undefined,
    });
    expect(parseUpdateTrustRootArgs(["--check", "--root-public-key-file", "/tmp/root.pub"])).toEqual({
      check: true,
      rootPublicKey: undefined,
      rootPublicKeyFile: "/tmp/root.pub",
    });
    expect(parseUpdateTrustRootArgs(["--root-public-key-file=/tmp/root.pub"])).toEqual({
      check: false,
      rootPublicKey: undefined,
      rootPublicKeyFile: "/tmp/root.pub",
    });

    for (const bad of [
      ["--check", "--check"],
      ["--unknown"],
      ["positional"],
      ["--root-public-key"],
      ["--root-public-key="],
      ["--root-public-key", "--check"],
      ["--root-public-key-file"],
      ["--root-public-key-file="],
      ["--root-public-key-file", "--check"],
      ["--root-public-key", box, "--root-public-key", box],
      ["--root-public-key-file", "a", "--root-public-key-file", "b"],
      ["--root-public-key", box, "--root-public-key-file", "a"],
    ]) {
      expect(() => parseUpdateTrustRootArgs(bad)).toThrow();
    }
  });

  test("normalizes raw minisign pubkey files and canonical base64 boxes while rejecting malicious inputs", () => {
    const { rawText, box } = makeOfflineMinisignFixture();
    expect(parseRootPublicKeyInput(rawText)).toBe(box);
    expect(parseRootPublicKeyInput(rawText.replace(/\n/g, "\r\n"))).toBe(box);
    expect(parseRootPublicKeyInput(rawText.trimEnd())).toBe(box);
    expect(parseRootPublicKeyInput(`${box}\n`)).toBe(box);
    expect(parseRootPublicKeyInput(`${box}\r\n`)).toBe(box);

    expect(() => parseRootPublicKeyInput("")).toThrow();
    expect(() => parseRootPublicKeyInput("\n")).toThrow();
    expect(() => parseRootPublicKeyInput(`${box}\0`)).toThrow();
    expect(() => parseRootPublicKeyInput(`${rawText}\n`)).toThrow();
    expect(() => parseRootPublicKeyInput("A".repeat(4097))).toThrow();

    const dir = makeTempDir("epx-root-key-file-");
    const rawFile = join(dir, "offline.pub");
    const boxFile = join(dir, "offline.box");
    const oversizeFile = join(dir, "oversize.pub");
    const invalidUtf8File = join(dir, "invalid-utf8.pub");
    const symlinkFile = join(dir, "link.pub");
    const danglingLink = join(dir, "dangling.pub");
    writeFileSync(rawFile, rawText);
    writeFileSync(boxFile, `${box}\n`);
    writeFileSync(oversizeFile, "A".repeat(4097));
    writeFileSync(invalidUtf8File, Buffer.from([0xff, 0xfe, 0x00]));
    symlinkSync(rawFile, symlinkFile);
    symlinkSync(join(dir, "missing.pub"), danglingLink);

    expect(readRootPublicKeyFile(rawFile)).toBe(box);
    expect(readRootPublicKeyFile(boxFile)).toBe(box);
    expect(() => readRootPublicKeyFile(oversizeFile)).toThrow(/size/i);
    expect(() => readRootPublicKeyFile(invalidUtf8File)).toThrow();
    expect(() => readRootPublicKeyFile(symlinkFile)).toThrow(/regular file/i);
    expect(() => readRootPublicKeyFile(danglingLink)).toThrow(/regular file/i);
    expect(() => readRootPublicKeyFile(dir)).toThrow(/regular file/i);
  });

  test("generates and checks separated root outputs deterministically via flags and default pin file", () => {
    const { rawText, box: offlineBox } = makeOfflineMinisignFixture();
    const { root, paths } = createIsolatedTrustRootRepo(realPubkey);

    // 1. Default single-key write + check
    const defaultWrite = runGenerateUpdateTrustRootCli([], paths);
    expect(defaultWrite.mode).toBe("write");
    expect(defaultWrite.separatedRootKey).toBe(false);
    expect(runGenerateUpdateTrustRootCli(["--check"], paths).separatedRootKey).toBe(false);

    // 2. Explicit --root-public-key write + check
    const separatedWrite = runGenerateUpdateTrustRootCli(["--root-public-key", offlineBox], paths);
    expect(separatedWrite.separatedRootKey).toBe(true);
    expect(separatedWrite.fingerprint).not.toBe(defaultWrite.fingerprint);
    expect(readFileSync(paths.rootOutputs[0]!, "utf8")).toBe(readFileSync(paths.rootOutputs[1]!, "utf8"));
    expect(readFileSync(paths.anchorPath, "utf8")).toContain(separatedWrite.fingerprint);
    expect(runGenerateUpdateTrustRootCli(["--check", "--root-public-key", offlineBox], paths).separatedRootKey).toBe(true);
    // Checking without the offline key must fail closed on drift
    expect(() => runGenerateUpdateTrustRootCli(["--check"], paths)).toThrow(/out of date/i);

    // 3. Explicit --root-public-key-file with raw minisign .pub text produces identical bytes
    const keyFile = join(root, "offline-root.pub");
    writeFileSync(keyFile, rawText);
    const fileCheck = runGenerateUpdateTrustRootCli(["--check", "--root-public-key-file", keyFile], paths);
    expect(fileCheck.fingerprint).toBe(separatedWrite.fingerprint);
    expect(fileCheck.separatedRootKey).toBe(true);

    // 4. Auto-discovery from src/update/root-public-key.pub lets bare CI `--check` pass deterministically
    writeFileSync(paths.defaultRootPublicKeyFile, rawText);
    const autoCheck = runGenerateUpdateTrustRootCli(["--check"], paths);
    expect(autoCheck.fingerprint).toBe(separatedWrite.fingerprint);
    expect(autoCheck.separatedRootKey).toBe(true);

    // Tampering with desktop copy or anchor fails closed
    writeFileSync(paths.rootOutputs[1]!, `${readFileSync(paths.rootOutputs[1]!, "utf8")} `);
    expect(() => runGenerateUpdateTrustRootCli(["--check"], paths)).toThrow(/out of date/i);
    runGenerateUpdateTrustRootCli([], paths);
    writeFileSync(paths.anchorPath, "// tampered\n");
    expect(() => runGenerateUpdateTrustRootCli(["--check"], paths)).toThrow(/out of date/i);
    runGenerateUpdateTrustRootCli([], paths);
    expect(runGenerateUpdateTrustRootCli(["--check"], paths).separatedRootKey).toBe(true);

    // Malicious symlink at default pin file fails closed instead of falling back to release key
    rmSync(paths.defaultRootPublicKeyFile);
    symlinkSync(keyFile, paths.defaultRootPublicKeyFile);
    expect(() => runGenerateUpdateTrustRootCli(["--check"], paths)).toThrow(/regular file/i);
  });

  test("CLI subprocess verifies current repo state and fails closed on mismatched offline key or bad flags", () => {
    const script = repoPath("scripts/generate-update-trust-root.ts");
    const ok = spawnSync(process.execPath, [script, "--check"], { encoding: "utf8" });
    expect(ok.status).toBe(0);
    expect(ok.stdout.trim()).toBe("Generated update trust roots match the pinned offline root and updater public keys");

    const { box: offlineBox } = makeOfflineMinisignFixture();
    const mismatch = spawnSync(process.execPath, [script, "--check", "--root-public-key", offlineBox], { encoding: "utf8" });
    expect(mismatch.status).not.toBe(0);

    const collapsed = spawnSync(process.execPath, [script, "--check", "--root-public-key", realPubkey], { encoding: "utf8" });
    expect(collapsed.status).not.toBe(0);

    const invalid = spawnSync(process.execPath, [script, "--root-public-key", offlineBox, "--root-public-key-file", "x"], { encoding: "utf8" });
    expect(invalid.status).not.toBe(0);
  });
});

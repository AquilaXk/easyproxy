import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { restoreKiroCliSession, type KiroCliSessionSnapshot } from "../../../src/oauth/kiro-credentials";

/**
 * The restore staging file is created with flag wx and mode 0600, like the recovery staging file in
 * persistKiroCliSessionRecovery, so a pre-existing file or symlink at that path is never written through.
 */
const FIXED_NOW = 1_700_000_000_000;
let root: string;
let snapshot: KiroCliSessionSnapshot;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "epx-kiro-restore-staging-"));
  const path = join(root, "data.sqlite3");
  writeFileSync(path, "current-db");
  snapshot = { path, database: Buffer.from("snapshot-db"), recoveryPath: `${path}.recovery` };
  spyOn(Date, "now").mockReturnValue(FIXED_NOW);
  spyOn(Math, "random").mockReturnValue(0.5);
});

afterEach(() => {
  (Date.now as unknown as { mockRestore(): void }).mockRestore();
  (Math.random as unknown as { mockRestore(): void }).mockRestore();
  rmSync(root, { recursive: true, force: true });
});

// The nonce is process.pid.Date.now().Math.random().toString(16).slice(2), all pinned above.
const stagedPath = () => `${snapshot.path}.epx-restore.${process.pid}.${FIXED_NOW}.${(0.5).toString(16).slice(2)}.tmp`;

test("restore publishes the snapshot through a private staging file and leaves nothing behind", () => {
  restoreKiroCliSession(snapshot);
  expect(readFileSync(snapshot.path, "utf8")).toBe("snapshot-db");
  if (process.platform !== "win32") expect(lstatSync(snapshot.path).mode & 0o777).toBe(0o600);
  expect(readdirSync(root)).toEqual(["data.sqlite3"]);
});

test("a pre-existing staging file is refused instead of overwritten, and the live database is untouched", () => {
  writeFileSync(stagedPath(), "foreign-staging");
  expect(() => restoreKiroCliSession(snapshot)).toThrow(/EEXIST|exist/i);
  expect(readFileSync(snapshot.path, "utf8")).toBe("current-db");
  expect(readdirSync(root).filter(name => name.endsWith(".new") || name.includes("-wal"))).toEqual([]);
});

test.skipIf(process.platform === "win32")("a symlink at the staging path is not written through", () => {
  const victim = join(root, "victim.txt");
  writeFileSync(victim, "victim-content");
  symlinkSync(victim, stagedPath());
  expect(() => restoreKiroCliSession(snapshot)).toThrow(/EEXIST|exist/i);
  expect(readFileSync(victim, "utf8")).toBe("victim-content");
  expect(readFileSync(snapshot.path, "utf8")).toBe("current-db");
  expect(existsSync(victim)).toBe(true);
});

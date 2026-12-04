import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdtempSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ADOPTION_TEMP_MIN_AGE_MS,
  ADOPTION_TEMP_REMOVE_LIMIT,
  sweepStaleAdoptionTemps,
} from "../../src/codex/adoption-temp-sweep";
import { easyProxyCoordinatorTransaction } from "../../src/codex/transition-state";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { helperPath, repoRoot } from "../helpers/repo-root";

const UUID = "9ace4c09-7f0b-417a-bf69-dfefe7e82fcf";
const DB = "a".repeat(64) + ".sqlite";

let dir = "";
let deadPid = 0;

function tempName(pid: number, db = DB, uuid = UUID): string {
  return `.${db}.adopt-${pid}-${uuid}.tmp`;
}

function plant(name: string, ageMs = ADOPTION_TEMP_MIN_AGE_MS * 2): string {
  const path = join(dir, name);
  writeFileSync(path, "x", { mode: 0o600 });
  const when = new Date(Date.now() - ageMs);
  utimesSync(path, when, when);
  return path;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "epx-adopt-sweep-"));
  // A pid that existed and has been reaped: the strongest "dead" fixture the OS offers.
  const child = Bun.spawnSync([process.execPath, "--eval", "0"]);
  deadPid = child.pid;
});

afterEach(() => removeTreeWithRetry(dir));

test("removes an aged temp whose writer is gone, for this database only", () => {
  const stale = plant(tempName(deadPid));
  const otherDb = plant(tempName(deadPid, "b".repeat(64) + ".sqlite"));

  expect(sweepStaleAdoptionTemps(join(dir, DB))).toBe(1);
  expect(existsSync(stale)).toBe(false);
  expect(existsSync(otherDb)).toBe(true);
});

test("keeps a temp whose writer is alive, however old", () => {
  const live = plant(tempName(process.pid));
  const parent = plant(tempName(process.ppid, DB, "11111111-2222-3333-4444-555555555555"));

  expect(sweepStaleAdoptionTemps(join(dir, DB))).toBe(0);
  expect(existsSync(live)).toBe(true);
  expect(existsSync(parent)).toBe(true);
});

test("keeps a young temp even when its pid is gone", () => {
  const young = plant(tempName(deadPid), ADOPTION_TEMP_MIN_AGE_MS / 2);
  expect(sweepStaleAdoptionTemps(join(dir, DB))).toBe(0);
  expect(existsSync(young)).toBe(true);
});

test("keeps names, links and file kinds it does not own", () => {
  const malformed = [
    plant(`.${DB}.adopt-${deadPid}-not-a-uuid.tmp`),
    plant(`${DB}.adopt-${deadPid}-${UUID}.tmp`),
    plant(`.${DB}.adopt-${deadPid}-${UUID}.tmp.bak`),
    plant(`.${DB}.adopt-0-${UUID}.tmp`),
    plant(`.${DB}.adopt-99999999999999999999-${UUID}.tmp`),
  ];
  const linked = plant(tempName(deadPid, DB, "22222222-2222-3333-4444-555555555555"));
  linkSync(linked, join(dir, DB));
  const target = plant("target");
  const symlink = join(dir, tempName(deadPid, DB, "33333333-2222-3333-4444-555555555555"));
  symlinkSync(target, symlink);

  expect(sweepStaleAdoptionTemps(join(dir, DB))).toBe(0);
  for (const path of [...malformed, linked, symlink, target]) {
    expect(existsSync(path) || path === symlink, path).toBe(true);
  }
  expect(readdirSync(dir)).toContain(tempName(deadPid, DB, "33333333-2222-3333-4444-555555555555"));
});

test("removes at most the per-sweep limit and finishes on the next sweep", () => {
  const total = ADOPTION_TEMP_REMOVE_LIMIT + 3;
  for (let i = 0; i < total; i++) {
    plant(tempName(deadPid, DB, `${String(i).padStart(8, "0")}-0000-0000-0000-000000000000`));
  }
  expect(sweepStaleAdoptionTemps(join(dir, DB))).toBe(ADOPTION_TEMP_REMOVE_LIMIT);
  expect(sweepStaleAdoptionTemps(join(dir, DB))).toBe(3);
  expect(readdirSync(dir)).toEqual([]);
});

test("an unreadable lock directory is not an error", () => {
  expect(sweepStaleAdoptionTemps(join(dir, "missing", DB))).toBe(0);
});

test("adopting the same database after a crash removes the temp the crash left", () => {
  const coordinatorPath = join(dir, DB);
  const crash = spawnSync(process.execPath, [helperPath("codex-adoption-crash-child.ts")], {
    cwd: repoRoot(),
    env: {
      ...process.env,
      EPX_ADOPTION_CRASH_PAYLOAD: JSON.stringify({ coordinatorPath, checkpoint: "temp-committed" }),
    },
    encoding: "utf8",
  });
  expect(crash.status).toBe(86);
  const leftovers = readdirSync(dir).filter(name => name.includes(".adopt-"));
  expect(leftovers).toHaveLength(1);
  const aged = new Date(Date.now() - ADOPTION_TEMP_MIN_AGE_MS * 2);
  utimesSync(join(dir, leftovers[0]!), aged, aged);

  const adopted = easyProxyCoordinatorTransaction(coordinatorPath, { direction: "apply" });
  try {
    expect(adopted.version()).toEqual({ nativeGeneration: 0, currentTxId: null });
  } finally {
    adopted.close();
  }
  expect(readdirSync(dir).filter(name => name.includes(".adopt-"))).toEqual([]);
  expect(existsSync(coordinatorPath)).toBe(true);
});

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { suppressedErrors } from "../../src/lib/cleanup-failure.mjs";
import { easyProxyCoordinatorTransaction, type CodexCoordinatorAdoptionCheckpoint } from "../../src/codex/transition-state";
import { resolveCodexCoordinatorDatabasePath, resolveEffectiveUserIdentity } from "../../src/codex/user-identity";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let root = "";
let coordinatorPath = "";
const previousCodexHome = process.env.CODEX_HOME;
const previousHome = process.env.EASYPROXY_HOME;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "epx-adoption-cleanup-"));
  const codexHome = mkdtempSync(join(root, "codex-"));
  process.env.CODEX_HOME = codexHome;
  process.env.EASYPROXY_HOME = mkdtempSync(join(root, "easyproxy-"));
  coordinatorPath = resolveCodexCoordinatorDatabasePath(resolveEffectiveUserIdentity(), realpathSync.native(codexHome));
});

afterEach(() => {
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousCodexHome;
  if (previousHome === undefined) delete process.env.EASYPROXY_HOME; else process.env.EASYPROXY_HOME = previousHome;
  rmSync(coordinatorPath, { force: true });
  for (const name of adoptionTempNames()) rmSync(join(dirname(coordinatorPath), name), { recursive: true, force: true });
  removeTreeWithRetry(root);
});

/** This process's adoption temp for the test coordinator; the runtime directory is shared across runs. */
function adoptionTempNames(): string[] {
  const prefix = `.${basename(coordinatorPath)}.adopt-${process.pid}-`;
  return readdirSync(dirname(coordinatorPath)).filter(name => name.startsWith(prefix));
}

/** Swap the adoption temp file for a directory so the later unlink fails with a non-ENOENT code. */
function makeTempUnremovable(): void {
  const parent = dirname(coordinatorPath);
  const [temp] = adoptionTempNames();
  if (!temp) throw new Error("adoption temp file not found");
  rmSync(join(parent, temp));
  mkdirSync(join(parent, temp));
}

function adopt(onCheckpoint: (checkpoint: CodexCoordinatorAdoptionCheckpoint) => void) {
  return () => easyProxyCoordinatorTransaction(coordinatorPath, { direction: "apply", onCheckpoint });
}

test("an adoption failure keeps its own error when the temp database cannot be removed", () => {
  const primary = new Error("primary adoption failure");
  let thrown: unknown;
  try {
    adopt(checkpoint => {
      if (checkpoint !== "temp-created") return;
      makeTempUnremovable();
      throw primary;
    })();
  } catch (error) { thrown = error; }
  expect(thrown).toBe(primary);
  expect(suppressedErrors(primary)).toHaveLength(1);
  expect(suppressedErrors(primary)[0]).toBeInstanceOf(Error);
});

test("a temp database that cannot be removed after a successful publish still fails the adoption", () => {
  let thrown: unknown;
  try {
    adopt(checkpoint => { if (checkpoint === "published") makeTempUnremovable(); })();
  } catch (error) { thrown = error; }
  expect(thrown).toBeInstanceOf(Error);
  expect((thrown as Error).message).not.toBe("primary adoption failure");
  expect(suppressedErrors(thrown)).toEqual([]);
});

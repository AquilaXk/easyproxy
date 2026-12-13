import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { installCodexShim, setCodexShimProbeObservationMsForTests } from "../../../src/codex/shim";
import { removeTreeWithRetry } from "../remove-tree";

type TimeoutMode = "native" | "disappears" | "permission" | "live";

const mode = process.argv[2] as TimeoutMode;
if (!["native", "disappears", "permission", "live"].includes(mode)) {
  throw new Error(`unsupported timeout fixture mode: ${String(mode)}`);
}

setCodexShimProbeObservationMsForTests(20);

const binDir = mkdtempSync(join(tmpdir(), "epx-shim-install-timeout-bin-"));
const home = mkdtempSync(join(tmpdir(), "epx-shim-install-timeout-home-"));
const codexPath = join(binDir, "codex");
const childPidPath = join(home, "probe-child.pid");
const groupIdPath = join(home, "probe-group.pid");
const original = `#!/bin/sh
/bin/sleep 30 &
child=$!
printf '%s\\n' "$child" > "${childPidPath}"
printf '%s\\n' "$$" > "${groupIdPath}"
wait "$child"
`;

const nativeKill = process.kill.bind(process);
const originalKill = process.kill;
const permissionError = Object.assign(new Error("fixture termination denied"), { code: "EPERM" });
let restoreKill: (() => void) | undefined;
let killCalls = 0;
let passiveProbes = 0;
let terminationStartedAt = 0;
let terminationElapsedMs = 0;
let childPid = 0;
let groupId = 0;

try {
  process.env.PATH = process.env.PATH ? `${binDir}${delimiter}${process.env.PATH}` : binDir;
  process.env.EASYPROXY_HOME = home;
  writeFileSync(codexPath, original, "utf8");
  chmodSync(codexPath, 0o755);

  if (mode !== "native") {
    process.kill = ((pid: number, signal?: string | number) => {
      if (groupId === 0 && existsSync(groupIdPath)) {
        const recorded = Number.parseInt(readFileSync(groupIdPath, "utf8").trim(), 10);
        if (Number.isInteger(recorded) && recorded > 1) groupId = recorded;
      }
      if (groupId <= 1 || pid !== -groupId) return nativeKill(pid, signal as never);
      if (signal === "SIGKILL") {
        killCalls += 1;
        if (killCalls === 1) terminationStartedAt = Date.now();
        throw permissionError;
      }
      if (signal === 0 && killCalls > 0) {
        passiveProbes += 1;
        if (mode === "permission" || (mode === "disappears" && passiveProbes === 1)) {
          throw permissionError;
        }
        if (mode === "disappears") {
          throw Object.assign(new Error("fixture group disappeared"), { code: "ESRCH" });
        }
        return true;
      }
      return nativeKill(pid, signal as never);
    }) as typeof process.kill;
    restoreKill = () => { process.kill = originalKill; };
  }

  let installed: ReturnType<typeof installCodexShim>;
  try {
    installed = installCodexShim();
    terminationElapsedMs = Date.now() - terminationStartedAt;
  } finally {
    restoreKill?.();
    restoreKill = undefined;
    if (mode !== "native" && existsSync(groupIdPath)) {
      groupId = Number.parseInt(readFileSync(groupIdPath, "utf8").trim(), 10);
      if (Number.isInteger(groupId) && groupId > 1) {
        const deadline = Date.now() + 1_000;
        while (Date.now() < deadline) {
          try { nativeKill(-groupId, 0); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH") break;
          }
          Bun.sleepSync(10);
        }
      }
    }
  }

  childPid = Number.parseInt(readFileSync(childPidPath, "utf8").trim(), 10);
  groupId = Number.parseInt(readFileSync(groupIdPath, "utf8").trim(), 10);

  const result = {
    installed,
    terminationElapsedMs,
    killCalls,
    passiveProbes,
    original,
    codexContent: readFileSync(codexPath, "utf8"),
    backupExists: existsSync(`${codexPath}.easyproxy-real`),
    shimStateExists: existsSync(join(home, "codex-shim.json")),
    childPid,
    groupId,
  };
  console.log("SHIM_TIMEOUT_RESULT:" + JSON.stringify(result));
} finally {
  restoreKill?.();
  setCodexShimProbeObservationMsForTests(null);
  removeTreeWithRetry(binDir);
  removeTreeWithRetry(home);
}

import { basename } from "node:path";

interface CoverageLane {
  label: string;
  args: string[];
}

const COVERAGE_DIR_FLAG = "--coverage-dir";

/** `parallel suite` -> `parallel-suite`, `codex-shim.test.ts` -> `codex-shim`. */
function laneDirName(label: string): string {
  return basename(label).replace(/\.test\.(?:ts|tsx|js|mjs)$/, "").replace(/[^A-Za-z0-9._-]+/g, "-");
}

/**
 * `bun test --coverage-dir` writes `lcov.info` into one directory, and the full-suite plan runs
 * several Bun processes (the parallel lane plus isolated serial files). Pointing them all at the
 * same directory leaves only the last lane's report. Give each lane `<dir>/<lane>` so every report
 * survives and a consumer can read `<dir>/*\/lcov.info`. A single lane, or a run without
 * `--coverage-dir`, is left as requested.
 */
export function withLaneCoverageDirs<T extends CoverageLane>(lanes: T[]): T[] {
  if (lanes.length < 2) return lanes;
  return lanes.map(lane => {
    const args = [...lane.args];
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (arg === COVERAGE_DIR_FLAG && i + 1 < args.length) {
        args[i + 1] = `${args[i + 1]}/${laneDirName(lane.label)}`;
        break;
      }
      if (arg.startsWith(`${COVERAGE_DIR_FLAG}=`)) {
        args[i] = `${arg}/${laneDirName(lane.label)}`;
        break;
      }
    }
    return { ...lane, args };
  });
}

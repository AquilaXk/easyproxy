#!/usr/bin/env bun
/**
 * Path-aware lane selection for `.github/workflows/ci.yml`.
 *
 * - `push` to main, `workflow_call` (release gate), and `workflow_dispatch` with
 *   `full_gate=true` always run every lane (`full=true`).
 * - Pull requests (and incremental manual dispatches) select only the lanes their
 *   changed paths can affect, while failing closed to `full=true` whenever the
 *   base commit is absent or unreachable.
 * - `gates` always runs on every event.
 */
import { appendFileSync } from "node:fs";

export interface SelectCiLanesOptions {
  readonly eventName: string;
  readonly fullGateInput: boolean;
  /** Non-empty when invoked via `workflow_call` (where `GITHUB_EVENT_NAME` is the caller's event). */
  readonly workflowCallRef?: string;
  /** `null` signals an unavailable/unfetchable base commit and fails closed to full. */
  readonly changedFiles: readonly string[] | null;
}

export interface CiLaneSelection {
  readonly full: boolean;
  readonly crossPlatform: boolean;
  readonly docs: boolean;
}

const CROSS_PLATFORM_PATH_RE = new RegExp(
  "^(?:"
    + "src/"
    + "|gui/"
    + "|desktop/"
    + "|native/"
    + "|app/"
    + "|bin/"
    + "|scripts/"
    + "|tests/windows/"
    + "|tests/codex-integration/codex-runtime-root-isolation\\.test\\.ts$"
    + "|tests/preload\\.ts$"
    + "|tests/helpers/"
    + "|tests/fixtures/"
    + "|package\\.json$"
    + "|bun\\.lock$"
    + "|tsconfig\\.json$"
    + "|bunfig\\.toml$"
    + "|\\.github/workflows/ci\\.yml$"
    + "|\\.github/actions/(?:setup-project-bun|apt-packages|assert-sha)/"
    + ")",
);

const DOCS_PATH_RE = new RegExp(
  "^(?:"
    + "docs-site/"
    + "|readme/"
    + "|README\\.md$"
    + "|structure/"
    + "|scripts/client-support-matrix/"
    + "|scripts/ci/select-ci-lanes\\.ts$"
    + "|\\.github/workflows/ci\\.yml$"
    + "|\\.github/actions/(?:setup-project-bun|assert-sha)/"
    + ")",
);

const ZERO_SHA = /^0+$/;
const FULL_SHA = /^[0-9a-f]{40}$/i;

export function selectCiLanes(options: SelectCiLanesOptions): CiLaneSelection {
  const isWorkflowCall = options.eventName === "workflow_call" || Boolean(options.workflowCallRef?.trim());
  const forcedFull = options.eventName === "push"
    || isWorkflowCall
    || options.fullGateInput
    || options.changedFiles === null;

  if (forcedFull) {
    return { full: true, crossPlatform: true, docs: true };
  }

  let crossPlatform = false;
  let docs = false;
  for (const rawPath of options.changedFiles) {
    const file = rawPath.replace(/\\/g, "/").trim();
    if (!file) continue;
    if (CROSS_PLATFORM_PATH_RE.test(file)) crossPlatform = true;
    if (DOCS_PATH_RE.test(file)) docs = true;
    if (crossPlatform && docs) break;
  }

  return { full: false, crossPlatform, docs };
}

function resolveChangedFiles(baseSha: string | undefined, headSha: string | undefined): string[] | null {
  const base = baseSha?.trim() ?? "";
  const head = headSha?.trim() || "HEAD";
  if (!base || ZERO_SHA.test(base) || !FULL_SHA.test(base)) return null;
  if (head !== "HEAD" && !FULL_SHA.test(head)) return null;

  const hasBase = Bun.spawnSync(["git", "cat-file", "-e", `${base}^{commit}`], { stdout: "ignore", stderr: "ignore" });
  if (!hasBase.success) {
    const token = process.env.GH_TOKEN?.trim();
    const fetchCmd = token
      ? [
          "git",
          "-c",
          `http.https://github.com/.extraheader=AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
          "fetch", "--no-tags", "--depth=1", "origin", base,
        ]
      : ["git", "fetch", "--no-tags", "--depth=1", "origin", base];
    Bun.spawnSync(fetchCmd, { stdout: "ignore", stderr: "ignore" });
    const fetched = Bun.spawnSync(["git", "cat-file", "-e", `${base}^{commit}`], { stdout: "ignore", stderr: "ignore" });
    if (!fetched.success) return null;
  }

  // Use -z and core.quotepath=false so non-ASCII or spaced filenames never get quoted,
  // and --no-renames so both old and new paths of a rename participate in lane selection.
  const diff = Bun.spawnSync(["git", "-c", "core.quotepath=false", "diff", "-z", "--no-renames", "--name-only", base, head], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!diff.success) return null;
  return new TextDecoder().decode(diff.stdout).split("\0").filter(Boolean);
}

function main(): number {
  const eventName = process.env.GITHUB_EVENT_NAME?.trim() ?? "";
  const fullGateInput = process.env.FULL_GATE === "true";
  const workflowCallRef = process.env.WORKFLOW_CALL_REF?.trim() ?? "";
  const needsDiff = eventName !== "push" && eventName !== "workflow_call" && !workflowCallRef && !fullGateInput;
  const changedFiles = needsDiff
    ? resolveChangedFiles(process.env.BASE_SHA, process.env.HEAD_SHA || process.env.GITHUB_SHA)
    : null;

  const selection = selectCiLanes({ eventName, fullGateInput, workflowCallRef, changedFiles });
  const outputLines = [
    `full=${selection.full}`,
    `cross_platform=${selection.crossPlatform}`,
    `docs=${selection.docs}`,
  ];
  console.log(`CI lane selection (${eventName || "local"}): ${outputLines.join(", ")}`);
  const githubOutput = process.env.GITHUB_OUTPUT?.trim();
  if (githubOutput) {
    appendFileSync(githubOutput, `${outputLines.join("\n")}\n`, "utf8");
  }
  return 0;
}

if (import.meta.main) process.exit(main());

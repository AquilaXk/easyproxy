import type { SourceFile } from "typescript/unstable/ast";
import { API } from "typescript/unstable/async";
import type { Snapshot } from "typescript/unstable/async";

/**
 * Parser for the auxiliary update lint (known-pattern regression checks, not a security
 * boundary). TypeScript 7's sync client blocks on Node stream handles that Bun does not
 * expose, so it cannot start there. The async client speaks to the same compiler child
 * over ordinary streams and starts under Bun on every platform. There is no skip path:
 * a parser that cannot start fails the test file instead of silently disabling the lint.
 */
export function openUpdateLintParser(): API {
  return new API();
}

/** Parse one opened file of a snapshot; a file the project does not cover fails the lint. */
export async function lintSourceFile(snapshot: Snapshot, file: string): Promise<SourceFile> {
  const project = await snapshot.getDefaultProjectForFile(file);
  const source = await project?.program.getSourceFile(file);
  if (!source) throw new Error("update lint parser returned no source file for " + file);
  return source;
}

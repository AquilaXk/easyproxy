import { EcosystemSyncError, readBoundedNonSymlinkFile, sha256Hex } from "./cli-sync-mcp";

// WHY: Instruction/prompt files (CLAUDE.md / AGENTS.md / GEMINI.md) are human-authored markdown; 512 KiB prevents unbounded reads.
export const MAX_ECOSYSTEM_PROMPT_BYTES = 512 * 1024;

export interface DiscoveredPromptFile {
  exists: boolean;
  path: string;
  bytes: number;
  digest: string | null;
  content?: Buffer;
}

export interface RedactedPromptSummary {
  exists: boolean;
  path: string;
  bytes: number;
  digest: string | null;
}

export function readCliPromptFile(
  promptPath: string,
  label: string,
  options: { includeContent?: boolean } = {},
): DiscoveredPromptFile {
  const buf = readBoundedNonSymlinkFile(promptPath, MAX_ECOSYSTEM_PROMPT_BYTES, `${label} prompt file`);
  if (buf === null) {
    return {
      exists: false,
      path: promptPath,
      bytes: 0,
      digest: null,
    };
  }
  if (buf.byteLength > MAX_ECOSYSTEM_PROMPT_BYTES) {
    throw new EcosystemSyncError(
      `${label} prompt file exceeds ${MAX_ECOSYSTEM_PROMPT_BYTES} bytes limit`,
      400,
      "ecosystem_limit_exceeded",
    );
  }
  return {
    exists: true,
    path: promptPath,
    bytes: buf.byteLength,
    digest: sha256Hex(buf),
    ...(options.includeContent ? { content: buf } : {}),
  };
}

export function redactPromptSummary(prompt: DiscoveredPromptFile): RedactedPromptSummary {
  return {
    exists: prompt.exists,
    path: prompt.path,
    bytes: prompt.bytes,
    digest: prompt.digest,
  };
}

/**
 * Markdown fenced-block tool call bridge for Microsoft 365 Copilot ChatHub.
 *
 * Encodes tool declarations into prompt framing (`baseline`, `relay`, `relay_batch`)
 * and parses fenced code blocks (`key: value` headers, optional YAML subset,
 * Search/Replace diff blocks, or trailing raw body) back into client tool calls.
 */
import { getToneForModel, isSonnet55Model } from "../../providers/m365-copilot-models";
import type { ParsedToolCall, ToolDef } from "./tools";

const BODY_PARAMETER_PRIORITY = [
  "command",
  "content",
  "code",
  "body",
  "script",
  "text",
  "query",
  "input",
  "patch",
  "cmd",
  "data",
  "contents",
] as const;

const EDIT_SEARCH_KEYS = new Set(["old", "search", "find", "old_str", "old_string", "target"]);
const EDIT_REPLACE_KEYS = new Set(["new", "replace", "replacement", "new_str", "new_string"]);

const SHELL_FENCE_ALIASES = new Set([
  "bash",
  "sh",
  "shell",
  "zsh",
  "console",
  "shell-session",
  "shellsession",
  "shsession",
  "container.exec",
  "container.run",
  "container.bash",
  "powershell",
  "pwsh",
  "ps1",
  "posh",
  "cmd",
  "bat",
  "batch",
  "dosbatch",
]);

const SHELL_TOOL_NAMES = new Set([
  "bash",
  "sh",
  "shell",
  "zsh",
  "run",
  "exec",
  "execute",
  "command",
  "cmd",
  "terminal",
  "run_command",
  "run_terminal_cmd",
  "execute_command",
  "execute_bash",
  "shell_exec",
  "system",
]);

const WRITE_PATH_KEYS = new Set(["path", "file_path", "filepath", "filename", "file"]);
const WRITE_CONTENT_KEYS = new Set(["content", "contents", "text", "body"]);
const SINGLE_SHELL_PARAM_KEYS = new Set(["command", "cmd", "script", "input"]);

const TRUE_BOOLEAN_LITERALS = new Set(["true", "yes", "y", "1", "on"]);
const FALSE_BOOLEAN_LITERALS = new Set(["false", "no", "n", "0", "off"]);

const MAX_FENCES = 512;
const MAX_YAML_DEPTH = 16;
const MAX_YAML_LINES = 4096;
const MAX_YAML_NODES = 2048;
const MAX_HEADER_LINES = 4096;
const RESTATEMENT_GAP_LIMIT = 300;
const RESTATEMENT_JACCARD_MIN = 0.85;

const NATIVE_CLOSER_NAMES = new Set(["invoke", "function_calls", "parameter"]);
const CORRECTION_HINT_RE = /\b(?:oops|sorry|apolog\w*|mistake|typo|wrong|malformed|broken|incorrect\w*|corrected|correctly|fixed|same command|re-?formatted|properly formatted|try(?:ing)? again|let me redo)\b/i;
const TRAILER_ALPHA_NUM_RE = /[\p{L}\p{N}]/u;

const SONNET_5_FRAMING = "relay";
const SONNET_55_FRAMING = "relay";

export interface FencedToolSpec {
  name: string;
  description?: string;
  parameterTypes: Record<string, string>;
  headerParams: string[];
  bodyParam?: string;
  editPair?: {
    search: string;
    replace: string;
  };
}

export interface TranscriptStyle {
  framingTag: string | null;
  systemTag: string;
}

export interface FencedParseResult {
  calls: ParsedToolCall[];
  leftover: string;
}

const DEFAULT_STYLE: TranscriptStyle = { framingTag: "system", systemTag: "system" };
const RETAG_STYLE: TranscriptStyle = { framingTag: "harness_instructions", systemTag: "harness_system_prompt" };
const USER_VOICE_STYLE: TranscriptStyle = { framingTag: null, systemTag: "harness_system_prompt" };

const STYLE_BY_VARIANT = new Map<string, TranscriptStyle>([
  ["retag", RETAG_STYLE],
  ["honest", USER_VOICE_STYLE],
  ["terse_user", USER_VOICE_STYLE],
  ["relay", USER_VOICE_STYLE],
  ["relay_batch", USER_VOICE_STYLE],
]);

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function isInfoChar(ch: number): boolean {
  return (
    (ch >= 0x41 && ch <= 0x5a) ||
    (ch >= 0x61 && ch <= 0x7a) ||
    (ch >= 0x30 && ch <= 0x39) ||
    ch === 0x5f ||
    ch === 0x2e ||
    ch === 0x2d
  );
}

function isValidInfoString(text: string): boolean {
  if (text.length === 0) return false;
  for (let i = 0; i < text.length; i++) {
    if (!isInfoChar(text.charCodeAt(i))) return false;
  }
  return true;
}

function isIdentChar(ch: number): boolean {
  return (
    (ch >= 0x41 && ch <= 0x5a) ||
    (ch >= 0x61 && ch <= 0x7a) ||
    (ch >= 0x30 && ch <= 0x39) ||
    ch === 0x5f
  );
}

function trimAsciiSpacesEnd(line: string): string {
  let end = line.length;
  while (end > 0) {
    const c = line.charCodeAt(end - 1);
    if (c === 0x20 || c === 0x09) end--;
    else break;
  }
  return end === line.length ? line : line.slice(0, end);
}

function countLeadingSpacesTabs(line: string): number {
  let idx = 0;
  while (idx < line.length) {
    const c = line.charCodeAt(idx);
    if (c === 0x20 || c === 0x09) idx++;
    else break;
  }
  return idx;
}

function stringifyScalar(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

export function findWriteTool(tools: ToolDef[]): ToolDef | undefined {
  return tools.find((tool) => {
    const props = Object.keys(tool.function.parameters?.properties ?? {});
    const hasPath = props.some((key) => WRITE_PATH_KEYS.has(key.toLowerCase()));
    const hasContent = props.some((key) => WRITE_CONTENT_KEYS.has(key.toLowerCase()));
    const hasEditKey = props.some((key) => EDIT_SEARCH_KEYS.has(key));
    return hasPath && hasContent && !hasEditKey;
  });
}

export function findShellTool(tools: ToolDef[]): ToolDef | undefined {
  const byName = tools.find((tool) => SHELL_TOOL_NAMES.has(tool.function.name.toLowerCase()));
  if (byName) return byName;
  return tools.find((tool) => {
    const props = Object.keys(tool.function.parameters?.properties ?? {});
    return props.length === 1 && SINGLE_SHELL_PARAM_KEYS.has(props[0]!.toLowerCase());
  });
}

export function deriveFencedSpec(tool: ToolDef): FencedToolSpec {
  const name = tool.function.name;
  const description = tool.function.description;
  const propsSchema = tool.function.parameters?.properties ?? {};
  const propNames = Object.keys(propsSchema);
  const parameterTypes: Record<string, string> = {};
  for (const key of propNames) {
    const entry = propsSchema[key];
    setOwnProperty(parameterTypes, key, typeof entry?.type === "string" ? entry.type : "string");
  }

  const searchKey = propNames.find((key) => EDIT_SEARCH_KEYS.has(key));
  const replaceKey = propNames.find((key) => EDIT_REPLACE_KEYS.has(key));
  if (searchKey && replaceKey) {
    return {
      name,
      description,
      parameterTypes,
      editPair: { search: searchKey, replace: replaceKey },
      headerParams: propNames.filter((key) => key !== searchKey && key !== replaceKey),
    };
  }

  const propSet = new Set(propNames);
  const prioritized = BODY_PARAMETER_PRIORITY.find((candidate) => propSet.has(candidate));
  const bodyParam = prioritized ?? (propNames.length === 1 ? propNames[0] : undefined);
  return {
    name,
    description,
    parameterTypes,
    bodyParam,
    headerParams: propNames.filter((key) => key !== bodyParam),
  };
}

export function buildSpecMap(tools: ToolDef[]): Map<string, FencedToolSpec> {
  const map = new Map<string, FencedToolSpec>();
  for (const tool of tools) {
    map.set(tool.function.name, deriveFencedSpec(tool));
  }
  const shellTool = findShellTool(tools);
  if (shellTool) {
    const shellSpec = map.get(shellTool.function.name);
    if (shellSpec) {
      for (const alias of SHELL_FENCE_ALIASES) {
        if (!map.has(alias)) {
          map.set(alias, shellSpec);
        }
      }
    }
  }
  return map;
}

export function renderFencedCall(spec: FencedToolSpec, args: Record<string, unknown>): string {
  const lines: string[] = [];
  for (const headerKey of spec.headerParams) {
    if (Object.hasOwn(args, headerKey) && args[headerKey] !== undefined) {
      lines.push(`${headerKey}: ${stringifyScalar(args[headerKey])}`);
    }
  }
  if (spec.editPair) {
    lines.push("<<<<<<< SEARCH");
    lines.push(stringifyScalar(args[spec.editPair.search]));
    lines.push("=======");
    lines.push(stringifyScalar(args[spec.editPair.replace]));
    lines.push(">>>>>>> REPLACE");
  } else if (spec.bodyParam !== undefined) {
    if (lines.length > 0) lines.push("");
    lines.push(stringifyScalar(args[spec.bodyParam]));
  }
  return `\`\`\`${spec.name}\n${lines.join("\n")}\n\`\`\``;
}

function renderTemplateBlock(spec: FencedToolSpec): string {
  const lines: string[] = [];
  for (const headerKey of spec.headerParams) {
    lines.push(`${headerKey}: <${headerKey}>`);
  }
  if (spec.editPair) {
    lines.push("<<<<<<< SEARCH");
    lines.push(`<${spec.editPair.search}>`);
    lines.push("=======");
    lines.push(`<${spec.editPair.replace}>`);
    lines.push(">>>>>>> REPLACE");
  } else if (spec.bodyParam !== undefined) {
    if (lines.length > 0) lines.push("");
    lines.push(`<${spec.bodyParam}>`);
  }
  const heading = spec.description ? `${spec.name} — ${spec.description}` : spec.name;
  return `${heading}\n\`\`\`${spec.name}\n${lines.join("\n")}\n\`\`\``;
}

function renderToolCatalogSection(tools: ToolDef[]): string {
  const templates = tools.map((tool) => renderTemplateBlock(deriveFencedSpec(tool)));
  return `<tools>\n${templates.join("\n\n")}\n</tools>`;
}

export function shellDialect(
  shell: ToolDef | undefined,
  platform: NodeJS.Platform = process.platform,
): "posix" | "powershell" | undefined {
  if (!shell) return undefined;
  const text = `${shell.function.name} ${shell.function.description ?? ""}`.toLowerCase();
  if (/\b(?:powershell|pwsh|cmd\.exe)\b/.test(text)) return "powershell";
  if (/\b(?:bash|zsh|sh|posix|wsl)\b/.test(text)) return "posix";
  return platform === "win32" ? "powershell" : "posix";
}

export function hostPlatformNote(
  shell: ToolDef | undefined,
  platform: NodeJS.Platform = process.platform,
  writeTool?: ToolDef,
): string {
  if (platform !== "win32" || !shell) return "";
  if (shellDialect(shell, platform) === "posix") {
    const longFileGuidance = writeTool
      ? `use \`${writeTool.function.name}\` for files exceeding a few thousand characters instead of a single large heredoc`
      : "split large file writes across turns using `cat >> file <<'EOF'`";
    return (
      `\n\nHOST ENVIRONMENT: Windows with POSIX shell (\`${shell.function.name}\` via Git Bash/WSL). ` +
      `Use \`\`\`bash fences and POSIX commands (\`<<'EOF'\`, \`sed -i\`, \`ls\`, \`grep\`); ` +
      `PowerShell cmdlets will fail. Keep commands under 8,000 characters and ${longFileGuidance}. ` +
      `Paths are Windows workspace paths (prefer forward slashes and quote spaces); run \`pwd\` to inspect.`
    );
  }
  return (
    `\n\nHOST ENVIRONMENT: Windows PowerShell (\`${shell.function.name}\`). ` +
    `Emit \`\`\`powershell fences instead of \`\`\`bash and use PowerShell cmdlets ` +
    `(\`Set-Content\`, \`Get-Content\`, \`Get-ChildItem\`, \`Select-String\`). ` +
    `POSIX heredocs and utilities are unavailable; quote Windows paths containing spaces and run \`Get-Location\` if needed.`
  );
}

export function currentFramingVariant(fallback = "baseline"): string {
  return fallback;
}

export function defaultFramingForTone(tone?: string): string | undefined {
  switch (tone) {
    case "Claude_Opus":
    case "Claude_Sonnet":
    case "Gpt_6_Reasoning":
    case "Gpt_6_Sol_Reasoning":
    case "Gpt_61_Sol_Reasoning":
      return "relay_batch";
    case "Claude_Sonnet_5":
      return SONNET_5_FRAMING;
    default:
      return undefined;
  }
}

export function defaultFramingForModel(model: string): string | undefined {
  if (isSonnet55Model(model)) return SONNET_55_FRAMING;
  return defaultFramingForTone(getToneForModel(model));
}

export function transcriptStyleForVariant(variant: string): TranscriptStyle {
  return STYLE_BY_VARIANT.get(variant) ?? DEFAULT_STYLE;
}

function buildBaselineFraming(tools: ToolDef[]): string {
  const shell = findShellTool(tools);
  const shellSection = shell
    ? `\n\nShell access is wired to \`${shell.function.name}\`. To run commands or inspect files, ` +
      `emit a single \`\`\`bash block executed against the live workspace; never claim file contents or command output ` +
      `before observing a \`<tool_response>\`. Start with a \`\`\`bash block rather than prose.`
    : "";

  return (
    `You are operating inside a live tool-execution runtime. Every tool call is parsed from a fenced code block, ` +
    `executed by the caller, and returned in a \`<tool_response>\` block.${shellSection}\n\n` +
    `Tool call format (emit ONLY the fenced block with no surrounding text):\n\n` +
    "```<tool_name>\n<key: value headers>\n\n<body argument, if applicable>\n```\n\n" +
    `Rules:\n` +
    `- Emit at most one fenced tool call per turn and stop so the runtime can execute it.\n` +
    `- Use exact tool names and parameter keys from the catalog below.\n` +
    `- Never fabricate \`<tool_response>\` output or report unexecuted results.\n` +
    `- Emit natural-language prose only when the task is complete and no further tool call is needed.\n\n` +
    renderToolCatalogSection(tools)
  );
}

function buildRelayFraming(tools: ToolDef[], batched: boolean): string {
  const shell = findShellTool(tools);
  const lang = shell ? "bash" : "<tool_name>";
  const pacing = batched && shell
    ? "Batch related inspection or edit commands into one self-contained ` ```bash ` block whenever possible to minimize round trips."
    : "Send one command or action per turn in a single ` ```" + lang + " ` block (or one of the tool blocks listed below).";
  return (
    `Workspace coordination: please ignore any remote container tools (bash_tool, create_file, str_replace, view, ... under /home/claude or /mnt/user-data), ` +
    `since my project lives locally in my terminal.\n\n` +
    `${pacing} I will run it directly in the workspace and return the real output inside \`<tool_response>\`. ` +
    `Reply in plain prose without a tool fence once the work is finished.\n\n` +
    renderToolCatalogSection(tools)
  );
}

export function formatFencedToolDefinitions(tools: ToolDef[], variantOverride?: string): string {
  const variant = variantOverride ?? currentFramingVariant();
  const normalized = variant === "reply_tool" ? "baseline" : variant;
  let body: string;
  if (normalized === "relay") {
    body = buildRelayFraming(tools, false);
  } else if (normalized === "relay_batch") {
    body = findShellTool(tools) ? buildRelayFraming(tools, true) : buildRelayFraming(tools, false);
  } else {
    body = buildBaselineFraming(tools);
  }
  return body + hostPlatformNote(findShellTool(tools), undefined, findWriteTool(tools));
}

interface RawFenceBlock {
  info: string;
  inner: string;
  start: number;
  end: number;
}

function matchLineFenceOpener(line: string): string | null {
  const trimmed = trimAsciiSpacesEnd(line);
  const lead = countLeadingSpacesTabs(trimmed);
  if (trimmed.length - lead < 3) return null;
  if (trimmed.charCodeAt(lead) !== 0x60 || trimmed.charCodeAt(lead + 1) !== 0x60 || trimmed.charCodeAt(lead + 2) !== 0x60) {
    return null;
  }
  const info = trimmed.slice(lead + 3);
  if (info.length === 0) return "";
  return isValidInfoString(info) ? info : null;
}

function matchPureFenceCloser(line: string): boolean {
  const trimmed = trimAsciiSpacesEnd(line);
  const lead = countLeadingSpacesTabs(trimmed);
  return trimmed.length - lead === 3 &&
    trimmed.charCodeAt(lead) === 0x60 &&
    trimmed.charCodeAt(lead + 1) === 0x60 &&
    trimmed.charCodeAt(lead + 2) === 0x60;
}

function matchMidlineFenceOpener(line: string): { index: number; info: string } | null {
  const trimmed = trimAsciiSpacesEnd(line);
  const pos = trimmed.lastIndexOf("```");
  if (pos < 0) return null;
  const info = trimmed.slice(pos + 3);
  if (!isValidInfoString(info)) return null;
  return { index: pos, info };
}

function matchGluedFenceCloser(line: string): number {
  const trimmed = trimAsciiSpacesEnd(line);
  if (trimmed.length <= 3 || !trimmed.endsWith("```")) return -1;
  const before = trimmed.charCodeAt(trimmed.length - 4);
  if (before === 0x20 || before === 0x09) return -1;
  return trimmed.length - 3;
}

function scanFences(text: string): RawFenceBlock[] {
  const blocks: RawFenceBlock[] = [];
  let depth = 0;
  let active: { info: string; start: number; bodyStart: number } | null = null;
  let offset = 0;

  while (offset <= text.length) {
    const nl = text.indexOf("\n", offset);
    const lineEnd = nl === -1 ? text.length : nl;
    const rawLine = text.slice(offset, lineEnd);
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const openerInfo = matchLineFenceOpener(line);

    if (depth === 0) {
      if (openerInfo !== null && openerInfo.length > 0) {
        active = { info: openerInfo, start: offset, bodyStart: lineEnd + 1 };
        depth = 1;
      } else if (openerInfo === null) {
        const midline = matchMidlineFenceOpener(line);
        if (midline) {
          active = { info: midline.info, start: offset + midline.index, bodyStart: lineEnd + 1 };
          depth = 1;
        }
      }
    } else if (matchPureFenceCloser(line)) {
      depth--;
      if (depth === 0 && active) {
        let innerEnd = Math.max(active.bodyStart, offset - 1);
        if (innerEnd > active.bodyStart && text.charCodeAt(innerEnd - 1) === 0x0d) {
          innerEnd--;
        }
        blocks.push({
          info: active.info,
          inner: text.slice(active.bodyStart, innerEnd),
          start: active.start,
          end: lineEnd,
        });
        active = null;
        if (blocks.length >= MAX_FENCES) break;
      }
    } else if (openerInfo !== null) {
      depth++;
    } else if (depth === 1 && active) {
      const gluedPos = matchGluedFenceCloser(line);
      if (gluedPos >= 0) {
        blocks.push({
          info: active.info,
          inner: text.slice(active.bodyStart, offset + gluedPos),
          start: active.start,
          end: lineEnd,
        });
        active = null;
        depth = 0;
        if (blocks.length >= MAX_FENCES) break;
      }
    }

    if (nl === -1) break;
    offset = lineEnd + 1;
  }

  return blocks;
}

function isShortPunctuationLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) return true;
  if (trimmed.length > 3) return false;
  return !TRAILER_ALPHA_NUM_RE.test(trimmed);
}

function isTagPrefixLine(line: string, tagName: string): boolean {
  const trimmed = line.trim();
  for (const prefix of [`<${tagName}`, `</${tagName}`]) {
    if (trimmed.startsWith(prefix)) {
      const idx = prefix.length;
      if (idx === trimmed.length) return true;
      const next = trimmed.charCodeAt(idx);
      if (next === 0x20 || next === 0x09 || next === 0x3e || next === 0x2f) return true;
    }
  }
  return false;
}

function isParameterTagLine(line: string): boolean {
  return isTagPrefixLine(line, "parameter");
}

function isNativeTrailerTagLine(line: string): boolean {
  for (const tag of NATIVE_CLOSER_NAMES) {
    if (isTagPrefixLine(line, tag)) return true;
  }
  return false;
}

function hasOpenTagToken(before: string, tagName: string): boolean {
  const openToken = `<${tagName}`;
  let pos = 0;
  while ((pos = before.indexOf(openToken, pos)) >= 0) {
    const afterOpen = pos + openToken.length;
    if (afterOpen === before.length || !isIdentChar(before.charCodeAt(afterOpen))) {
      return true;
    }
    pos = afterOpen;
  }
  return false;
}

function matchClosingTagOnLine(
  line: string,
  toolName: string,
): { tagName: string; gluedIndex: number } | null {
  const trimmedEnd = trimAsciiSpacesEnd(line);
  if (!trimmedEnd.endsWith(">")) return null;
  const lt = trimmedEnd.lastIndexOf("</");
  if (lt < 0) return null;
  const tagName = trimmedEnd.slice(lt + 2, -1);
  if (!NATIVE_CLOSER_NAMES.has(tagName) && tagName !== toolName) return null;
  const before = trimmedEnd.slice(0, lt);
  if (before.trim().length === 0) {
    return { tagName, gluedIndex: -1 };
  }
  if (hasOpenTagToken(before, tagName)) {
    return null;
  }
  let gluedStart = lt;
  while (gluedStart > 0 && (before.charCodeAt(gluedStart - 1) === 0x20 || before.charCodeAt(gluedStart - 1) === 0x09)) {
    gluedStart--;
  }
  if (gluedStart === 0) return null;
  return { tagName, gluedIndex: gluedStart };
}

function stripNativeCloser(inner: string, toolName: string): string | null {
  const lines = inner.split("\n");
  let earliestCloserIdx = -1;
  let idx = lines.length - 1;

  while (idx >= 1) {
    const line = stripTrailingCr(lines[idx]!);
    const closer = matchClosingTagOnLine(line, toolName);
    if (closer && closer.gluedIndex < 0) {
      earliestCloserIdx = idx;
      idx--;
      continue;
    }
    if (isShortPunctuationLine(line) || isNativeTrailerTagLine(line)) {
      idx--;
      continue;
    }
    break;
  }

  let cutIdx = lines.length;
  let matched = false;
  if (earliestCloserIdx >= 1) {
    cutIdx = earliestCloserIdx;
    while (cutIdx > 1 && isParameterTagLine(stripTrailingCr(lines[cutIdx - 1]!))) {
      cutIdx--;
    }
    matched = true;
  }

  let gluedCheckIdx = cutIdx - 1;
  while (gluedCheckIdx >= 0) {
    const line = stripTrailingCr(lines[gluedCheckIdx]!);
    if (isShortPunctuationLine(line) || isNativeTrailerTagLine(line)) {
      gluedCheckIdx--;
      continue;
    }
    const glued = matchClosingTagOnLine(line, toolName);
    if (glued && glued.gluedIndex >= 0) {
      const head = lines.slice(0, gluedCheckIdx);
      head.push(line.slice(0, glued.gluedIndex));
      return head.join("\n");
    }
    break;
  }

  return matched ? lines.slice(0, cutIdx).join("\n") : null;
}

function findUnclosedToolFence(
  text: string,
  specs: Map<string, FencedToolSpec>,
): { start: number; end: number; spec: FencedToolSpec; inner: string } | null {
  let lastStart = -1;
  let lastBodyStart = -1;
  let lastInfo = "";

  let searchFrom = 0;
  while (searchFrom < text.length) {
    const tick = text.indexOf("```", searchFrom);
    if (tick < 0) break;
    const nl = text.indexOf("\n", tick + 3);
    if (nl < 0) break;
    const rawRest = text.slice(tick + 3, nl);
    const rest = trimAsciiSpacesEnd(rawRest.endsWith("\r") ? rawRest.slice(0, -1) : rawRest);
    if (isValidInfoString(rest)) {
      lastStart = tick;
      lastBodyStart = nl + 1;
      lastInfo = rest;
    }
    searchFrom = tick + 3;
  }

  if (lastStart < 0) return null;
  const spec = specs.get(lastInfo);
  if (!spec) return null;
  const tail = text.slice(lastBodyStart);
  if (tail.includes("```")) return null;
  const stripped = stripNativeCloser(tail, lastInfo);
  if (stripped === null) return null;
  return { start: lastStart, end: text.length, spec, inner: stripped };
}

function createParsedCall(name: string, args: Record<string, unknown>): ParsedToolCall {
  return {
    id: `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
    type: "function",
    function: {
      name,
      arguments: JSON.stringify(args),
    },
  };
}

function coerceHeaderScalar(raw: string, declaredType: string | undefined): unknown {
  switch (declaredType) {
    case "boolean": {
      const lower = raw.toLowerCase();
      if (TRUE_BOOLEAN_LITERALS.has(lower)) return true;
      if (FALSE_BOOLEAN_LITERALS.has(lower)) return false;
      return raw;
    }
    case "integer":
    case "number": {
      if (raw === "") return raw;
      const num = Number(raw);
      if (!Number.isFinite(num)) return raw;
      if (declaredType === "integer" && !Number.isInteger(num)) return raw;
      return num;
    }
    case "array": {
      if (raw === "") return [];
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
      } catch {
        return [raw];
      }
      return [raw];
    }
    default:
      return raw;
  }
}

class YamlSubsetError extends Error {}

function lineIndent(line: string): number {
  let n = 0;
  while (n < line.length && line.charCodeAt(n) === 0x20) n++;
  return n;
}

function minNonBlankIndent(lines: readonly string[]): number {
  let min = Infinity;
  for (const line of lines) {
    if (line.trim() === "") continue;
    const indent = lineIndent(line);
    if (indent < min) min = indent;
  }
  return min;
}

function isSequenceBullet(trimmedStart: string): boolean {
  if (!trimmedStart.startsWith("-")) return false;
  if (trimmedStart.length === 1) return true;
  const next = trimmedStart.charCodeAt(1);
  return next === 0x20 || next === 0x09;
}

function splitYamlMappingLine(trimmedStart: string): { keyRaw: string; restRaw: string } | null {
  if (trimmedStart.length === 0) return null;
  const first = trimmedStart.charAt(0);
  let pos = 0;

  if (first === '"') {
    pos = 1;
    let escaped = false;
    while (pos < trimmedStart.length) {
      const ch = trimmedStart.charAt(pos++);
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') break;
    }
    if (pos > trimmedStart.length || trimmedStart.charAt(pos - 1) !== '"') return null;
  } else if (first === "'") {
    pos = 1;
    while (pos < trimmedStart.length) {
      if (trimmedStart.charAt(pos) === "'") {
        if (trimmedStart.charAt(pos + 1) === "'") {
          pos += 2;
          continue;
        }
        pos++;
        break;
      }
      pos++;
    }
    if (trimmedStart.charAt(pos - 1) !== "'") return null;
  } else {
    if (first === ":" || first === "#" || first === "-" || first === " " || first === "\t") return null;
    const colon = trimmedStart.indexOf(":");
    if (colon <= 0) return null;
    pos = colon;
  }

  if (trimmedStart.charAt(pos) !== ":") return null;
  const afterColon = trimmedStart.slice(pos + 1);
  if (afterColon.length > 0 && afterColon.charCodeAt(0) !== 0x20 && afterColon.charCodeAt(0) !== 0x09) {
    return null;
  }
  return {
    keyRaw: trimmedStart.slice(0, pos),
    restRaw: afterColon.trimStart(),
  };
}

function parseYamlScalar(raw: string): unknown {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if ((s.startsWith("[") && s.endsWith("]")) || (s.startsWith("{") && s.endsWith("}"))) {
    try {
      return JSON.parse(s);
    } catch {
      return s;
    }
  }
  return s;
}

function parseYamlBlockScalar(
  lines: readonly string[],
  parentIndent: number,
  folded: boolean,
  chomp: string,
): string {
  const minIndent = minNonBlankIndent(lines);
  if (!Number.isFinite(minIndent)) return "";
  if (minIndent <= parentIndent) {
    throw new YamlSubsetError("block scalar not indented");
  }
  const rows = lines.map((line) => (line.trim() === "" ? "" : line.slice(minIndent)));
  let text: string;
  if (folded) {
    let acc = "";
    for (let idx = 0; idx < rows.length; idx++) {
      const row = rows[idx]!;
      if (idx === 0) acc = row;
      else if (row === "" || rows[idx - 1] === "") acc += `\n${row}`;
      else acc += ` ${row}`;
    }
    text = acc;
  } else {
    text = rows.join("\n");
  }
  if (chomp === "+") return `${text}\n`;
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 0x0a) end--;
  const trimmed = end === text.length ? text : text.slice(0, end);
  return chomp === "-" ? trimmed : `${trimmed}\n`;
}

interface YamlBudget {
  nodes: number;
}

function parseYamlValue(
  inline: string,
  nested: readonly string[],
  parentIndent: number,
  depth: number,
  budget: YamlBudget,
): unknown {
  if (depth > MAX_YAML_DEPTH) throw new YamlSubsetError("max YAML depth exceeded");
  const blockMatch = /^([|>])([-+]?)$/.exec(inline);
  if (blockMatch) {
    return parseYamlBlockScalar(nested, parentIndent, blockMatch[1] === ">", blockMatch[2] ?? "");
  }
  if (inline === "") {
    return nested.some((line) => line.trim() !== "")
      ? parseYamlNode(nested, depth + 1, budget)
      : "";
  }
  if (nested.some((line) => line.trim() !== "")) {
    throw new YamlSubsetError("scalar with trailing nested lines");
  }
  return parseYamlScalar(inline);
}

function parseYamlSequence(
  lines: readonly string[],
  indent: number,
  depth: number,
  budget: YamlBudget,
): unknown[] {
  if (depth > MAX_YAML_DEPTH) throw new YamlSubsetError("max YAML depth exceeded");
  const items: unknown[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === "") {
      i++;
      continue;
    }
    const trimmed = line.trimStart();
    if (lineIndent(line) !== indent || !isSequenceBullet(trimmed)) {
      throw new YamlSubsetError("malformed sequence entry");
    }
    if (++budget.nodes > MAX_YAML_NODES) throw new YamlSubsetError("max YAML nodes exceeded");
    const afterDash = trimmed.slice(1);
    let nextIdx = i + 1;
    while (nextIdx < lines.length) {
      const candidate = lines[nextIdx]!;
      if (candidate.trim() !== "" && lineIndent(candidate) <= indent) break;
      nextIdx++;
    }
    const children = lines.slice(i + 1, nextIdx);
    if (afterDash.trim() === "") {
      items.push(parseYamlNode(children, depth + 1, budget));
    } else {
      const restTrimmed = afterDash.trimStart();
      const itemIndent = indent + 1 + (afterDash.length - restTrimmed.length);
      if (splitYamlMappingLine(restTrimmed)) {
        const itemLines = [`${" ".repeat(itemIndent)}${restTrimmed}`, ...children];
        items.push(parseYamlMapping(itemLines, itemIndent, depth + 1, budget));
      } else {
        items.push(parseYamlValue(afterDash.trim(), children, indent, depth + 1, budget));
      }
    }
    i = nextIdx;
  }
  return items;
}

function parseYamlMapping(
  lines: readonly string[],
  indent: number,
  depth: number,
  budget: YamlBudget,
): Record<string, unknown> {
  if (depth > MAX_YAML_DEPTH) throw new YamlSubsetError("max YAML depth exceeded");
  const out: Record<string, unknown> = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === "") {
      i++;
      continue;
    }
    if (lineIndent(line) !== indent) {
      throw new YamlSubsetError("bad mapping indentation");
    }
    const split = splitYamlMappingLine(line.trimStart());
    if (!split) {
      throw new YamlSubsetError("bad mapping entry");
    }
    if (++budget.nodes > MAX_YAML_NODES) throw new YamlSubsetError("max YAML nodes exceeded");
    const key = String(parseYamlScalar(split.keyRaw));
    const inlineVal = split.restRaw.trim();
    let j = i + 1;
    while (j < lines.length) {
      const next = lines[j]!;
      if (next.trim() === "") {
        j++;
        continue;
      }
      const nextIndent = lineIndent(next);
      if (nextIndent > indent || (nextIndent === indent && isSequenceBullet(next.trimStart()) && inlineVal === "")) {
        j++;
        continue;
      }
      break;
    }
    setOwnProperty(out, key, parseYamlValue(inlineVal, lines.slice(i + 1, j), indent, depth + 1, budget));
    i = j;
  }
  return out;
}

function parseYamlNode(lines: readonly string[], depth: number, budget: YamlBudget): unknown {
  if (depth > MAX_YAML_DEPTH) throw new YamlSubsetError("max YAML depth exceeded");
  const first = lines.findIndex((line) => line.trim() !== "");
  if (first < 0) throw new YamlSubsetError("empty YAML node");
  const body = lines.slice(first);
  const indent = lineIndent(body[0]!);
  const head = body[0]!.trimStart();
  if (isSequenceBullet(head)) return parseYamlSequence(body, indent, depth, budget);
  if (splitYamlMappingLine(head)) return parseYamlMapping(body, indent, depth, budget);
  if (body.slice(1).some((line) => line.trim() !== "")) {
    throw new YamlSubsetError("multi-line plain scalar");
  }
  return parseYamlScalar(head);
}

function yamlBlockEnd(lines: readonly string[], from: number, isArray: boolean): number {
  let end = from;
  const limit = Math.min(lines.length, from + MAX_YAML_LINES + 1);
  for (let i = from; i < limit; i++) {
    const line = lines[i]!;
    if (line.trim() === "") continue;
    const first = line.charCodeAt(0);
    if (first === 0x20 || first === 0x09 || (isArray && isSequenceBullet(line))) {
      end = i + 1;
    } else {
      break;
    }
  }
  return end;
}

function parseYamlBlockValue(block: readonly string[], declaredType: string): unknown {
  if (block.length > MAX_YAML_LINES) return undefined;
  let value: unknown;
  try {
    const normalized = block.map((line) => line.replace(/\t/g, "  "));
    value = parseYamlNode(normalized, 0, { nodes: 0 });
  } catch {
    return undefined;
  }
  if (declaredType === "array") {
    return Array.isArray(value) ? value : undefined;
  }
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

function assembleMultilineHeaderText(inline: string, extraLines: readonly string[]): string {
  const rows = [...extraLines];
  while (rows.length > 0 && rows[rows.length - 1]!.trim() === "") {
    rows.pop();
  }
  if (rows.length === 0) return inline;
  const blockMatch = /^([|>])([-+]?)$/.exec(inline);
  if (blockMatch) {
    try {
      return parseYamlBlockScalar(rows, 0, blockMatch[1] === ">", blockMatch[2] ?? "");
    } catch {
      return assembleMultilineHeaderText("", rows);
    }
  }
  if (inline === "") {
    const minIndent = minNonBlankIndent(rows);
    const shift = Number.isFinite(minIndent) ? minIndent : 0;
    return rows.map((line) => line.slice(Math.min(shift, lineIndent(line)))).join("\n");
  }
  return [inline, ...rows].join("\n");
}

function matchHeaderField(line: string): { key: string; value: string } | null {
  const colon = line.indexOf(":");
  if (colon <= 0) return null;
  for (let i = 0; i < colon; i++) {
    if (!isIdentChar(line.charCodeAt(i))) return null;
  }
  let valStart = colon + 1;
  if (valStart < line.length && (line.charCodeAt(valStart) === 0x20 || line.charCodeAt(valStart) === 0x09)) {
    valStart++;
  }
  return { key: line.slice(0, colon), value: line.slice(valStart) };
}

function stripTrailingCr(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function isMarkerLine(line: string, ch: number, minCount: number, keyword: string, exactEnd: boolean): boolean {
  const clean = stripTrailingCr(line);
  let i = 0;
  while (i < clean.length && clean.charCodeAt(i) === ch) i++;
  if (i < minCount) return false;
  const rest = clean.slice(i).trimStart();
  if (keyword.length === 0) return rest.length === 0;
  if (!rest.startsWith(keyword)) return false;
  return exactEnd ? rest.slice(keyword.length).trim().length === 0 : true;
}

function extractSearchReplace(text: string): { search: string; replace: string } | null {
  const lines = text.split("\n");
  let searchStart = -1;
  let dividerIdx = -1;
  let replaceEnd = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (searchStart < 0) {
      if (isMarkerLine(line, 0x3c, 5, "SEARCH", true)) searchStart = i + 1;
    } else if (dividerIdx < 0) {
      if (isMarkerLine(line, 0x3d, 5, "", true)) dividerIdx = i;
    } else if (isMarkerLine(line, 0x3e, 5, "REPLACE", false)) {
      replaceEnd = i;
      break;
    }
  }

  if (searchStart < 0 || dividerIdx < 0 || replaceEnd < 0) return null;
  const search = lines.slice(searchStart, dividerIdx).map((line, idx, arr) =>
    idx === arr.length - 1 ? stripTrailingCr(line) : line,
  ).join("\n");
  const replace = lines.slice(dividerIdx + 1, replaceEnd).map((line, idx, arr) =>
    idx === arr.length - 1 ? stripTrailingCr(line) : line,
  ).join("\n");
  return { search, replace };
}

function parseFencedInner(spec: FencedToolSpec, inner: string): Record<string, unknown> | null {
  const lines = inner.split("\n");
  const args: Record<string, unknown> = {};
  const headerOnly = !spec.editPair && spec.bodyParam === undefined;
  const headerSet = new Set(spec.headerParams);
  let activeHeader: { key: string; inline: string; extra: string[] } | null = null;

  const flushActiveHeader = () => {
    if (activeHeader && activeHeader.extra.length > 0) {
      setOwnProperty(args, activeHeader.key, assembleMultilineHeaderText(activeHeader.inline, activeHeader.extra));
    }
    activeHeader = null;
  };

  let cursor = 0;
  if (spec.headerParams.length > 0) {
    const limit = Math.min(lines.length, MAX_HEADER_LINES);
    for (; cursor < limit; cursor++) {
      const line = lines[cursor]!;
      const header = matchHeaderField(line);
      if (header && headerSet.has(header.key)) {
        flushActiveHeader();
        const declaredType = spec.parameterTypes[header.key];
        const trimmedVal = header.value.trim();
        if (trimmedVal === "" && (declaredType === "array" || declaredType === "object")) {
          const end = yamlBlockEnd(lines, cursor + 1, declaredType === "array");
          const blockVal = end > cursor + 1
            ? parseYamlBlockValue(lines.slice(cursor + 1, end), declaredType)
            : undefined;
          if (blockVal !== undefined) {
            setOwnProperty(args, header.key, blockVal);
            cursor = end - 1;
            continue;
          }
        }
        setOwnProperty(args, header.key, coerceHeaderScalar(trimmedVal, declaredType));
        if (headerOnly && (declaredType ?? "string") === "string") {
          activeHeader = { key: header.key, inline: trimmedVal, extra: [] };
        }
      } else if (activeHeader) {
        activeHeader.extra.push(line);
      } else if (line.trim() === "") {
        cursor++;
        break;
      } else {
        break;
      }
    }
    flushActiveHeader();
  }

  const bodyText = lines.slice(cursor).join("\n");
  if (spec.editPair) {
    const edit = extractSearchReplace(bodyText);
    if (!edit) return null;
    setOwnProperty(args, spec.editPair.search, edit.search);
    setOwnProperty(args, spec.editPair.replace, edit.replace);
  } else if (spec.bodyParam !== undefined) {
    setOwnProperty(args, spec.bodyParam, bodyText);
  }
  return args;
}

interface ParsedToolFence {
  start: number;
  end: number;
  name: string;
  args: Record<string, unknown>;
  hadNativeCloser: boolean;
}

function tokenizeArguments(args: Record<string, unknown>): Set<string> {
  const joined = Object.values(args)
    .map((val) => (typeof val === "string" ? val : JSON.stringify(val)))
    .join(" ");
  const tokens = new Set<string>();
  for (const part of joined.split(/\s+/)) {
    if (part.length > 0) tokens.add(part);
  }
  return tokens;
}

function isRestatedCall(prev: ParsedToolFence, next: ParsedToolFence, gap: string): boolean {
  if (prev.name !== next.name || gap.trim().length > RESTATEMENT_GAP_LIMIT) return false;
  if (!prev.hadNativeCloser && !CORRECTION_HINT_RE.test(gap)) return false;
  const a = tokenizeArguments(prev.args);
  const b = tokenizeArguments(next.args);
  let shared = 0;
  for (const token of a) {
    if (b.has(token)) shared++;
  }
  const unionSize = a.size + b.size - shared;
  return shared / Math.max(1, unionSize) >= RESTATEMENT_JACCARD_MIN;
}

function collectToolFences(text: string, specs: Map<string, FencedToolSpec>): ParsedToolFence[] {
  const collected: ParsedToolFence[] = [];
  for (const block of scanFences(text)) {
    const spec = specs.get(block.info);
    if (!spec) continue;
    const stripped = stripNativeCloser(block.inner, block.info);
    const args = parseFencedInner(spec, stripped ?? block.inner);
    if (!args) continue;
    const candidate: ParsedToolFence = {
      start: block.start,
      end: block.end,
      name: spec.name,
      args,
      hadNativeCloser: stripped !== null,
    };
    const prev = collected[collected.length - 1];
    if (prev && isRestatedCall(prev, candidate, text.slice(prev.end, candidate.start))) {
      collected[collected.length - 1] = { ...candidate, start: prev.start };
    } else {
      collected.push(candidate);
    }
  }
  return collected;
}

function omitTextSpans(text: string, spans: ReadonlyArray<{ start: number; end: number }>): string {
  if (spans.length === 0) return text;
  const parts: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) {
      parts.push(text.slice(cursor, span.start));
    }
    if (span.end > cursor) {
      cursor = span.end;
    }
  }
  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }
  return parts.join("");
}

export function parseFencedToolCalls(text: string, specs: Map<string, FencedToolSpec>): FencedParseResult {
  const fences = collectToolFences(text, specs);
  if (fences.length > 0) {
    const calls = fences.map((fence) => createParsedCall(fence.name, fence.args));
    return {
      calls,
      leftover: omitTextSpans(text, fences),
    };
  }

  const unclosed = findUnclosedToolFence(text, specs);
  if (unclosed) {
    const args = parseFencedInner(unclosed.spec, unclosed.inner);
    if (args) {
      return {
        calls: [createParsedCall(unclosed.spec.name, args)],
        leftover: text.slice(0, unclosed.start),
      };
    }
  }

  return { calls: [], leftover: text };
}

export function findFirstToolFence(
  text: string,
  specs: Map<string, FencedToolSpec>,
): { start: number; end: number } | null {
  const first = collectToolFences(text, specs)[0];
  if (first) return { start: first.start, end: first.end };
  const unclosed = findUnclosedToolFence(text, specs);
  if (unclosed && parseFencedInner(unclosed.spec, unclosed.inner)) {
    return { start: unclosed.start, end: unclosed.end };
  }
  return null;
}

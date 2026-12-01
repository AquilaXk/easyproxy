/**
 * Chat transcript formatting and tool-call response extraction for Microsoft 365 Copilot.
 */
import {
  buildSpecMap,
  currentFramingVariant,
  deriveFencedSpec,
  findFirstToolFence,
  formatFencedToolDefinitions,
  parseFencedToolCalls,
  renderFencedCall,
  transcriptStyleForVariant,
} from "./fenced";

export interface ToolFunction {
  name: string;
  description?: string;
  parameters?: {
    properties?: Record<string, { type?: string; [k: string]: unknown }>;
    required?: string[];
    [k: string]: unknown;
  };
}

export interface ToolDef {
  type?: string;
  function: ToolFunction;
}

export interface Message {
  role: string;
  content?:
    | string
    | Array<{
        type: string;
        text?: string;
        image_url?: { url: string };
      }>
    | null;
  tool_calls?: Array<{
    id: string;
    function: {
      name: string;
      arguments: string;
    };
  }>;
  tool_call_id?: string;
  name?: string;
}

export type ToolChoice =
  | "auto"
  | "none"
  | "required"
  | { type: "function"; function: { name: string } }
  | undefined;

export interface ParsedToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface ParseResult {
  hasToolCalls: boolean;
  toolCalls: ParsedToolCall[];
  textContent: string | null;
}

const MAX_JSON_SCAN_OBJECTS = 256;
const MAX_JSON_NEST_DEPTH = 64;
const MAX_JSON_WASTED_STEPS = 4 * 1024 * 1024;
const SELF_FABRICATED_RESULT_RE = /<tool_(?:response|result)\b/i;
const ANY_FENCE_RE = /```[A-Za-z0-9_.-]+[ \t]*\r?\n[\s\S]*?```/;

interface BalancedObjectSpan {
  start: number;
  end: number;
  raw: string;
}

function scanBalancedJsonObjects(text: string, maxObjects: number): BalancedObjectSpan[] {
  const lastClose = text.lastIndexOf("}");
  if (lastClose < 0) return [];

  const spans: BalancedObjectSpan[] = [];
  const wastedBudget = Math.min(MAX_JSON_WASTED_STEPS, Math.max(text.length * 4, 262_144));
  let wastedSteps = 0;
  let i = 0;

  while (i <= lastClose && spans.length < maxObjects && wastedSteps < wastedBudget) {
    const start = text.indexOf("{", i);
    if (start < 0 || start > lastClose) break;

    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    let exceededDepth = false;
    let pos = start;

    for (; pos <= lastClose; pos++) {
      const code = text.charCodeAt(pos);
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (code === 0x5c) {
          escaped = true;
        } else if (code === 0x22) {
          inString = false;
        }
        continue;
      }

      if (code === 0x22) {
        inString = true;
      } else if (code === 0x7b) {
        depth++;
        if (depth > MAX_JSON_NEST_DEPTH) {
          exceededDepth = true;
          break;
        }
      } else if (code === 0x7d) {
        depth--;
        if (depth === 0) {
          end = pos + 1;
          break;
        }
      }
    }

    if (end > start && !exceededDepth) {
      spans.push({ start, end, raw: text.slice(start, end) });
      i = end;
    } else {
      wastedSteps += pos - start + 1;
      i = start + 1;
    }
  }

  return spans;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function unwrapLooseDirectives(text: string): string | null {
  const spans = scanBalancedJsonObjects(text, MAX_JSON_SCAN_OBJECTS);
  if (spans.length === 0) {
    const trimmed = text.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  const out: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(span.raw);
    } catch {
      continue;
    }
    if (!isPlainRecord(parsed)) continue;
    const keys = Object.keys(parsed);
    if (keys.length !== 1) continue;

    if (keys[0] === "final" && typeof parsed.final === "string") {
      if (span.start > cursor) out.push(text.slice(cursor, span.start));
      out.push(parsed.final);
      cursor = span.end;
    } else if (keys[0] === "confidence" && typeof parsed.confidence === "number" && Number.isFinite(parsed.confidence)) {
      if (span.start > cursor) out.push(text.slice(cursor, span.start));
      cursor = span.end;
    }
  }
  if (cursor < text.length) out.push(text.slice(cursor));
  const cleaned = out.join("").trim();
  return cleaned.length > 0 ? cleaned : null;
}

export function formatToolDefinitions(tools: ToolDef[], variantOverride?: string): string {
  return formatFencedToolDefinitions(tools, variantOverride);
}

export function formatToolChoiceInstruction(toolChoice: ToolChoice): string {
  if (!toolChoice || toolChoice === "auto") return "";
  if (toolChoice === "none") return "\nDo NOT call tools. Text only.";
  if (toolChoice === "required") return "\nYou MUST call at least one tool.";
  if (typeof toolChoice === "object" && toolChoice.function) {
    return `\nYou MUST call "${toolChoice.function.name}".`;
  }
  return "";
}

export function getMessageContent(msg: Message): string {
  if (msg.content === null || msg.content === undefined) return "";
  if (typeof msg.content === "string") return msg.content;
  return msg.content.map((part) => part.text || "").join("");
}

function summarizeToolArguments(rawArgs: string): string {
  let args: Record<string, unknown> = {};
  try {
    const parsed = typeof rawArgs === "string" ? JSON.parse(rawArgs || "{}") : (rawArgs ?? {});
    if (isPlainRecord(parsed)) args = parsed;
  } catch {
    return "";
  }
  const primary =
    args.command ??
    args.cmd ??
    args.script ??
    args.path ??
    args.file ??
    args.filename ??
    args.query ??
    Object.values(args).find((value) => typeof value === "string");
  if (typeof primary !== "string") return "";
  return primary.replace(/\s+/g, " ").replace(/"/g, "'").trim().slice(0, 100);
}

function formatToolResponseWithMeta(
  m: Message,
  meta: { name: string; summary: string } | undefined,
): string {
  const name = m.name || meta?.name || "tool";
  const commandAttr = meta?.summary ? ` command="${meta.summary}"` : "";
  return `<tool_response tool="${name}"${commandAttr}>\n${getMessageContent(m)}\n</tool_response>`;
}

export function formatToolResponse(m: Message, history: Message[]): string {
  let meta: { name: string; summary: string } | undefined;
  if (m.tool_call_id) {
    for (const msg of history) {
      if (msg.role !== "assistant" || !msg.tool_calls) continue;
      const call = msg.tool_calls.find((tc) => tc.id === m.tool_call_id);
      if (call) {
        meta = { name: call.function.name, summary: summarizeToolArguments(call.function.arguments) };
        break;
      }
    }
  }
  return formatToolResponseWithMeta(m, meta);
}

export function formatMessages(
  messages: Message[],
  tools?: ToolDef[],
  toolChoice?: ToolChoice,
  conversationId?: string,
  framingVariant?: string,
): string {
  const sections: string[] = [];
  if (conversationId) {
    sections.push(`<conversation_id>${conversationId}</conversation_id>`);
  }

  const specMap = tools ? buildSpecMap(tools) : null;
  const style = transcriptStyleForVariant(framingVariant ?? currentFramingVariant());
  if (tools && tools.length > 0 && toolChoice !== "none") {
    const framing = `${formatToolDefinitions(tools, framingVariant)}${formatToolChoiceInstruction(toolChoice)}`;
    sections.push(style.framingTag ? `<${style.framingTag}>\n${framing}\n</${style.framingTag}>` : framing);
  }

  const callMetaById = new Map<string, { name: string; summary: string }>();
  for (const message of messages) {
    if (message.role !== "assistant" || !message.tool_calls) continue;
    for (const call of message.tool_calls) {
      if (!callMetaById.has(call.id)) {
        callMetaById.set(call.id, {
          name: call.function.name,
          summary: summarizeToolArguments(call.function.arguments),
        });
      }
    }
  }

  for (const message of messages) {
    if (message.role === "assistant" && message.tool_calls && message.tool_calls.length > 0) {
      const renderedCalls = message.tool_calls
        .map((call) => {
          let argsObj: Record<string, unknown> = {};
          try {
            const parsed = typeof call.function.arguments === "string"
              ? JSON.parse(call.function.arguments || "{}")
              : (call.function.arguments ?? {});
            if (isPlainRecord(parsed)) argsObj = parsed;
          } catch {
            argsObj = {};
          }
          const fallbackProps: Record<string, { type?: string }> = {};
          for (const key of Object.keys(argsObj)) {
            Object.defineProperty(fallbackProps, key, {
              value: { type: "string" },
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
          const spec =
            specMap?.get(call.function.name) ??
            deriveFencedSpec({
              type: "function",
              function: {
                name: call.function.name,
                parameters: { properties: fallbackProps },
              },
            });
          return renderFencedCall(spec, argsObj);
        })
        .join("\n");
      const text = getMessageContent(message);
      sections.push(`<assistant>${text ? `\n${text}` : ""}\n${renderedCalls}\n</assistant>`);
    } else if (message.role === "tool") {
      const meta = message.tool_call_id ? callMetaById.get(message.tool_call_id) : undefined;
      sections.push(formatToolResponseWithMeta(message, meta));
    } else if (message.role === "system") {
      sections.push(`<${style.systemTag}>\n${getMessageContent(message)}\n</${style.systemTag}>`);
    } else {
      sections.push(`<${message.role}>\n${getMessageContent(message)}\n</${message.role}>`);
    }
  }

  return sections.join("\n\n");
}

export function fabricatedToolResponseAt(text: string, tools?: ToolDef[]): number {
  const index = text.search(SELF_FABRICATED_RESULT_RE);
  if (index < 0) return -1;
  const prefix = text.slice(0, index);
  const hadCall = tools && tools.length > 0 ? parseToolCalls(prefix, tools).hasToolCalls : ANY_FENCE_RE.test(prefix);
  return hadCall ? index : -1;
}

export function truncateAtFabricatedToolResponse(text: string, tools?: ToolDef[]): string {
  const index = fabricatedToolResponseAt(text, tools);
  return index < 0 ? text : text.slice(0, index).trimEnd();
}

function hasDocumentPreamble(preamble: string): boolean {
  return /^#{1,6}\s/m.test(preamble) || preamble.includes("```") || preamble.trim().length >= 200;
}

export function isProseDocument(parsed: ParseResult, text?: string, tools?: ToolDef[]): boolean {
  if (!parsed.hasToolCalls || parsed.toolCalls.length < 2) return false;
  if (text !== undefined && tools && tools.length > 0) {
    const firstFence = findFirstToolFence(text, buildSpecMap(tools));
    if (firstFence && !hasDocumentPreamble(text.slice(0, firstFence.start))) {
      return false;
    }
  }
  const prose = parsed.textContent ? parsed.textContent.trim() : "";
  const hasHeadings = /^#{1,6}\s/m.test(prose);
  return parsed.toolCalls.length >= 4 || hasHeadings || prose.length >= 300;
}

function buildParsedToolCall(name: string, rawArgs: unknown): ParsedToolCall {
  return {
    id: `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
    type: "function",
    function: {
      name,
      arguments: typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs ?? {}),
    },
  };
}

function isPureFenceCloserLine(text: string, lineStart: number, lineEnd: number): boolean {
  let start = lineStart;
  let end = lineEnd;
  if (end > start && text.charCodeAt(end - 1) === 0x0d) end--;
  while (start < end && (text.charCodeAt(start) === 0x20 || text.charCodeAt(start) === 0x09)) start++;
  while (end > start && (text.charCodeAt(end - 1) === 0x20 || text.charCodeAt(end - 1) === 0x09)) end--;
  return (
    end - start === 3 &&
    text.charCodeAt(start) === 0x60 &&
    text.charCodeAt(start + 1) === 0x60 &&
    text.charCodeAt(start + 2) === 0x60
  );
}

function scanFencedToolCallBlocks(text: string): BalancedObjectSpan[] {
  const spans: BalancedObjectSpan[] = [];
  const openerRe = /```tool_call[ \t]*\r?\n/g;
  let match: RegExpExecArray | null;

  while ((match = openerRe.exec(text)) !== null && spans.length < MAX_JSON_SCAN_OBJECTS) {
    const bodyStart = match.index + match[0].length;
    let cursor = bodyStart;
    let matchedEnd = -1;
    let bodyEnd = -1;

    while (cursor <= text.length) {
      const nl = text.indexOf("\n", cursor);
      const lineEnd = nl === -1 ? text.length : nl;
      if (isPureFenceCloserLine(text, cursor, lineEnd)) {
        bodyEnd = cursor;
        matchedEnd = lineEnd;
        break;
      }
      if (nl === -1) break;
      cursor = lineEnd + 1;
    }

    if (matchedEnd < 0 || bodyEnd < bodyStart) break;
    const rawBody = text.slice(bodyStart, bodyEnd).trim();
    spans.push({ start: match.index, end: matchedEnd, raw: rawBody });
    openerRe.lastIndex = matchedEnd;
  }

  return spans;
}

function stripMatchedSpans(text: string, spans: ReadonlyArray<{ start: number; end: number }>): string {
  const chunks: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) chunks.push(text.slice(cursor, span.start));
    if (span.end > cursor) cursor = span.end;
  }
  if (cursor < text.length) chunks.push(text.slice(cursor));
  return chunks.join("");
}

export function parseToolCalls(text: string, tools?: ToolDef[]): ParseResult {
  const specMap = tools && tools.length > 0 ? buildSpecMap(tools) : null;
  if (specMap) {
    const fenced = parseFencedToolCalls(text, specMap);
    if (fenced.calls.length > 0) {
      return {
        hasToolCalls: true,
        toolCalls: fenced.calls,
        textContent: unwrapLooseDirectives(fenced.leftover),
      };
    }
  }

  const resolveToolName = (raw: unknown): string | undefined => {
    if (typeof raw !== "string" || raw.length === 0) return undefined;
    return specMap?.get(raw)?.name ?? raw;
  };

  const calls: ParsedToolCall[] = [];
  const matchedSpans: Array<{ start: number; end: number }> = [];

  for (const candidate of scanBalancedJsonObjects(text, MAX_JSON_SCAN_OBJECTS)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate.raw);
    } catch {
      continue;
    }
    if (!isPlainRecord(parsed) || !isPlainRecord(parsed.arguments)) continue;
    const name = resolveToolName(parsed.tool);
    if (!name) continue;
    calls.push(buildParsedToolCall(name, parsed.arguments));
    matchedSpans.push({ start: candidate.start, end: candidate.end });
  }

  if (calls.length === 0) {
    for (const block of scanFencedToolCallBlocks(text)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(block.raw);
      } catch {
        continue;
      }
      if (!isPlainRecord(parsed)) continue;
      const name = resolveToolName(parsed.tool || parsed.name);
      if (!name) continue;
      calls.push(buildParsedToolCall(name, parsed.arguments));
      matchedSpans.push({ start: block.start, end: block.end });
    }
  }

  if (calls.length === 0) {
    return {
      hasToolCalls: false,
      toolCalls: [],
      textContent: unwrapLooseDirectives(text),
    };
  }

  const withoutCalls = stripMatchedSpans(text, matchedSpans);
  const cleaned = (unwrapLooseDirectives(withoutCalls) ?? "")
    .replace(/```(?:json|tool_call)?[ \t\r\n]*```/g, "")
    .replace(/```(?:json|tool_call)?/g, "")
    .trim();

  return {
    hasToolCalls: true,
    toolCalls: calls,
    textContent: cleaned || null,
  };
}

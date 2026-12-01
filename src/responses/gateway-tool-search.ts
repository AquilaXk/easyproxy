/**
 * Gateway-side `defer_loading` (`epx_tool_search`) emulation for non-Anthropic providers lacking
 * native deferred tool discovery.
 *
 * Uses static search tool catalogs for prefix-cache stability, Okapi BM25 (`k1=1.2, b=0.75`) +
 * `select:` exact matching + literal substring fallback for discovery, and bounded multi-turn
 * stream interception backed by `AdvisorRetention`.
 */
import { UNDECLARED_TOOL_CALL_ERROR_CODE } from "../lib/errors";
import { jsonStringPartsUtf8Bytes, jsonUtf8Bytes } from "../lib/json-byte-size";
import {
  isTranslatorBudgetExceededError,
  TRANSLATOR_MAX_CALL_ARGUMENT_BYTES,
  TranslatorBudgetExceededError,
} from "../lib/translator-budget";
import { AdvisorRetention } from "../server/responses/advisor-retention";
import { mergeUsage } from "../server/responses/empty-completion-guard";
import type {
  AdapterEvent,
  EpxAssistantMessage,
  EpxMessage,
  EpxParsedRequest,
  EpxProviderConfig,
  EpxProviderOpaqueToolCallMetadata,
  EpxTool,
  EpxToolResultMessage,
  EpxUsage,
} from "../types";
import { namespacedToolName, toolChoiceToolPredicate } from "../types";
import { assistantReplayContent } from "./assistant-replay";

export const GATEWAY_TOOL_SEARCH_TOOL_NAME = "epx_tool_search";
export const GATEWAY_TOOL_SEARCH_MAX_TURNS = 3;
export const GATEWAY_TOOL_SEARCH_DEFAULT_LIMIT = 5;
export const GATEWAY_TOOL_SEARCH_MAX_LIMIT = 20;
export const GATEWAY_TOOL_SEARCH_MAX_LISTED_TOOLS = 200;
export const GATEWAY_TOOL_SEARCH_MAX_DESC_CHARS = 120;
export const GATEWAY_TOOL_SEARCH_MAX_QUERY_BYTES = 512;
export const GATEWAY_TOOL_SEARCH_MAX_CATALOG = 512;

const BM25_K1 = 1.2;
const BM25_B = 0.75;
const MAX_LEG_TEXT_CHARS = 64 * 1024;
const MAX_LEG_THINKING_CHARS = 64 * 1024;
const MAX_DOC_TERMS = 128;

export interface GatewayToolSearchSession {
  wireName: string;
  deferred: EpxTool[];
  eager: EpxTool[];
  loaded: Set<string>;
  remainingTurns: number;
  buildActiveTools(includeSearch: boolean): EpxTool[];
  buildSearchTool(): EpxTool;
}

interface PendingToolSearchCall {
  id: string;
  name: string;
  argFragments: string[];
  argBytes: number;
  closed: boolean;
  providerMetadata?: EpxProviderOpaqueToolCallMetadata;
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function toolWireKey(tool: Pick<EpxTool, "namespace" | "name">): string {
  return namespacedToolName(tool.namespace, tool.name);
}

function isAsciiDigit(ch: number): boolean {
  return ch >= 0x30 && ch <= 0x39;
}

function isAsciiLower(ch: number): boolean {
  return ch >= 0x61 && ch <= 0x7a;
}

function isAsciiUpper(ch: number): boolean {
  return ch >= 0x41 && ch <= 0x5a;
}

function isAsciiAlnum(ch: number): boolean {
  return isAsciiDigit(ch) || isAsciiLower(ch) || isAsciiUpper(ch);
}

export function hasClientToolSearchDeclaration(tools: unknown): boolean {
  if (!Array.isArray(tools)) return false;
  for (const item of tools) {
    const entry = asPlainObject(item);
    if (!entry) continue;
    if (entry.type === "tool_search" && entry.execution !== "server") return true;
    if (entry.name === "ToolSearch") return true;
    if (entry.type === "function") {
      const fn = asPlainObject(entry.function);
      if (fn?.name === "ToolSearch") return true;
    }
  }
  return false;
}

export function hasAnyNonAnthropicGatewayToolSearchProvider(
  providers: Record<string, Pick<EpxProviderConfig, "adapter" | "gatewayToolSearch">> | undefined,
): boolean {
  if (!providers) return false;
  for (const provider of Object.values(providers)) {
    if (provider && provider.gatewayToolSearch === true && provider.adapter !== "anthropic") {
      return true;
    }
  }
  return false;
}

function requestDeclaresClientToolSearch(parsed: EpxParsedRequest): boolean {
  const rawObj = asPlainObject(parsed._rawBody);
  if (rawObj && hasClientToolSearchDeclaration(rawObj.tools)) return true;
  return Array.isArray(parsed.context.tools)
    && parsed.context.tools.some(tool => tool.name === "ToolSearch" && !tool.namespace);
}

export function isGatewayToolSearchCandidate(
  parsed: EpxParsedRequest,
  provider: Pick<EpxProviderConfig, "adapter" | "gatewayToolSearch">,
): boolean {
  if (provider.gatewayToolSearch !== true || provider.adapter === "anthropic") return false;
  if (parsed._compactionRequest || parsed._summaryProhibitsToolCalls) return false;
  if (parsed.options.toolChoice === "none" || parsed.previousResponseId) return false;

  const rawBody = asPlainObject(parsed._rawBody);
  if (rawBody && (rawBody.previous_response_id !== undefined || rawBody.conversation !== undefined)) {
    return false;
  }

  const tools = parsed.context.tools;
  if (!Array.isArray(tools) || tools.length === 0) return false;
  if (requestDeclaresClientToolSearch(parsed)) return false;
  return tools.some(tool => tool.deferLoading === true);
}

/**
 * Splits identifier strings (`snake_case`, `camelCase`, `dot.path`, kebab) in a single O(n) pass
 * into normalized lowercase search tokens up to `MAX_DOC_TERMS`.
 */
export function tokenizeToolSearchDocument(text: string): string[] {
  if (typeof text !== "string" || text.length === 0) return [];

  const tokens: string[] = [];
  let tokenBuf = "";
  let prevWasLowerOrDigit = false;

  const flushToken = (): boolean => {
    if (tokenBuf.length === 0) return true;
    tokens.push(tokenBuf.toLowerCase());
    tokenBuf = "";
    return tokens.length < MAX_DOC_TERMS;
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    if (!isAsciiAlnum(ch)) {
      if (!flushToken()) break;
      prevWasLowerOrDigit = false;
      continue;
    }

    if (isAsciiUpper(ch) && prevWasLowerOrDigit && tokenBuf.length > 0) {
      if (!flushToken()) break;
    }

    tokenBuf += text[i]!;
    prevWasLowerOrDigit = isAsciiLower(ch) || isAsciiDigit(ch);
  }

  if (tokens.length < MAX_DOC_TERMS) {
    flushToken();
  }
  return tokens;
}

function buildToolCorpusTokens(tool: EpxTool): string[] {
  const segments: string[] = [tool.name];
  if (tool.namespace) segments.push(tool.namespace);
  if (tool.description) segments.push(tool.description);

  const schemaObj = asPlainObject(tool.parameters);
  const props = asPlainObject(schemaObj?.properties);
  if (props) {
    const propKeys = Object.keys(props);
    for (let i = 0; i < propKeys.length && i < 32; i += 1) {
      segments.push(propKeys[i]!);
    }
  }
  return tokenizeToolSearchDocument(segments.join(" "));
}

function parseSearchToolArguments(rawArgs: string): { query: string; limit: number } {
  const trimmed = rawArgs.trim();
  if (trimmed.length === 0) {
    return { query: "", limit: GATEWAY_TOOL_SEARCH_DEFAULT_LIMIT };
  }
  try {
    const parsed = asPlainObject(JSON.parse(trimmed));
    if (!parsed) return { query: "", limit: GATEWAY_TOOL_SEARCH_DEFAULT_LIMIT };

    let query = typeof parsed.query === "string" ? parsed.query.trim() : "";
    if (Buffer.byteLength(query, "utf8") > GATEWAY_TOOL_SEARCH_MAX_QUERY_BYTES) {
      query = query.slice(0, GATEWAY_TOOL_SEARCH_MAX_QUERY_BYTES);
    }
    const rawLimit = typeof parsed.limit === "number" && Number.isFinite(parsed.limit)
      ? Math.trunc(parsed.limit)
      : GATEWAY_TOOL_SEARCH_DEFAULT_LIMIT;
    const limit = Math.max(1, Math.min(GATEWAY_TOOL_SEARCH_MAX_LIMIT, rawLimit));
    return { query, limit };
  } catch {
    return { query: "", limit: GATEWAY_TOOL_SEARCH_DEFAULT_LIMIT };
  }
}

function matchExactSelectClause(
  tools: readonly EpxTool[],
  rawNamesList: string,
  limit: number,
): EpxTool[] {
  const selected: EpxTool[] = [];
  const seenKeys = new Set<string>();
  for (const part of rawNamesList.split(",")) {
    const target = part.trim();
    if (!target) continue;
    const found = tools.find(tool => toolWireKey(tool) === target || tool.name === target);
    if (found) {
      const key = toolWireKey(found);
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        selected.push(found);
      }
    }
    if (selected.length >= limit) break;
  }
  return selected;
}

function rankToolsWithOkapiBm25(
  tools: readonly EpxTool[],
  queryTerms: readonly string[],
  limit: number,
): EpxTool[] {
  const tokenizedDocs = tools.map(buildToolCorpusTokens);
  const totalTermCount = tokenizedDocs.reduce((acc, doc) => acc + doc.length, 0);
  const avgDocLen = Math.max(1, totalTermCount / tokenizedDocs.length);

  const docFrequencies = new Map<string, number>();
  for (const doc of tokenizedDocs) {
    const uniqueDocTerms = new Set(doc);
    for (const term of uniqueDocTerms) {
      docFrequencies.set(term, (docFrequencies.get(term) ?? 0) + 1);
    }
  }

  const corpusSize = tokenizedDocs.length;
  const ranked: Array<{ tool: EpxTool; score: number }> = [];

  for (let i = 0; i < tools.length; i += 1) {
    const doc = tokenizedDocs[i]!;
    if (doc.length === 0) continue;

    const termFreqs = new Map<string, number>();
    for (const term of doc) {
      termFreqs.set(term, (termFreqs.get(term) ?? 0) + 1);
    }

    let docScore = 0;
    const lengthNorm = 1 - BM25_B + BM25_B * (doc.length / avgDocLen);
    for (const qTerm of queryTerms) {
      const tf = termFreqs.get(qTerm) ?? 0;
      if (tf === 0) continue;
      const df = docFrequencies.get(qTerm) ?? 0;
      const idf = Math.log((corpusSize - df + 0.5) / (df + 0.5) + 1);
      docScore += idf * ((tf * (BM25_K1 + 1)) / (tf + BM25_K1 * lengthNorm));
    }

    if (docScore > 0) {
      ranked.push({ tool: tools[i]!, score: docScore });
    }
  }

  if (ranked.length === 0) return [];
  ranked.sort((a, b) => b.score - a.score || toolWireKey(a.tool).localeCompare(toolWireKey(b.tool)));
  return ranked.slice(0, limit).map(item => item.tool);
}

/**
 * Discovers deferred tools using `"select:a,b"` exact matching, Okapi BM25 ranking (`k1=1.2,
 * b=0.75`), or a literal case-insensitive substring scan.
 */
export function searchDeferredTools(
  tools: readonly EpxTool[],
  rawQuery: string,
  limit = GATEWAY_TOOL_SEARCH_DEFAULT_LIMIT,
): EpxTool[] {
  const query = rawQuery.trim().slice(0, GATEWAY_TOOL_SEARCH_MAX_QUERY_BYTES);
  const cappedLimit = Math.max(1, Math.min(GATEWAY_TOOL_SEARCH_MAX_LIMIT, Math.trunc(limit)));
  if (query.length === 0 || tools.length === 0) return [];

  if (query.slice(0, 7).toLowerCase() === "select:") {
    return matchExactSelectClause(tools, query.slice(7), cappedLimit);
  }

  const queryTerms = tokenizeToolSearchDocument(query);
  if (queryTerms.length > 0) {
    const bm25Hits = rankToolsWithOkapiBm25(tools, queryTerms, cappedLimit);
    if (bm25Hits.length > 0) return bm25Hits;
  }

  const needle = query.toLowerCase();
  const literalMatches: EpxTool[] = [];
  for (const tool of tools) {
    const wireName = toolWireKey(tool).toLowerCase();
    const desc = (tool.description ?? "").toLowerCase();
    if (wireName.includes(needle) || desc.includes(needle)) {
      literalMatches.push(tool);
      if (literalMatches.length >= cappedLimit) break;
    }
  }
  return literalMatches;
}

function allocateSearchWireName(existingTools: readonly EpxTool[]): string {
  const existingNames = new Set(existingTools.map(toolWireKey));
  if (!existingNames.has(GATEWAY_TOOL_SEARCH_TOOL_NAME)) {
    return GATEWAY_TOOL_SEARCH_TOOL_NAME;
  }
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${GATEWAY_TOOL_SEARCH_TOOL_NAME}_${suffix}`;
    if (!existingNames.has(candidate)) return candidate;
  }
}

function withoutDeferFlag(tool: EpxTool): EpxTool {
  if (!tool.deferLoading) return tool;
  const { deferLoading: _omitted, ...clean } = tool;
  return clean;
}

function buildStaticSearchDeclaration(wireName: string, deferredCatalog: readonly EpxTool[]): EpxTool {
  const descriptionLines: string[] = [
    "Search deferred tools that are available on this request and load matching schemas for subsequent calls.",
    'Pass descriptive keywords (query) or "select:<name1>,<name2>" to load tools by exact name.',
    "Available deferred tools:",
  ];

  const listedLimit = Math.min(deferredCatalog.length, GATEWAY_TOOL_SEARCH_MAX_LISTED_TOOLS);
  for (let i = 0; i < listedLimit; i += 1) {
    const tool = deferredCatalog[i]!;
    const compactDesc = (tool.description ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, GATEWAY_TOOL_SEARCH_MAX_DESC_CHARS);
    const key = toolWireKey(tool);
    descriptionLines.push(compactDesc ? `- ${key}: ${compactDesc}` : `- ${key}`);
  }
  if (deferredCatalog.length > GATEWAY_TOOL_SEARCH_MAX_LISTED_TOOLS) {
    descriptionLines.push(`- ... and ${deferredCatalog.length - GATEWAY_TOOL_SEARCH_MAX_LISTED_TOOLS} more`);
  }

  return {
    name: wireName,
    description: descriptionLines.join("\n"),
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords or select:<tool_names> query." },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: GATEWAY_TOOL_SEARCH_MAX_LIMIT,
          description: "Max tools to load (default 5).",
        },
      },
      required: ["query"],
    },
    gatewayToolSearch: true,
  };
}

function createSearchSession(parsed: EpxParsedRequest): GatewayToolSearchSession | null {
  const allTools = parsed.context.tools ?? [];
  if (allTools.length === 0) return null;

  const eager: EpxTool[] = [];
  const deferred: EpxTool[] = [];

  for (const tool of allTools) {
    if (tool.toolSearch) continue;
    if (tool.deferLoading === true && deferred.length < GATEWAY_TOOL_SEARCH_MAX_CATALOG) {
      deferred.push(tool);
    } else {
      eager.push(withoutDeferFlag(tool));
    }
  }
  if (deferred.length === 0) return null;

  const loaded = new Set<string>();
  const deferredMap = new Map<string, EpxTool>();
  for (const tool of deferred) {
    deferredMap.set(toolWireKey(tool), withoutDeferFlag(tool));
  }

  for (const msg of parsed.context.messages) {
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (part.type !== "toolCall" || typeof part.name !== "string") continue;
      const wireKey = namespacedToolName(part.namespace, part.name);
      if (deferredMap.has(wireKey)) {
        loaded.add(wireKey);
      } else if (part.namespace === undefined && deferredMap.has(part.name)) {
        loaded.add(part.name);
      }
    }
  }

  const choice = parsed.options.toolChoice;
  if (choice && typeof choice === "object") {
    const isChosen = toolChoiceToolPredicate(choice, deferred);
    for (const tool of deferred) {
      if (isChosen(tool)) loaded.add(toolWireKey(tool));
    }
  }

  const wireName = allocateSearchWireName(allTools);
  const staticTool = buildStaticSearchDeclaration(wireName, deferred);

  const session: GatewayToolSearchSession = {
    wireName,
    deferred,
    eager,
    loaded,
    remainingTurns: GATEWAY_TOOL_SEARCH_MAX_TURNS,
    buildSearchTool(): EpxTool {
      return staticTool;
    },
    buildActiveTools(includeSearch: boolean): EpxTool[] {
      const active: EpxTool[] = [...eager];
      if (includeSearch && deferredMap.size > 0 && session.remainingTurns > 0) {
        active.push(staticTool);
      }
      for (const key of loaded) {
        const unlocked = deferredMap.get(key);
        if (unlocked) active.push(unlocked);
      }
      return active;
    },
  };

  return session;
}

function buildContinuationTurnMessages(
  session: GatewayToolSearchSession,
  legEvents: readonly AdapterEvent[],
  searchCalls: readonly PendingToolSearchCall[],
  retention: AdvisorRetention,
  priorMessages: readonly EpxMessage[],
): EpxMessage[] {
  const nowMs = Date.now();
  const assistantContent = assistantReplayContent(legEvents);
  const results: EpxToolResultMessage[] = [];

  for (const call of searchCalls) {
    const parsedArgs = parseSearchToolArguments(call.argFragments.join(""));
    const hits = searchDeferredTools(session.deferred, parsedArgs.query, parsedArgs.limit);
    for (const hit of hits) {
      session.loaded.add(toolWireKey(hit));
    }

    assistantContent.push({
      type: "toolCall",
      id: call.id,
      name: call.name,
      arguments: parsedArgs.query ? { query: parsedArgs.query, limit: parsedArgs.limit } : {},
      ...(call.providerMetadata ? { providerMetadata: call.providerMetadata } : {}),
    });

    const summaryRows = hits.map(hit => ({
      name: toolWireKey(hit),
      description: hit.description,
    }));
    const payloadJson = JSON.stringify({
      loaded_tools: summaryRows,
      loaded_count: summaryRows.length,
      remaining_search_turns: session.remainingTurns,
    });

    results.push({
      role: "toolResult",
      toolCallId: call.id,
      toolName: session.wireName,
      content: payloadJson,
      isError: false,
      timestamp: nowMs,
    });
  }

  const nextMessages: EpxMessage[] = [...priorMessages];
  if (assistantContent.length > 0) {
    const assistantMsg: EpxAssistantMessage = {
      role: "assistant",
      content: assistantContent,
      timestamp: nowMs,
    };
    nextMessages.push(assistantMsg);
  }
  for (const tr of results) {
    retention.history(jsonUtf8Bytes(tr.content) + jsonUtf8Bytes(tr.toolCallId) + 256, () => tr);
    nextMessages.push(tr);
  }
  return nextMessages;
}

function buildSearchStreamGuard(
  session: GatewayToolSearchSession,
): NonNullable<EpxParsedRequest["_gatewayToolSearchGuard"]> {
  return async function* interceptGatewayToolSearchStream(options): AsyncGenerator<AdapterEvent> {
    let activeRequest = options.parsed;
    let stream = options.firstEvents;
    let totalUsage: EpxUsage | undefined;
    const retention = new AdvisorRetention(options.translatorBudget);

    try {
      for (;;) {
        const heldCalls: PendingToolSearchCall[] = [];
        const bufferedLegEvents: AdapterEvent[] = [];
        let legTextChars = 0;
        let legThinkingChars = 0;
        let currentCall: PendingToolSearchCall | null = null;
        let suppressingSearchCall = false;
        let sawNonSearchTool = false;
        let sawIncompleteCall = false;
        let reachedDone = false;
        let doneEvent: Extract<AdapterEvent, { type: "done" }> | undefined;

        for await (const event of stream) {
          if (event.type === "tool_call_start") {
            const isSearch = event.name === session.wireName;
            if (currentCall) {
              heldCalls.push(currentCall);
              currentCall = null;
            }
            suppressingSearchCall = isSearch;

            if (!isSearch) {
              sawNonSearchTool = true;
              heldCalls.length = 0;
              bufferedLegEvents.length = 0;
              retention.releaseLeg();
            } else {
              if (!sawNonSearchTool) {
                retention.retain(event, true);
                currentCall = {
                  id: event.id,
                  name: event.name,
                  argFragments: [],
                  argBytes: 0,
                  closed: false,
                  ...(event.providerMetadata ? { providerMetadata: event.providerMetadata } : {}),
                };
              }
              continue;
            }
          } else if (event.type === "tool_call_delta") {
            if (currentCall) {
              const deltaBytes = jsonStringPartsUtf8Bytes([event.arguments], TRANSLATOR_MAX_CALL_ARGUMENT_BYTES + 2) - 2;
              if (deltaBytes > TRANSLATOR_MAX_CALL_ARGUMENT_BYTES - currentCall.argBytes) {
                throw new TranslatorBudgetExceededError("tool_args", TRANSLATOR_MAX_CALL_ARGUMENT_BYTES);
              }
              retention.retain(event);
              currentCall.argBytes += deltaBytes;
              currentCall.argFragments.push(event.arguments);
            }
            if (suppressingSearchCall) continue;
          } else if (event.type === "tool_call_end") {
            if (event.incomplete === true) sawIncompleteCall = true;
            if (currentCall) {
              retention.retain(event);
              currentCall.closed = !event.incomplete;
              if (currentCall.name === session.wireName) heldCalls.push(currentCall);
              currentCall = null;
            }
            if (suppressingSearchCall) {
              suppressingSearchCall = false;
              continue;
            }
          } else if (event.type === "done") {
            if (!sawNonSearchTool) retention.retain(event);
            if (currentCall) {
              heldCalls.push(currentCall);
              currentCall = null;
            }
            doneEvent = event;
            reachedDone = true;
            break;
          } else if (event.type === "incomplete" || event.type === "error") {
            currentCall = null;
            totalUsage = mergeUsage(totalUsage, event.usage);
            yield totalUsage ? { ...event, usage: totalUsage } : event;
            return;
          } else if (event.type === "text_delta") {
            legTextChars += event.text.length;
            if (!sawNonSearchTool && event.text !== "" && legTextChars <= MAX_LEG_TEXT_CHARS) {
              retention.retain(event, false, false);
              bufferedLegEvents.push(event);
            }
          } else if (event.type === "thinking_delta") {
            legThinkingChars += event.thinking.length;
            if (!sawNonSearchTool && event.thinking !== "" && legThinkingChars <= MAX_LEG_THINKING_CHARS) {
              retention.retain(event, false, false);
              bufferedLegEvents.push(event);
            }
          } else if (event.type === "thinking_signature" || event.type === "redacted_thinking") {
            if (!sawNonSearchTool) {
              retention.retain(event);
              bufferedLegEvents.push(event);
            }
          }

          yield event;
        }

        const completedSearchCalls = heldCalls.filter(call => call.name === session.wireName && call.closed);
        const canContinueSearch = reachedDone
          && doneEvent?.stopReason !== "max_tokens"
          && doneEvent?.stopReason !== "content_filter"
          && completedSearchCalls.length > 0
          && !sawNonSearchTool
          && !sawIncompleteCall;

        if (!canContinueSearch) {
          if (doneEvent) {
            totalUsage = mergeUsage(totalUsage, doneEvent.usage);
            yield totalUsage ? { ...doneEvent, usage: totalUsage } : doneEvent;
          }
          return;
        }

        totalUsage = mergeUsage(totalUsage, doneEvent?.usage);
        if (session.remainingTurns <= 0) {
          yield {
            type: "error",
            status: 502,
            errorType: "upstream_error",
            code: UNDECLARED_TOOL_CALL_ERROR_CODE,
            message: `gateway tool search exceeded ${GATEWAY_TOOL_SEARCH_MAX_TURNS} turns`,
            ...(totalUsage ? { usage: totalUsage } : {}),
          };
          return;
        }

        session.remainingTurns -= 1;
        const nextMessages = buildContinuationTurnMessages(
          session,
          bufferedLegEvents,
          completedSearchCalls,
          retention,
          activeRequest.context.messages,
        );
        const nextTools = session.buildActiveTools(session.remainingTurns > 0);
        const existingChoice = activeRequest.options.toolChoice;
        const mustResetChoice =
          (typeof existingChoice === "object"
            && existingChoice !== null
            && "name" in existingChoice
            && existingChoice.name === session.wireName)
          || (existingChoice === "required" && nextTools.length === 0);

        activeRequest = {
          ...activeRequest,
          context: {
            ...activeRequest.context,
            messages: nextMessages,
            tools: nextTools,
          },
          options: mustResetChoice ? { ...activeRequest.options, toolChoice: "auto" } : activeRequest.options,
        };

        heldCalls.length = 0;
        bufferedLegEvents.length = 0;
        currentCall = null;
        doneEvent = undefined;
        retention.releaseLeg();
        yield { type: "assistant_boundary" };

        try {
          stream = await options.continuation(activeRequest);
        } catch (err) {
          if (isTranslatorBudgetExceededError(err)) throw err;
          yield {
            type: "error",
            message: err instanceof Error ? err.message : String(err),
            ...(totalUsage ? { usage: totalUsage } : {}),
          };
          return;
        }
      }
    } catch (err) {
      if (!isTranslatorBudgetExceededError(err)) throw err;
      yield {
        type: "error",
        status: 502,
        errorType: "upstream_error",
        code: "translation_buffer_limit",
        message: "upstream translation buffer exceeded the safe limit",
        ...(totalUsage ? { usage: totalUsage } : {}),
      };
    } finally {
      retention.release();
    }
  };
}

function collectRawResponsesTools(rawBody: unknown): Map<string, Record<string, unknown>> {
  const index = new Map<string, Record<string, unknown>>();
  const rawObj = asPlainObject(rawBody);
  if (!rawObj || !Array.isArray(rawObj.tools)) return index;

  const stripDefer = (entry: Record<string, unknown>, wireName?: string): Record<string, unknown> => {
    const { defer_loading: _dropped, ...clean } = entry;
    return wireName ? { ...clean, name: wireName } : clean;
  };

  for (const rawEntry of rawObj.tools) {
    const entry = asPlainObject(rawEntry);
    if (!entry) continue;
    if (entry.type === "namespace" && typeof entry.name === "string" && Array.isArray(entry.tools)) {
      for (const rawChild of entry.tools) {
        const child = asPlainObject(rawChild);
        if (!child || typeof child.name !== "string") continue;
        const wireKey = entry.name === "functions"
          ? child.name
          : namespacedToolName(entry.name, child.name);
        if (!index.has(wireKey)) {
          index.set(wireKey, stripDefer(child, wireKey));
        }
      }
      continue;
    }
    if (typeof entry.name === "string" && !index.has(entry.name)) {
      index.set(entry.name, stripDefer(entry));
    }
  }
  return index;
}

function encodeResponsesTool(
  tool: EpxTool,
  rawToolsByKey: ReadonlyMap<string, Record<string, unknown>>,
): Record<string, unknown> {
  if (tool.gatewayToolSearch) {
    return {
      type: "function",
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    };
  }
  const key = toolWireKey(tool);
  const rawMatch = rawToolsByKey.get(key);
  if (rawMatch) return rawMatch;
  if (tool.webSearch) return { type: "web_search" };
  return {
    type: "function",
    name: key,
    ...(tool.description ? { description: tool.description } : {}),
    parameters: tool.parameters,
    ...(tool.strict !== undefined ? { strict: tool.strict } : {}),
  };
}

function buildResponsesBodyProjector(
  initialParsed: EpxParsedRequest,
): NonNullable<EpxParsedRequest["_gatewayToolSearchProjectBody"]> {
  const initialMsgCount = initialParsed.context.messages.length;
  const rawToolsByKey = collectRawResponsesTools(initialParsed._rawBody);

  return function projectGatewayToolSearchResponsesBody(outBody, currentParsed) {
    const bodyObj = asPlainObject(outBody);
    if (!bodyObj) return outBody;

    const tools = (currentParsed.context.tools ?? []).map(t => encodeResponsesTool(t, rawToolsByKey));
    const appendedMessages = currentParsed.context.messages.slice(initialMsgCount);
    let nextInput: unknown[] | undefined;

    if (appendedMessages.length > 0) {
      nextInput = Array.isArray(bodyObj.input)
        ? [...bodyObj.input]
        : typeof bodyObj.input === "string" && bodyObj.input.length > 0
          ? [{ type: "message", role: "user", content: [{ type: "input_text", text: bodyObj.input }] }]
          : [];

      for (const msg of appendedMessages) {
        if (msg.role === "assistant" && Array.isArray(msg.content)) {
          const textParts: Array<{ type: "output_text"; text: string }> = [];
          for (const part of msg.content) {
            if (part.type === "text" && part.text.length > 0) {
              textParts.push({ type: "output_text", text: part.text });
            }
          }
          if (textParts.length > 0) {
            nextInput.push({ type: "message", role: "assistant", content: textParts });
          }
          for (const part of msg.content) {
            if (part.type === "toolCall") {
              nextInput.push({
                type: "function_call",
                call_id: part.id,
                name: toolWireKey(part),
                arguments: JSON.stringify(part.arguments ?? {}),
              });
            }
          }
        } else if (msg.role === "toolResult") {
          nextInput.push({
            type: "function_call_output",
            call_id: msg.toolCallId,
            output: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content),
          });
        }
      }
    }

    const resetChoice = appendedMessages.length > 0
      && currentParsed.options.toolChoice === "auto"
      && bodyObj.tool_choice !== undefined
      && bodyObj.tool_choice !== "auto";

    return {
      ...bodyObj,
      tools,
      ...(nextInput ? { input: nextInput } : {}),
      ...(resetChoice ? { tool_choice: "auto" } : {}),
    };
  };
}

/**
 * Installs `epx_tool_search` deferred tool emulation onto `parsed` in place when eligible.
 */
export function installGatewayToolSearchEmulation(
  parsed: EpxParsedRequest,
  provider: Pick<EpxProviderConfig, "adapter" | "gatewayToolSearch">,
): boolean {
  if (!isGatewayToolSearchCandidate(parsed, provider)) return false;
  const session = createSearchSession(parsed);
  if (!session) return false;
  parsed.context = {
    ...parsed.context,
    tools: session.buildActiveTools(true),
  };
  parsed._gatewayToolSearchGuard = buildSearchStreamGuard(session);
  parsed._gatewayToolSearchProjectBody = buildResponsesBodyProjector(parsed);
  return true;
}

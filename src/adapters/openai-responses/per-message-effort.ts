/**
 * OpenAI Responses cache-preserving per-message reasoning effort injector using stable
 * `configuration_update` timeline items inside a bounded session LRU store.
 */
import { createHmac, randomBytes } from "node:crypto";
import { isOpenAiOperatedResponsesDestination } from "../../providers/openai-tiers";
import type { EpxParsedRequest, EpxProviderConfig } from "../../types";
import type { IncomingMeta } from "../base";
import { destinationHostOfUrl, isConfigurationUpdateUnsupportedMemoized } from "./config-update-fallback";
import { isPlainObject } from "./internal";

const HMAC_SECRET = randomBytes(32);

export const MAX_OPENAI_EFFORT_SESSIONS = 128;
export const MAX_OPENAI_EFFORT_TRANSITIONS = 64;
export const OPENAI_EFFORT_SESSION_TTL_MS = 60 * 60 * 1000;

export interface ConfigurationUpdateItem {
  type: "configuration_update";
  reasoning: { effort: string };
}

export interface OpenAIEffortTransition {
  index: number;
  anchor: string;
  effort: string;
}

export interface OpenAIEffortControlState {
  sessionId: string;
  baseEffort: string | undefined;
  currentEffort: string | undefined;
  transitions: OpenAIEffortTransition[];
  updatedAt: number;
}

export interface OpenAIPerMessageEffortBuild {
  provider: EpxProviderConfig;
  parsed: EpxParsedRequest;
  incoming?: IncomingMeta;
  body: Record<string, unknown>;
  url: string;
  now?: number;
}

const sessionStore = new Map<string, OpenAIEffortControlState>();

export function resetOpenAIEffortControlStoreForTests(): void {
  sessionStore.clear();
}

export function openAIEffortControlStoreSizeForTests(): number {
  return sessionStore.size;
}

function digestScopeValue(value: string): string {
  return createHmac("sha256", HMAC_SECRET).update(value).digest("hex").slice(0, 32);
}

function evictExpiredSessions(now: number): void {
  for (const [key, entry] of sessionStore) {
    if (now - entry.updatedAt > OPENAI_EFFORT_SESSION_TTL_MS) {
      sessionStore.delete(key);
    }
  }
}

function acquireSessionState(scopeKey: string, now: number): OpenAIEffortControlState {
  evictExpiredSessions(now);
  const existing = sessionStore.get(scopeKey);
  if (existing) {
    sessionStore.delete(scopeKey);
    existing.updatedAt = now;
    sessionStore.set(scopeKey, existing);
    return existing;
  }

  const created: OpenAIEffortControlState = {
    sessionId: scopeKey,
    baseEffort: undefined,
    currentEffort: undefined,
    transitions: [],
    updatedAt: now,
  };
  sessionStore.set(scopeKey, created);
  while (sessionStore.size > MAX_OPENAI_EFFORT_SESSIONS) {
    const lruKey = sessionStore.keys().next().value;
    if (lruKey === undefined) break;
    sessionStore.delete(lruKey);
  }
  return created;
}

function clearTransitionHistory(state: OpenAIEffortControlState): void {
  state.baseEffort = undefined;
  state.currentEffort = undefined;
  state.transitions = [];
}

function computePrecedingAnchor(input: readonly unknown[], index: number): string {
  if (index <= 0) return "";
  const predecessor = input[index - 1];
  if (!isPlainObject(predecessor)) return "";
  const { id: _id, status: _status, ...invariantFields } = predecessor;
  return digestScopeValue(JSON.stringify(invariantFields));
}

function validateHistoryAnchors(state: OpenAIEffortControlState, input: readonly unknown[]): void {
  for (const step of state.transitions) {
    if (step.index > input.length || step.anchor !== computePrecedingAnchor(input, step.index)) {
      clearTransitionHistory(state);
      return;
    }
  }
}

function priorEffortAtIndex(state: OpenAIEffortControlState, index: number): string | undefined {
  let activeEffort = state.baseEffort;
  let activePos = -1;
  for (const step of state.transitions) {
    if (step.index < index && step.index > activePos) {
      activeEffort = step.effort;
      activePos = step.index;
    }
  }
  return activeEffort;
}

/**
 * Maintains stable prefix `reasoning.effort` while splicing `configuration_update` items at effort
 * transition boundaries inside `input`.
 */
export function planStableOpenAIEffort(
  state: OpenAIEffortControlState,
  input: Array<unknown>,
  requested: string,
): string {
  validateHistoryAnchors(state, input);
  if (state.baseEffort === undefined) {
    state.baseEffort = requested;
    state.currentEffort = requested;
    return requested;
  }

  if (state.currentEffort !== requested) {
    const tail = input[input.length - 1];
    const insertIndex = isPlainObject(tail) && tail.role === "user" ? input.length - 1 : input.length;
    const matchAtSlot = state.transitions.find(step => step.index === insertIndex);

    if (matchAtSlot) {
      matchAtSlot.effort = requested;
    } else if (state.transitions.length < MAX_OPENAI_EFFORT_TRANSITIONS) {
      state.transitions.push({
        index: insertIndex,
        anchor: computePrecedingAnchor(input, insertIndex),
        effort: requested,
      });
    } else {
      clearTransitionHistory(state);
      state.baseEffort = requested;
      state.currentEffort = requested;
      return requested;
    }

    if (requested === priorEffortAtIndex(state, insertIndex)) {
      state.transitions = state.transitions.filter(step => step.index !== insertIndex);
    }
    state.currentEffort = requested;
  }

  state.transitions.sort((a, b) => a.index - b.index);
  let shift = 0;
  for (const step of state.transitions) {
    input.splice(step.index + shift, 0, {
      type: "configuration_update",
      reasoning: { effort: step.effort },
    } satisfies ConfigurationUpdateItem);
    shift += 1;
  }
  return state.baseEffort;
}

function resolveSessionToken(
  parsed: EpxParsedRequest,
  body: Record<string, unknown>,
  incoming?: IncomingMeta,
): string | undefined {
  const internalThread = parsed._codexOwnThreadId?.trim() || parsed._clientThreadId?.trim();
  if (internalThread) return internalThread;

  const headerThread = incoming?.headers?.get("session_id")?.trim()
    || incoming?.headers?.get("x-claude-code-session-id")?.trim()
    || incoming?.headers?.get("thread-id")?.trim();
  if (headerThread) return headerThread;

  if (typeof body.prompt_cache_key === "string") {
    const trimmed = body.prompt_cache_key.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

export function applyOpenAIResponsesPerMessageEffort(
  build: OpenAIPerMessageEffortBuild,
): Record<string, unknown> {
  const { provider, parsed, incoming, body, url, now = Date.now() } = build;
  if (provider.perMessageEffort !== true || !isOpenAiOperatedResponsesDestination(provider)) return body;
  if (parsed._compactionRequest === true || parsed._stripConfigurationUpdateItems === true) return body;

  const host = destinationHostOfUrl(url);
  if (isConfigurationUpdateUnsupportedMemoized(host, parsed.modelId, now)) return body;
  if (typeof body.previous_response_id === "string" && body.previous_response_id.trim()) return body;
  if (!Array.isArray(body.input) || !isPlainObject(body.reasoning) || typeof body.reasoning.effort !== "string") {
    return body;
  }

  const requestedEffort = body.reasoning.effort.trim();
  if (!requestedEffort) return body;
  if (body.input.some(item => isPlainObject(item) && item.type === "configuration_update")) return body;

  const sessionToken = resolveSessionToken(parsed, body, incoming);
  if (!sessionToken) return body;

  const keyHash = typeof provider.apiKey === "string" && provider.apiKey
    ? digestScopeValue(provider.apiKey)
    : "";
  const modelLabel = typeof body.model === "string" ? body.model : parsed.modelId;
  const scopeKey = digestScopeValue(JSON.stringify([
    sessionToken,
    incoming?.providerName ?? "",
    host ?? "",
    modelLabel,
    provider.authMode ?? "key",
    keyHash,
  ]));

  const state = acquireSessionState(scopeKey, now);
  if (parsed._codexNewHistory === true) {
    clearTransitionHistory(state);
  }

  const nextInput = [...body.input];
  const baseEffort = planStableOpenAIEffort(state, nextInput, requestedEffort);
  if (nextInput.length === body.input.length && baseEffort === requestedEffort) {
    return body;
  }

  return {
    ...body,
    input: nextInput,
    reasoning: { ...body.reasoning, effort: baseEffort },
  };
}

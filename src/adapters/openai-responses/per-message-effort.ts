/**
 * OpenAI Responses cache-preserving per-message reasoning effort injector using stable
 * `configuration_update` timeline items inside a bounded LRU session tracker.
 */
import { createHmac, randomBytes } from "node:crypto";
import { isOpenAiOperatedResponsesDestination } from "../../providers/openai-tiers";
import type { EpxParsedRequest, EpxProviderConfig } from "../../types";
import type { IncomingMeta } from "../base";
import { destinationHostOfUrl, isConfigurationUpdateUnsupportedMemoized } from "./config-update-fallback";
import { isPlainObject } from "./internal";
import { compareCodeUnits } from "../../lib/code-unit-order.mjs";

export const MAX_OPENAI_EFFORT_SESSIONS = 128;
export const MAX_OPENAI_EFFORT_TRANSITIONS = 64;
export const OPENAI_EFFORT_SESSION_TTL_MS = 60 * 60 * 1000;

const MAX_ANCHOR_JSON_DEPTH = 32;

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

class OpenAIEffortSessionTracker {
  private readonly secret = randomBytes(32);
  private readonly store = new Map<string, OpenAIEffortControlState>();

  get size(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }

  digest(value: string): string {
    return createHmac("sha256", this.secret).update(value).digest("hex").slice(0, 32);
  }

  acquire(scopeKey: string, now: number): OpenAIEffortControlState {
    for (const [key, entry] of this.store) {
      if (now >= entry.updatedAt && now - entry.updatedAt > OPENAI_EFFORT_SESSION_TTL_MS) {
        this.store.delete(key);
      }
    }

    const existing = this.store.get(scopeKey);
    if (existing) {
      this.store.delete(scopeKey);
      existing.updatedAt = now;
      this.store.set(scopeKey, existing);
      return existing;
    }

    const fresh: OpenAIEffortControlState = {
      sessionId: scopeKey,
      baseEffort: undefined,
      currentEffort: undefined,
      transitions: [],
      updatedAt: now,
    };
    this.store.set(scopeKey, fresh);
    while (this.store.size > MAX_OPENAI_EFFORT_SESSIONS) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      this.store.delete(oldestKey);
    }
    return fresh;
  }
}

const sessionTracker = new OpenAIEffortSessionTracker();

export function resetOpenAIEffortControlStoreForTests(): void {
  sessionTracker.clear();
}

export function openAIEffortControlStoreSizeForTests(): number {
  return sessionTracker.size;
}

function serializeCanonicalItem(value: unknown, depth = 0): string {
  if (depth > MAX_ANCHOR_JSON_DEPTH) return '"__depth_cap__"';
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => serializeCanonicalItem(item, depth + 1)).join(",")}]`;
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec)
    .filter(k => !(depth === 0 && (k === "id" || k === "status")))
    .sort(compareCodeUnits);
  const pairs: string[] = [];
  for (const key of keys) {
    if (rec[key] === undefined) continue;
    pairs.push(`${JSON.stringify(key)}:${serializeCanonicalItem(rec[key], depth + 1)}`);
  }
  return `{${pairs.join(",")}}`;
}

function anchorBeforeIndex(input: readonly unknown[], index: number): string {
  if (index <= 0) return "";
  const prevItem = input[index - 1];
  if (!isPlainObject(prevItem)) return "";
  return sessionTracker.digest(serializeCanonicalItem(prevItem));
}

function resetControlState(state: OpenAIEffortControlState): void {
  state.baseEffort = undefined;
  state.currentEffort = undefined;
  state.transitions = [];
}

function verifyAnchoredHistory(state: OpenAIEffortControlState, input: readonly unknown[]): boolean {
  for (const transition of state.transitions) {
    if (transition.index > input.length) return false;
    if (transition.anchor !== anchorBeforeIndex(input, transition.index)) return false;
  }
  return true;
}

function effortActiveBeforeIndex(state: OpenAIEffortControlState, targetIndex: number): string | undefined {
  let effective = state.baseEffort;
  let effectivePos = -1;
  for (const transition of state.transitions) {
    if (transition.index < targetIndex && transition.index > effectivePos) {
      effective = transition.effort;
      effectivePos = transition.index;
    }
  }
  return effective;
}

/**
 * Plans the baseline prefix `reasoning.effort` and splices `configuration_update` markers at
 * effort transition points in `input` while keeping preceding item anchors immutable.
 */
export function planStableOpenAIEffort(
  state: OpenAIEffortControlState,
  input: Array<unknown>,
  requested: string,
): string {
  if (!verifyAnchoredHistory(state, input)) {
    resetControlState(state);
  }

  if (state.baseEffort === undefined) {
    state.baseEffort = requested;
    state.currentEffort = requested;
    return requested;
  }

  if (state.currentEffort !== requested) {
    const tailItem = input[input.length - 1];
    const insertIndex = isPlainObject(tailItem) && tailItem.role === "user"
      ? input.length - 1
      : input.length;

    const existingAtSlot = state.transitions.find(step => step.index === insertIndex);
    if (existingAtSlot) {
      existingAtSlot.effort = requested;
    } else if (state.transitions.length < MAX_OPENAI_EFFORT_TRANSITIONS) {
      state.transitions.push({
        index: insertIndex,
        anchor: anchorBeforeIndex(input, insertIndex),
        effort: requested,
      });
    } else {
      resetControlState(state);
      state.baseEffort = requested;
      state.currentEffort = requested;
      return requested;
    }

    if (requested === effortActiveBeforeIndex(state, insertIndex)) {
      state.transitions = state.transitions.filter(step => step.index !== insertIndex);
    }
    state.currentEffort = requested;
  }

  state.transitions.sort((a, b) => a.index - b.index);
  let insertedCount = 0;
  for (const step of state.transitions) {
    const updateItem: ConfigurationUpdateItem = {
      type: "configuration_update",
      reasoning: { effort: step.effort },
    };
    input.splice(step.index + insertedCount, 0, updateItem);
    insertedCount += 1;
  }
  return state.baseEffort;
}

function extractConversationSessionKey(
  parsed: EpxParsedRequest,
  body: Record<string, unknown>,
  incoming?: IncomingMeta,
): string | undefined {
  const internal = parsed._codexOwnThreadId?.trim() || parsed._clientThreadId?.trim();
  if (internal) return internal;

  const headerSession = incoming?.headers?.get("session_id")?.trim()
    || incoming?.headers?.get("x-claude-code-session-id")?.trim()
    || incoming?.headers?.get("thread-id")?.trim();
  if (headerSession) return headerSession;

  if (typeof body.prompt_cache_key === "string") {
    const trimmed = body.prompt_cache_key.trim();
    if (trimmed.length > 0) return trimmed;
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
  if (typeof body.previous_response_id === "string" && body.previous_response_id.trim().length > 0) return body;
  if (!Array.isArray(body.input) || !isPlainObject(body.reasoning) || typeof body.reasoning.effort !== "string") {
    return body;
  }

  const requestedEffort = body.reasoning.effort.trim();
  if (!requestedEffort) return body;
  if (body.input.some(item => isPlainObject(item) && item.type === "configuration_update")) return body;

  const sessionId = extractConversationSessionKey(parsed, body, incoming);
  if (!sessionId) return body;

  const credentialDigest = typeof provider.apiKey === "string" && provider.apiKey.length > 0
    ? sessionTracker.digest(provider.apiKey)
    : "";
  const modelName = typeof body.model === "string" ? body.model : parsed.modelId;
  const scopeKey = sessionTracker.digest(JSON.stringify([
    sessionId,
    incoming?.providerName ?? "",
    host ?? "",
    modelName,
    provider.authMode ?? "key",
    credentialDigest,
  ]));

  const state = sessionTracker.acquire(scopeKey, now);
  if (parsed._codexNewHistory === true) {
    resetControlState(state);
  }

  const nextInput = [...body.input];
  const anchorEffort = planStableOpenAIEffort(state, nextInput, requestedEffort);
  if (nextInput.length === body.input.length && anchorEffort === requestedEffort) {
    return body;
  }

  return {
    ...body,
    input: nextInput,
    reasoning: { ...body.reasoning, effort: anchorEffort },
  };
}

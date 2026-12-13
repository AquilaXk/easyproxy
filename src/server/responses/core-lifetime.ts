import type { EpxConfig } from "../../types";
import type { RequestLogContext } from "../request-log";
import { attachComboFailureEvidence, carryProxyError, comboFailureEvidence } from "../../lib/client-error-body";
import type { TranslatorBudget } from "../../lib/translator-budget";
import { carryResponseToolOwnership } from "./response-tool-ownership";
import { carryPolicyCandidateRefusal } from "./policy-request-scope";
import { finalizeTranslatorBudgetResponse } from "../../lib/translator-budget";
import { carryPacedStream, pacedQueuingStrategy } from "../../lib/paced-stream";
import { carryReplayRefusal, isNonReplayableResponse, markResponseNonReplayable } from "../../lib/upstream-retry";
import { isVerifiedModelNotInPlanResponse, markVerifiedModelNotInPlanResponse } from "../../lib/errors";
import { carryCodexAccountCooldownResponse } from "../../codex/account-cooldown-response";
import { carryFormattedQuotaSource } from "../../bridge/errors";
import {
  createPiiMaskTurnContext,
  wrapResponseWithPiiRestore,
  type PiiMaskTurnContext,
} from "../../lib/pii-reversible-mask";
import { attachClientWireLog, clientWireLogOf, clientWireOf, markClientWire } from "../inference/client-wire";
import { isNativeControlResponse, markNativeControlResponse } from "./native-response-control";
import {
  isNativePassthroughSseResponse,
  markNativePassthroughSseResponse,
  isEagerRelaySseResponse,
  markEagerRelaySseResponse,
  isPreinspectedJsonResponse,
  markPreinspectedJsonResponse,
} from "../relay";

// runTurn adapters own an event queue and perform their combo preflight before
// bridging. A second byte-stream reader would reinterpret that transport's
// already-committed event boundary and can replay custom adapter work.
export const runTurnAdapterSseResponses = new WeakSet<Response>();


// Whole-body policy for non-streaming upstream JSON responses (see the application/json
// branch of the passthrough return path). 32 MiB matches the continuation snapshot read
// bound and is far above any legitimate non-streaming completion, including base64 image
// payloads. The stall deadlines only govern the body transfer — generation time before
// the response headers is untouched. Generation after early/chunked headers but before
// the first body byte previously used the 30-second inactivity deadline; this call site
// gives it the full body deadline instead.
export const MAX_UPSTREAM_JSON_BODY_BYTES = 32 * 1024 * 1024;

export const UPSTREAM_JSON_BODY_TOTAL_TIMEOUT_MS = 180_000;

export const UPSTREAM_JSON_BODY_INACTIVITY_TIMEOUT_MS = 30_000;

export const UPSTREAM_JSON_BODY_READ_OPTIONS = {
  maxBytes: MAX_UPSTREAM_JSON_BODY_BYTES,
  totalTimeoutMs: UPSTREAM_JSON_BODY_TOTAL_TIMEOUT_MS,
  inactivityTimeoutMs: UPSTREAM_JSON_BODY_INACTIVITY_TIMEOUT_MS,
  firstByteTimeoutMs: UPSTREAM_JSON_BODY_TOTAL_TIMEOUT_MS,
};




/** Carry identity-keyed Response WeakSet/WeakMap markers across body-wrapping stages. */
export function carryResponsesResponseMarkers(source: Response, target: Response): Response {
  if (source === target) return target;
  carryProxyError(source, target);
  const comboEvidence = comboFailureEvidence(source);
  if (comboEvidence !== undefined) attachComboFailureEvidence(target, comboEvidence);
  if (isNativePassthroughSseResponse(source)) markNativePassthroughSseResponse(target);
  if (isEagerRelaySseResponse(source)) markEagerRelaySseResponse(target);
  if (isPreinspectedJsonResponse(source)) markPreinspectedJsonResponse(target);
  if (isNonReplayableResponse(source)) markResponseNonReplayable(target);
  if (isVerifiedModelNotInPlanResponse(source)) markVerifiedModelNotInPlanResponse(target);
  if (runTurnAdapterSseResponses.has(source)) runTurnAdapterSseResponses.add(target);
  const clientWire = clientWireOf(source);
  if (clientWire !== undefined) markClientWire(target, clientWire);
  const clientWireLog = clientWireLogOf(source);
  if (clientWireLog !== undefined) attachClientWireLog(target, clientWireLog);
  if (isNativeControlResponse(source)) markNativeControlResponse(target);
  carryCodexAccountCooldownResponse(source, target);
  carryPolicyCandidateRefusal(source, target);
  return carryResponseToolOwnership(source, carryReplayRefusal(source, carryFormattedQuotaSource(source, target)));
}

/** Wrap a final HTTP response with PII restoration while preserving internal Response markers. */
export function finalizePiiRestoreResponse(
  response: Response,
  ctx: PiiMaskTurnContext | undefined,
): Response {
  return carryResponsesResponseMarkers(response, wrapResponseWithPiiRestore(response, ctx));
}

/**
 * Own a turn-scoped PII masking context across outer retry boundaries (policy fallback,
 * compaction recovery, combo ladders) and dispose it only after the final response settles.
 */
export async function runWithOwnedResponsesPii(
  config: EpxConfig,
  logCtx: RequestLogContext,
  enabled: boolean,
  run: () => Promise<Response>,
): Promise<Response> {
  const ownPiiCtx = enabled && config.piiMasking?.enabled === true && !logCtx.piiMaskCtx
    ? (logCtx.piiMaskCtx = createPiiMaskTurnContext(config.piiMasking))
    : undefined;
  let transferred = false;
  try {
    const response = await run();
    if (!ownPiiCtx) return response;
    transferred = true;
    if (logCtx.piiMaskCtx === ownPiiCtx) delete logCtx.piiMaskCtx;
    return finalizePiiRestoreResponse(response, ownPiiCtx);
  } finally {
    if (!transferred && ownPiiCtx) {
      ownPiiCtx.dispose();
      if (logCtx.piiMaskCtx === ownPiiCtx) delete logCtx.piiMaskCtx;
    }
  }
}

export function finalizeOwnedTranslatorBudget(response: Response, budget: TranslatorBudget, signal?: AbortSignal): Response {
  return carryResponsesResponseMarkers(response, finalizeTranslatorBudgetResponse(response, budget, signal));
}

/** Release a serving-account slot when the client body ends, errors or is cancelled. */
export function finalizeAccountLease(response: Response, release: () => void, onCancel?: () => void): Response {
  if (!response.body) { release(); return response; }
  const reader = response.body.getReader();
  let done = false;
  const finish = () => { if (!done) { done = true; release(); } };
  const body = carryPacedStream(response.body, new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) { finish(); controller.close(); }
        else controller.enqueue(next.value);
      } catch (error) { finish(); controller.error(error); }
    },
    async cancel(reason) { onCancel?.(); try { await reader.cancel(reason); } finally { finish(); } },
  }, pacedQueuingStrategy(response.body)));
  const wrapped = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  // Retained compaction delivers through this lease wrapper; keep a local cooldown refusal local (#7850).
  return carryResponsesResponseMarkers(response, wrapped);
}




export function linkAbortSignal(upstream: AbortController, signal?: AbortSignal): () => void {
  if (!signal) return () => {};
  if (signal.aborted) {
    upstream.abort(signal.reason);
    return () => {};
  }
  const onAbort = () => upstream.abort(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

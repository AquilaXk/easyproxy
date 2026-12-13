import { clientFacingModelText } from "../../lib/error-destination";
import { isTranslatorBudgetExceededError } from "../../lib/translator-budget";
import { projectLocalModelRefusalLog } from "../request-log-failure-detail";
import { noteRelaySyntheticTail, noteRequestSentValueGuard } from "../request-log-terminal-status";
import { createSentValueGuard } from "../../lib/outbound-credential-registry";
import { carryPolicyCandidateRefusal } from "./policy-request-scope";
import { markProxyError, rememberProxyErrorMessage, carryProxyError } from "../../lib/client-error-body";
import { releaseRequestOwnedMainOnOutcome, isKeyedRequestOwnedMain } from "../../codex/request-owned-affinity";
import { wasPermanentAccountRefusal } from "../../oauth/account-auto-pause";
import { hasResponseMediaType } from "../../lib/http-response-semantics";
import { routeKnownModels } from "../../usage/log";
import type { EpxProviderConfig } from "../../types";
import { isNativeControlResponse } from "./native-response-control";
import { guardBufferedComboRequiredTool } from "./combo-required-tool-contract";
import { createComboRequiredToolStreamGuard } from "./combo-required-tool-stream";
import { attachResponseToolOwnership } from "./response-tool-ownership";
import { createForwardedEvidenceRedaction, createOutboundCredentialMask, createSynthesizedCopyMask, createTerminalErrorRedactionBlockRewrite } from "./terminal-error-redaction";
import type { ResponsesRequestContext, ResponsesAdmissionState } from "./core-options";
import type { PreparedResponsesRequest } from "./request-prepare";
import type { ResponsesTransport } from "./request-transport";
import type { ResponsesSidecarAuth } from "./request-sidecar-auth";
import type { ResponsesEffects } from "./response-effects";
import type { PassthroughExchange } from "./passthrough-dispatch";
import type { AuxiliaryModelSend } from "../../lib/request-execution-budget";
import {
  sanitizePassthroughHeaders,
  createSseInspector,
  markEagerRelaySseResponse,
  markNativePassthroughSseResponse,
  markPreinspectedJsonResponse,
  consumeForInspection,
  consumeForResponseLogMetadata,
  relaySseWithFailedTail,
  relayWithAbort,
} from "../relay";
import { isUsageDebugEnabled } from "../../usage/debug";
import { isNonReplayableResponse, isReplayRefusalResponse, markResponseNonReplayable } from "../../lib/upstream-retry";
import { sanitizeNonReplayableUpstreamError } from "./non-replayable-error";
import { sliceChunks, teeWithBoundedInspection } from "../inspection-tee";
import { markPacedStream } from "../../lib/paced-stream";
import { LINK_PACED_SLICE_BYTES, linkTurnPacesReads } from "../link-turn";
import {
  codexForwardTerminalOutcomeRecorder,
  usesCodexForwardPoolAuth,
  liveMainQuotaDispatch,
  codexQuotaOutcomeMeta,
  codexDenialOutcomeMeta,
  isFixedCodexAccount,
  shouldDeferCodexResetDerivedCooldown,
  shouldRetryCodexPoolAccountQuota,
} from "./core-codex-account";
import { isMainQuotaDispatchLive, isMainQuotaDispatchWsClaimed } from "../../codex/main-account-cache";
import { MAIN_CODEX_ACCOUNT_ID } from "../../codex/account-id";
import type { ResponsesTerminalStatus } from "../../bridge";
import { isCodexWsQuotaObservedResponse, isCodexWsUpstreamResponse, isCodexWsPreludeProjection } from "./ws-upstream";
import { recordSubagentQuotaFailureForThreadSpawn } from "../../codex/subagent-model-fallback";
import { recordCodexUpstreamOutcome } from "../../codex/routing";
import { codexFailureWindowOutcomeMeta } from "../../codex/routing/failure-window";
import { codexProbeLeaseId, codexProbeQuotaScope, codexTransientProbeGrant, releaseCodexAuthContextProbeLease } from "../../codex/auth-context";
import { consumeComboFailure } from "./core-combo-failure";
import { clientCancelledResponse, readDisplaySafeErrorText } from "./core-errors";
import { streamingContextOverflowResponse, jsonContextOverflowResponse } from "./context-overflow";
import { formatPassthroughUpstreamError } from "./passthrough-error";
import { rewriteUpstreamPolicyRefusal } from "./policy-refusal";
import { stampMetaMusePlanRefusal } from "../../providers/meta-muse-plan-refusal";
import { stampShortOpenRouterInFlightBudget402 } from "./adapter-terminal-recovery";
import {
  resolvePassthroughWebSearchBridgeAuth,
  planPassthroughWebSearchBridge,
  createPassthroughWebSearchBridgeStream,
  createPassthroughWebSearchBridgeExecutor,
} from "../../web-search/passthrough-bridge";
import { bridgeSearchReplayScope } from "../../responses/bridge-search-replay-cache";
import { fetchWithHeaderTimeout, providerFetch } from "./fetch-helpers";
import { providerApiKeySelectionIsCurrent } from "../../providers/api-key-selection";
import { requiresVisionPreprocessing } from "../../vision";
import { checkOutboundBodySize, describeOutboundBodyRefusal } from "./outbound-body-guard";
import { relayResponsesSseWithTerminalRepair } from "../responses-terminal-repair";
import {
  hasResponsesSnapshotRepair,
  createResponsesSnapshotBlockRewrite,
} from "../responses-snapshot-repair";
import { rewriteResponsesIncompleteReasonJson } from "../../responses/incomplete-reason";
import { createResponsesModelPayloadRewrite, rewriteResponsesModelJson } from "../responses-model-rewrite";
import { createImageGenCallRestoreRewrite, restoreImageGenCallsInJson, restoreImageGenCalls } from "../responses-image-gen-repair";
import {
  createSelfNamedToolCallNamespaceScrubRewrite,
  scrubSelfNamedToolCallNamespaceInJson,
  scrubSelfNamedToolCallNamespace,
} from "../responses-self-named-namespace-scrub";
import {
  createMuseToolNameRestoreRewrite,
  restoreMuseToolNamesInJson,
  restoreMuseToolNames,
} from "../../responses/muse-tool-name-alias";
import {
  createRoutedNamespaceCallRestoreRewrite,
  restoreRoutedNamespaceCallsInJson,
  restoreRoutedNamespaceCalls,
} from "../../responses/namespace-tool-compat";
import {
  hasResponsesItemIdRepair,
  createResponsesItemIdPayloadRewrite,
  repairResponsesJsonItemIds,
} from "../responses-item-id-repair";
import { createResponsesPhaseInferenceBlockRewrite } from "../responses-phase-inference";
import {
  payloadRewriteAsBlockRewrite,
  composeSsePayloadRewrites,
  composeSseBlockRewrites,
  relaySseWithBlockRewrite,
} from "../sse-payload-rewrite";
import { createRoutedCustomToolRestoreBlockRewrite } from "../responses-custom-tool-repair";
import { createRoutedToolSearchRestoreBlockRewrite } from "../responses-tool-search-repair";
import { createGithubCopilotResponsesBlockRewrite } from "../github-copilot-responses-repair";
import {
  createGrokResponsesControlFrameBlockRewrite,
  createGrokResponsesTimestampBlockRewrite,
} from "../grok-responses-control-frame";
import { createGrokResponsesSparseTerminalBlockRewrite } from "../grok-responses-snapshot-repair";
import { isXaiGrokOAuth, isXaiLegacyPrivacyError, xaiPrivacyModeRefusal } from "../../providers/xai-privacy-mode";
import { isXaiGrokCliResponsesDestination, isXaiResponsesDestination } from "../../providers/xai-transport";
import {
  createGrokUpstreamEnvelopeEchoBlockRewrite,
  responsesRequestMayReplayToolOutput,
  stripGrokUpstreamEnvelopeEchoFromResponsesJson,
} from "../grok-upstream-envelope-echo";
import {
  createPlaintextV2AgentMessageCallRestoreRewrite,
  restorePlaintextV2AgentMessageCallsInJsonResult,
  PLAINTEXT_V2_AGENT_MESSAGE_RESTORE_OVERFLOW_MESSAGE,
} from "../../responses/plaintext-v2-agent-messages";
import { createResponsesFieldBackfillBlockRewrite } from "./responses-field-backfill";
import { createHostedImageDisplayRewrite, isLocalCodexImageClient } from "../responses-hosted-image-display";
import { createResponsesFunctionToolRepairBlockRewrite } from "../responses-function-tool-repair";
import {
  createUndeclaredToolCallGuardBlockRewrite,
  currentTurnWireToolCatalogBody,
  UNDECLARED_TOOL_CALL_ERROR_CODE,
  undeclaredToolCallNameInResponse,
  undeclaredToolCallMessage,
  normalizeDefaultNamespaceInJson,
  normalizeDefaultNamespaceInItem,
} from "../responses-undeclared-tool-guard";
import { isWin32EagerRewrite, selectEagerPath } from "../../lib/bun-stream-caps";

/**
 * Platform override for the two relay-path policy calls below. Tests only.
 *
 * The eager relay is reachable only on win32 and darwin, so a Linux shard cannot exercise it
 * without claiming to be one of them. Overwriting `process.platform` globally does that, and a
 * great deal more: every filesystem, ACL and state-directory decision in the process follows it,
 * and the spend-ledger owner lowercases its home on win32, which on a case-sensitive filesystem
 * names a DIFFERENT directory. A row that did that stopped being able to reserve its send and
 * delivered no terminal at all, reporting as a relay defect. This narrows the claim to the two
 * calls that actually choose the relay path.
 */
let relayPlatformForTests: NodeJS.Platform | undefined;

/** Internal test contract, not operator configuration: no config key reaches this. */
export function setRelayPlatformForTests(platform: NodeJS.Platform | undefined): void {
  relayPlatformForTests = platform;
}
import { linkAbortSignal, UPSTREAM_JSON_BODY_READ_OPTIONS } from "./core-lifetime";
import { registerTurn, unregisterTurn, trackStreamLifetime } from "../lifecycle";
import { relaySseEagerBounded } from "../relay-eager";
import { readBoundedResponseBody } from "../../lib/bounded-body";
import { idleDeadline } from "../../lib/abort";
import { explicitStallTimeoutMs, resolveStallTimeoutMs } from "../../stall-timeout";
import { guardResponseBodyInactivity, isResponseBodyInactivityGuarded } from "../../lib/response-body-inactivity";
import {
  createEstimatedUsagePayloadRewrite, ESTIMATED_USAGE_HEADER, estimatedUsageJson, estimatesMissingUsage,
} from "./estimated-usage";
import { estimateInputTokens } from "./input-admission";
import { formatErrorResponse } from "../../bridge";
import {
  httpStatusFromTerminalError,
  inspectResponseLogJson,
  inspectResponseLogSsePayloadParsed,
  noteUpstreamRequestId,
  recordKeyWireAttemptUsage,
  usageFromResponsesPayload,
} from "../request-log";
import { restoreRoutedCustomCallsInJson } from "../../responses/custom-tool-compat";
import { restoreRoutedToolSearchCallsInJson } from "../../responses/tool-search-compat";
import { responsesJsonToSseStream } from "../responses-json-events";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import {
  BUFFERED_RESPONSES_TOTAL_TIMEOUT_MS,
  bufferedResponsesReadOptions,
  collectBufferedResponsesSse,
  type BufferedFailedCompletion,
  type BufferedResponsesSseFailure,
  type BufferedResponsesSseResult,
} from "./buffered-sse-json";
import { bufferedResetSelectionStartedAt } from "./passthrough-completion";

const PLAINTEXT_V2_SSE_PREFIX_LIMIT = 4096;

/** Replay retained SSE in small views so the rewrite decoder never receives one 32 MiB chunk. */
function replayBufferedSse(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(bytes.byteLength, offset + 64 * 1024);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  });
}

const BUFFERED_CONTEXT_ERROR_CODES = new Set([
  "context_length_exceeded", "context_window_exceeded", "input_too_long",
]);
const BUFFERED_QUOTA_ERROR_CODES = new Set([
  "usage_limit_exceeded", "usage_limit_reached", "rate_limit_exceeded", "insufficient_quota",
]);
const BUFFERED_OVERLOAD_ERROR_CODES = new Set(["server_is_overloaded"]);

function bufferedErrorDefaults(status: number): { type: string; code: string } {
  switch (status) {
    case 400: return { type: "invalid_request_error", code: "invalid_request_error" };
    case 401: return { type: "authentication_error", code: "invalid_api_key" };
    case 403: return { type: "permission_error", code: "permission_denied" };
    case 429: return { type: "rate_limit_error", code: "rate_limit_exceeded" };
    case 499: return { type: "client_closed_request", code: "client_closed_request" };
    case 503: return { type: "server_error", code: "server_is_overloaded" };
    default: return { type: "upstream_error", code: "upstream_server_error" };
  }
}

/** Preserve only explicit, recognized bare-error classes; diagnostic wording never sets status. */
function bufferedBareErrorPresentation(
  failure: BufferedResponsesSseFailure,
  message: string,
): { status: number; error: { type: string; code: string; message: string } } {
  if (failure.upstreamRefusalCode !== undefined) {
    return {
      status: 400,
      error: { type: "invalid_request_error", code: failure.upstreamRefusalCode, message },
    };
  }
  const explicitCode = failure.upstreamErrorCode;
  const status = explicitCode !== undefined
    ? BUFFERED_CONTEXT_ERROR_CODES.has(explicitCode) ? 400
      : BUFFERED_QUOTA_ERROR_CODES.has(explicitCode) ? 429
        : BUFFERED_OVERLOAD_ERROR_CODES.has(explicitCode) ? 503
        : httpStatusFromTerminalError({ code: explicitCode })
    : httpStatusFromTerminalError({ type: failure.upstreamErrorType });
  const defaults = bufferedErrorDefaults(status);
  if (status === 502) return { status, error: { ...defaults, message } };
  const explicitType = failure.upstreamErrorType;
  const typeMatchesStatus = explicitType !== undefined
    && (httpStatusFromTerminalError({ type: explicitType }) === status
      || (explicitType === "server_error" && status === 503));
  return {
    status,
    error: {
      type: typeMatchesStatus ? explicitType! : defaults.type,
      code: explicitCode ?? defaults.code,
      message,
    },
  };
}

/** Prefix-probe budget: bounds one silent gap and the whole probe alike. */
interface PlaintextV2SseProbeOptions {
  timeoutMs: number;
  signal?: AbortSignal;
}

function classifyPlaintextV2SsePrefix(prefix: string): "sse" | "unknown" | "more" {
  const lastLineEnd = prefix.lastIndexOf("\n");
  if (lastLineEnd < 0) return "more";
  for (const rawLine of prefix.slice(0, lastLineEnd + 1).split("\n")) {
    const line = rawLine.replace(/\r$/, "").trim();
    if (!line || line.startsWith(":")) continue;
    if (/^(id|retry):/.test(line)) continue;
    if (line.startsWith("event:")) {
      return /^event:\s*(?:response\.[\w.-]+|error)$/.test(line) ? "sse" : "unknown";
    }
    if (line.startsWith("data:")) {
      try {
        const value = JSON.parse(line.slice(5).trim()) as { type?: unknown };
        return typeof value.type === "string" && /^(?:response\.[\w.-]+|error)$/.test(value.type)
          ? "sse" : "unknown";
      } catch {
        return "unknown";
      }
    }
    return "unknown";
  }
  return "more";
}

/**
 * Confirm an unlabeled successful body is Responses SSE before alias restoration.
 *
 * The probe waits at most `timeoutMs` for a first recognized event, then hands the body to the
 * client with no deadline of its own: a stall in the prefix is a probe failure, and a stall after
 * it belongs to the delivered stream.
 */
async function classifyPlaintextV2SseResponse(
  response: Response,
  probe: PlaintextV2SseProbeOptions,
): Promise<Response> {
  if (!response.body) return response;
  const reader = response.body.getReader();
  // A non-conforming stream can throw synchronously from cancel(); neither that nor a
  // rejected cancel may escape past the probe's own deadline.
  const cancelReader = (reason?: unknown): void => {
    try { // NOSONAR: a non-conforming stream can throw synchronously from cancel(); its rejection is handled by the .catch on the same statement
      void reader.cancel(reason).catch(() => undefined);
    } catch {
      // Some stream implementations throw synchronously from cancel().
    }
  };
  const unrecognized = (): Response => new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  const { timeoutMs, signal } = probe;
  const stalled = new DOMException("Plaintext V2 SSE prefix probe stalled", "TimeoutError");
  let rejectProbe: ((reason: unknown) => void) | undefined;
  const failed = new Promise<never>((_resolve, reject) => { rejectProbe = reject; });
  // The race below always observes this rejection; this covers a deadline that fires after the
  // race already settled with a chunk, which would otherwise be an unhandled rejection.
  void failed.catch(() => undefined);
  const inactivity = idleDeadline(timeoutMs, () => rejectProbe?.(stalled));
  // A drip-fed body can restart the inactivity window forever, so the probe also carries one
  // total budget that starts when the probe begins.
  const totalTimer = timeoutMs > 0 ? setTimeout(() => rejectProbe?.(stalled), timeoutMs) : undefined;
  const onAbort = (): void => rejectProbe?.(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  const decoder = new TextDecoder();
  const buffered: Uint8Array[] = [];
  let prefix = "";
  let inspectedBytes = 0;
  try {
    while (inspectedBytes < PLAINTEXT_V2_SSE_PREFIX_LIMIT) {
      if (signal?.aborted) throw signal.reason;
      // Armed for every read, so a chunk that arrives restarts the window at the next iteration.
      inactivity.reset();
      const read = reader.read();
      // Observe a late read rejection when the deadline or the client wins the race.
      void read.catch(() => undefined);
      const next = await Promise.race([read, failed]);
      if (signal?.aborted) throw signal.reason;
      if (next.done) break;
      buffered.push(next.value);
      const inspected = next.value.subarray(0, PLAINTEXT_V2_SSE_PREFIX_LIMIT - inspectedBytes);
      inspectedBytes += inspected.byteLength;
      prefix += decoder.decode(inspected, { stream: true });
      const kind = classifyPlaintextV2SsePrefix(prefix);
      if (kind === "sse") {
        let bufferedIndex = 0;
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (bufferedIndex < buffered.length) {
              controller.enqueue(buffered[bufferedIndex++]!);
              return;
            }
            try {
              const result = await reader.read();
              if (result.done) controller.close();
              else controller.enqueue(result.value);
            } catch (error) {
              controller.error(error);
            }
          },
          cancel(reason) { return reader.cancel(reason); },
        });
        const headers = new Headers(response.headers);
        headers.set("content-type", "text/event-stream");
        return new Response(body, { status: response.status, statusText: response.statusText, headers });
      }
      if (kind === "unknown") break;
    }
  } catch (error) {
    // Timeout, client abort, or a failed read fails closed through the unrecognized-body exit,
    // which the caller already answers as the unsupported-content-type 502.
    cancelReader(error);
    return unrecognized();
  } finally {
    inactivity.cancel();
    if (totalTimer !== undefined) clearTimeout(totalTimer);
    signal?.removeEventListener("abort", onAbort);
  }
  cancelReader();
  return unrecognized();
}

type PassthroughDeliveryRequestContext = Pick<ResponsesRequestContext, "logCtx" | "config" | "options" | "req">;
type PassthroughDeliveryRequestState = Pick<
  PreparedResponsesRequest,
  | "parsed"
  | "route"
  | "subagentQuotaFailureModel"
  | "subagentFallbackAccountId"
  | "clientRequestedStream"
  | "translatorBudget"
  | "inboundWire"
>;
type PassthroughDeliveryTransportState = Pick<ResponsesTransport, "requestBindings">;
type PassthroughDeliverySidecarState = Pick<ResponsesSidecarAuth, "openAiSidecar">;
type PassthroughDeliveryResponseEffects = Pick<
  ResponsesEffects,
  | "plaintextV2AgentMessageToolNames"
  | "commitReasoningReplayServingRoute"
  | "routedMuseToolNameAliases"
  | "routedNamespaceToolAliases"
  | "plaintextV2AgentMessageAliasedToolNames"
  | "recordTerminalOutcomes"
  | "responseCompletionCancelled"
>;
type PassthroughDeliveryExchange = Pick<
  PassthroughExchange,
  | "upstreamResponse"
  | "codexSafetyBufferingOptions"
  | "upstream"
  | "request"
  | "connectMs"
  | "imageGenCallAliases"
  | "selfNamedNamespaceScrubAuthorization"
  | "authorizedBareNamespaceToolAliases"
  | "rememberPassthroughResponseChecked"
  | "routedCustomToolNames"
  | "routedCustomToolRepairNames"
  | "declaredWireToolNames"
  | "routedToolSearchNames"
  | "outboundRequestBody"
  | "functionRepairSchemas"
  | "undeclaredToolGuardActive"
  | "declaredNamelessClientCallTypes"
  | "providerExecutedCallTypes"
  | "declaredBareWireToolNames"
  | "recoverableBareCustomWireToolNames"
  | "rememberPassthroughResponse"
  | "noteInspectedPayload"
  | "normalizeFunctionCompletionJson"
  | "localUpstream"
  | "pool401OutcomeSettled"
  | "terminalOutcomeRecorded"
>;
type PassthroughTerminalRecorder = (status: ResponsesTerminalStatus, httpStatusOverride?: number) => void;
type PassthroughHeaderOptions = PassthroughDeliveryExchange["codexSafetyBufferingOptions"] & {
  knownModels: string[];
  provider: string;
};

interface PassthroughDeliveryRuntime {
  requestContext: PassthroughDeliveryRequestContext;
  admissionState: ResponsesAdmissionState;
  requestState: PassthroughDeliveryRequestState;
  transportState: PassthroughDeliveryTransportState;
  sidecarState: PassthroughDeliverySidecarState;
  responseEffects: PassthroughDeliveryResponseEffects;
  nativeExchange: PassthroughDeliveryExchange;
  dispatchSidecarSend: AuxiliaryModelSend | undefined;
  upstreamResponse: Response;
  headers: Headers;
  passthroughHeaderOptions: PassthroughHeaderOptions;
  canonicalBufferedJson: boolean;
  isEventStream: boolean;
  estimateUsage: boolean;
  inputEstimate: () => number;
  requiredToolFailure: (text: string) => Promise<Response | undefined>;
  terminalRecorder: PassthroughTerminalRecorder | undefined;
  grokUpstreamEchoEnabled: boolean;
  grokStreamRewriteEnabled: boolean;
}

function createReportNativeTerminal(
  rt: PassthroughDeliveryRuntime,
  abortSignal?: AbortSignal,
): PassthroughTerminalRecorder | undefined {
  if (!rt.responseEffects.recordTerminalOutcomes) return undefined;
  const { config, options, logCtx, req } = rt.requestContext;
  return (status: ResponsesTerminalStatus, httpStatusOverride?: number) => {
    if (abortSignal?.aborted) return;
    rt.terminalRecorder?.(status, httpStatusOverride);
    if (status === "failed" || status === "incomplete") {
      const quotaFailureMessage = [httpStatusOverride, logCtx.terminalHttpStatus]
        .find(value => value === 429 || value === 402);
      if (!isFixedCodexAccount(rt.admissionState.authCtx) && quotaFailureMessage !== undefined) {
        recordSubagentQuotaFailureForThreadSpawn(
          req.headers,
          rt.requestState.subagentQuotaFailureModel,
          quotaFailureMessage,
          config,
          rt.requestState.subagentFallbackAccountId,
        );
      }
    }
    options.onNativePassthroughTerminal?.(status);
  };
}

async function recordPassthroughCodexAuthOutcome(
  rt: PassthroughDeliveryRuntime,
  arrivalMainDispatch: ReturnType<typeof liveMainQuotaDispatch>,
): Promise<void> {
  const { config, options, logCtx, req } = rt.requestContext;
  const { route, subagentQuotaFailureModel } = rt.requestState;
  const { upstreamResponse, terminalRecorder, isEventStream, nativeExchange } = rt;
  const terminalBodyWillRecord = !!terminalRecorder && upstreamResponse.ok && isEventStream;

  if (usesCodexForwardPoolAuth(rt.admissionState.authCtx, route.provider)) {
    const quotaMeta = { ...codexQuotaOutcomeMeta(upstreamResponse), ...(await codexDenialOutcomeMeta(upstreamResponse)) };
    const { applyAccountQuotaFromUpstreamHeaders } = await import("../../codex/auth-api");
    if (!isCodexWsQuotaObservedResponse(upstreamResponse)) {
      applyAccountQuotaFromUpstreamHeaders(
        rt.admissionState.authCtx.accountId,
        upstreamResponse.headers,
        rt.admissionState.authCtx.writerGeneration,
        rt.admissionState.authCtx.kind === "main-pool" ? rt.admissionState.authCtx.mainQuotaWriter : undefined,
        {
          modelId: route.modelId,
          poolWriter: rt.admissionState.authCtx.kind === "pool" ? rt.admissionState.authCtx.poolQuotaWriter : undefined,
          poolResponse: rt.admissionState.authCtx.kind === "pool",
        },
      );
    }
    if (terminalBodyWillRecord) {
      options.setTerminalOutcomeRecorder?.((status, httpStatusOverride) => {
        terminalRecorder(status, httpStatusOverride);
        if (status === "failed" || status === "incomplete") {
          const quotaFailureMessage = [httpStatusOverride, logCtx.terminalHttpStatus]
            .find(value => value === 429 || value === 402);
          if (!isFixedCodexAccount(rt.admissionState.authCtx) && quotaFailureMessage !== undefined) {
            recordSubagentQuotaFailureForThreadSpawn(
              req.headers,
              subagentQuotaFailureModel,
              quotaFailureMessage,
              config,
              rt.requestState.subagentFallbackAccountId,
            );
          }
        }
        options.onNativePassthroughTerminal?.(status);
      });
    } else if (
      !nativeExchange.pool401OutcomeSettled
      && !shouldDeferCodexResetDerivedCooldown(upstreamResponse, options.deferCodexResetDerivedCooldown)
      && !isReplayRefusalResponse(upstreamResponse)
      && !wasPermanentAccountRefusal(upstreamResponse)
    ) {
      recordCodexUpstreamOutcome(config, rt.admissionState.authCtx.accountId, upstreamResponse.status, {
        ...codexFailureWindowOutcomeMeta(rt.admissionState.authCtx),
        ...quotaMeta,
        threadId: rt.admissionState.authCtx.affinityKey,
        fixedAccount: rt.admissionState.authCtx.fixedAccount,
        modelId: route.modelId,
        probeLeaseId: codexProbeLeaseId(rt.admissionState.authCtx),
        probeQuotaScope: codexProbeQuotaScope(rt.admissionState.authCtx),
        transientProbe: codexTransientProbeGrant(rt.admissionState.authCtx),
        writerGeneration: rt.admissionState.authCtx.writerGeneration,
        ...(rt.admissionState.authCtx.kind === "pool" ? { credentialGeneration: rt.admissionState.authCtx.generation } : {}),
      });
    }
    return;
  }

  if (terminalBodyWillRecord) {
    options.setTerminalOutcomeRecorder?.((status, httpStatusOverride) => {
      terminalRecorder?.(status, httpStatusOverride);
      options.onNativePassthroughTerminal?.(status);
    });
  }
  if (
    isKeyedRequestOwnedMain(rt.admissionState.authCtx)
    && !terminalBodyWillRecord
    && !upstreamResponse.ok
    && !isNonReplayableResponse(upstreamResponse)
    && !isReplayRefusalResponse(upstreamResponse)
    && !wasPermanentAccountRefusal(upstreamResponse)
    && isCanonicalOpenAiForwardProvider(route.provider)
  ) {
    const outcome = upstreamResponse.status >= 500 && await shouldRetryCodexPoolAccountQuota(upstreamResponse, options.abortSignal)
      ? 429
      : upstreamResponse.status;
    releaseRequestOwnedMainOnOutcome(rt.admissionState.authCtx, outcome, route.modelId);
  }
  if (
    arrivalMainDispatch
    && !isMainQuotaDispatchWsClaimed(arrivalMainDispatch)
    && !(isCodexWsUpstreamResponse(upstreamResponse) || isCodexWsPreludeProjection(upstreamResponse))
  ) {
    const { applyAccountQuotaFromUpstreamHeaders } = await import("../../codex/auth-api");
    if (isMainQuotaDispatchLive(arrivalMainDispatch)) {
      applyAccountQuotaFromUpstreamHeaders(
        MAIN_CODEX_ACCOUNT_ID,
        upstreamResponse.headers,
        arrivalMainDispatch.configGeneration,
        arrivalMainDispatch.writer,
        { modelId: route.modelId },
      );
    }
  }
}

async function deliverPassthroughErrorResponse(rt: PassthroughDeliveryRuntime): Promise<Response | undefined> {
  const { options, logCtx } = rt.requestContext;
  const { route, clientRequestedStream, translatorBudget } = rt.requestState;
  const { upstreamResponse, headers, passthroughHeaderOptions, nativeExchange } = rt;

  if (isNonReplayableResponse(upstreamResponse) && !isReplayRefusalResponse(upstreamResponse) && !wasPermanentAccountRefusal(upstreamResponse)) {
    return await sanitizeNonReplayableUpstreamError(
      upstreamResponse,
      nativeExchange.upstream.signal,
      isXaiGrokOAuth(route.providerName, route.provider) ? logCtx : undefined,
    );
  }
  if (upstreamResponse.status >= 300 && upstreamResponse.status < 400) {
    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: sanitizePassthroughHeaders(upstreamResponse.headers, passthroughHeaderOptions),
    });
  }
  if (upstreamResponse.ok) return undefined;

  const grokOAuth = isXaiGrokOAuth(route.providerName, route.provider);
  if (options.comboAttempt) {
    const comboCause: Pick<typeof logCtx, "causeHint"> = {};
    const failure = await consumeComboFailure(upstreamResponse, options.abortSignal, undefined, comboCause, false, grokOAuth);
    if (comboCause.causeHint) logCtx.causeHint = comboCause.causeHint;
    options.onConsumedComboFailure?.(failure);
    return failure.response;
  }
  const errorText = await readDisplaySafeErrorText(upstreamResponse, nativeExchange.upstream.signal, "");
  if (grokOAuth && isXaiLegacyPrivacyError(upstreamResponse.status, errorText)) return xaiPrivacyModeRefusal(logCtx);
  if (upstreamResponse.status === 413) {
    if (options.clientModelLabel) projectLocalModelRefusalLog(logCtx, options.clientModelLabel);
    return clientRequestedStream
      ? streamingContextOverflowResponse(clientFacingModelText(options.clientModelLabel), translatorBudget)
      : jsonContextOverflowResponse();
  }
  const policyRefusal = rewriteUpstreamPolicyRefusal({
    status: upstreamResponse.status,
    errorText,
    stream: clientRequestedStream,
    modelId: clientFacingModelText(options.clientModelLabel),
    destinationIsXai: isXaiResponsesDestination(route.provider),
    translatorBudget,
    turnAdmissionLease: options.turnAdmissionLease,
  });
  if (policyRefusal) return policyRefusal;
  stampMetaMusePlanRefusal(logCtx, upstreamResponse.status, errorText);
  stampShortOpenRouterInFlightBudget402(
    logCtx,
    upstreamResponse.status,
    errorText,
    upstreamResponse.headers.get("retry-after"),
  );
  return carryPolicyCandidateRefusal(
    upstreamResponse,
    carryProxyError(
      upstreamResponse,
      formatPassthroughUpstreamError(upstreamResponse.status, errorText, {
        statusText: upstreamResponse.statusText,
        headers,
        replayRefusal: isReplayRefusalResponse(upstreamResponse),
      }),
    ),
  );
}

/** One responsibility of the Responses request pipeline; state owners are explicit. */
export async function deliverPassthroughResponse(
  requestContext: PassthroughDeliveryRequestContext,
  admissionState: ResponsesAdmissionState,
  requestState: PassthroughDeliveryRequestState,
  transportState: PassthroughDeliveryTransportState,
  sidecarState: PassthroughDeliverySidecarState,
  responseEffects: PassthroughDeliveryResponseEffects,
  nativeExchange: PassthroughDeliveryExchange,
  dispatchSidecarSend?: AuxiliaryModelSend,
): Promise<Response> {
  const { route, parsed, clientRequestedStream } = requestState;
  const arrivalMainDispatch = liveMainQuotaDispatch(admissionState.authCtx, route.provider, nativeExchange.upstreamResponse);
  const { logCtx, config, options, req } = requestContext;
  const estimateUsage = estimatesMissingUsage(route.provider, options);
  let usageInputEstimate: number | undefined;
  const inputEstimate = (): number => usageInputEstimate ??= estimateInputTokens(parsed, route.modelId, route.provider);

  let upstreamResponse = nativeExchange.upstreamResponse;
  const canonicalBufferedJson = clientRequestedStream !== true && isCanonicalOpenAiForwardProvider(route.provider);
  const originalContentType = upstreamResponse.headers.get("content-type");
  if (isUsageDebugEnabled() && originalContentType) logCtx.usageDebugContentType = originalContentType;
  if (
    responseEffects.plaintextV2AgentMessageToolNames.size > 0
    && upstreamResponse.ok && upstreamResponse.body && (parsed.stream || canonicalBufferedJson)
    && !hasResponseMediaType(upstreamResponse.headers, "text/event-stream")
    && !hasResponseMediaType(upstreamResponse.headers, "application/json")
    && !isCodexWsUpstreamResponse(upstreamResponse)
    && !(options.nativeControl && isNativeControlResponse(upstreamResponse))
  ) {
    upstreamResponse = await classifyPlaintextV2SseResponse(upstreamResponse, {
      timeoutMs: resolveStallTimeoutMs(config.stallTimeoutSec, { localUpstream: nativeExchange.localUpstream }),
      signal: options.abortSignal ?? req.signal,
    });
  }

  const passthroughHeaderOptions: PassthroughHeaderOptions = {
    ...nativeExchange.codexSafetyBufferingOptions,
    knownModels: [...routeKnownModels(logCtx), ...providerKnownModels(route.provider)],
    provider: logCtx.provider,
  };
  const headers = sanitizePassthroughHeaders(upstreamResponse.headers, passthroughHeaderOptions);
  if (!upstreamResponse.ok) noteUpstreamRequestId(logCtx, headers);
  const resolvedModel = headers.get("openai-model") ?? undefined;
  if (resolvedModel) {
    logCtx.servedModel = resolvedModel;
    if (!logCtx.preserveResolvedModelFromRoute) logCtx.resolvedModel = resolvedModel;
  }
  const passthroughCt = headers.get("content-type");
  const isEventStream = hasResponseMediaType(headers, "text/event-stream")
    || (responseEffects.plaintextV2AgentMessageToolNames.size === 0
      && upstreamResponse.ok
      && !!upstreamResponse.body
      && !passthroughCt
      && (parsed.stream || canonicalBufferedJson));
  const recordTerminalOutcome = codexForwardTerminalOutcomeRecorder(
    config, admissionState.authCtx, route.provider, route.modelId, logCtx,
  );
  let terminalOutcomeRecorded = false;
  const terminalRecorder: PassthroughTerminalRecorder | undefined = recordTerminalOutcome
    ? (status, httpStatusOverride) => {
        if (terminalOutcomeRecorded) return;
        terminalOutcomeRecorded = true;
        if (!nativeExchange.terminalOutcomeRecorded) recordTerminalOutcome(status, httpStatusOverride);
      }
    : undefined;

  const grokUpstreamEchoEnabled = isXaiResponsesDestination(route.provider)
    && responsesRequestMayReplayToolOutput(parsed._rawBody);
  const runtime: PassthroughDeliveryRuntime = {
    requestContext,
    admissionState,
    requestState,
    transportState,
    sidecarState,
    responseEffects,
    nativeExchange,
    dispatchSidecarSend,
    upstreamResponse,
    headers,
    passthroughHeaderOptions,
    canonicalBufferedJson,
    isEventStream,
    estimateUsage,
    inputEstimate,
    requiredToolFailure: async (text: string): Promise<Response | undefined> => {
      if (!options.comboAttempt || clientRequestedStream === true || isNonReplayableResponse(upstreamResponse)) return;
      const candidate = attachResponseToolOwnership(
        new Response(text, { status: upstreamResponse.status, headers: { "content-type": "application/json" } }),
        nativeExchange.providerExecutedCallTypes,
      );
      const verdict = await guardBufferedComboRequiredTool(candidate, parsed._rawBody, route.provider.adapter);
      return verdict.ok ? undefined : verdict;
    },
    terminalRecorder,
    grokUpstreamEchoEnabled,
    grokStreamRewriteEnabled: grokUpstreamEchoEnabled || isXaiGrokCliResponsesDestination(route.provider),
  };

  await recordPassthroughCodexAuthOutcome(runtime, arrivalMainDispatch);

  const errorResponse = await deliverPassthroughErrorResponse(runtime);
  if (errorResponse) return errorResponse;

  if (options.nativeControl && isNativeControlResponse(upstreamResponse) && upstreamResponse.body) {
    options.nativeControl.relayActive = true;
    responseEffects.commitReasoningReplayServingRoute(nativeExchange.request.headers);
    const body = trackStreamLifetime(upstreamResponse.body, nativeExchange.upstream, undefined, options.turnAdmissionLease);
    return new Response(body, { status: upstreamResponse.status, headers });
  }

  if (isEventStream && upstreamResponse.body) {
    if (!canonicalBufferedJson) responseEffects.commitReasoningReplayServingRoute(nativeExchange.request.headers);
    const { passthroughSseBody, webSearchBridgePlan } = buildPassthroughSseSource(
      runtime,
      upstreamResponse as Response & { readonly body: ReadableStream<Uint8Array> },
    );
    const pipeline = buildPassthroughSseRewritePipeline(runtime, webSearchBridgePlan);
    return canonicalBufferedJson
      ? deliverCanonicalBufferedJsonFromSse(runtime, passthroughSseBody, pipeline)
      : deliverStreamingPassthroughSse(runtime, passthroughSseBody, pipeline);
  }

  if (hasResponseMediaType(headers, "application/json")) {
    return deliverPassthroughJsonResponse(runtime);
  }

  return deliverNonSsePassthroughFallback(runtime);
}

function buildPassthroughSseSource(
  rt: PassthroughDeliveryRuntime,
  upstreamResponse: Response & { readonly body: ReadableStream<Uint8Array> },
): {
  passthroughSseBody: ReadableStream<Uint8Array>;
  webSearchBridgePlan: ReturnType<typeof planPassthroughWebSearchBridge>;
} {
  const { config, options, logCtx } = rt.requestContext;
  const { parsed, route, translatorBudget } = rt.requestState;
  const { nativeExchange } = rt;
  const { upstream, connectMs } = nativeExchange;
  const { openAiSidecar } = rt.sidecarState;

  const terminalRepairPolicy = route.staticPolicy.model.responsesTerminalRepair;
  const webSearchBridgeAuth = resolvePassthroughWebSearchBridgeAuth(
    route.provider.webSearchBridge?.backend,
    config,
    openAiSidecar,
    route.providerName,
  );
  const webSearchBridgePlan = planPassthroughWebSearchBridge(parsed, route.provider, {
    providerName: route.providerName,
    isPassthrough: true,
    stream: parsed.stream === true,
    auth: webSearchBridgeAuth,
  });
  const webSearchBridgeBinding = rt.transportState.requestBindings.get(nativeExchange.request);
  const nativeSseStallMs = rt.canonicalBufferedJson || isResponseBodyInactivityGuarded(upstreamResponse)
    ? 0
    : explicitStallTimeoutMs(config.stallTimeoutSec);
  const nativeSseBody = nativeSseStallMs > 0
    ? guardResponseBodyInactivity(upstreamResponse, upstream.signal, nativeSseStallMs, { explicitBudget: true }).response.body!
    : upstreamResponse.body;
  let passthroughSseBody = terminalRepairPolicy
    ? relayResponsesSseWithTerminalRepair(
        nativeSseBody,
        upstream,
        terminalRepairPolicy,
        translatorBudget,
        options.responsesTerminalRepairScheduler,
        logCtx,
      )
    : nativeSseBody;
  if (webSearchBridgePlan) {
    passthroughSseBody = createPassthroughWebSearchBridgeStream({
      plan: webSearchBridgePlan,
      firstLeg: passthroughSseBody,
      requestBody: nativeExchange.request.body,
      send: async (continuationBody: string) => {
        const continuation = await fetchWithHeaderTimeout(
          nativeExchange.request.url,
          { method: nativeExchange.request.method, headers: nativeExchange.request.headers, body: continuationBody },
          upstream.signal,
          connectMs,
          true,
          providerFetch(route.provider, options.codexWsRuntimeIdentity, {
            beforeDispatch: () => {
              if (
                webSearchBridgeBinding?.kind !== "api-key"
                || !providerApiKeySelectionIsCurrent(config, route.providerName, webSearchBridgeBinding.provider)
              ) {
                throw new Error("API key selection changed during a web-search continuation");
              }
            },
            providerName: route.providerName,
            modelId: route.modelId,
          }),
          false,
        );
        if (!continuation.ok || !continuation.body) return continuation;
        const continuationStallMs = explicitStallTimeoutMs(config.stallTimeoutSec);
        const guardedContinuation = continuationStallMs > 0
          ? guardResponseBodyInactivity(continuation, upstream.signal, continuationStallMs, { explicitBudget: true }).response
          : continuation;
        if (!terminalRepairPolicy) return guardedContinuation;
        return new Response(
          relayResponsesSseWithTerminalRepair(
            guardedContinuation.body!,
            upstream,
            terminalRepairPolicy,
            translatorBudget,
            options.responsesTerminalRepairScheduler,
            logCtx,
          ),
          guardedContinuation,
        );
      },
      execute: createPassthroughWebSearchBridgeExecutor(webSearchBridgePlan, {
        dispatchSidecarSend: rt.dispatchSidecarSend,
        providerApiKey: route.provider.apiKey ?? "",
        auth: webSearchBridgeAuth,
        hostedTool: parsed._webSearch,
        describeImages: requiresVisionPreprocessing(config, route.provider, route.modelId, route.providerName),
        sidecar: config.webSearchSidecar,
      }),
      destinationScope: bridgeSearchReplayScope(parsed._reasoningReplayScope),
      checkOutboundBody: (continuationBody: string) => {
        const result = checkOutboundBodySize(continuationBody, config.maxUpstreamBodyBytes);
        return result.admitted ? undefined : describeOutboundBodyRefusal(result);
      },
      onFinalize: () => releaseCodexAuthContextProbeLease(openAiSidecar?.authContext),
      signal: upstream.signal,
    });
  }
  return { passthroughSseBody, webSearchBridgePlan };
}

function buildPassthroughSseRewritePipeline(
  rt: PassthroughDeliveryRuntime,
  webSearchBridgePlan: ReturnType<typeof planPassthroughWebSearchBridge>,
) {
  const { options, logCtx, req } = rt.requestContext;
  const { parsed, route, clientRequestedStream, translatorBudget } = rt.requestState;
  const { responseEffects, nativeExchange, upstreamResponse, headers } = rt;
  const {
    imageGenCallAliases,
    selfNamedNamespaceScrubAuthorization,
    authorizedBareNamespaceToolAliases,
    rememberPassthroughResponseChecked,
    routedCustomToolNames,
    routedCustomToolRepairNames,
    declaredWireToolNames,
    routedToolSearchNames,
    functionRepairSchemas,
    declaredNamelessClientCallTypes,
    providerExecutedCallTypes,
    declaredBareWireToolNames,
    recoverableBareCustomWireToolNames,
    rememberPassthroughResponse,
  } = nativeExchange;

  const repairConfig = route.provider.responsesItemIdRepair;
  const grokClientCompatibilityEnabled = logCtx.surface === "grok";
  const snapshotRepairEnabled = hasResponsesSnapshotRepair(route.provider.responsesSnapshotRepair);
  const githubCopilotRepairEnabled = route.providerName === "github-copilot";
  const responseModelRewrite = parsed._responseModelId !== undefined && parsed._responseModelId !== parsed.modelId
    ? createResponsesModelPayloadRewrite(parsed._responseModelId)
    : undefined;
  const payloadRewrites = [
    rewriteResponsesIncompleteReasonJson,
    createImageGenCallRestoreRewrite(imageGenCallAliases),
    (selfNamedNamespaceScrubAuthorization?.customToolCallNames?.size ?? 0) > 0
      || (selfNamedNamespaceScrubAuthorization?.functionCallNames?.size ?? 0) > 0
      ? createSelfNamedToolCallNamespaceScrubRewrite(selfNamedNamespaceScrubAuthorization)
      : undefined,
    responseEffects.routedMuseToolNameAliases.size > 0
      ? createMuseToolNameRestoreRewrite(responseEffects.routedMuseToolNameAliases)
      : undefined,
    responseEffects.routedNamespaceToolAliases.size > 0
      ? createRoutedNamespaceCallRestoreRewrite(responseEffects.routedNamespaceToolAliases)
      : undefined,
    authorizedBareNamespaceToolAliases.size > 0
      ? createRoutedNamespaceCallRestoreRewrite(authorizedBareNamespaceToolAliases)
      : undefined,
    hasResponsesItemIdRepair(repairConfig)
      ? createResponsesItemIdPayloadRewrite(repairConfig!, translatorBudget)
      : undefined,
    responseModelRewrite,
  ].filter((rewrite): rewrite is NonNullable<typeof rewrite> => rewrite !== undefined);

  const plaintextInspector = !rt.canonicalBufferedJson
    && !rt.grokStreamRewriteEnabled
    && responseEffects.plaintextV2AgentMessageToolNames.size > 0
    ? createSseInspector({ onCompletedResponse: rememberPassthroughResponseChecked })
    : undefined;
  const plaintextEncoder = plaintextInspector ? new TextEncoder() : undefined;
  const rememberPlaintextBlock = plaintextInspector
    ? Object.assign((block: string): readonly string[] => {
        plaintextInspector.feed(plaintextEncoder!.encode(`${block}\n\n`));
        return [block];
      }, { dispose: () => plaintextInspector.dispose() })
    : undefined;

  const maskCredential = createOutboundCredentialMask(nativeExchange.request.headers);
  const repeatsSentValue = createSentValueGuard(nativeExchange.request.headers);
  noteRequestSentValueGuard(logCtx, repeatsSentValue);
  const synthesizedCopyMask = createSynthesizedCopyMask(nativeExchange.request.headers, repeatsSentValue);
  const forwardedEvidenceRedaction = createForwardedEvidenceRedaction(nativeExchange.request.headers, maskCredential);
  const requiredStreamEvidence = { replayUnsafe: !!webSearchBridgePlan };
  const normalizeRequiredToolItem = (item: unknown) => {
    item = restoreImageGenCalls(item, imageGenCallAliases).value;
    item = scrubSelfNamedToolCallNamespace(item, selfNamedNamespaceScrubAuthorization).value;
    item = restoreMuseToolNames(item, responseEffects.routedMuseToolNameAliases).value;
    item = restoreRoutedNamespaceCalls(item, responseEffects.routedNamespaceToolAliases).value;
    item = restoreRoutedNamespaceCalls(item, authorizedBareNamespaceToolAliases).value;
    return normalizeDefaultNamespaceInItem(item, declaredWireToolNames, declaredBareWireToolNames).value;
  };
  const requiredStreamGuard = options.comboAttempt && clientRequestedStream === true
    && (options.inboundWire === undefined || options.inboundWire === "responses")
    && route.provider.adapter === "openai-responses" && !isNonReplayableResponse(upstreamResponse)
    ? createComboRequiredToolStreamGuard(
        parsed._rawBody,
        providerExecutedCallTypes,
        requiredStreamEvidence,
        normalizeRequiredToolItem,
        nativeExchange.request,
      )
    : undefined;

  const blockRewrites = [
    payloadRewrites.length > 0
      ? payloadRewriteAsBlockRewrite(composeSsePayloadRewrites(...payloadRewrites))
      : undefined,
    routedCustomToolNames.size > 0 || routedCustomToolRepairNames.size > 0
      ? createRoutedCustomToolRestoreBlockRewrite(
          routedCustomToolNames,
          translatorBudget,
          routedCustomToolRepairNames,
          declaredWireToolNames,
        )
      : undefined,
    routedToolSearchNames.size > 0
      ? createRoutedToolSearchRestoreBlockRewrite(routedToolSearchNames, translatorBudget)
      : undefined,
    githubCopilotRepairEnabled
      ? createGithubCopilotResponsesBlockRewrite(translatorBudget)
      : undefined,
    grokClientCompatibilityEnabled ? createGrokResponsesControlFrameBlockRewrite() : undefined,
    grokClientCompatibilityEnabled ? createGrokResponsesTimestampBlockRewrite() : undefined,
    grokClientCompatibilityEnabled
      ? createGrokResponsesSparseTerminalBlockRewrite(
          translatorBudget,
          nativeExchange.outboundRequestBody,
          {
            clientToolAuthorizationBody: currentTurnWireToolCatalogBody(parsed._rawBody, parsed._replayPrefixLen ?? 0),
            routedNamespaceToolAliases: responseEffects.routedNamespaceToolAliases,
            routedMuseToolNameAliases: responseEffects.routedMuseToolNameAliases,
            convertedRoutedCustomToolNames: routedCustomToolNames,
          },
        )
      : undefined,
    snapshotRepairEnabled
      ? createResponsesSnapshotBlockRewrite(nativeExchange.outboundRequestBody, translatorBudget)
      : undefined,
    route.provider.messagePhaseInference === true
      ? createResponsesPhaseInferenceBlockRewrite(translatorBudget)
      : undefined,
    responseEffects.plaintextV2AgentMessageToolNames.size > 0
      ? payloadRewriteAsBlockRewrite(createPlaintextV2AgentMessageCallRestoreRewrite(
          responseEffects.plaintextV2AgentMessageToolNames,
          responseEffects.plaintextV2AgentMessageAliasedToolNames,
        ))
      : undefined,
    createResponsesFieldBackfillBlockRewrite(),
    functionRepairSchemas.size > 0
      ? createResponsesFunctionToolRepairBlockRewrite(functionRepairSchemas, translatorBudget)
      : undefined,
    nativeExchange.undeclaredToolGuardActive || declaredWireToolNames.size > 0
      ? createUndeclaredToolCallGuardBlockRewrite(
          declaredWireToolNames,
          declaredNamelessClientCallTypes,
          providerExecutedCallTypes,
          declaredBareWireToolNames,
          recoverableBareCustomWireToolNames,
          {
            refuseUndeclared: nativeExchange.undeclaredToolGuardActive,
            onRefusal: message => rememberProxyErrorMessage(logCtx, message, {
              status: 502,
              type: "upstream_error",
              code: UNDECLARED_TOOL_CALL_ERROR_CODE,
            }),
          },
        )
      : undefined,
    rt.grokStreamRewriteEnabled
      ? createGrokUpstreamEnvelopeEchoBlockRewrite(
          !rt.canonicalBufferedJson && rememberPassthroughResponse
            ? (response) => {
                if (requiredStreamGuard) requiredStreamGuard.rememberCompleted(response, rememberPassthroughResponseChecked);
                else rememberPassthroughResponseChecked(response);
              }
            : undefined,
          {
            stripEnvelopeEcho: rt.grokUpstreamEchoEnabled,
            collapseCumulativeDeltas: isXaiGrokCliResponsesDestination(route.provider),
            translatorBudget,
          },
        )
      : undefined,
    requiredStreamGuard?.blockRewrite,
    createTerminalErrorRedactionBlockRewrite(nativeExchange.request.headers, maskCredential),
    rememberPlaintextBlock,
    (!rt.canonicalBufferedJson || !options.comboAttempt) && isLocalCodexImageClient(req.headers, options.admission?.kind, options.inboundWire)
      ? createHostedImageDisplayRewrite()
      : undefined,
    rt.estimateUsage && !rt.canonicalBufferedJson
      ? payloadRewriteAsBlockRewrite(createEstimatedUsagePayloadRewrite(rt.inputEstimate, route.modelId))
      : undefined,
  ].filter((rewrite): rewrite is NonNullable<typeof rewrite> => rewrite !== undefined);

  if (rt.estimateUsage && !rt.canonicalBufferedJson) headers.set(ESTIMATED_USAGE_HEADER, "when-missing");
  const clientBlockRewrite = blockRewrites.length > 0 ? composeSseBlockRewrites(...blockRewrites) : undefined;
  return {
    githubCopilotRepairEnabled,
    synthesizedCopyMask,
    forwardedEvidenceRedaction,
    requiredStreamInspector: requiredStreamGuard,
    clientBlockRewrite,
  };
}

async function deliverCanonicalBufferedJsonFromSse(
  rt: PassthroughDeliveryRuntime,
  passthroughSseBody: ReadableStream<Uint8Array>,
  pipeline: ReturnType<typeof buildPassthroughSseRewritePipeline>,
): Promise<Response> {
  const { config, options, logCtx, req } = rt.requestContext;
  const { translatorBudget } = rt.requestState;
  const { responseEffects, nativeExchange, upstreamResponse, headers, passthroughHeaderOptions } = rt;
  const { upstream, codexSafetyBufferingOptions, noteInspectedPayload, rememberPassthroughResponseChecked } = nativeExchange;
  const { synthesizedCopyMask, clientBlockRewrite, githubCopilotRepairEnabled } = pipeline;

  const signal = options.abortSignal ?? req.signal;
  const bufferedRead = bufferedResponsesReadOptions(
    resolveStallTimeoutMs(config.stallTimeoutSec, { localUpstream: nativeExchange.localUpstream }),
    BUFFERED_RESPONSES_TOTAL_TIMEOUT_MS,
    bufferedResetSelectionStartedAt(nativeExchange.upstreamResponse) ?? Date.now(),
  );
  const cancelAfterValidation = (): Response => {
    responseEffects.responseCompletionCancelled = true;
    options.onNativePassthroughCancel?.();
    return clientCancelledResponse();
  };
  const reportNativeTerminal = createReportNativeTerminal(rt, signal);

  const failBufferedTurn = (message: string, failure?: BufferedResponsesSseFailure): Response => {
    upstream.abort(new Error(message));
    const upstreamError = failure?.upstreamError;
    const upstreamRefusalCode = failure?.upstreamRefusalCode;
    const rawPresentation = upstreamError === undefined || failure === undefined
      ? undefined
      : bufferedBareErrorPresentation(failure, upstreamError);
    const presentation = rawPresentation === undefined
      ? undefined
      : {
          status: rawPresentation.status,
          error: {
            type: synthesizedCopyMask(rawPresentation.error.type),
            code: synthesizedCopyMask(rawPresentation.error.code),
            message: synthesizedCopyMask(rawPresentation.error.message),
          },
        };
    if (upstreamError !== undefined) {
      const error = presentation!.error;
      const terminalPayload = {
        type: "response.failed",
        response: { status: "failed", error, last_error: error },
      };
      logCtx.terminalHttpStatus = presentation!.status;
      noteInspectedPayload(terminalPayload);
      inspectResponseLogSsePayloadParsed(logCtx, JSON.stringify(terminalPayload), terminalPayload);
    }
    const failureStatus = logCtx.terminalHttpStatus ?? 502;
    if (responseEffects.recordTerminalOutcomes) {
      logCtx.transportPhase = "mid_stream";
      logCtx.terminalSource = "synthetic";
      if (logCtx.activeAttempt) logCtx.activeAttempt.streamAborted = true;
      rt.terminalRecorder?.("failed", failureStatus);
      options.onNativePassthroughTerminal?.("failed");
    }
    if (upstreamError !== undefined) {
      const failureHeaders = new Headers(headers);
      failureHeaders.set("content-type", "application/json");
      failureHeaders.delete("content-length");
      failureHeaders.delete("content-encoding");
      if (upstreamRefusalCode !== undefined) failureHeaders.delete("retry-after");
      const error = presentation!.error;
      return formatPassthroughUpstreamError(
        failureStatus,
        JSON.stringify({ error, ...(upstreamRefusalCode === undefined ? {} : { retryable: false }) }),
        { headers: failureHeaders, suppressRetryAfter: upstreamRefusalCode !== undefined },
      );
    }
    return formatErrorResponse(502, "upstream_error", message);
  };

  const deliverFailedCompletion = ({ payload, error }: BufferedFailedCompletion): Response => {
    if (signal.aborted) return cancelAfterValidation();
    if (Date.now() >= bufferedRead.deadlineAt) {
      return failBufferedTurn("buffered Responses turn exceeded the safe total deadline");
    }
    noteInspectedPayload(payload);
    inspectResponseLogSsePayloadParsed(logCtx, JSON.stringify(payload), payload);
    const status = logCtx.terminalHttpStatus ?? httpStatusFromTerminalError(error);
    logCtx.transportPhase = "terminal_sse";
    logCtx.terminalSource = "upstream";
    reportNativeTerminal?.("failed", status);
    const defaults = bufferedErrorDefaults(status);
    const clientError = {
      type: synthesizedCopyMask(error.type ?? defaults.type),
      code: synthesizedCopyMask(logCtx.terminalErrorCode ?? error.code ?? defaults.code),
      message: synthesizedCopyMask(error.message ?? "upstream reported a failed completion"),
    };
    const failureHeaders = sanitizePassthroughHeaders(headers, passthroughHeaderOptions);
    failureHeaders.set("content-type", "application/json");
    const response = markPreinspectedJsonResponse(formatPassthroughUpstreamError(
      status, JSON.stringify({ error: clientError }), { headers: failureHeaders },
    ));
    markResponseNonReplayable(response);
    return response;
  };

  let raw: BufferedResponsesSseResult | undefined = await collectBufferedResponsesSse(
    passthroughSseBody,
    upstream,
    { signal, terminalBoundary: codexSafetyBufferingOptions, read: bufferedRead, retainTranscript: true, maskCredential: synthesizedCopyMask },
  );
  if (!raw.ok) {
    if (raw.kind === "aborted" || signal.aborted) return cancelAfterValidation();
    const message = raw.kind === "oversized"
      ? "upstream SSE response exceeded the safe body limit"
      : raw.kind === "timeout"
        ? "upstream SSE response stalled before completing"
        : raw.kind === "malformed" || raw.kind === "missing_terminal"
          ? "upstream SSE response ended without one valid terminal response"
          : "upstream SSE response failed before a valid terminal response";
    return failBufferedTurn(message, raw);
  }
  if (raw.terminal.failedCompletion) return deliverFailedCompletion(raw.terminal.failedCompletion);
  if (!raw.bytes) return failBufferedTurn("upstream SSE transcript was not retained for rewriting");
  let rawBytes: Uint8Array | undefined = raw.bytes;
  raw = undefined;

  let bufferedClientBody: ReadableStream<Uint8Array> | undefined = clientBlockRewrite
    ? relaySseWithBlockRewrite(replayBufferedSse(rawBytes), clientBlockRewrite, translatorBudget)
    : replayBufferedSse(rawBytes);
  const client = await collectBufferedResponsesSse(bufferedClientBody, upstream, {
    signal,
    maskCredential: synthesizedCopyMask,
    read: bufferedRead,
    retainTranscript: false,
  });
  bufferedClientBody = undefined;
  if (!client.ok) {
    if (client.kind === "aborted" || signal.aborted) return cancelAfterValidation();
    const message = client.kind === "oversized"
      ? "rewritten SSE response exceeded the safe body limit"
      : client.kind === "timeout"
        ? "rewritten SSE response stalled before completing"
        : "rewritten SSE response did not contain one valid terminal response";
    return failBufferedTurn(message, client);
  }
  if (client.terminal.failedCompletion) return deliverFailedCompletion(client.terminal.failedCompletion);
  if (Date.now() >= bufferedRead.deadlineAt) {
    return failBufferedTurn("buffered Responses turn exceeded the safe total deadline");
  }
  if (signal.aborted) return cancelAfterValidation();

  const requiredFailure = await rt.requiredToolFailure(JSON.stringify(client.terminal.response));
  if (requiredFailure) {
    const usage = usageFromResponsesPayload(client.terminal.response.usage);
    if (usage && !logCtx.usageFromBridge) {
      if (!recordKeyWireAttemptUsage(logCtx, usage)) {
        logCtx.usage = usage;
        if (logCtx.activeAttempt) logCtx.activeAttempt.usage = usage;
      }
      logCtx.usageWireParsed = true;
    }
    return requiredFailure;
  }
  if (signal.aborted) return cancelAfterValidation();
  let clientJson = JSON.stringify(client.terminal.response);
  if (options.comboAttempt && isLocalCodexImageClient(req.headers, options.admission?.kind, options.inboundWire)) {
    const display = createHostedImageDisplayRewrite();
    try {
      clientJson = display.json(clientJson);
    } catch (error) {
      if (error instanceof RangeError) return formatErrorResponse(502, "upstream_error", "hosted image result exceeds local display limits");
      throw error;
    } finally {
      display.dispose?.();
    }
  }

  const effectInspector = createSseInspector({
    onTerminal: reportNativeTerminal,
    logCtx,
    onParsedPayload: noteInspectedPayload,
    onFirstOutput: options.onFirstOutput,
    pinCompletedResponseIdToFirstSeen: githubCopilotRepairEnabled,
  });
  try {
    for (let offset = 0; offset < rawBytes.byteLength; offset += 64 * 1024) {
      if (signal.aborted) return cancelAfterValidation();
      effectInspector.feed(rawBytes.subarray(offset, Math.min(rawBytes.byteLength, offset + 64 * 1024)));
      if (offset > 0 && offset % (1024 * 1024) === 0) {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        if (signal.aborted) return cancelAfterValidation();
      }
    }
    if (signal.aborted) return cancelAfterValidation();
    effectInspector.finish();
  } finally {
    effectInspector.dispose();
  }
  if (signal.aborted) return cancelAfterValidation();
  responseEffects.commitReasoningReplayServingRoute(nativeExchange.request.headers);
  rawBytes = undefined;
  if (client.terminal.status === "completed") {
    rememberPassthroughResponseChecked(client.terminal.response);
  }

  const jsonHeaders = sanitizePassthroughHeaders(headers, passthroughHeaderOptions);
  jsonHeaders.set("content-type", "application/json");
  return markPreinspectedJsonResponse(new Response(clientJson, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers: jsonHeaders,
  }));
}

function deliverStreamingPassthroughSse(
  rt: PassthroughDeliveryRuntime,
  rawSseBody: ReadableStream<Uint8Array>,
  pipeline: ReturnType<typeof buildPassthroughSseRewritePipeline>,
): Response {
  const { config, options, logCtx } = rt.requestContext;
  const { translatorBudget } = rt.requestState;
  const { responseEffects, nativeExchange, upstreamResponse, headers } = rt;
  const { upstream, codexSafetyBufferingOptions, rememberPassthroughResponse, rememberPassthroughResponseChecked, noteInspectedPayload } = nativeExchange;
  const { githubCopilotRepairEnabled, synthesizedCopyMask, forwardedEvidenceRedaction, requiredStreamInspector, clientBlockRewrite } = pipeline;

  const needsClientRewrite = clientBlockRewrite !== undefined;
  const passthroughSseBody = linkTurnPacesReads(logCtx)
    ? markPacedStream(sliceChunks(rawSseBody, LINK_PACED_SLICE_BYTES))
    : rawSseBody;
  const relayPlatform = relayPlatformForTests ?? process.platform;
  const win32EagerRewrite = isWin32EagerRewrite(relayPlatform, needsClientRewrite);
  const eagerPath = selectEagerPath(
    relayPlatform,
    needsClientRewrite,
    config.streamMode ?? "auto",
  );
  const forceCodexWsEagerRelay = isCodexWsUpstreamResponse(upstreamResponse);
  const inlineEagerRewrite = needsClientRewrite
    && (forceCodexWsEagerRelay || win32EagerRewrite || eagerPath?.useEagerRelay === true);
  const rememberCompleted = rememberPassthroughResponse && !rt.grokStreamRewriteEnabled && responseEffects.plaintextV2AgentMessageToolNames.size === 0
    ? rememberPassthroughResponseChecked
    : undefined;

  if (forceCodexWsEagerRelay || eagerPath?.useEagerRelay || win32EagerRewrite) {
    const turnAc = new AbortController();
    linkAbortSignal(upstream, turnAc.signal);
    registerTurn(turnAc, options.turnAdmissionLease);
    const reportNativeTerminal = createReportNativeTerminal(rt);
    const inspector = (requiredStreamInspector?.inspectorFactory ?? createSseInspector)({
      onTerminal: reportNativeTerminal,
      logCtx,
      onCompletedResponse: rememberCompleted,
      onParsedPayload: noteInspectedPayload,
      onFirstOutput: options.onFirstOutput,
      pinCompletedResponseIdToFirstSeen: githubCopilotRepairEnabled,
    });
    const eagerBody = relaySseEagerBounded(passthroughSseBody, turnAc, {
      inspectChunk: chunk => inspector.feed(chunk),
      finishInspection: () => inspector.finish(),
      disposeInspection: () => inspector.dispose(),
      sawTerminal: () => inspector.terminalSeen(),
      ...(clientBlockRewrite ? { rewriteBlocks: clientBlockRewrite } : {}),
      onSynthetic: (kind, reason) => {
        if (!reportNativeTerminal) return;
        if (kind === "incomplete") {
          logCtx.terminalSource = "synthetic";
          reportNativeTerminal("incomplete");
        } else if (reason === "upstream_error") {
          logCtx.terminalSource = "synthetic";
          reportNativeTerminal("failed", logCtx.terminalHttpStatus ?? 502);
        } else {
          logCtx.transportPhase = "mid_stream";
          logCtx.terminalSource = "synthetic";
          if (logCtx.activeAttempt) logCtx.activeAttempt.streamAborted = true;
          reportNativeTerminal("failed", 502);
        }
      },
      onClientCancel: () => {
        responseEffects.responseCompletionCancelled = true;
        options.onNativePassthroughCancel?.();
      },
      onDone: () => unregisterTurn(turnAc),
    }, {
      clientGoneSignal: options.abortSignal,
      terminalBoundary: codexSafetyBufferingOptions,
      maskCredential: synthesizedCopyMask,
      redactForwardedEvidence: forwardedEvidenceRedaction,
      onSyntheticTail: (payload, verdict) => noteRelaySyntheticTail(logCtx, payload, verdict),
      ...(inlineEagerRewrite ? { rewriteBudget: translatorBudget } : {}),
      ...(logCtx.upstreamError === undefined ? {} : { upstreamError: logCtx.upstreamError }),
    });
    if (!headers.has("content-type")) headers.set("content-type", "text/event-stream");
    return markEagerRelaySseResponse(
      markNativePassthroughSseResponse(new Response(eagerBody, {
        status: upstreamResponse.status,
        headers,
      })),
    );
  }

  const turnAc = new AbortController();
  const clientGone = new AbortController();
  const clientGoneSignal = options.abortSignal
    ? AbortSignal.any([clientGone.signal, options.abortSignal])
    : clientGone.signal;
  const [nativeBody, inspectBody] = teeWithBoundedInspection(passthroughSseBody, { clientGoneSignal });
  linkAbortSignal(upstream, turnAc.signal);
  registerTurn(turnAc, options.turnAdmissionLease);
  const inspectionConsumerOptions = {
    ...(requiredStreamInspector ? { inspectorFactory: requiredStreamInspector.inspectorFactory } : {}),
    clientGoneSignal,
    drainBounds: { ms: 15_000, bytes: 32 * 1024 * 1024 },
    upstream,
    pinCompletedResponseIdToFirstSeen: githubCopilotRepairEnabled,
    onParsedPayload: noteInspectedPayload,
  };
  if (responseEffects.recordTerminalOutcomes) {
    const reportNativeTerminal = createReportNativeTerminal(rt)!;
    consumeForInspection(
      inspectBody,
      reportNativeTerminal,
      turnAc.signal,
      () => unregisterTurn(turnAc),
      logCtx,
      () => {
        responseEffects.responseCompletionCancelled = true;
        options.onNativePassthroughCancel?.();
      },
      rememberCompleted,
      options.onFirstOutput,
      inspectionConsumerOptions,
    );
  } else {
    consumeForResponseLogMetadata(
      inspectBody,
      logCtx,
      turnAc.signal,
      () => unregisterTurn(turnAc),
      rememberCompleted,
      options.onFirstOutput,
      inspectionConsumerOptions,
    );
  }
  if (!headers.has("content-type")) headers.set("content-type", "text/event-stream");
  const rewrittenBody = clientBlockRewrite !== undefined
    ? relaySseWithBlockRewrite(nativeBody, clientBlockRewrite, translatorBudget)
    : nativeBody;
  const clientBody = relaySseWithFailedTail(
    rewrittenBody,
    upstream,
    (reason, terminalReceived) => {
      if (!terminalReceived) responseEffects.responseCompletionCancelled = true;
      clientGone.abort(reason);
    },
    {
      upstreamError: logCtx.upstreamError,
      terminalBoundary: codexSafetyBufferingOptions,
      maskCredential: synthesizedCopyMask,
      redactForwardedEvidence: forwardedEvidenceRedaction,
      onSyntheticTail: (payload, verdict) => noteRelaySyntheticTail(logCtx, payload, verdict)
    },
  );
  return markNativePassthroughSseResponse(new Response(clientBody, {
    status: upstreamResponse.status,
    headers,
  }));
}

function deliverNonSsePassthroughFallback(rt: PassthroughDeliveryRuntime): Response {
  const { options } = rt.requestContext;
  const { responseEffects, nativeExchange, upstreamResponse, headers } = rt;
  const { upstream } = nativeExchange;
  if (responseEffects.plaintextV2AgentMessageToolNames.size > 0) {
    try { void upstreamResponse.body?.cancel().catch(() => {}); } catch { /* already closed */ }
    return formatErrorResponse(502, "upstream_error", "plaintext V2 agent-message response used an unsupported content type");
  }
  responseEffects.commitReasoningReplayServingRoute(nativeExchange.request.headers);
  const body = relayWithAbort(upstreamResponse.body, upstream);
  const turnAc = new AbortController();
  const tracked = body ? trackStreamLifetime(body, turnAc, undefined, options.turnAdmissionLease) : null;
  return new Response(tracked, { status: upstreamResponse.status, headers });
}

async function deliverPassthroughJsonResponse(rt: PassthroughDeliveryRuntime): Promise<Response> {
  const { options, logCtx, req } = rt.requestContext;
  const { parsed, route, clientRequestedStream, translatorBudget } = rt.requestState;
  const { responseEffects, nativeExchange, upstreamResponse, headers } = rt;
  const {
    imageGenCallAliases,
    selfNamedNamespaceScrubAuthorization,
    authorizedBareNamespaceToolAliases,
    rememberPassthroughResponseChecked,
    routedCustomToolNames,
    routedCustomToolRepairNames,
    declaredWireToolNames,
    routedToolSearchNames,
    declaredNamelessClientCallTypes,
    providerExecutedCallTypes,
    declaredBareWireToolNames,
    recoverableBareCustomWireToolNames,
    normalizeFunctionCompletionJson,
  } = nativeExchange;

  const bounded = await readBoundedResponseBody(upstreamResponse, UPSTREAM_JSON_BODY_READ_OPTIONS);
  if (bounded.oversized) {
    return formatErrorResponse(502, "upstream_error", "upstream JSON response exceeded the safe body limit");
  }
  if (bounded.truncated) {
    return formatErrorResponse(502, "upstream_error", "upstream JSON response stalled before completing");
  }
  const text = bounded.text;
  inspectResponseLogJson(logCtx, text);
  const restoredNamespace = restoreRoutedNamespaceCallsInJson(
    scrubSelfNamedToolCallNamespaceInJson(
      restoreMuseToolNamesInJson(
        restoreImageGenCallsInJson(text, imageGenCallAliases),
        responseEffects.routedMuseToolNameAliases,
      ),
      selfNamedNamespaceScrubAuthorization,
    ),
    responseEffects.routedNamespaceToolAliases,
  );
  const restoredAuthorizedBareNamespace = restoreRoutedNamespaceCallsInJson(
    restoredNamespace,
    authorizedBareNamespaceToolAliases,
  );
  const restored = restoreRoutedCustomCallsInJson(
    restoredAuthorizedBareNamespace,
    routedCustomToolNames,
    routedCustomToolRepairNames,
    declaredWireToolNames,
  );
  const restoredToolSearch = restoreRoutedToolSearchCallsInJson(restored, routedToolSearchNames);
  const normalizedJson = normalizeFunctionCompletionJson(restoredToolSearch);
  const plaintextRestore = restorePlaintextV2AgentMessageCallsInJsonResult(
    normalizedJson,
    responseEffects.plaintextV2AgentMessageToolNames,
    responseEffects.plaintextV2AgentMessageAliasedToolNames,
  );
  if (plaintextRestore.overflowed) {
    return formatErrorResponse(502, "upstream_error", PLAINTEXT_V2_AGENT_MESSAGE_RESTORE_OVERFLOW_MESSAGE);
  }
  const modelRewritten = parsed._responseModelId !== undefined && parsed._responseModelId !== parsed.modelId
    ? rewriteResponsesModelJson(plaintextRestore.value, parsed._responseModelId)
    : plaintextRestore.value;
  let clientJson = rewriteResponsesIncompleteReasonJson(modelRewritten);

  if (rt.grokUpstreamEchoEnabled) {
    try {
      clientJson = stripGrokUpstreamEnvelopeEchoFromResponsesJson(clientJson);
    } catch (error) {
      if (!isTranslatorBudgetExceededError(error)) throw error;
      return markProxyError(formatErrorResponse(502, "upstream_error", "upstream translation buffer exceeded the safe limit", {
        code: "translation_buffer_limit",
        classified: true,
      }));
    }
  }
  if (nativeExchange.undeclaredToolGuardActive) {
    let undeclared: string | undefined;
    try {
      undeclared = undeclaredToolCallNameInResponse(
        JSON.parse(clientJson),
        declaredWireToolNames,
        declaredNamelessClientCallTypes,
        providerExecutedCallTypes,
        declaredBareWireToolNames,
        recoverableBareCustomWireToolNames,
      );
    } catch {
      undeclared = undefined;
    }
    if (undeclared !== undefined) {
      return markProxyError(formatErrorResponse(502, "upstream_error", undeclaredToolCallMessage(), {
        code: UNDECLARED_TOOL_CALL_ERROR_CODE,
      }));
    }
  }
  if (declaredWireToolNames.size > 0) {
    clientJson = normalizeDefaultNamespaceInJson(clientJson, declaredWireToolNames, declaredBareWireToolNames);
  }
  const requiredFailure = await rt.requiredToolFailure(clientJson);
  if (requiredFailure) return requiredFailure;
  responseEffects.commitReasoningReplayServingRoute(nativeExchange.request.headers);
  try {
    rememberPassthroughResponseChecked(
      JSON.parse(rt.grokUpstreamEchoEnabled ? clientJson : text) as { id?: unknown; output?: unknown; status?: unknown; model?: unknown },
    );
  } catch { /* non-JSON despite content-type; recording is best-effort */ }
  if (isLocalCodexImageClient(req.headers, options.admission?.kind, options.inboundWire)) {
    const imageDisplay = createHostedImageDisplayRewrite();
    try {
      clientJson = imageDisplay.json(clientJson);
    } catch (error) {
      if (error instanceof RangeError) {
        return formatErrorResponse(502, "upstream_error", "hosted image result exceeds local display limits");
      }
      throw error;
    } finally {
      imageDisplay.dispose?.();
    }
  }
  if (rt.estimateUsage && upstreamResponse.ok) {
    const estimated = estimatedUsageJson(clientJson, rt.inputEstimate(), route.modelId);
    if (estimated !== undefined) {
      clientJson = estimated;
      headers.set(ESTIMATED_USAGE_HEADER, "true");
      logCtx.clientResponseUsage = "estimated";
    }
  }
  if (
    clientRequestedStream === true
    && options.inboundTransport !== "websocket"
    && route.staticPolicy.model.responsesUpstreamStreaming === false
    && route.provider.adapter === "openai-responses"
  ) {
    let completed: Record<string, unknown> | undefined;
    try {
      const parsedCompleted = JSON.parse(clientJson) as unknown;
      if (!parsedCompleted || typeof parsedCompleted !== "object" || Array.isArray(parsedCompleted)) {
        throw new TypeError("bounded Responses JSON is not an object");
      }
      let candidate = parsedCompleted as Record<string, unknown>;
      if (hasResponsesItemIdRepair(route.provider.responsesItemIdRepair)) {
        candidate = repairResponsesJsonItemIds(candidate, route.provider.responsesItemIdRepair!, translatorBudget);
      }
      completed = candidate;
    } catch {
      // Non-JSON despite content-type: fall through to the plain relay.
    }
    if (completed) {
      let stream: ReadableStream<Uint8Array>;
      try {
        stream = responsesJsonToSseStream(completed);
      } catch (error) {
        if (error instanceof RangeError) {
          return formatErrorResponse(502, "upstream_error", "upstream JSON response exceeded the synthesized SSE item limit");
        }
        throw error;
      }
      const sseHeaders = new Headers(headers);
      sseHeaders.set("content-type", "text/event-stream");
      sseHeaders.set("cache-control", "no-store");
      return new Response(stream, {
        status: upstreamResponse.status,
        statusText: upstreamResponse.statusText,
        headers: sseHeaders,
      });
    }
  }
  let outboundJson = clientJson;
  if (
    options.inboundTransport === "websocket"
    && route.staticPolicy.model.responsesUpstreamStreaming === false
    && hasResponsesItemIdRepair(route.provider.responsesItemIdRepair)
  ) {
    try {
      outboundJson = JSON.stringify(repairResponsesJsonItemIds(
        JSON.parse(clientJson) as Record<string, unknown>,
        route.provider.responsesItemIdRepair!,
        translatorBudget,
      ));
    } catch {
      outboundJson = clientJson;
    }
  }
  return new Response(outboundJson, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers,
  });
}

/**
 * Model ids the user configured for the selected provider: its models and retention lists and
 * default. A provider-owned model hint that names one of them is relayed as the proxy's copy.
 * Live-discovered ids are not trusted here, because the upstream's own /models answer chose them;
 * neither is the selection list, which a model preset fills from that same discovered catalog.
 */
function providerKnownModels(provider: EpxProviderConfig): string[] {
  return [
    ...(provider.models ?? []), ...(provider.retainModels ?? []),
    ...(provider.defaultModel ? [provider.defaultModel] : []),
  ];
}

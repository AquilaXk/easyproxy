import { oauthSubscriptionMaker } from "../combos/suggestion-channel";
import { isCanonicalOpenAiForwardProvider } from "../providers/openai-forward-destination";
import { transientRetryOn5xxPolicyConfigError } from "../config/load-degrade";
import { providerRelativeSendPathConfigError } from "../config/provider-relative-send-path";
import {
  apiKeyTransportConfigError,
  autoReviewModelOverridesConfigError,
  autoReviewModelTargetConfigError,
  booleanRecordConfigError,
  contextTierRecordConfigError,
  credentialPinnedProviderConfigError,
  modelAdapterRecordConfigError,
  modelCapabilitiesConfigError,
  modelThinkingDisplayConfigError,
  nonBlankStringArrayConfigError,
  positiveIntegerConfigError,
  positiveIntegerRecordConfigError,
  projectContextConfigError,
  providerBaseUrlConfigError,
  providerForwardClientHeadersConfigError,
  providerHeadersConfigError,
  providerInputModalitiesConfigError,
  providerReasoningPinsConfigError,
  reasoningSummaryDeliveryRecordConfigError,
  thinkingDisplayConfigError,
  upstreamHttpVersionConfigError,
} from "../config/provider-validation";
import { initialModelSelection } from "../providers/initial-model-selection";
import {
  codexAutoStartEnabled,
  modelPreferHostedToolsConfigError,
  providerModelCostsConfigError,
  providerTimeoutOverrideConfigError,
  providerWebSearchBridgeConfigError,
  requestPacingConfigError,
  retryOn429PolicyConfigError,
  retryOnResetPolicyConfigError,
  sanitizeModelCostsForDisplay,
} from "../config";
import { providerDestinationConfigError } from "../lib/destination-policy";
import { gcpCredentialMarkerAccount, vertexAdcCredentialVerified, vertexConfiguredCredentialKind } from "../lib/gcp-adc";
import { selectVertexDiscoveryCredential } from "../providers/google-vertex-model-discovery";
import { providerEgressConfigError } from "../lib/provider-egress";
import { redactSecretString } from "../lib/redact";
import { DECLARABLE_HOSTED_TOOL_TYPES } from "../responses/hosted-tool-policy";
import {
  effectiveGoogleMode,
  getProviderRegistryEntry,
  providerCodexAccountMode,
  providerMatchesRegistryTransport,
  registryEntryForProviderDestination,
} from "../providers/registry";
import { providerConfigSeed } from "../providers/derive";
import { anthropicOAuthInstanceConfigError } from "../config/schema/anthropic-account-pool";
import { accountAutoPausePolicySchema } from "../config/schema/account-auto-pause";
import type { EpxConfig, EpxProviderConfig } from "../types";
import { openRouterRoutingConfigError } from "../providers/openrouter-routing";
import { modelAutoCompactTokenLimitsConfigError } from "../providers/auto-compact-budget";
import { vercelGatewayRoutingConfigError } from "../providers/vercel-gateway-routing";
import { googleVertexLocationConfigError } from "../providers/google-vertex-location";
import { xaiResponsesOptInState } from "../providers/xai-responses-opt-in";
import { providerModelDiscoveryConfigError } from "../providers/model-discovery-config";
import { compareCodeUnits } from "../lib/code-unit-order.mjs";

const FORBIDDEN_PROVIDER_RUNTIME_FIELDS = [
  "virtualModels", "codexAuthContext", "selectedForwardHeaders",
  "sidecarOutcomeRecorder", "_codexAccountOverride", "_codexAccountRequired",
  "_apiKeyAttempt", "_anthropicSlowMode",
] as const;

function sameCanonicalProviderSeed(actual: Record<string, unknown>, expected: EpxProviderConfig): boolean {
  const actualKeys = Object.keys(actual).sort(compareCodeUnits);
  const expectedKeys = Object.keys(expected).sort(compareCodeUnits);
  if (actualKeys.length !== expectedKeys.length || actualKeys.some((key, i) => key !== expectedKeys[i])) return false;
  return actualKeys.every(key => JSON.stringify(actual[key]) === JSON.stringify((expected as unknown as Record<string, unknown>)[key]));
}

function matchesCanonicalProviderSeed(actual: Record<string, unknown>, expected: EpxProviderConfig): boolean {
  return Object.keys(expected).every(
    key => Object.hasOwn(actual, key)
      && JSON.stringify(actual[key]) === JSON.stringify((expected as unknown as Record<string, unknown>)[key]),
  );
}

function positiveWindowValue(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function nativeContextOverlayError(raw: Record<string, unknown>): string | null {
  if (Object.hasOwn(raw, "contextWindow") && !positiveWindowValue(raw.contextWindow)) {
    return "provider openai contextWindow must be a positive safe integer";
  }
  if (Object.hasOwn(raw, "modelContextWindows")) {
    const windows = raw.modelContextWindows;
    if (typeof windows !== "object" || windows === null || Array.isArray(windows)) {
      return "provider openai modelContextWindows must be a plain object";
    }
    for (const [model, value] of Object.entries(windows as Record<string, unknown>)) {
      if (model.trim() === "") return "provider openai modelContextWindows keys must be nonblank model ids";
      if (!positiveWindowValue(value)) {
        return "provider openai modelContextWindows values must be positive safe integers";
      }
    }
  }
  return null;
}

function canonicalOpenAiSeedError(
  name: string,
  raw: Record<string, unknown>,
  options?: { allowOperatorOverlays?: boolean },
): string | null {
  const entry = getProviderRegistryEntry(name);
  const seed = entry ? providerConfigSeed(entry) : undefined;
  if (!Object.hasOwn(raw, "codexAccountMode") || (raw.codexAccountMode !== "pool" && raw.codexAccountMode !== "direct")) {
    return "provider openai codexAccountMode must be pool or direct";
  }
  if (seed) seed.codexAccountMode = raw.codexAccountMode;
  const canonicalCandidate = { ...raw };
  delete canonicalCandidate.pinnedReasoningEffort;
  delete canonicalCandidate.modelPinnedReasoningEfforts;
  delete canonicalCandidate.responsesSnapshotRepair;
  delete canonicalCandidate.projectResponsesLiteHostedSearchHistory;
  delete canonicalCandidate.modelCosts;
  delete canonicalCandidate.requestPacing;
  delete canonicalCandidate.retryOnReset;
  delete canonicalCandidate.transientRetryOn5xx;
  delete canonicalCandidate.accountAutoPause;
  const contextOverlayError = nativeContextOverlayError(raw);
  if (contextOverlayError) return contextOverlayError;
  delete canonicalCandidate.contextWindow;
  delete canonicalCandidate.modelContextWindows;
  delete canonicalCandidate.modelAutoCompactTokenLimits;
  delete canonicalCandidate.annotateEmptyToolOutputs;
  delete canonicalCandidate.forwardClientHeaders;
  delete canonicalCandidate.connectTimeoutMs;
  delete canonicalCandidate.stallTimeoutSec;
  if (raw.upstreamWebsocket !== undefined) {
    if (raw.upstreamWebsocket !== false) return "provider openai upstreamWebsocket must be false or omitted";
    delete canonicalCandidate.upstreamWebsocket;
  }
  const canonical = seed && (options?.allowOperatorOverlays
    ? matchesCanonicalProviderSeed(canonicalCandidate, seed)
    : sameCanonicalProviderSeed(canonicalCandidate, seed));
  return canonical ? null : `provider ${name} must equal the canonical built-in provider seed`;
}

/**
 * Validate a provider object arriving at the management write boundary. Returns an error
 * string, or null when the provider may be persisted. Caller-controlled names/fields are
 * redacted and JSON-escaped so secrets never reach the response.
 */
export function providerManagementConfigError(
  name: unknown,
  provider: unknown,
  options?: { allowOperatorOverlays?: boolean },
): string | null {
  if (typeof name !== "string" || !provider || typeof provider !== "object" || Array.isArray(provider)) {
    return "provider must be a plain object";
  }
  const raw = provider as Record<string, unknown>;
  if (raw.accountAutoPause !== undefined && !accountAutoPausePolicySchema.safeParse(raw.accountAutoPause).success) {
    return "accountAutoPause must be an object with optional boolean enabled and integer consecutiveFailures (1-100)";
  }
  const contextTiersError = contextTierRecordConfigError(raw.modelContextTiers);
  if (contextTiersError) return contextTiersError;
  const capabilitiesError = providerInputModalitiesConfigError(raw.inputModalities) ?? modelCapabilitiesConfigError(raw.modelCapabilities);
  if (capabilitiesError) return capabilitiesError;
  const pinsError = providerReasoningPinsConfigError(raw);
  if (pinsError) return pinsError;
  if (name === "openai" && (Object.hasOwn(raw, "autoReviewModel") || Object.hasOwn(raw, "autoReviewModelOverrides"))) {
    return "provider openai must not include autoReviewModel or autoReviewModelOverrides";
  }
  if (name === "openai" && Object.hasOwn(raw, "allowPrivateNetwork")) {
    return "provider openai must not include allowPrivateNetwork";
  }
  if (name === "openai" && Object.hasOwn(raw, "headers")) {
    return "provider openai must not include headers";
  }
  const autoReviewTargetError = autoReviewModelTargetConfigError(raw.autoReviewModel, "autoReviewModel", true);
  if (autoReviewTargetError) return autoReviewTargetError;
  const autoReviewMapError = autoReviewModelOverridesConfigError(raw.autoReviewModelOverrides, "autoReviewModelOverrides", true);
  if (autoReviewMapError) return autoReviewMapError;
  for (const field of FORBIDDEN_PROVIDER_RUNTIME_FIELDS) {
    if (Object.hasOwn(raw, field)) return `provider ${name} must not include runtime field "${field}"`;
  }
  if (name === "chatgpt") return "provider chatgpt is reserved for internal credential compatibility";
  if (name === "openai-multi") return "provider openai-multi is reserved for legacy config migration";
  const redactedName = JSON.stringify(redactSecretString(name));
  const timeoutOverrideError = providerTimeoutOverrideConfigError(raw);
  if (timeoutOverrideError) return `provider ${redactedName} ${timeoutOverrideError}`;
  if (name === "openai") {
    const seedError = canonicalOpenAiSeedError(name, raw, options);
    if (seedError) return seedError;
  } else if (Object.hasOwn(raw, "codexAccountMode")) {
    return `provider ${name} must not include codexAccountMode`;
  }
  const typed = provider as unknown as EpxProviderConfig;
  const markerError = anthropicOAuthInstanceConfigError({ providers: { [name]: provider } });
  if (markerError) return markerError;
  const baseUrlError = providerBaseUrlConfigError(typed.baseUrl);
  if (baseUrlError) return `provider ${name} ${baseUrlError}`;
  if (effectiveGoogleMode(name, typed) === "vertex" && typed.location !== undefined) {
    const locationError = googleVertexLocationConfigError(typed.location);
    if (locationError) return `provider ${name} ${locationError}`;
  }
  const destinationError = providerDestinationConfigError(name, typed);
  if (destinationError) return `provider ${name} ${destinationError}`;
  for (const field of ["responsesPath", "chatCompletionsPath"] as const) {
    const sendPathError = providerRelativeSendPathConfigError(field, raw[field]);
    if (sendPathError) return `provider ${redactedName} ${sendPathError}`;
  }
  const headersError = providerHeadersConfigError(typed.headers);
  if (headersError) return `provider ${name} ${headersError}`;
  const forwardClientHeadersError = providerForwardClientHeadersConfigError(raw.forwardClientHeaders);
  if (forwardClientHeadersError) return `provider ${name} ${forwardClientHeadersError}`;
  const retryOn429Error = retryOn429PolicyConfigError(raw.retryOn429);
  if (retryOn429Error) return `provider ${redactedName} ${retryOn429Error}`;
  const transientRetryError = transientRetryOn5xxPolicyConfigError(raw.transientRetryOn5xx);
  if (transientRetryError) return `provider ${redactedName} ${transientRetryError}`;
  const retryOnResetError = retryOnResetPolicyConfigError(raw.retryOnReset);
  if (retryOnResetError) return `provider ${redactedName} ${retryOnResetError}`;
  const requestPacingError = requestPacingConfigError(raw.requestPacing);
  if (requestPacingError) return `provider ${redactedName} ${requestPacingError}`;
  const webSearchBridgeError = providerWebSearchBridgeConfigError(raw.webSearchBridge, name, typed);
  if (webSearchBridgeError) return `provider ${redactedName} ${webSearchBridgeError}`;
  const upstreamHttpVersionError = upstreamHttpVersionConfigError(raw.upstreamHttpVersion);
  if (upstreamHttpVersionError) return `provider ${redactedName} ${upstreamHttpVersionError}`;
  const egressError = providerEgressConfigError(typed);
  if (egressError) return `provider ${redactedName} ${egressError}`;
  const modelCostsError = providerModelCostsConfigError(raw.modelCosts);
  if (modelCostsError) return `provider ${redactedName} ${modelCostsError}`;
  const apiKeyTransportError = apiKeyTransportConfigError(typed);
  if (apiKeyTransportError) return `provider ${name} ${apiKeyTransportError}`;
  const projectContextError = projectContextConfigError(typed);
  if (projectContextError) return `provider ${redactedName} ${projectContextError}`;
  const maxInputError = positiveIntegerRecordConfigError(raw.modelMaxInputTokens, "modelMaxInputTokens");
  if (maxInputError) return `provider ${name} ${maxInputError}`;
  const autoCompactError = modelAutoCompactTokenLimitsConfigError(
    raw.modelAutoCompactTokenLimits,
    { requireNativeIds: name === "openai" },
  );
  if (autoCompactError) return `provider ${redactedName} ${autoCompactError}`;
  const reasoningSummariesError = booleanRecordConfigError(raw.modelSupportsReasoningSummaries, "modelSupportsReasoningSummaries");
  if (reasoningSummariesError) return `provider ${name} ${reasoningSummariesError}`;
  const suppressSyntheticMaxError = booleanRecordConfigError(raw.modelSuppressSyntheticMax, "modelSuppressSyntheticMax");
  if (suppressSyntheticMaxError) return `provider ${name} ${suppressSyntheticMaxError}`;
  const verbositySupportError = booleanRecordConfigError(raw.modelSupportsVerbosity, "modelSupportsVerbosity");
  if (verbositySupportError) return `provider ${name} ${verbositySupportError}`;
  const reasoningSummaryDeliveryError = reasoningSummaryDeliveryRecordConfigError(
    raw.modelReasoningSummaryDelivery,
    raw.modelSupportsReasoningSummaries,
  );
  if (reasoningSummaryDeliveryError) return `provider ${name} ${reasoningSummaryDeliveryError}`;
  const thinkingDisplayError = thinkingDisplayConfigError(raw.thinkingDisplay);
  if (thinkingDisplayError) return `provider ${name} ${thinkingDisplayError}`;
  const modelThinkingDisplayError = modelThinkingDisplayConfigError(raw.modelThinkingDisplay);
  if (modelThinkingDisplayError) return `provider ${name} ${modelThinkingDisplayError}`;
  const modelAdaptersError = modelAdapterRecordConfigError(raw.modelAdapters, "modelAdapters", name, typed);
  if (modelAdaptersError) return `provider ${name} ${modelAdaptersError}`;
  const credentialPinError = credentialPinnedProviderConfigError(name, typed);
  if (credentialPinError) return `provider ${name} ${credentialPinError}`;
  const preferHostedToolsError = modelPreferHostedToolsConfigError(
    raw.modelPreferHostedTools, "modelPreferHostedTools", name, typed,
  );
  if (preferHostedToolsError) return `provider ${name} ${preferHostedToolsError}`;
  if (raw.projectResponsesLiteHostedSearchHistory !== undefined && typeof raw.projectResponsesLiteHostedSearchHistory !== "boolean") {
    return `provider ${name} projectResponsesLiteHostedSearchHistory must be a boolean`;
  }
  if (raw.responsesSnapshotRepair !== undefined && typeof raw.responsesSnapshotRepair !== "boolean") {
    return `provider ${name} responsesSnapshotRepair must be a boolean`;
  }
  if (raw.xaiResponsesXSearch !== undefined && typeof raw.xaiResponsesXSearch !== "boolean") {
    return `provider ${name} xaiResponsesXSearch must be a boolean`;
  }
  const minMaxOutputError = positiveIntegerConfigError(raw.minMaxOutputTokens, "minMaxOutputTokens");
  if (minMaxOutputError) return `provider ${name} ${minMaxOutputError}`;
  const defaultMaxOutputError = positiveIntegerConfigError(raw.defaultMaxOutputTokens, "defaultMaxOutputTokens");
  if (defaultMaxOutputError) return `provider ${name} ${defaultMaxOutputError}`;
  const maxOutputError = positiveIntegerRecordConfigError(raw.modelMaxOutputTokens, "modelMaxOutputTokens");
  if (maxOutputError) return `provider ${name} ${maxOutputError}`;
  const structuredOutputOptOutError = nonBlankStringArrayConfigError(raw.noStructuredOutputModels, "noStructuredOutputModels");
  if (structuredOutputOptOutError) return `provider ${name} ${structuredOutputOptOutError}`;
  const jsonSchemaOptOutError = nonBlankStringArrayConfigError(raw.noJsonSchemaModels, "noJsonSchemaModels");
  if (jsonSchemaOptOutError) return `provider ${name} ${jsonSchemaOptOutError}`;
  const retainModelsError = nonBlankStringArrayConfigError(raw.retainModels, "retainModels");
  if (retainModelsError) return `provider ${name} ${retainModelsError}`;
  const modelDiscoveryError = providerModelDiscoveryConfigError(raw.modelDiscovery);
  if (modelDiscoveryError) return `provider ${redactedName} ${modelDiscoveryError}`;
  const toolReasoningOptOutError = nonBlankStringArrayConfigError(raw.omitReasoningEffortWithToolsModels, "omitReasoningEffortWithToolsModels");
  if (toolReasoningOptOutError) return `provider ${name} ${toolReasoningOptOutError}`;
  for (const field of ["unsupportedHostedTools", "unsupportedHostedToolsWithClientTools"] as const) {
    const hostedToolsError = nonBlankStringArrayConfigError(raw[field], field);
    if (hostedToolsError) return `provider ${name} ${hostedToolsError}`;
    if (!Array.isArray(raw[field])) continue;
    const unknownTool = (raw[field] as unknown[])
      .find(tool => typeof tool === "string" && !DECLARABLE_HOSTED_TOOL_TYPES.has(tool.trim()));
    if (unknownTool !== undefined) {
      return `provider ${name} ${field} must name only hosted tool types: ${[...DECLARABLE_HOSTED_TOOL_TYPES].join(", ")}`;
    }
  }
  const openRouterError = openRouterRoutingConfigError(typed);
  if (openRouterError) return `provider ${name} ${openRouterError}`;
  const vercelError = vercelGatewayRoutingConfigError(typed);
  if (vercelError) return `provider ${name} ${vercelError}`;
  if (typed.authMode === "local") {
    const entry = getProviderRegistryEntry(name);
    if (entry && entry.authKind !== "local") {
      return `provider ${name} cannot use authMode "local" — its registry entry requires ${entry.authKind} auth`;
    }
  }
  if (typed.authMode === "forward") {
    const normalizedName = name.trim().toLowerCase();
    const base = typed.baseUrl.replace(/\/+$/, "");
    const isBuiltInChatGptForward = normalizedName === "openai"
      && typed.adapter === "openai-responses"
      && base === "https://chatgpt.com/backend-api/codex";
    if (isBuiltInChatGptForward) return null;
    return `provider ${name} uses reserved authMode "forward"; configure ChatGPT passthrough via the built-in provider`;
  }
  return null;
}

export function publicProviderBaseUrl(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "(invalid URL)";
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().replace(/\/$/, baseUrl.endsWith("/") ? "/" : "");
  } catch {
    return "(invalid URL)";
  }
}

export function copyIfDefined<K extends keyof EpxProviderConfig>(
  out: Record<string, unknown>,
  provider: EpxProviderConfig,
  key: K,
): void {
  const value = provider[key];
  if (value !== undefined) out[key as string] = value as unknown;
}

type ProviderConfigFieldPolicy = "editor" | "redacted" | "runtime";

const PROVIDER_CONFIG_FIELD_POLICY = {
  alias: "editor",
  modelAliases: "editor",
  aliasTemplate: "editor",
  modelDisplayNames: "editor",
  defaultAliases: "editor",
  adapter: "editor",
  codexToolMode: "editor",
  projectContext: "editor",
  requestPacing: "editor",
  connectTimeoutMs: "editor",
  stallTimeoutSec: "editor",
  mcpMaxTools: "editor",
  mcpMaxSchemaBytes: "editor",
  mcpMaxResultBytes: "editor",
  modelAdapters: "editor",
  fastWire: "editor",
  responseTierAuthoritative: "editor",
  fastEnabled: "editor",
  baseUrl: "editor",
  responsesPath: "editor",
  chatCompletionsPath: "editor",
  commandCodeVersion: "editor",
  statelessResponses: "editor",
  requiresAdjacentResponsesToolResults: "editor",
  requiresPairedResponsesToolResults: "editor",
  annotateEmptyToolOutputs: "editor",
  supportsServiceTier: "editor",
  modelSupportsServiceTier: "editor",
  promoteAdditionalTools: "editor",
  preserveResponsesReasoningContent: "editor",
  preserveResponsesInputItemIds: "editor",
  preserveResponsesMessageMetadata: "editor",
  projectResponsesLiteHostedSearchHistory: "editor",
  dropResponsesReasoningItems: "editor",
  modelReasoningEffortsAuthoritative: "editor",
  decodesNativeCompactionBlobs: "editor",
  supportsNativeCompactionTrigger: "editor",
  supportsNativeCompactEndpoint: "editor",
  allowEncryptedV2AgentTasks: "editor",
  allowPrivateNetwork: "editor",
  proxy: "redacted",
  noProxy: "editor",
  upstreamHttpVersion: "editor",
  upstreamWebsocket: "editor",
  directGeminiWireRenames: "editor",
  googleToolSchemaPolicy: "editor",
  disabled: "editor",
  codexAccountMode: "editor",
  apiKey: "redacted",
  apiKeyTransport: "editor",
  apiKeyPool: "redacted",
  apiKeyPoolStrategy: "editor",
  accountAutoPause: "editor",
  apiKeySelectionRevision: "runtime",
  _apiKeyAttempt: "runtime",
  _anthropicSlowMode: "runtime",
  defaultModel: "editor",
  models: "editor",
  liveModels: "editor",
  modelDiscovery: "editor",
  selectedModels: "editor",
  initialModelSelection: "runtime",
  retainModels: "editor",
  newModelPolicy: "editor",
  modelPreset: "editor",
  contextWindow: "editor",
  inferContextWindow: "editor",
  modelContextWindows: "editor",
  modelContextTiers: "editor",
  modelInputModalities: "editor",
  inputModalities: "editor",
  modelCapabilities: "editor",
  modelMaxInputTokens: "runtime",
  modelAutoCompactTokenLimits: "editor",
  defaultMaxOutputTokens: "editor",
  minMaxOutputTokens: "editor",
  modelMaxOutputTokens: "editor",
  modelCosts: "editor",
  creditPriceUsd: "editor",
  headers: "redacted",
  forwardClientHeaders: "editor",
  openRouterRouting: "editor",
  modelOpenRouterRouting: "editor",
  vercelGatewayRouting: "editor",
  modelVercelGatewayRouting: "editor",
  authMode: "editor",
  oauthAccountFailover: "editor",
  anthropicAccountPool: "editor",
  anthropicOAuthInstance: "editor",
  keyOptional: "editor",
  freeTier: "editor",
  note: "editor",
  modelSuffixBracketStrip: "editor",
  refreshPolicy: "editor",
  reasoningEfforts: "editor",
  modelReasoningEfforts: "editor",
  modelSuppressSyntheticMax: "editor",
  modelDefaultReasoningEfforts: "editor",
  pinnedReasoningEffort: "editor",
  modelPinnedReasoningEfforts: "editor",
  autoReviewModel: "editor",
  autoReviewModelOverrides: "editor",
  modelSupportsReasoningSummaries: "editor",
  modelSupportsVerbosity: "editor",
  supportsVerbosity: "editor",
  modelReasoningSummaryDelivery: "editor",
  thinkingDisplay: "editor",
  modelThinkingDisplay: "editor",
  modelPreferHostedTools: "editor",
  supportsOpenAiWebSearchToolFields: "editor",
  xaiResponsesXSearch: "editor",
  xaiResponsesDefaultVersion: "runtime",
  zaiResponsesDefaultVersion: "runtime",
  supportsResponsesCustomTools: "editor",
  unsupportedHostedTools: "editor",
  unsupportedHostedToolsWithClientTools: "editor",
  responsesSnapshotRepair: "editor",
  webSearchBridge: "editor",
  reasoningEffortMap: "editor",
  modelReasoningEffortMap: "editor",
  reasoningWireFormat: "editor",
  noReasoningModels: "editor",
  noTemperatureModels: "editor",
  noTopPModels: "editor",
  noStopModels: "editor",
  arkKimiResponsesModels: "editor",
  noPenaltyModels: "editor",
  noStructuredOutputModels: "editor",
  noJsonSchemaModels: "editor",
  omitReasoningEffortWithToolsModels: "editor",
  parallelToolCalls: "editor",
  pinParallelToolCallsFalse: "editor",
  terminalContinuationGuard: "editor",
  openaiChatEofTolerance: "editor",
  foldDeveloperRoleToSystem: "editor",
  singleLeadingSystemMessage: "editor",
  promptCacheKey: "editor",
  promptCacheKeyLaneSharding: "editor",
  cacheAffinity: "editor",
  chatServiceTier: "editor",
  responsesItemIdRepair: "editor",
  autoToolChoiceOnlyModels: "editor",
  preserveReasoningContentModels: "editor",
  requiresReasoningPlaceholderModels: "editor",
  showThinkingSummary: "editor",
  hideRawReasoning: "editor",
  rawReasoningAsSummary: "editor",
  retryOn429: "editor",
  transientRetryOn5xx: "editor",
  retryOnReset: "editor",
  reasoningSplitModels: "editor",
  inlineThinkTagModels: "editor",
  leakedToolCallModels: "editor",
  reasoningDetailsModels: "editor",
  thinkingToggleModels: "editor",
  thinkingBudgetModels: "editor",
  escapeBuiltinToolNames: "editor",
  anthropicEofTolerance: "editor",
  anthropicImageContextRecovery: "editor",
  forwardAdvisorTool: "editor",
  perMessageEffort: "editor",
  gatewayToolSearch: "editor",
  thinkingBudgetRectifier: "editor",
  noVisionModels: "editor",
  googleMode: "editor",
  project: "editor",
  location: "editor",
  mcpServers: "redacted",
  desktopExecutor: "redacted",
  unsafeAllowNativeLocalExec: "editor",
  nativeLocalExec: "editor",
  messagePhaseInference: "editor",
  estimateMissingUsage: "editor",
  anthropicOAuthUserInstructions: "editor",
} as const satisfies Record<keyof EpxProviderConfig, ProviderConfigFieldPolicy>;

type ProviderFieldWithPolicy<Policy extends ProviderConfigFieldPolicy> = {
  [Field in keyof typeof PROVIDER_CONFIG_FIELD_POLICY]:
    typeof PROVIDER_CONFIG_FIELD_POLICY[Field] extends Policy ? Field : never;
}[keyof typeof PROVIDER_CONFIG_FIELD_POLICY];

type RedactedProviderField = ProviderFieldWithPolicy<"redacted">;
type RuntimeProviderField = ProviderFieldWithPolicy<"runtime">;

export const REDACTED_PROVIDER_FIELDS = Object.freeze(Object.entries(PROVIDER_CONFIG_FIELD_POLICY)
  .filter(([, policy]) => policy === "redacted")
  .map(([field]) => field as RedactedProviderField));
const RUNTIME_PROVIDER_FIELDS = Object.freeze(Object.entries(PROVIDER_CONFIG_FIELD_POLICY)
  .filter(([, policy]) => policy === "runtime")
  .map(([field]) => field as RuntimeProviderField));

const PROVIDER_EDITOR_DERIVED_FIELDS = [
  ...RUNTIME_PROVIDER_FIELDS,
  ...FORBIDDEN_PROVIDER_RUNTIME_FIELDS,
  "fetch",
  "hasApiKey",
  "hasHeaders",
  "xaiResponsesOptInState",
] as const;

export const PROVIDER_EDITOR_DENIED_FIELDS = [
  ...REDACTED_PROVIDER_FIELDS,
  ...PROVIDER_EDITOR_DERIVED_FIELDS,
] as const;

export type ProviderEditorProviderDTO = Omit<EpxProviderConfig, RedactedProviderField | RuntimeProviderField>
  & Record<string, unknown>;

export interface ProviderEditorConfigDTO {
  defaultProvider: string;
  providers: Record<string, ProviderEditorProviderDTO>;
}

export type ProviderEditorConfigParseResult =
  | { ok: true; value: ProviderEditorConfigDTO }
  | { ok: false; error: string; code: "invalid_provider_editor_body" | "invalid_provider_editor_field" };

const PROVIDER_EDITOR_DENIED_FIELD_SET = new Set<string>(PROVIDER_EDITOR_DENIED_FIELDS);
const PROVIDER_CONFIG_FIELD_SET = new Set<string>(Object.keys(PROVIDER_CONFIG_FIELD_POLICY));

function isPlainDataRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function providerEditorProviderDTO(name: string, provider: EpxProviderConfig): ProviderEditorProviderDTO {
  const dto = Object.fromEntries(Object.entries(provider)
    .filter(([field]) => PROVIDER_CONFIG_FIELD_SET.has(field) && !PROVIDER_EDITOR_DENIED_FIELD_SET.has(field))
    .map(([field, value]) => [field, structuredClone(value)])) as Record<string, unknown>;
  dto.baseUrl = publicProviderBaseUrl(provider.baseUrl);
  const modelCosts = sanitizeModelCostsForDisplay(provider.modelCosts);
  if (modelCosts) dto.modelCosts = modelCosts;
  else delete dto.modelCosts;

  const registryNote = (providerMatchesRegistryTransport(name, provider)
    ? getProviderRegistryEntry(name)
    : registryEntryForProviderDestination(provider))?.note;
  if (typeof registryNote === "string" && registryNote.trim()) dto.note = registryNote;
  const codexAccountMode = providerCodexAccountMode(name, provider);
  if (codexAccountMode) dto.codexAccountMode = codexAccountMode;
  return dto as ProviderEditorProviderDTO;
}

/** The complete non-secret provider shape the raw GUI editor may round-trip. */
export function providerEditorConfigDTO(config: EpxConfig): ProviderEditorConfigDTO {
  const providers: Record<string, ProviderEditorProviderDTO> = Object.create(null);
  for (const [name, provider] of Object.entries(config.providers)) {
    providers[name] = providerEditorProviderDTO(name, provider);
  }
  return { defaultProvider: config.defaultProvider, providers };
}

/** Parse an editor snapshot; unknown, redacted, and derived fields fail closed. */
export function parseProviderEditorConfigDTO(value: unknown): ProviderEditorConfigParseResult {
  if (!isPlainDataRecord(value)) {
    return { ok: false, error: "provider editor config must be a plain object", code: "invalid_provider_editor_body" };
  }
  const rootKeys = Object.keys(value);
  if (rootKeys.length !== 2 || !Object.hasOwn(value, "defaultProvider") || !Object.hasOwn(value, "providers")) {
    return { ok: false, error: "provider editor config must contain only defaultProvider and providers", code: "invalid_provider_editor_body" };
  }
  if (typeof value.defaultProvider !== "string" || value.defaultProvider.trim() === "") {
    return { ok: false, error: "defaultProvider must be a non-empty string", code: "invalid_provider_editor_body" };
  }
  if (!isPlainDataRecord(value.providers)) {
    return { ok: false, error: "providers must be a plain object", code: "invalid_provider_editor_body" };
  }

  const providers: Record<string, ProviderEditorProviderDTO> = Object.create(null);
  for (const [name, provider] of Object.entries(value.providers)) {
    if (!isPlainDataRecord(provider)) {
      return { ok: false, error: `provider ${JSON.stringify(redactSecretString(name))} must be a plain object`, code: "invalid_provider_editor_body" };
    }
    const deniedField = Object.keys(provider).find(field =>
      !PROVIDER_CONFIG_FIELD_SET.has(field) || PROVIDER_EDITOR_DENIED_FIELD_SET.has(field));
    if (deniedField) {
      return {
        ok: false,
        error: `provider ${JSON.stringify(redactSecretString(name))} contains non-editable field ${JSON.stringify(redactSecretString(deniedField))}`,
        code: "invalid_provider_editor_field",
      };
    }
    providers[name] = structuredClone(provider) as ProviderEditorProviderDTO;
  }
  return {
    ok: true,
    value: { defaultProvider: value.defaultProvider, providers },
  };
}

/** Public dashboard DTO for config.json: provider entries with secrets stripped and documented fields exposed (including `modelCosts`). */
export function safeConfigDTO(config: EpxConfig): unknown {
  const editor = providerEditorConfigDTO(config);
  const providers: Record<string, Record<string, unknown>> = {};
  for (const [name, provider] of Object.entries(config.providers)) {
    const dto: Record<string, unknown> = {
      ...editor.providers[name],
      hasApiKey: !!provider.apiKey,
      hasHeaders: !!provider.headers && Object.keys(provider.headers).length > 0,
      ...(provider.authMode === "oauth" ? { knownSubscriptionOAuth: oauthSubscriptionMaker({ ...provider, name }) !== undefined } : {}),
      ...(provider.authMode === "forward" ? { canonicalOpenAiForward: isCanonicalOpenAiForwardProvider(provider) } : {}),
    };
    const registry = getProviderRegistryEntry(name);
    const vertex = (provider.adapter === "google" && effectiveGoogleMode(name, provider) === "vertex")
      || (registry?.adapter === "google" && (provider.googleMode ?? registry.googleMode) === "vertex"
        && providerMatchesRegistryTransport(name, provider));
    if (vertex) {
      const key = provider.apiKey;
      dto.vertexCredentialKind = vertexConfiguredCredentialKind(key);
      if (dto.vertexCredentialKind === "ambient" || dto.vertexCredentialKind === "marker") {
        try {
          const selection = selectVertexDiscoveryCredential(provider);
          if (selection.kind === "adc") dto.vertexCredentialVerified = vertexAdcCredentialVerified(gcpCredentialMarkerAccount(selection.marker));
        } catch {
          dto.vertexCredentialVerified = false;
        }
      }
    }
    if (name === "xai") {
      dto.xaiResponsesOptInState = xaiResponsesOptInState(provider);
    }
    const selection = initialModelSelection(provider);
    if (selection) dto.initialModelSelection = selection;
    providers[name] = dto;
  }
  return {
    port: config.port,
    hostname: config.hostname ?? "127.0.0.1",
    defaultProvider: config.defaultProvider,
    defaultModelAliases: config.defaultModelAliases,
    codexAutoStart: codexAutoStartEnabled(config),
    websockets: config.websockets,
    oauthOpenBrowser: config.oauthOpenBrowser !== false,
    showCodexCredits: config.showCodexCredits === true,
    subscriptionReserve: config.subscriptionReserve,
    providers,
  };
}

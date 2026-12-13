import type { EpxConfig } from "../types";
import {
  isRetiredGoogleAntigravity,
  RETIRED_GOOGLE_ANTIGRAVITY_ALIAS,
  RETIRED_GOOGLE_ANTIGRAVITY_PROVIDER,
} from "../providers/retired-google-antigravity";
import {
  hasPluginGuardrails,
  hasRouteAdvisors,
  runPluginGuardrails,
  runPluginRouteAdvisors,
} from "../plugins/lifecycle-hooks";

// WHY: Bound text preview handed to plugin guardrails so large multi-MB prompts never allocate giant strings.
const MAX_GUARDRAIL_PREVIEW_CHARS = 2_048;

type Rec = Record<string, unknown>;
const isRec = (value: unknown): value is Rec =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function extractBoundedTextPreview(body: unknown): string | undefined {
  if (!isRec(body)) return undefined;
  const parts: string[] = [];
  let chars = 0;
  const push = (value: unknown) => {
    if (chars >= MAX_GUARDRAIL_PREVIEW_CHARS || typeof value !== "string") return;
    const trimmed = value.trim();
    if (!trimmed) return;
    const remaining = MAX_GUARDRAIL_PREVIEW_CHARS - chars;
    const slice = trimmed.length > remaining ? trimmed.slice(0, remaining) : trimmed;
    parts.push(slice);
    chars += slice.length;
  };
  const visitContent = (content: unknown) => {
    if (typeof content === "string") {
      push(content);
      return;
    }
    if (!Array.isArray(content)) return;
    for (const item of content) {
      if (chars >= MAX_GUARDRAIL_PREVIEW_CHARS) break;
      if (typeof item === "string") push(item);
      else if (isRec(item)) {
        push(item.text);
        push(item.input_text);
      }
    }
  };

  if (typeof body.input === "string") push(body.input);
  else if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (chars >= MAX_GUARDRAIL_PREVIEW_CHARS) break;
      if (typeof item === "string") push(item);
      else if (isRec(item)) visitContent(item.content);
    }
  }
  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (chars >= MAX_GUARDRAIL_PREVIEW_CHARS) break;
      if (isRec(msg)) visitContent(msg.content);
    }
  }
  if (Array.isArray(body.contents)) {
    for (const turn of body.contents) {
      if (chars >= MAX_GUARDRAIL_PREVIEW_CHARS) break;
      if (isRec(turn) && Array.isArray(turn.parts)) visitContent(turn.parts);
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function isRetiredAntigravityProviderName(providerName: string, config: EpxConfig): boolean {
  const normalized = providerName.trim().toLowerCase();
  if (!normalized) return false;
  if (isRetiredGoogleAntigravity(normalized)) return true;
  return normalized === RETIRED_GOOGLE_ANTIGRAVITY_ALIAS
    && Object.hasOwn(config.providers, RETIRED_GOOGLE_ANTIGRAVITY_PROVIDER)
    && !Object.hasOwn(config.providers, RETIRED_GOOGLE_ANTIGRAVITY_ALIAS);
}

function isRetiredAntigravitySelector(value: string, config: EpxConfig): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  const sepIdx = trimmed.search(/[/:]/);
  const prefix = sepIdx > 0 ? trimmed.slice(0, sepIdx) : trimmed;
  return isRetiredAntigravityProviderName(prefix, config);
}

/**
 * Invoke registered `registerRouteAdvisor` plugins with a strict 0-allocation fastpath when empty.
 * Never suggests retired `google-antigravity` or an unconfigured provider, and callers still enforce
 * virtual-key scope (`assertRouteAllowedByScope`) against the resolved route.
 */
export async function adviseModelSelectorWithPlugins(params: {
  protocol: string;
  requestedModel: string;
  config: EpxConfig;
  apiKeyId?: string;
}): Promise<string> {
  if (!hasRouteAdvisors()) return params.requestedModel;
  const candidateProviders = Object.keys(params.config.providers).filter(
    name => !isRetiredGoogleAntigravity(name) && params.config.providers[name]?.disabled !== true,
  );
  const advice = await runPluginRouteAdvisors({
    protocol: params.protocol,
    requestedModel: params.requestedModel,
    candidateProviders,
    ...(params.apiKeyId ? { apiKeyId: params.apiKeyId } : {}),
  });
  if (!advice) return params.requestedModel;

  const provider = advice.preferredProvider;
  const model = advice.preferredModel;
  if (model && isRetiredAntigravitySelector(model, params.config)) {
    return params.requestedModel;
  }
  if (provider) {
    if (isRetiredAntigravityProviderName(provider, params.config)) {
      return params.requestedModel;
    }
    const cfg = params.config.providers[provider];
    if (!cfg || cfg.disabled === true) {
      return params.requestedModel;
    }
    if (model) {
      return model.includes("/") ? model : `${provider}/${model}`;
    }
    const bareModel = params.requestedModel.includes("/")
      ? params.requestedModel.slice(params.requestedModel.indexOf("/") + 1)
      : params.requestedModel;
    return `${provider}/${bareModel}`;
  }
  if (model) {
    return model;
  }
  return params.requestedModel;
}

/**
 * Invoke registered `registerGuardrail` plugins for the `pre_request` phase with a strict
 * 0-allocation fastpath when no guardrail plugin is loaded.
 */
export async function checkPluginPreRequestGuardrail(params: {
  protocol: string;
  model: string;
  provider?: string;
  body?: unknown;
  apiKeyId?: string;
}): Promise<{ readonly blocked: false } | { readonly blocked: true; readonly status: number; readonly reason: string; readonly plugin: string }> {
  if (!hasPluginGuardrails()) return { blocked: false };
  const decision = await runPluginGuardrails({
    phase: "pre_request",
    protocol: params.protocol,
    model: params.model,
    ...(params.provider ? { provider: params.provider } : {}),
    ...(params.body !== undefined ? { textPreview: extractBoundedTextPreview(params.body) } : {}),
    ...(params.apiKeyId ? { apiKeyId: params.apiKeyId } : {}),
  });
  if (decision.action === "block") {
    return {
      blocked: true,
      status: decision.status,
      reason: decision.reason,
      plugin: decision.plugin,
    };
  }
  return { blocked: false };
}

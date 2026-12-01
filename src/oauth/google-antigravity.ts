/**
 * Google OAuth 2.0 (RFC 7636 PKCE) and Cloud Code Assist project onboarding client.
 *
 * Uses the public desktop OAuth client identifiers embedded in the official Cloud Code Assist
 * desktop integration (overrideable via environment variables) and binds all egress calls to the
 * account's configured TLS/proxy profile.
 */
import { existsSync } from "node:fs";
import { antigravityUserAgent, ANTIGRAVITY_IDE_VERSION } from "../adapters/client-fingerprint";
import { loadConfig } from "../config";
import { getConfigPath } from "../config/paths";
import { bindOAuthSnapshotToProvider } from "../lib/provider-egress";
import { providerEgressFetch } from "../lib/provider-tls-profile";
import { readBoundedResponseBytes } from "../lib/bounded-body";
import { sleepWithAbort } from "../lib/upstream-retry";
import type { EpxProviderConfig } from "../types";
import { AntigravityProjectDiscoveryError } from "./antigravity-discovery-diagnostics";
import { OAuthCallbackFlow, type OAuthCallbackFlowOptions } from "./callback-server";
import { generatePKCE } from "./pkce";
import { normalizeOAuthPlan } from "./plan";
import type { OAuthController, OAuthCredentials } from "./types";

const OAUTH_CLIENT_ID = process.env.GOOGLE_ANTIGRAVITY_CLIENT_ID
  || "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
const OAUTH_CLIENT_SECRET = process.env.GOOGLE_ANTIGRAVITY_CLIENT_SECRET
  || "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";

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";
const CCA_PROD_ENDPOINT = "https://cloudcode-pa.googleapis.com";
const CCA_DAILY_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";
const CCA_API_VERSION = "v1internal";

const OAUTH_SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
] as const;

const LOOPBACK_CALLBACK_PORT = 51121;
const LOOPBACK_CALLBACK_PATH = "/callback";
const ACCESS_TOKEN_SAFETY_MARGIN_MS = 5 * 60 * 1000;
const HTTP_TIMEOUT_MS = 30_000;
const MAX_ONBOARD_POLLS = 5;
const ONBOARD_POLL_DELAY_MS = 2_000;

export interface AntigravityOAuthEgressOptions {
  provider?: EpxProviderConfig;
  accountProxy?: string;
  hostPlatform?: string;
}

interface GoogleOAuthTokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  id_token?: unknown;
}

interface DiscoveredAccountState {
  projectId?: string;
  plan?: string | null;
  defaultTierId?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function resolveTransport(egress?: AntigravityOAuthEgressOptions): typeof globalThis.fetch {
  let baseProvider = egress?.provider;
  if (!baseProvider && existsSync(getConfigPath())) {
    try {
      baseProvider = loadConfig().providers?.["google-antigravity"];
    } catch {
      baseProvider = undefined;
    }
  }
  const snapshotProvider = bindOAuthSnapshotToProvider(
    {
      adapter: "google",
      authMode: "oauth",
      googleMode: "cloud-code-assist",
      baseUrl: CCA_DAILY_ENDPOINT,
      ...(baseProvider ?? {}),
    },
    { proxy: egress?.accountProxy, hostPlatform: egress?.hostPlatform },
  );
  return providerEgressFetch("google-antigravity", snapshotProvider);
}

function combinedRequestSignal(callerSignal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(HTTP_TIMEOUT_MS);
  return callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
}

function decodeJwtClaims(jwt?: string): Record<string, unknown> | undefined {
  if (typeof jwt !== "string") return undefined;
  const firstDot = jwt.indexOf(".");
  if (firstDot < 0) return undefined;
  const secondDot = jwt.indexOf(".", firstDot + 1);
  if (secondDot < 0) return undefined;
  const encodedPayload = jwt.slice(firstDot + 1, secondDot);
  if (encodedPayload.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
    return asRecord(parsed);
  } catch {
    return undefined;
  }
}

function resolveTokenClaims(accessToken: string, idToken?: string): { email?: string; accountId?: string } {
  const claims = decodeJwtClaims(idToken) ?? decodeJwtClaims(accessToken);
  const rawEmail = typeof claims?.email === "string" && claims.email.length > 0
    ? claims.email.toLowerCase()
    : undefined;
  const rawSub = typeof claims?.sub === "string" && claims.sub.trim().length > 0
    ? claims.sub.trim()
    : undefined;
  return { email: rawEmail, accountId: rawSub };
}

function readProjectIdFromEnvelope(envelope: Record<string, unknown> | undefined): string | undefined {
  if (!envelope) return undefined;
  for (const field of ["cloudaicompanionProject", "projectId", "project"] as const) {
    const value = envelope[field];
    if (typeof value === "string" && value.length > 0) return value;
    const nested = asRecord(value);
    if (nested && typeof nested.id === "string" && nested.id.length > 0) {
      return nested.id;
    }
  }
  return undefined;
}

function readTierPlan(value: unknown): string | undefined {
  const rec = asRecord(value);
  return rec && "id" in rec ? normalizeOAuthPlan(rec.id) : undefined;
}

function readDefaultTierId(allowedTiers: unknown): string | undefined {
  if (!Array.isArray(allowedTiers)) return undefined;
  for (const entry of allowedTiers) {
    const tier = asRecord(entry);
    if (tier && tier.isDefault === true && typeof tier.id === "string" && tier.id.trim().length > 0) {
      return tier.id.trim();
    }
  }
  return undefined;
}

const OAUTH_JSON_MAX_BYTES = 256 * 1024;

class OversizedOAuthResponseError extends Error {}

async function readBoundedOAuthJson(
  response: Response,
  signal: AbortSignal,
  label: string,
): Promise<unknown> {
  if (signal.aborted) {
    throw signal.reason ?? new DOMException("The operation was aborted", "AbortError");
  }
  if (!response.body) {
    const jsonPromise = Promise.resolve().then(() => response.json());
    void jsonPromise.catch(() => undefined);
    let onAbort: (() => void) | undefined;
    let parsed: unknown;
    try {
      const abortPromise = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
        signal.addEventListener("abort", onAbort, { once: true });
      });
      parsed = await Promise.race([jsonPromise, abortPromise]);
    } catch (err) {
      if (signal.aborted) {
        throw signal.reason ?? err;
      }
      throw new Error(`${label} response was not valid JSON`);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
    let encoded: string | undefined;
    try {
      encoded = JSON.stringify(parsed);
    } catch {
      throw new Error(`${label} response was not valid JSON`);
    }
    if (typeof encoded === "string" && Buffer.byteLength(encoded, "utf8") > OAUTH_JSON_MAX_BYTES) {
      throw new OversizedOAuthResponseError(`${label} response exceeded ${OAUTH_JSON_MAX_BYTES} bytes`);
    }
    return parsed;
  }
  const readRes = await readBoundedResponseBytes(response, {
    maxBytes: OAUTH_JSON_MAX_BYTES,
    signal,
  });
  if (readRes.oversized) {
    throw new OversizedOAuthResponseError(`${label} response exceeded ${OAUTH_JSON_MAX_BYTES} bytes`);
  }
  try {
    return JSON.parse(new TextDecoder().decode(readRes.bytes));
  } catch {
    throw new Error(`${label} response was not valid JSON`);
  }
}

async function readBoundedOAuthJsonObject(
  response: Response,
  signal: AbortSignal,
  label: string,
): Promise<Record<string, unknown>> {
  const rawValue = await readBoundedOAuthJson(response, signal, label);
  const record = asRecord(rawValue);
  if (!record) {
    throw new Error(`${label} response must be a JSON object`);
  }
  return record;
}

async function exchangeOAuthForm(
  formFields: Record<string, string>,
  signal?: AbortSignal,
  egress?: AntigravityOAuthEgressOptions,
): Promise<GoogleOAuthTokenResponse> {
  const fetchFn = resolveTransport(egress);
  const reqSignal = combinedRequestSignal(signal);
  const response = await fetchFn(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(formFields).toString(),
    signal: reqSignal,
  });
  if (!response.ok) {
    throw new Error(`Antigravity token request failed: ${response.status}`);
  }
  return (await readBoundedOAuthJsonObject(response, reqSignal, "Antigravity token")) as GoogleOAuthTokenResponse;
}

function buildCredentials(payload: GoogleOAuthTokenResponse, fallbackRefresh = ""): OAuthCredentials {
  if (typeof payload.access_token !== "string" || payload.access_token.length === 0) {
    throw new Error("Antigravity token response did not include an access token");
  }
  const refresh = typeof payload.refresh_token === "string" && payload.refresh_token.length > 0
    ? payload.refresh_token
    : fallbackRefresh;
  if (!refresh) {
    throw new Error("Antigravity token response did not include a refresh token");
  }
  const expiresInSeconds = typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in)
    ? payload.expires_in
    : 3600;
  const idToken = typeof payload.id_token === "string" ? payload.id_token : undefined;
  const { email, accountId } = resolveTokenClaims(payload.access_token, idToken);
  return {
    refresh,
    access: payload.access_token,
    expires: Date.now() + expiresInSeconds * 1000 - ACCESS_TOKEN_SAFETY_MARGIN_MS,
    ...(accountId ? { accountId } : {}),
    email,
  };
}

async function queryLoadCodeAssist(
  accessToken: string,
  signal?: AbortSignal,
  diagnostics?: AntigravityProjectDiscoveryError,
  egress?: AntigravityOAuthEgressOptions,
): Promise<DiscoveredAccountState | undefined> {
  const fetchFn = resolveTransport(egress);
  const reqSignal = combinedRequestSignal(signal);
  const response = await fetchFn(`${CCA_PROD_ENDPOINT}/${CCA_API_VERSION}:loadCodeAssist`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "*/*",
      "Content-Type": "application/json",
      "User-Agent": antigravityUserAgent(undefined, undefined, egress?.hostPlatform),
    },
    body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
    signal: reqSignal,
  });

  if (!response.ok) {
    diagnostics?.observe("loadCodeAssist", response.status, undefined);
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = await readBoundedOAuthJson(response, reqSignal, "Antigravity loadCodeAssist");
  } catch (err) {
    if (signal?.aborted || reqSignal.aborted) throw err;
    parsed = undefined;
  }
  diagnostics?.observe("loadCodeAssist", response.status, parsed);
  const body = asRecord(parsed);
  if (!body) return undefined;

  const defaultTierId = readDefaultTierId(body.allowedTiers);
  return {
    projectId: readProjectIdFromEnvelope(body),
    plan: readTierPlan(body.paidTier) ?? readTierPlan(body.currentTier) ?? null,
    ...(defaultTierId ? { defaultTierId } : {}),
  };
}

async function provisionOnboardProject(
  accessToken: string,
  tierId: string,
  signal?: AbortSignal,
  diagnostics?: AntigravityProjectDiscoveryError,
  egress?: AntigravityOAuthEgressOptions,
): Promise<string | undefined> {
  const fetchFn = resolveTransport(egress);
  const url = `${CCA_DAILY_ENDPOINT}/${CCA_API_VERSION}:onboardUser`;
  const userAgent = antigravityUserAgent(undefined, undefined, egress?.hostPlatform);

  for (let attempt = 0; attempt < MAX_ONBOARD_POLLS; attempt += 1) {
    if (signal?.aborted) {
      throw signal.reason ?? new Error("Antigravity onboarding aborted");
    }

    const reqSignal = combinedRequestSignal(signal);
    const response = await fetchFn(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "*/*",
        "Content-Type": "application/json",
        "User-Agent": userAgent,
      },
      body: JSON.stringify({
        tier_id: tierId,
        metadata: {
          ide_type: "ANTIGRAVITY",
          ide_name: "antigravity",
          ide_version: ANTIGRAVITY_IDE_VERSION,
        },
      }),
      signal: reqSignal,
    });

    if (!response.ok) {
      diagnostics?.observe("onboardUser", response.status, undefined);
      if (response.status === 429 || response.status >= 500) {
        await sleepWithAbort(ONBOARD_POLL_DELAY_MS, signal);
        continue;
      }
      return undefined;
    }

    let parseFailed = false;
    let raw: unknown;
    try {
      raw = await readBoundedOAuthJson(response, reqSignal, "Antigravity onboardUser");
    } catch (err) {
      if (signal?.aborted || reqSignal.aborted) throw err;
      if (err instanceof OversizedOAuthResponseError) {
        diagnostics?.observe("onboardUser", response.status, undefined);
        return undefined;
      }
      parseFailed = true;
      raw = undefined;
    }
    diagnostics?.observe("onboardUser", response.status, parseFailed ? undefined : raw);
    if (raw === null) return undefined;

    const payload = asRecord(raw);
    if (payload?.done === true) {
      return readProjectIdFromEnvelope(asRecord(payload.response));
    }

    await sleepWithAbort(ONBOARD_POLL_DELAY_MS, signal);
  }

  return undefined;
}

async function resolveCloudCodeAssistAccount(
  accessToken: string,
  signal?: AbortSignal,
  diagnostics?: AntigravityProjectDiscoveryError,
  egress?: AntigravityOAuthEgressOptions,
): Promise<{ projectId?: string; plan?: string | null }> {
  const state = await queryLoadCodeAssist(accessToken, signal, diagnostics, egress);
  let projectId = state?.projectId;

  if (!projectId) {
    const tierId = state?.defaultTierId ?? "free-tier";
    try {
      projectId = await provisionOnboardProject(accessToken, tierId, signal, diagnostics, egress);
    } catch (err) {
      if (signal?.aborted || !state) throw err;
      projectId = undefined;
    }
  }

  return {
    ...(projectId !== undefined ? { projectId } : {}),
    ...(state?.plan !== undefined ? { plan: state.plan } : {}),
  };
}

/** Discovers the Cloud Code Assist project id for a bearer token via `loadCodeAssist` + `onboardUser`. */
export async function discoverAntigravityProject(
  accessToken: string,
  signal?: AbortSignal,
  egress?: AntigravityOAuthEgressOptions,
): Promise<string | undefined> {
  const result = await resolveCloudCodeAssistAccount(accessToken, signal, undefined, egress);
  return result.projectId;
}

class AntigravityPkceFlow extends OAuthCallbackFlow {
  #codeVerifier = "";
  readonly #forceAccountSelect: boolean;
  readonly #egress?: AntigravityOAuthEgressOptions;

  constructor(
    ctrl: OAuthController,
    opts?: { forceAccountSelect?: boolean; egress?: AntigravityOAuthEgressOptions },
  ) {
    const flowOptions: OAuthCallbackFlowOptions = {
      preferredPort: LOOPBACK_CALLBACK_PORT,
      callbackPath: LOOPBACK_CALLBACK_PATH,
      callbackHostname: "127.0.0.1",
      callbackBindHostname: "127.0.0.1",
      redirectUri: `http://127.0.0.1:${LOOPBACK_CALLBACK_PORT}${LOOPBACK_CALLBACK_PATH}`,
    };
    super(ctrl, flowOptions);
    this.#forceAccountSelect = opts?.forceAccountSelect === true;
    this.#egress = opts?.egress;
  }

  async generateAuthUrl(state: string, redirectUri: string): Promise<{ url: string; instructions?: string }> {
    const pkce = await generatePKCE();
    this.#codeVerifier = pkce.verifier;
    const query = new URLSearchParams({
      response_type: "code",
      client_id: OAUTH_CLIENT_ID,
      redirect_uri: redirectUri,
      scope: OAUTH_SCOPES.join(" "),
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
      access_type: "offline",
      prompt: this.#forceAccountSelect ? "consent select_account" : "consent",
      state,
    });
    return {
      url: `${GOOGLE_AUTH_URL}?${query.toString()}`,
      instructions: "Complete Google (Antigravity) login in your browser, then paste the redirect URL or code if prompted.",
    };
  }

  async exchangeToken(code: string, _state: string, redirectUri: string): Promise<OAuthCredentials> {
    if (!this.#codeVerifier) {
      throw new Error("Antigravity OAuth PKCE verifier was not initialized");
    }
    const tokenPayload = await exchangeOAuthForm(
      {
        grant_type: "authorization_code",
        client_id: OAUTH_CLIENT_ID,
        client_secret: OAUTH_CLIENT_SECRET,
        code,
        redirect_uri: redirectUri,
        code_verifier: this.#codeVerifier,
      },
      this.ctrl.signal,
      this.#egress,
    );
    const creds = buildCredentials(tokenPayload);
    this.ctrl.onProgress?.("Discovering Cloud Code Assist project");
    const diagnostics = new AntigravityProjectDiscoveryError();
    const discovered = await resolveCloudCodeAssistAccount(creds.access, this.ctrl.signal, diagnostics, this.#egress);
    if (!discovered.projectId) {
      throw diagnostics;
    }
    return { ...creds, projectId: discovered.projectId, plan: discovered.plan };
  }
}

export async function loginAntigravity(
  ctrl: OAuthController,
  opts?: { forceAccountSelect?: boolean; egress?: AntigravityOAuthEgressOptions },
): Promise<OAuthCredentials> {
  return new AntigravityPkceFlow(ctrl, opts).login();
}

export async function refreshAntigravityToken(
  refreshToken: string,
  signal?: AbortSignal,
  egress?: AntigravityOAuthEgressOptions,
): Promise<OAuthCredentials> {
  if (!refreshToken) {
    throw new Error("Antigravity credentials are expired and do not include a refresh token");
  }
  const tokenPayload = await exchangeOAuthForm(
    {
      grant_type: "refresh_token",
      client_id: OAUTH_CLIENT_ID,
      client_secret: OAUTH_CLIENT_SECRET,
      refresh_token: refreshToken,
    },
    signal,
    egress,
  );
  const creds = buildCredentials(tokenPayload, refreshToken);
  const discovered = await resolveCloudCodeAssistAccount(creds.access, signal, undefined, egress).catch(() => undefined);
  return discovered ? { ...creds, ...discovered } : creds;
}

/** Validates an imported refresh token by refreshing and verifying email/sub against Google userinfo. */
export async function validateAntigravityImportCredential(
  refreshToken: string,
  signal?: AbortSignal,
  egress?: AntigravityOAuthEgressOptions,
): Promise<OAuthCredentials> {
  const credential = await refreshAntigravityToken(refreshToken, signal, egress);
  const reqSignal = combinedRequestSignal(signal);
  const response = await resolveTransport(egress)(GOOGLE_USERINFO_URL, {
    method: "GET",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${credential.access}`,
    },
    signal: reqSignal,
  });
  if (!response.ok) {
    throw new Error(`Antigravity identity request failed: ${response.status}`);
  }
  const profile = await readBoundedOAuthJsonObject(response, reqSignal, "Antigravity identity").catch(err => {
    if (signal?.aborted || reqSignal.aborted) throw err;
    return undefined;
  });
  if (!profile || typeof profile.email !== "string" || profile.email.length === 0) {
    throw new Error("Antigravity identity response did not include an email");
  }
  if (typeof profile.id !== "string" || profile.id.length === 0) {
    throw new Error("Antigravity identity response did not include an account id");
  }
  return {
    ...credential,
    accountId: profile.id,
    email: profile.email.toLowerCase(),
  };
}

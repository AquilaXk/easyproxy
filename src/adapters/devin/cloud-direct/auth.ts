import { randomUUID } from "node:crypto";
import { signalWithTimeout } from "../../../lib/abort.js";
import { readBoundedResponseBytes } from "../../../lib/bounded-body.js";
import { pinnedHttpPost, type PinnedAddress } from "../../../lib/pinned-http.js";
import { validateDevinApiBaseUrl } from "../../../oauth/devin/api-base.js";
import { buildMetadata } from "./metadata.js";
import { encodeMessage, iterFields } from "./wire.js";

const DEFAULT_COGNITION_HOST = "https://server.codeium.com";
const MINT_TIMEOUT_MS = 30_000;
const REFRESH_LEAD_SECONDS = 60;
const DEFAULT_JWT_TTL_SECONDS = 600;
const MAX_AUTH_RESPONSE_BYTES = 1024 * 1024;
const JWT_TOKEN_RE = /^eyJ[A-Za-z0-9_-]{10,}={0,2}\.[A-Za-z0-9_-]+={0,2}\.[A-Za-z0-9_-]+={0,2}$/;

const defaultGlobalFetch = globalThis.fetch;

export interface MintedUserJwt {
  jwt: string;
  expiresAt: number;
}

export class CloudAuthError extends Error {
  override readonly name = "CloudAuthError";
  constructor(message: string, public readonly status?: number) {
    super(message);
  }
}

function cancelBodySafely(resp: Response): void {
  try {
    void resp.body?.cancel()?.catch(() => {});
  } catch {
    // Ignore locked or non-standard streams on custom mocks.
  }
}

async function readAuthPayload(resp: Response, signal: AbortSignal): Promise<Buffer> {
  if ("body" in resp && resp.body !== undefined && resp.body !== null) {
    const bounded = await readBoundedResponseBytes(resp, {
      signal,
      maxBytes: MAX_AUTH_RESPONSE_BYTES,
    });
    if (bounded.oversized) {
      throw new CloudAuthError("GetUserJwt response exceeded byte limit", resp.status);
    }
    return Buffer.from(bounded.bytes.buffer, bounded.bytes.byteOffset, bounded.bytes.byteLength);
  }
  const raw = new Uint8Array(await resp.arrayBuffer());
  if (raw.byteLength > MAX_AUTH_RESPONSE_BYTES) {
    throw new CloudAuthError("GetUserJwt response exceeded byte limit", resp.status);
  }
  return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
}

function parseJwtExpirySeconds(jwt: string, fallbackSeconds: number): number {
  const parts = jwt.split(".");
  if (parts.length < 2) return fallbackSeconds;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as { exp?: unknown };
    if (typeof parsed.exp === "number" && Number.isFinite(parsed.exp) && parsed.exp > 0) {
      return Math.floor(parsed.exp);
    }
  } catch {
    // Unparseable JWT claim falls back to conservative TTL.
  }
  return fallbackSeconds;
}

export async function mintUserJwt(
  apiKey: string,
  host = DEFAULT_COGNITION_HOST,
  signal?: AbortSignal,
  pinnedAddress?: PinnedAddress,
): Promise<MintedUserJwt> {
  const base = validateDevinApiBaseUrl(host);
  if (!base) {
    throw new CloudAuthError("Refusing to mint a user_jwt against a non-Cognition host.");
  }

  const metadata = buildMetadata({
    apiKey,
    sessionId: randomUUID(),
    requestId: BigInt(Date.now()),
    triggerId: randomUUID(),
  });
  const body = new Uint8Array(encodeMessage(1, metadata));
  const url = `${base}/exa.auth_pb.AuthService/GetUserJwt`;
  const headers = {
    "Content-Type": "application/proto",
    "Connect-Protocol-Version": "1",
  };

  const linked = signalWithTimeout(MINT_TIMEOUT_MS, signal);
  try {
    const usePinned = Boolean(pinnedAddress && globalThis.fetch === defaultGlobalFetch);
    const resp = usePinned && pinnedAddress
      ? await pinnedHttpPost(url, pinnedAddress, body, linked.signal, {
          headers,
          rejectUnauthorized: true,
          maxBytes: MAX_AUTH_RESPONSE_BYTES,
          maxErrorBytes: 0,
          context: "Devin GetUserJwt",
        })
      : await fetch(url, {
          method: "POST",
          headers,
          body,
          signal: linked.signal,
          redirect: "error",
        });

    if (resp.status >= 300 && resp.status < 400) {
      cancelBodySafely(resp);
      throw new CloudAuthError(`GetUserJwt redirected unexpectedly (HTTP ${resp.status})`, resp.status);
    }
    if (!resp.ok) {
      cancelBodySafely(resp);
      throw new CloudAuthError(`GetUserJwt failed (HTTP ${resp.status})`, resp.status);
    }

    const bytes = await readAuthPayload(resp, linked.signal);
    let jwt = "";
    for (const field of iterFields(bytes)) {
      if (field.num === 1 && field.wire === 2 && Buffer.isBuffer(field.value)) {
        const candidate = field.value.toString("utf8").trim();
        if (JWT_TOKEN_RE.test(candidate)) {
          jwt = candidate;
          break;
        }
      }
    }
    if (!jwt) {
      throw new CloudAuthError("GetUserJwt did not return a valid JWT", resp.status);
    }

    const fallbackExp = Math.floor(Date.now() / 1000) + DEFAULT_JWT_TTL_SECONDS;
    return {
      jwt,
      expiresAt: parseJwtExpirySeconds(jwt, fallbackExp),
    };
  } finally {
    linked.cleanup();
  }
}

interface CachedJwtSlot {
  apiKey: string;
  host: string;
  jwt: string;
  expiresAt: number;
}

let cachedSlot: CachedJwtSlot | null = null;
const inFlightMints = new Map<string, Promise<MintedUserJwt>>();
let cacheEpoch = 0;

function raceSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export async function getCachedUserJwt(
  apiKey: string,
  host = DEFAULT_COGNITION_HOST,
  signal?: AbortSignal,
  pinnedAddress?: PinnedAddress,
): Promise<string> {
  if (signal?.aborted) throw signal.reason;

  const nowSec = Math.floor(Date.now() / 1000);
  if (
    cachedSlot &&
    cachedSlot.apiKey === apiKey &&
    cachedSlot.host === host &&
    cachedSlot.expiresAt - REFRESH_LEAD_SECONDS > nowSec
  ) {
    return cachedSlot.jwt;
  }

  const key = `${host}\x1f${apiKey}`;
  let pending = inFlightMints.get(key);
  if (!pending) {
    const epochAtStart = cacheEpoch;
    pending = mintUserJwt(apiKey, host, undefined, pinnedAddress)
      .then((minted) => {
        if (cacheEpoch === epochAtStart) {
          cachedSlot = { apiKey, host, jwt: minted.jwt, expiresAt: minted.expiresAt };
        }
        return minted;
      })
      .finally(() => {
        if (inFlightMints.get(key) === pending) {
          inFlightMints.delete(key);
        }
      });
    inFlightMints.set(key, pending);
  }

  const minted = await raceSignal(pending, signal);
  return minted.jwt;
}

export function clearCachedUserJwt(): void {
  cacheEpoch++;
  cachedSlot = null;
  inFlightMints.clear();
}

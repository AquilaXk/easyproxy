import { randomUUID } from "node:crypto";
import { signalWithTimeout } from "../../../lib/abort.js";
import { readBoundedResponseBytes } from "../../../lib/bounded-body.js";
import { pinnedHttpPost, type PinnedAddress } from "../../../lib/pinned-http.js";
import { resolveDevinApiBaseUrl } from "../../../oauth/devin/api-base.js";
import { getCachedUserJwt } from "./auth.js";
import { buildMetadata } from "./metadata.js";
import { encodeMessage, iterFields } from "./wire.js";

const CATALOG_TTL_MS = 10 * 60 * 1000;
const CATALOG_FETCH_TIMEOUT_MS = 10_000;
const MAX_CATALOG_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_CATALOG_MODELS = 4096;
const MAX_FAMILY_AXES = 64;
const IMAGE_BLIND_UIDS = new Set(["swe-1-6"]);

const defaultGlobalFetch = globalThis.fetch;

export interface DevinFamilyAxisValue {
  order: number;
  name?: string;
}

export interface ModelCatalogEntry {
  modelUid: string;
  label: string;
  disabled: boolean;
  contextWindow?: number;
  supportsImages?: boolean;
  maxOutputTokens?: number;
  supportsThinking?: boolean;
  familyUid?: string;
  familyLabel?: string;
  familyAxes?: Record<string, DevinFamilyAxisValue>;
  isFamilyDefault?: boolean;
}

export interface CacheEntry {
  byUid: Map<string, ModelCatalogEntry>;
  fetchedAt: number;
  apiKey: string;
  host: string;
}

let cached: CacheEntry | null = null;
let inFlight: Promise<CacheEntry> | null = null;
let inFlightKey: string | null = null;
let cacheEpoch = 0;

function makeFlightKey(apiKey: string, host: string): string {
  return `${host}\x1f${apiKey}`;
}

function setOwnAxisProperty(
  axes: Record<string, DevinFamilyAxisValue>,
  key: string,
  value: DevinFamilyAxisValue,
): void {
  Object.defineProperty(axes, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function parseFamilyMetadata(buf: Buffer): {
  label?: string;
  axes: Record<string, DevinFamilyAxisValue>;
  isDefault: boolean;
} {
  let label: string | undefined;
  let isDefault = false;
  const axes: Record<string, DevinFamilyAxisValue> = {};
  let axisCount = 0;

  for (const field of iterFields(buf)) {
    if (field.num === 1 && field.wire === 2 && Buffer.isBuffer(field.value)) {
      label = field.value.toString("utf8");
    } else if (field.num === 3 && field.wire === 0) {
      isDefault = field.value === 1n;
    } else if (field.num === 2 && field.wire === 2 && Buffer.isBuffer(field.value)) {
      if (axisCount >= MAX_FAMILY_AXES) continue;
      let axisKey = "";
      const axisVal: DevinFamilyAxisValue = { order: 0 };
      for (const entryField of iterFields(field.value)) {
        if (entryField.num === 1 && entryField.wire === 2 && Buffer.isBuffer(entryField.value)) {
          axisKey = entryField.value.toString("utf8");
        } else if (entryField.num === 2 && entryField.wire === 2 && Buffer.isBuffer(entryField.value)) {
          for (const valField of iterFields(entryField.value)) {
            if (valField.num === 1 && valField.wire === 0) {
              axisVal.order = Number(valField.value);
            } else if (valField.num === 2 && valField.wire === 2 && Buffer.isBuffer(valField.value)) {
              axisVal.name = valField.value.toString("utf8");
            }
          }
        }
      }
      if (axisKey) {
        if (!Object.hasOwn(axes, axisKey)) axisCount++;
        setOwnAxisProperty(axes, axisKey, axisVal);
      }
    }
  }

  return { ...(label ? { label } : {}), axes, isDefault };
}

function parseModelInfo(buf: Buffer): {
  maxOutputTokens?: number;
  familyUid?: string;
  supportsThinking?: boolean;
} {
  const out: {
    maxOutputTokens?: number;
    familyUid?: string;
    supportsThinking?: boolean;
  } = {};

  for (const field of iterFields(buf)) {
    if (field.num === 13 && typeof field.value === "bigint" && field.value > 0n) {
      out.maxOutputTokens = Number(field.value);
    } else if (field.num === 23 && field.wire === 2 && Buffer.isBuffer(field.value) && field.value.length > 0) {
      out.familyUid = field.value.toString("utf8");
    } else if (field.num === 6 && field.wire === 2 && Buffer.isBuffer(field.value)) {
      for (const featureField of iterFields(field.value)) {
        if (featureField.num === 15 && featureField.wire === 0) {
          out.supportsThinking = featureField.value === 1n;
        }
      }
    }
  }

  return out;
}

export function parseCatalogBuffer(buf: Buffer, apiKey: string, host: string): CacheEntry {
  const byUid = new Map<string, ModelCatalogEntry>();

  for (const topField of iterFields(buf)) {
    if (topField.num !== 1 || topField.wire !== 2 || !Buffer.isBuffer(topField.value)) continue;
    if (byUid.size >= MAX_CATALOG_MODELS) break;

    let label = "";
    let modelUid = "";
    let disabled = false;
    let contextWindow = 0;
    let supportsImages: boolean | undefined;
    let info: ReturnType<typeof parseModelInfo> = {};
    let family: ReturnType<typeof parseFamilyMetadata> | undefined;
    let isFamilyDefault = false;

    for (const subField of iterFields(topField.value)) {
      if (subField.num === 1 && subField.wire === 2 && Buffer.isBuffer(subField.value)) {
        label = subField.value.toString("utf8");
      } else if (subField.num === 4 && subField.wire === 0) {
        disabled = subField.value === 1n;
      } else if (subField.num === 5 && subField.wire === 0) {
        supportsImages = subField.value === 1n;
      } else if (subField.num === 18 && subField.wire === 0) {
        contextWindow = Number(subField.value);
      } else if (subField.num === 22 && subField.wire === 2 && Buffer.isBuffer(subField.value)) {
        modelUid = subField.value.toString("utf8");
      } else if (subField.num === 23 && subField.wire === 2 && Buffer.isBuffer(subField.value)) {
        info = parseModelInfo(subField.value);
      } else if (subField.num === 30 && subField.wire === 2 && Buffer.isBuffer(subField.value)) {
        family = parseFamilyMetadata(subField.value);
      } else if (subField.num === 31 && subField.wire === 0) {
        isFamilyDefault = subField.value === 1n;
      }
    }

    if (IMAGE_BLIND_UIDS.has(modelUid)) {
      supportsImages = false;
    }
    if (modelUid.length > 0) {
      byUid.set(modelUid, {
        modelUid,
        label: label || modelUid,
        disabled,
        ...(contextWindow > 0 ? { contextWindow } : {}),
        ...(supportsImages !== undefined ? { supportsImages } : {}),
        ...info,
        ...(family?.label ? { familyLabel: family.label } : {}),
        ...(family ? { familyAxes: family.axes } : {}),
        ...(isFamilyDefault || family?.isDefault ? { isFamilyDefault: true } : {}),
      });
    }
  }

  return { byUid, fetchedAt: Date.now(), apiKey, host };
}

function cancelBodySafely(resp: Response): void {
  try {
    void resp.body?.cancel()?.catch(() => {});
  } catch {
    // Ignore locked or non-standard streams on custom mocks.
  }
}

async function readCatalogPayload(resp: Response, signal: AbortSignal): Promise<Buffer> {
  if ("body" in resp && resp.body !== undefined && resp.body !== null) {
    const bounded = await readBoundedResponseBytes(resp, {
      signal,
      maxBytes: MAX_CATALOG_RESPONSE_BYTES,
    });
    if (bounded.oversized) {
      throw new Error(`GetCascadeModelConfigs exceeded ${MAX_CATALOG_RESPONSE_BYTES} byte limit`);
    }
    return Buffer.from(bounded.bytes.buffer, bounded.bytes.byteOffset, bounded.bytes.byteLength);
  }
  const raw = new Uint8Array(await resp.arrayBuffer());
  if (raw.byteLength > MAX_CATALOG_RESPONSE_BYTES) {
    throw new Error(`GetCascadeModelConfigs exceeded ${MAX_CATALOG_RESPONSE_BYTES} byte limit`);
  }
  return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
}

async function fetchCatalog(
  apiKey: string,
  host: string,
  pinnedAddress?: PinnedAddress,
): Promise<CacheEntry> {
  const userJwt = await getCachedUserJwt(apiKey, host, undefined, pinnedAddress);
  const metadata = buildMetadata({
    apiKey,
    userJwt,
    sessionId: randomUUID(),
    requestId: BigInt(Date.now()),
    triggerId: randomUUID(),
  });
  const reqBody = encodeMessage(1, metadata);
  const catalogUrl = `${resolveDevinApiBaseUrl(host)}/exa.api_server_pb.ApiServerService/GetCascadeModelConfigs`;
  const headers = {
    "Content-Type": "application/proto",
    "Connect-Protocol-Version": "1",
  };

  const linked = signalWithTimeout(CATALOG_FETCH_TIMEOUT_MS);
  try {
    const usePinned = Boolean(pinnedAddress && globalThis.fetch === defaultGlobalFetch);
    const resp = usePinned && pinnedAddress
      ? await pinnedHttpPost(catalogUrl, pinnedAddress, new Uint8Array(reqBody), linked.signal, {
          headers,
          rejectUnauthorized: true,
          maxBytes: MAX_CATALOG_RESPONSE_BYTES,
          maxErrorBytes: 0,
          context: "Devin discovery",
        })
      : await fetch(catalogUrl, {
          method: "POST",
          headers,
          body: new Uint8Array(reqBody),
          redirect: "error",
          signal: linked.signal,
        });

    if (resp.status >= 300 && resp.status < 400) {
      cancelBodySafely(resp);
      throw new Error(`GetCascadeModelConfigs redirected unexpectedly (HTTP ${resp.status})`);
    }
    if (!resp.ok) {
      cancelBodySafely(resp);
      throw new Error(`GetCascadeModelConfigs failed (HTTP ${resp.status})`);
    }

    const buf = await readCatalogPayload(resp, linked.signal);
    return parseCatalogBuffer(buf, apiKey, host);
  } finally {
    linked.cleanup();
  }
}

export function hasFreshCachedCatalog(apiKey: string, host: string): boolean {
  return Boolean(
    cached &&
    cached.apiKey === apiKey &&
    cached.host === host &&
    Date.now() - cached.fetchedAt < CATALOG_TTL_MS,
  );
}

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

export async function getCachedCatalog(
  apiKey: string,
  host: string,
  signal?: AbortSignal,
  pinnedAddress?: PinnedAddress,
): Promise<CacheEntry | null> {
  if (signal?.aborted) return null;

  if (cached && cached.apiKey === apiKey && cached.host === host) {
    if (Date.now() - cached.fetchedAt < CATALOG_TTL_MS) {
      return cached;
    }
  }

  const key = makeFlightKey(apiKey, host);
  if (inFlight && inFlightKey === key) {
    try {
      return await raceSignal(inFlight, signal);
    } catch {
      return null;
    }
  }

  const promise = fetchCatalog(apiKey, host, pinnedAddress);
  inFlight = promise;
  inFlightKey = key;
  const epochAtStart = cacheEpoch;
  try {
    const result = await raceSignal(promise, signal);
    if (cacheEpoch === epochAtStart) {
      cached = result;
    }
    return result;
  } catch {
    return null;
  } finally {
    if (inFlight === promise) {
      inFlight = null;
      inFlightKey = null;
    }
  }
}

export function clearCachedCatalog(): void {
  cached = null;
  inFlight = null;
  inFlightKey = null;
  cacheEpoch++;
}

export function setCachedCatalogForTests(entry: CacheEntry | null): void {
  cached = entry;
  inFlight = null;
  inFlightKey = null;
  cacheEpoch++;
}

export class ModelNotAvailableError extends Error {
  constructor(
    public readonly modelUid: string,
    public readonly label: string,
    public readonly reason: "disabled" | "not_listed",
  ) {
    super(
      reason === "disabled"
        ? `Model "${label}" (uid=${modelUid}) is not enabled for your Cognition account. ` +
          `The Cognition catalog returned it with disabled=true — meaning your current plan/tier ` +
          `does not include this model. ` +
          `Check the model picker on https://codeium.com/account, or pick a different model.`
        : `Model uid "${modelUid}" is not listed in the Cognition catalog for your account. ` +
          `Either the UID has been retired upstream or your account/region doesn't serve it. ` +
          `Run \`curl http://127.0.0.1:42100/v1/models\` to see the canonical names your plan accepts.`,
    );
    this.name = "ModelNotAvailableError";
  }
}

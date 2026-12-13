/**
 * Opt-in dynamic LLM pricing catalog sync backed by `anomalyco/models.dev` (MIT License,
 * https://github.com/anomalyco/models.dev, canonical endpoint https://models.dev/api.json).
 *
 * Precedence in `src/usage/cost.ts`:
 *   user config modelCosts overlay > synced `$EASYPROXY_HOME/pricing-overlay-cache.json` > bundled snapshot.
 *
 * Every untrusted payload is parsed Fail-Closed under strict byte, nesting-depth, provider-count,
 * model-count, and numeric price bounds before atomically updating the cache file.
 */

import { chmodSync, lstatSync, statSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileNoFollowUnclaimed } from "../config/atomic-write";
import { getConfigDir } from "../config/paths";
import { readBoundedResponseBytes } from "../lib/bounded-body";
import { readBoundedRegularFileSync } from "../lib/bounded-file-read";
import { assertJsonNestingDepth } from "../lib/json-depth-guard";
import { providerDestinationConfigError, providerDestinationResolvedError } from "../lib/destination-policy";
import { isProtectedHomeUnderTest } from "../lib/test-home-guard";
import type { Cost4 } from "./expected-prices";

export const DEFAULT_MODELS_DEV_API_URL = "https://models.dev/api.json";
export const PRICING_OVERLAY_CACHE_FILENAME = "pricing-overlay-cache.json";

// WHY: Strict Fail-Closed bounds for untrusted external pricing catalog downloads.
export const MAX_PRICING_SYNC_BYTES = 16 * 1024 * 1024;
export const MAX_PRICING_SYNC_PROVIDERS = 256;
export const MAX_PRICING_SYNC_MODELS = 8_192;
export const MAX_PRICING_SYNC_INSPECTED_MODELS = 32_768;
export const MAX_PRICING_SYNC_JSON_DEPTH = 16;
const PRICING_CACHE_STAT_TTL_MS = 1_000;
export const MAX_PRICE_PER_MILLION_USD = 10_000;
export const DEFAULT_PRICING_SYNC_TIMEOUT_MS = 15_000;

export interface SyncedPricingEntry {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

export interface SyncedPricingCacheDocument {
  readonly schemaVersion: 1;
  readonly source: "models.dev";
  readonly sourceUrl: string;
  readonly license: "MIT";
  readonly syncedAt: string;
  readonly modelCount: number;
  /** Map of `<provider>/<modelId>` -> Cost4 (USD per 1M tokens). */
  readonly prices: Record<string, SyncedPricingEntry>;
}

type Rec = Record<string, unknown>;
const isRec = (value: unknown): value is Rec =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function isValidPriceNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_PRICE_PER_MILLION_USD;
}

/**
 * Parse and validate an `anomalyco/models.dev` `/api.json` payload (Fail-Closed).
 * Expected shape: `{ [providerId]: { models: { [modelId]: { cost?: { input, output, cache_read?, cache_write? } } } } }`.
 */
export function parseModelsDevPricingCatalog(
  rawText: string,
  sourceUrl = DEFAULT_MODELS_DEV_API_URL,
  nowIso = new Date().toISOString(),
): SyncedPricingCacheDocument {
  const rawBytes = Buffer.from(rawText, "utf8");
  if (rawBytes.byteLength > MAX_PRICING_SYNC_BYTES) {
    throw new Error(`pricing catalog exceeds ${MAX_PRICING_SYNC_BYTES} bytes limit`);
  }
  assertJsonNestingDepth(rawBytes, MAX_PRICING_SYNC_JSON_DEPTH);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error("pricing catalog is not valid JSON");
  }
  if (!isRec(parsed)) {
    throw new Error("pricing catalog root must be a JSON object");
  }

  const providerKeys = Object.keys(parsed);
  if (providerKeys.length === 0) {
    throw new Error("pricing catalog contains no providers");
  }
  if (providerKeys.length > MAX_PRICING_SYNC_PROVIDERS) {
    throw new Error(`pricing catalog provider count (${providerKeys.length}) exceeds limit of ${MAX_PRICING_SYNC_PROVIDERS}`);
  }

  const prices: Record<string, SyncedPricingEntry> = {};
  let modelCount = 0;
  let inspectedModelCount = 0;

  for (const rawProviderId of providerKeys) {
    const providerId = rawProviderId.trim().toLowerCase();
    if (!providerId || providerId.length > 128) continue;
    const providerObj = parsed[rawProviderId];
    if (!isRec(providerObj)) continue;
    const models = providerObj.models;
    if (!isRec(models)) continue;

    for (const rawModelId of Object.keys(models)) {
      inspectedModelCount += 1;
      if (inspectedModelCount > MAX_PRICING_SYNC_INSPECTED_MODELS) {
        throw new Error(`pricing catalog total model entries exceed limit of ${MAX_PRICING_SYNC_INSPECTED_MODELS}`);
      }
      if (modelCount >= MAX_PRICING_SYNC_MODELS) {
        throw new Error(`pricing catalog model count exceeds limit of ${MAX_PRICING_SYNC_MODELS}`);
      }
      const modelId = rawModelId.trim();
      if (!modelId || modelId.length > 256) continue;
      const modelObj = models[rawModelId];
      if (!isRec(modelObj)) continue;
      const costObj = modelObj.cost;
      if (!isRec(costObj)) continue;

      const input = costObj.input;
      const output = costObj.output;
      if (!isValidPriceNumber(input) || !isValidPriceNumber(output)) continue;
      if (input === 0 && output === 0) continue;

      const rawCacheRead = costObj.cache_read ?? costObj.cacheRead;
      const rawCacheWrite = costObj.cache_write ?? costObj.cacheWrite;
      const cacheRead = isValidPriceNumber(rawCacheRead) ? rawCacheRead : 0;
      const cacheWrite = isValidPriceNumber(rawCacheWrite) ? rawCacheWrite : 0;

      prices[`${providerId}/${modelId}`] = { input, output, cacheRead, cacheWrite };
      modelCount += 1;
    }
  }

  if (modelCount === 0) {
    throw new Error("pricing catalog contained zero valid priced models");
  }

  return {
    schemaVersion: 1,
    source: "models.dev",
    sourceUrl,
    license: "MIT",
    syncedAt: nowIso,
    modelCount,
    prices,
  };
}

export function pricingOverlayCachePath(configDir = getConfigDir()): string {
  return join(configDir, PRICING_OVERLAY_CACHE_FILENAME);
}

let cachedFileState: {
  path: string;
  mtimeMs: number;
  size: number;
  checkedAt: number;
  doc: SyncedPricingCacheDocument | null;
  version: number;
} | null = null;
let cacheVersionCounter = 0;

export function syncedPricingOverlayVersion(): number {
  return cacheVersionCounter;
}

export function clearSyncedPricingCacheForTests(): void {
  cachedFileState = null;
  cacheVersionCounter += 1;
}

/**
 * Load `$EASYPROXY_HOME/pricing-overlay-cache.json` (cached by mtime+size with short stat TTL, symlink-safe, bounded).
 */
export function loadSyncedPricingCache(configDir = getConfigDir()): SyncedPricingCacheDocument | null {
  if (isProtectedHomeUnderTest(configDir)) return null;
  const path = pricingOverlayCachePath(configDir);
  const now = Date.now();
  if (cachedFileState && cachedFileState.path === path && now - cachedFileState.checkedAt < PRICING_CACHE_STAT_TTL_MS) {
    return cachedFileState.doc;
  }
  let st;
  try {
    st = lstatSync(path);
  } catch {
    if (cachedFileState?.path === path && cachedFileState.doc !== null) {
      cacheVersionCounter += 1;
    }
    cachedFileState = { path, mtimeMs: -1, size: -1, checkedAt: now, doc: null, version: cacheVersionCounter };
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile()) return null;
  if (cachedFileState && cachedFileState.path === path && cachedFileState.mtimeMs === st.mtimeMs && cachedFileState.size === st.size) {
    cachedFileState.checkedAt = now;
    return cachedFileState.doc;
  }
  try {
    const rawBuf = readBoundedRegularFileSync(path, MAX_PRICING_SYNC_BYTES);
    assertJsonNestingDepth(rawBuf, 8);
    const parsed = JSON.parse(rawBuf.toString("utf8")) as unknown;
    if (
      !isRec(parsed)
      || parsed.schemaVersion !== 1
      || parsed.source !== "models.dev"
      || !isRec(parsed.prices)
    ) {
      return null;
    }
    const validPrices: Record<string, SyncedPricingEntry> = {};
    let count = 0;
    for (const [k, v] of Object.entries(parsed.prices)) {
      if (count >= MAX_PRICING_SYNC_MODELS) break;
      if (!isRec(v)) continue;
      if (!isValidPriceNumber(v.input) || !isValidPriceNumber(v.output)) continue;
      const cacheRead = isValidPriceNumber(v.cacheRead) ? v.cacheRead : 0;
      const cacheWrite = isValidPriceNumber(v.cacheWrite) ? v.cacheWrite : 0;
      validPrices[k] = { input: v.input, output: v.output, cacheRead, cacheWrite };
      count += 1;
    }
    const doc: SyncedPricingCacheDocument = {
      schemaVersion: 1,
      source: "models.dev",
      sourceUrl: typeof parsed.sourceUrl === "string" ? parsed.sourceUrl : DEFAULT_MODELS_DEV_API_URL,
      license: "MIT",
      syncedAt: typeof parsed.syncedAt === "string" ? parsed.syncedAt : "",
      modelCount: count,
      prices: validPrices,
    };
    cacheVersionCounter += 1;
    cachedFileState = { path, mtimeMs: st.mtimeMs, size: st.size, checkedAt: now, doc, version: cacheVersionCounter };
    return doc;
  } catch {
    return null;
  }
}

/**
 * Lookup an exact synced price for `(provider, modelId)`.
 */
export function lookupSyncedPricingEntry(
  provider: string,
  modelId: string,
  configDir = getConfigDir(),
): { cost4: Cost4; syncedAt: string } | null {
  const doc = loadSyncedPricingCache(configDir);
  if (!doc) return null;
  const key = `${provider.toLowerCase()}/${modelId}`;
  const hit = doc.prices[key];
  if (!hit) return null;
  return {
    cost4: {
      input: hit.input,
      output: hit.output,
      cacheRead: hit.cacheRead,
      cacheWrite: hit.cacheWrite,
    },
    syncedAt: doc.syncedAt,
  };
}

export interface SyncPricingOptions {
  url?: string;
  configDir?: string;
  allowPrivateNetwork?: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Fetch, validate (Fail-Closed), and atomically persist the `models.dev` pricing catalog
 * to `$EASYPROXY_HOME/pricing-overlay-cache.json`.
 */
export async function syncPricingOverlayCache(options: SyncPricingOptions = {}): Promise<{
  path: string;
  document: SyncedPricingCacheDocument;
}> {
  const url = (options.url?.trim() || DEFAULT_MODELS_DEV_API_URL);
  const configDir = options.configDir ?? getConfigDir();
  if (isProtectedHomeUnderTest(configDir)) {
    throw new Error("refusing to write pricing cache into real home during tests");
  }

  const target = { baseUrl: url, allowPrivateNetwork: options.allowPrivateNetwork === true };
  const cfgErr = providerDestinationConfigError("pricing-sync", target);
  if (cfgErr) throw new Error(cfgErr);
  const dnsErr = await providerDestinationResolvedError("pricing-sync", target);
  if (dnsErr) throw new Error(dnsErr);

  const timeoutMs = typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? Math.min(options.timeoutMs, 60_000)
    : DEFAULT_PRICING_SYNC_TIMEOUT_MS;
  const fetcher = options.fetchImpl ?? fetch;
  const response = await fetcher(url, {
    method: "GET",
    headers: { accept: "application/json", "user-agent": "easyproxy-pricing-sync" },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "error",
  });
  if (!response.ok) {
    throw new Error(`pricing sync failed with HTTP ${response.status}`);
  }
  const read = await readBoundedResponseBytes(response, { maxBytes: MAX_PRICING_SYNC_BYTES });
  if (read.oversized) {
    throw new Error(`pricing catalog exceeded ${MAX_PRICING_SYNC_BYTES} bytes limit`);
  }
  const rawText = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
  const doc = parseModelsDevPricingCatalog(rawText, url);

  const outPath = pricingOverlayCachePath(configDir);
  const serialized = `${JSON.stringify(doc, null, 2)}\n`;
  atomicWriteFileNoFollowUnclaimed(outPath, serialized);
  if (process.platform !== "win32") {
    try { chmodSync(outPath, 0o600); } catch { /* best effort */ }
  }
  try {
    const st = statSync(outPath);
    cacheVersionCounter += 1;
    cachedFileState = { path: outPath, mtimeMs: st.mtimeMs, size: st.size, checkedAt: Date.now(), doc, version: cacheVersionCounter };
  } catch {
    clearSyncedPricingCacheForTests();
  }
  return { path: outPath, document: doc };
}

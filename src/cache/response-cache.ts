import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { getConfigDir } from "../config/paths";
import { registerOptionalShutdownHook } from "../lib/optional-shutdown-hooks";
import { isProtectedHomeUnderTest } from "../lib/test-home-guard";

import type { EpxSemanticCacheConfig } from "./semantic-cache";
export type { EpxSemanticCacheConfig } from "./semantic-cache";

export interface EpxResponseCacheConfig {
  enabled?: boolean;
  ttlSec?: number;
  maxEntries?: number;
  maxEntryBytes?: number;
  semantic?: EpxSemanticCacheConfig;
}

export type ResponseCacheDirective = "default" | "bypass" | "refresh";
export type ResponseCacheStatus = "HIT" | "MISS" | "BYPASS";

export interface CachedGatewayResponse {
  status: number;
  contentType: string;
  body: Uint8Array<ArrayBuffer>;
  createdAt: number;
  expiresAt: number;
}

// WHY: strict memory/disk caps prevent hostile or repetitive payloads from exhausting SQLite storage.
export const DEFAULT_RESPONSE_CACHE_TTL_SEC = 300;
export const MAX_RESPONSE_CACHE_TTL_SEC = 86_400;
export const DEFAULT_RESPONSE_CACHE_MAX_ENTRIES = 1_024;
export const MAX_RESPONSE_CACHE_ENTRIES = 16_384;
export const DEFAULT_RESPONSE_CACHE_MAX_ENTRY_BYTES = 2 * 1024 * 1024;
export const MAX_RESPONSE_CACHE_ENTRY_BYTES = 16 * 1024 * 1024;
export const MAX_RESPONSE_CACHE_KEY_INPUT_BYTES = 4 * 1024 * 1024;

const RESPONSE_CACHE_FILENAME = "response-cache.sqlite";
const MAX_CANONICAL_DEPTH = 64;
// WHY: throttle per-hit LRU timestamp writes and per-write prune queries to avoid write amplification on hot cache hits.
const LAST_HIT_UPDATE_INTERVAL_MS = 10_000;
const PRUNE_EVERY_N_WRITES = 16;

let cachedDb: {
  path: string;
  db: Database;
  writesSincePrune: number;
  estimatedRows: number;
  pendingLastHitAt: Map<string, number>;
} | null = null;
let shutdownHookRegistered = false;

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

export function resolveResponseCachePolicy(config?: EpxResponseCacheConfig): {
  enabled: boolean;
  ttlMs: number;
  maxEntries: number;
  maxEntryBytes: number;
} {
  return {
    enabled: config?.enabled === true,
    ttlMs: clampInt(config?.ttlSec, DEFAULT_RESPONSE_CACHE_TTL_SEC, 1, MAX_RESPONSE_CACHE_TTL_SEC) * 1000,
    maxEntries: clampInt(config?.maxEntries, DEFAULT_RESPONSE_CACHE_MAX_ENTRIES, 16, MAX_RESPONSE_CACHE_ENTRIES),
    maxEntryBytes: clampInt(config?.maxEntryBytes, DEFAULT_RESPONSE_CACHE_MAX_ENTRY_BYTES, 1024, MAX_RESPONSE_CACHE_ENTRY_BYTES),
  };
}

export function parseResponseCacheDirective(headers: Headers): ResponseCacheDirective {
  const raw = headers.get("x-epx-cache")?.trim().toLowerCase();
  if (raw === "bypass" || raw === "no-cache" || raw === "no-store") return "bypass";
  if (raw === "refresh") return "refresh";
  return "default";
}

function hashCanonicalJson(
  value: unknown,
  hasher: ReturnType<typeof createHash>,
  budget: { bytes: number },
  depth = 0,
): void {
  if (depth > MAX_CANONICAL_DEPTH) throw new Error("canonical cache key depth exceeded");
  const emit = (chunk: string): void => {
    budget.bytes += Buffer.byteLength(chunk, "utf8");
    if (budget.bytes > MAX_RESPONSE_CACHE_KEY_INPUT_BYTES) {
      throw new Error("canonical cache key input exceeded");
    }
    hasher.update(chunk);
  };
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) {
      if (depth === 0) throw new Error("canonical cache key payload is not JSON-serializable");
      return;
    }
    emit(encoded);
    return;
  }
  if (Array.isArray(value)) {
    emit("[");
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) emit(",");
      hashCanonicalJson(value[i], hasher, budget, depth + 1);
    }
    emit("]");
    return;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  emit("{");
  let first = true;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    const val = record[key];
    if (val === undefined || typeof val === "function" || typeof val === "symbol") continue;
    if (!first) emit(",");
    first = false;
    emit(JSON.stringify(key));
    emit(":");
    hashCanonicalJson(val, hasher, budget, depth + 1);
  }
  emit("}");
}

/**
 * Compute a tenant- and credential-isolated SHA-256 cache key so separate virtual keys
 * or upstream credentials can never collide or leak cached responses across tenants.
 */
export function computeResponseCacheKey(params: {
  endpoint: string;
  endpointUrl?: string;
  tenantId: string;
  credentialMaterial?: string;
  providerName: string;
  modelId: string;
  payload: unknown;
}): string | null {
  try {
    const credHash = params.credentialMaterial
      ? createHash("sha256").update(params.credentialMaterial).digest("hex")
      : "none";
    const hasher = createHash("sha256");
    hasher.update("epx-cache-v1\0");
    hasher.update(params.endpoint);
    hasher.update("\0");
    hasher.update(params.endpointUrl ?? "");
    hasher.update("\0");
    hasher.update(params.tenantId);
    hasher.update("\0");
    hasher.update(credHash);
    hasher.update("\0");
    hasher.update(params.providerName);
    hasher.update("\0");
    hasher.update(params.modelId);
    hasher.update("\0");
    hashCanonicalJson(params.payload, hasher, { bytes: 0 }, 0);
    return hasher.digest("hex");
  } catch {
    return null;
  }
}

function isSymlinkOrNonRegular(filePath: string): boolean {
  try {
    const st = lstatSync(filePath);
    return st.isSymbolicLink() || !st.isFile();
  } catch {
    return false;
  }
}

function openCacheDb(): Database | null {
  const dir = getConfigDir();
  if (isProtectedHomeUnderTest(dir)) return null;
  const dbPath = join(dir, RESPONSE_CACHE_FILENAME);
  if (cachedDb && cachedDb.path === dbPath) return cachedDb.db;
  if (cachedDb) {
    try { cachedDb.db.close(); } catch { /* ignore */ }
    cachedDb = null;
  }
  try {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    if (
      isSymlinkOrNonRegular(dbPath)
      || isSymlinkOrNonRegular(`${dbPath}-wal`)
      || isSymlinkOrNonRegular(`${dbPath}-shm`)
    ) {
      return null;
    }
    const db = new Database(dbPath, { create: true });
    if (process.platform !== "win32") {
      try { chmodSync(dbPath, 0o600); } catch { /* best effort */ }
    }
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec("PRAGMA busy_timeout = 250;");
    if (process.platform !== "win32") {
      for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
        try { chmodSync(sidecar, 0o600); } catch { /* best effort */ }
      }
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS response_cache (
        cache_key TEXT PRIMARY KEY,
        status INTEGER NOT NULL,
        content_type TEXT NOT NULL,
        body BLOB NOT NULL,
        byte_len INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        last_hit_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_response_cache_lru ON response_cache(last_hit_at);
      CREATE INDEX IF NOT EXISTS idx_response_cache_exp ON response_cache(expires_at);
    `);
    const initialCount = db.query<{ cnt: number }, []>("SELECT COUNT(*) AS cnt FROM response_cache").get()?.cnt ?? 0;
    cachedDb = { path: dbPath, db, writesSincePrune: 0, estimatedRows: initialCount, pendingLastHitAt: new Map() };
    if (!shutdownHookRegistered) {
      shutdownHookRegistered = true;
      registerOptionalShutdownHook("response-cache-close", () => closeResponseCache());
    }
    return db;
  } catch {
    return null;
  }
}

export function closeResponseCache(): void {
  if (!cachedDb) return;
  try { cachedDb.db.close(); } catch { /* ignore */ }
  cachedDb = null;
}

export function getCachedGatewayResponse(
  cacheKey: string,
  now = Date.now(),
): CachedGatewayResponse | null {
  const db = openCacheDb();
  if (!db) return null;
  try {
    const row = db.query<{
      status: number;
      content_type: string;
      body: Uint8Array;
      created_at: number;
      expires_at: number;
      last_hit_at: number;
    }, [string]>(
      "SELECT status, content_type, body, created_at, expires_at, last_hit_at FROM response_cache WHERE cache_key = ?",
    ).get(cacheKey);
    if (!row) return null;
    if (row.expires_at <= now) {
      db.query("DELETE FROM response_cache WHERE cache_key = ?").run(cacheKey);
      if (cachedDb) {
        cachedDb.pendingLastHitAt.delete(cacheKey);
        if (cachedDb.estimatedRows > 0) cachedDb.estimatedRows -= 1;
      }
      return null;
    }
    if (now - row.last_hit_at >= LAST_HIT_UPDATE_INTERVAL_MS) {
      db.query("UPDATE response_cache SET last_hit_at = ? WHERE cache_key = ?").run(now, cacheKey);
      cachedDb?.pendingLastHitAt.delete(cacheKey);
    } else if (cachedDb) {
      const pending = cachedDb.pendingLastHitAt;
      if (pending.has(cacheKey) || pending.size < MAX_RESPONSE_CACHE_ENTRIES) {
        pending.set(cacheKey, now);
      }
    }
    const body = row.body instanceof Uint8Array
      ? (row.body as Uint8Array<ArrayBuffer>)
      : new Uint8Array(row.body);
    return {
      status: row.status,
      contentType: row.content_type,
      body,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    };
  } catch {
    return null;
  }
}

export function putCachedGatewayResponse(
  cacheKey: string,
  entry: { status: number; contentType: string; body: Uint8Array },
  config?: EpxResponseCacheConfig,
  now = Date.now(),
): boolean {
  const policy = resolveResponseCachePolicy(config);
  if (!policy.enabled) return false;
  if (entry.status !== 200) return false;
  if (entry.body.byteLength === 0 || entry.body.byteLength > policy.maxEntryBytes) return false;
  const db = openCacheDb();
  if (!db || !cachedDb) return false;
  try {
    const expiresAt = now + policy.ttlMs;
    db.query(
      `INSERT INTO response_cache (cache_key, status, content_type, body, byte_len, created_at, expires_at, last_hit_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET
         status = excluded.status,
         content_type = excluded.content_type,
         body = excluded.body,
         byte_len = excluded.byte_len,
         created_at = excluded.created_at,
         expires_at = excluded.expires_at,
         last_hit_at = excluded.last_hit_at`,
    ).run(cacheKey, entry.status, entry.contentType, entry.body, entry.body.byteLength, now, expiresAt, now);

    cachedDb.pendingLastHitAt.delete(cacheKey);
    cachedDb.writesSincePrune += 1;
    cachedDb.estimatedRows += 1;
    if (cachedDb.writesSincePrune >= PRUNE_EVERY_N_WRITES || cachedDb.estimatedRows > policy.maxEntries) {
      cachedDb.writesSincePrune = 0;
      db.query("DELETE FROM response_cache WHERE expires_at <= ?").run(now);
      const countRow = db.query<{ cnt: number }, []>("SELECT COUNT(*) AS cnt FROM response_cache").get();
      const count = countRow?.cnt ?? 0;
      const excess = count - policy.maxEntries;
      if (excess > 0) {
        if (cachedDb.pendingLastHitAt.size > 0) {
          const updateHit = db.query("UPDATE response_cache SET last_hit_at = ? WHERE cache_key = ? AND last_hit_at < ?");
          const flushHits = db.transaction((entries: Map<string, number>) => {
            for (const [key, ts] of entries) {
              updateHit.run(ts, key, ts);
            }
          });
          flushHits(cachedDb.pendingLastHitAt);
          cachedDb.pendingLastHitAt.clear();
        }
        db.query(
          "DELETE FROM response_cache WHERE cache_key IN (SELECT cache_key FROM response_cache ORDER BY last_hit_at ASC LIMIT ?)",
        ).run(excess);
        cachedDb.estimatedRows = policy.maxEntries;
      } else {
        cachedDb.estimatedRows = count;
      }
    }
    return true;
  } catch {
    return false;
  }
}

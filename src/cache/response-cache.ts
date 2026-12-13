import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { getConfigDir } from "../config/paths";
import { registerOptionalShutdownHook } from "../lib/optional-shutdown-hooks";
import { isProtectedHomeUnderTest } from "../lib/test-home-guard";

export interface EpxResponseCacheConfig {
  enabled?: boolean;
  ttlSec?: number;
  maxEntries?: number;
  maxEntryBytes?: number;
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

let cachedDb: { path: string; db: Database } | null = null;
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

function canonicalJson(value: unknown, depth = 0): string {
  if (depth > MAX_CANONICAL_DEPTH) throw new Error("canonical cache key depth exceeded");
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalJson(item, depth + 1)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const parts: string[] = [];
  for (const key of keys) {
    const val = record[key];
    if (val === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${canonicalJson(val, depth + 1)}`);
  }
  return `{${parts.join(",")}}`;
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
    const payloadText = canonicalJson(params.payload);
    if (Buffer.byteLength(payloadText, "utf8") > MAX_RESPONSE_CACHE_KEY_INPUT_BYTES) {
      return null;
    }
    const credHash = params.credentialMaterial
      ? createHash("sha256").update(params.credentialMaterial).digest("hex").slice(0, 24)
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
    hasher.update(payloadText);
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
    cachedDb = { path: dbPath, db };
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
    }, [string]>(
      "SELECT status, content_type, body, created_at, expires_at FROM response_cache WHERE cache_key = ?",
    ).get(cacheKey);
    if (!row) return null;
    if (row.expires_at <= now) {
      db.query("DELETE FROM response_cache WHERE cache_key = ?").run(cacheKey);
      return null;
    }
    db.query("UPDATE response_cache SET last_hit_at = ? WHERE cache_key = ?").run(now, cacheKey);
    const rawBody = row.body instanceof Uint8Array ? row.body : new Uint8Array(row.body);
    const body = new Uint8Array(rawBody.byteLength);
    body.set(rawBody);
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
  if (!db) return false;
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

    // Opportunistically prune expired entries and enforce bounded LRU entry count.
    db.query("DELETE FROM response_cache WHERE expires_at <= ?").run(now);
    const countRow = db.query<{ cnt: number }, []>("SELECT COUNT(*) AS cnt FROM response_cache").get();
    const excess = (countRow?.cnt ?? 0) - policy.maxEntries;
    if (excess > 0) {
      db.query(
        "DELETE FROM response_cache WHERE cache_key IN (SELECT cache_key FROM response_cache ORDER BY last_hit_at ASC LIMIT ?)",
      ).run(excess);
    }
    return true;
  } catch {
    return false;
  }
}

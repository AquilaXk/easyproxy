import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { getConfigDir } from "../config/paths";
import { registerOptionalShutdownHook } from "../lib/optional-shutdown-hooks";
import { isProtectedHomeUnderTest } from "../lib/test-home-guard";
import type { CachedGatewayResponse } from "./response-cache";

export interface EpxSemanticCacheConfig {
  enabled?: boolean;
  /** Minimum cosine similarity in [0.5, 1.0]. Default 0.96. */
  threshold?: number;
  /** Max candidates scanned per scope. Hard ceiling 4,096. */
  maxCandidates?: number;
  /** Optional embedding model selector for vector generation (e.g. local Ollama or OpenAI embeddings). */
  embeddingModel?: string;
}

export const DEFAULT_SEMANTIC_CACHE_THRESHOLD = 0.96;
export const MAX_SEMANTIC_CACHE_CANDIDATES = 4_096;
export const MAX_SEMANTIC_VECTOR_DIM = 8_192;
export const MAX_SEMANTIC_ENTRY_BYTES = 2 * 1024 * 1024;
const SEMANTIC_CACHE_FILENAME = "semantic-cache.sqlite";

let cachedSemanticDb: { path: string; db: Database } | null = null;
let shutdownHookRegistered = false;

function isSymlinkOrNonRegular(filePath: string): boolean {
  try {
    const st = lstatSync(filePath);
    return st.isSymbolicLink() || !st.isFile();
  } catch {
    return false;
  }
}

function openSemanticDb(): Database | null {
  const dir = getConfigDir();
  if (isProtectedHomeUnderTest(dir)) return null;
  const dbPath = join(dir, SEMANTIC_CACHE_FILENAME);
  if (cachedSemanticDb && cachedSemanticDb.path === dbPath) return cachedSemanticDb.db;
  if (cachedSemanticDb) {
    try { cachedSemanticDb.db.close(); } catch { /* ignore */ }
    cachedSemanticDb = null;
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
      CREATE TABLE IF NOT EXISTS semantic_cache (
        cache_key TEXT PRIMARY KEY,
        scope_hash TEXT NOT NULL,
        dim INTEGER NOT NULL,
        embedding BLOB NOT NULL,
        norm REAL NOT NULL,
        status INTEGER NOT NULL,
        content_type TEXT NOT NULL,
        body BLOB NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        last_hit_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_semantic_scope_lru ON semantic_cache(scope_hash, last_hit_at DESC);
      CREATE INDEX IF NOT EXISTS idx_semantic_exp ON semantic_cache(expires_at);
    `);
    cachedSemanticDb = { path: dbPath, db };
    if (!shutdownHookRegistered) {
      shutdownHookRegistered = true;
      registerOptionalShutdownHook("semantic-cache-close", () => closeSemanticCache());
    }
    return db;
  } catch {
    return null;
  }
}

export function closeSemanticCache(): void {
  if (!cachedSemanticDb) return;
  try { cachedSemanticDb.db.close(); } catch { /* ignore */ }
  cachedSemanticDb = null;
}

export function resolveSemanticCachePolicy(raw?: EpxSemanticCacheConfig): {
  enabled: boolean;
  threshold: number;
  maxCandidates: number;
  embeddingModel?: string;
} {
  const threshold = typeof raw?.threshold === "number" && Number.isFinite(raw.threshold)
    ? Math.max(0.5, Math.min(1, raw.threshold))
    : DEFAULT_SEMANTIC_CACHE_THRESHOLD;
  const maxCandidates = typeof raw?.maxCandidates === "number" && Number.isFinite(raw.maxCandidates)
    ? Math.max(1, Math.min(MAX_SEMANTIC_CACHE_CANDIDATES, Math.trunc(raw.maxCandidates)))
    : MAX_SEMANTIC_CACHE_CANDIDATES;
  const embeddingModel = typeof raw?.embeddingModel === "string" && raw.embeddingModel.trim()
    ? raw.embeddingModel.trim()
    : undefined;
  return {
    enabled: raw?.enabled === true,
    threshold,
    maxCandidates,
    ...(embeddingModel ? { embeddingModel } : {}),
  };
}

export function computeSemanticScopeHash(params: {
  endpoint: string;
  tenantId: string;
  credentialMaterial?: string;
  modelId: string;
  stream: boolean;
  systemDigest?: string;
  toolsDigest?: string;
}): string {
  const credHash = params.credentialMaterial
    ? createHash("sha256").update(params.credentialMaterial).digest("hex")
    : "none";
  const hasher = createHash("sha256");
  hasher.update("epx-sem-v1\0");
  hasher.update(params.endpoint);
  hasher.update("\0");
  hasher.update(params.tenantId);
  hasher.update("\0");
  hasher.update(credHash);
  hasher.update("\0");
  hasher.update(params.modelId);
  hasher.update("\0");
  hasher.update(params.stream ? "1" : "0");
  hasher.update("\0");
  hasher.update(params.systemDigest ?? "");
  hasher.update("\0");
  hasher.update(params.toolsDigest ?? "");
  return hasher.digest("hex");
}

export function encodeFloat32Vector(vector: readonly number[] | Float32Array): {
  float32: Float32Array;
  blob: Uint8Array;
  norm: number;
} | null {
  if (vector.length === 0 || vector.length > MAX_SEMANTIC_VECTOR_DIM) return null;
  const float32 = vector instanceof Float32Array ? vector : new Float32Array(vector.length);
  let sumSq = 0;
  for (let i = 0; i < vector.length; i++) {
    const v = vector[i]!;
    if (!Number.isFinite(v)) return null;
    if (!(vector instanceof Float32Array)) float32[i] = v;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm <= 0 || !Number.isFinite(norm)) return null;
  const blob = new Uint8Array(float32.buffer, float32.byteOffset, float32.byteLength);
  return { float32, blob, norm };
}

export function cosineSimilarityFloat32(
  query: Float32Array,
  queryNorm: number,
  candidateBlob: Uint8Array,
  candidateNorm: number,
): number {
  if (queryNorm <= 0 || candidateNorm <= 0) return -1;
  if (candidateBlob.byteLength !== query.length * 4) return -1;
  // Ensure 4-byte alignment before constructing Float32Array view.
  const aligned = candidateBlob.byteOffset % 4 === 0
    ? new Float32Array(candidateBlob.buffer, candidateBlob.byteOffset, query.length)
    : new Float32Array(candidateBlob.slice().buffer);
  let dot = 0;
  for (let i = 0; i < query.length; i++) {
    dot += query[i]! * aligned[i]!;
  }
  return dot / (queryNorm * candidateNorm);
}

export interface SemanticCacheHit extends CachedGatewayResponse {
  readonly similarity: number;
  readonly matchedKey: string;
}

/**
 * Scan at most `min(maxCandidates, 4096)` tenant-isolated Float32 BLOB vectors for the highest
 * cosine similarity match >= `threshold`.
 */
export function lookupSemanticCache(params: {
  scopeHash: string;
  queryVector: readonly number[] | Float32Array;
  config?: EpxSemanticCacheConfig;
  now?: number;
}): SemanticCacheHit | null {
  const policy = resolveSemanticCachePolicy(params.config);
  if (!policy.enabled) return null;
  const encoded = encodeFloat32Vector(params.queryVector);
  if (!encoded) return null;
  const db = openSemanticDb();
  if (!db) return null;
  const now = params.now ?? Date.now();
  try {
    const rows = db.query<{
      cache_key: string;
      dim: number;
      embedding: Uint8Array;
      norm: number;
      status: number;
      content_type: string;
      body: Uint8Array;
      created_at: number;
      expires_at: number;
    }, [string, number, number, number]>(
      `SELECT cache_key, dim, embedding, norm, status, content_type, body, created_at, expires_at
       FROM semantic_cache
       WHERE scope_hash = ? AND dim = ? AND expires_at > ?
       ORDER BY last_hit_at DESC
       LIMIT ?`,
    ).all(params.scopeHash, encoded.float32.length, now, policy.maxCandidates);

    let bestRow: (typeof rows)[number] | null = null;
    let bestScore = -1;
    for (const row of rows) {
      const embBytes = row.embedding instanceof Uint8Array ? row.embedding : new Uint8Array(row.embedding);
      const score = cosineSimilarityFloat32(encoded.float32, encoded.norm, embBytes, row.norm);
      if (score >= policy.threshold && score > bestScore) {
        bestScore = score;
        bestRow = row;
      }
    }
    if (!bestRow) return null;

    db.query("UPDATE semantic_cache SET last_hit_at = ? WHERE cache_key = ?").run(now, bestRow.cache_key);
    const rawBody = bestRow.body instanceof Uint8Array ? bestRow.body : new Uint8Array(bestRow.body);
    const body = new Uint8Array(rawBody.byteLength);
    body.set(rawBody);
    return {
      status: bestRow.status,
      contentType: bestRow.content_type,
      body,
      createdAt: bestRow.created_at,
      expiresAt: bestRow.expires_at,
      similarity: bestScore,
      matchedKey: bestRow.cache_key,
    };
  } catch {
    return null;
  }
}

export function putSemanticCacheEntry(params: {
  cacheKey: string;
  scopeHash: string;
  vector: readonly number[] | Float32Array;
  status: number;
  contentType: string;
  body: Uint8Array;
  ttlMs: number;
  maxEntries?: number;
  config?: EpxSemanticCacheConfig;
  now?: number;
}): boolean {
  const policy = resolveSemanticCachePolicy(params.config);
  if (!policy.enabled) return false;
  if (params.status !== 200 || params.body.byteLength === 0 || params.body.byteLength > MAX_SEMANTIC_ENTRY_BYTES) {
    return false;
  }
  const encoded = encodeFloat32Vector(params.vector);
  if (!encoded) return false;
  const db = openSemanticDb();
  if (!db) return false;
  const now = params.now ?? Date.now();
  const expiresAt = now + Math.max(1_000, params.ttlMs);
  const cap = Math.max(16, Math.min(MAX_SEMANTIC_CACHE_CANDIDATES, params.maxEntries ?? MAX_SEMANTIC_CACHE_CANDIDATES));
  try {
    db.query(
      `INSERT INTO semantic_cache (cache_key, scope_hash, dim, embedding, norm, status, content_type, body, created_at, expires_at, last_hit_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET
         scope_hash = excluded.scope_hash,
         dim = excluded.dim,
         embedding = excluded.embedding,
         norm = excluded.norm,
         status = excluded.status,
         content_type = excluded.content_type,
         body = excluded.body,
         created_at = excluded.created_at,
         expires_at = excluded.expires_at,
         last_hit_at = excluded.last_hit_at`,
    ).run(
      params.cacheKey,
      params.scopeHash,
      encoded.float32.length,
      encoded.blob,
      encoded.norm,
      params.status,
      params.contentType,
      params.body,
      now,
      expiresAt,
      now,
    );
    db.query("DELETE FROM semantic_cache WHERE expires_at <= ?").run(now);
    const countRow = db.query<{ cnt: number }, []>("SELECT COUNT(*) AS cnt FROM semantic_cache").get();
    const excess = (countRow?.cnt ?? 0) - cap;
    if (excess > 0) {
      db.query(
        "DELETE FROM semantic_cache WHERE cache_key IN (SELECT cache_key FROM semantic_cache ORDER BY last_hit_at ASC LIMIT ?)",
      ).run(excess);
    }
    return true;
  } catch {
    return false;
  }
}

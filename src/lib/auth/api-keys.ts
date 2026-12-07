/**
 * API Key generation, hashing, verification, and lifecycle management.
 *
 * Format: `sp_{env}_{prefix}_{random}` where:
 *   - env is "live" (production) or "test" (preview/dev). Cosmetic only.
 *   - prefix is 8 hex chars, indexed in the DB for fast lookup before hash compare.
 *   - random is 32 hex chars (128 bits of entropy from crypto.randomBytes(16)).
 *
 * Storage: the api_keys table holds the SHA-256 hash of each key's full
 * plaintext; the plaintext is never stored. A key is found by its prefix
 * (cheap, indexed), then its hash is compared in constant time.
 *
 * The database is the record. Each serverless instance keeps the rows it has
 * read in memory, because key checks are synchronous:
 *   - a request carrying a key this instance holds no row for looks the key
 *     up by its prefix first (loadApiKey, which waitForApiKeys in
 *     src/app/api/v1/_shared.ts awaits);
 *   - a row is trusted for API_KEY_TRUST_MS after it was read, and a request
 *     carrying its key reads it again once it is API_KEY_RECHECK_MS old, so a
 *     key revoked on any instance is refused on every other within 30 seconds;
 *   - a new key may be handed out only once its row is written (createApiKey's
 *     `saved`), and a revoke is made in the database before it is made here;
 *   - the dashboard reads a business's keys from the database
 *     (loadBusinessApiKeys).
 * Without a database (dev, tests) memory is the only store and nothing is
 * looked up.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { db, InMemoryConnection } from "@/lib/db/connection";
import { audit } from "@/lib/audit-log";
import { captureError } from "@/lib/monitoring";
import { withinTimeout } from "@/lib/db/within-timeout";

const usingDb = !(db instanceof InMemoryConnection);

// ─── Types ──────────────────────────────────────────────────────────────────

export type ApiKeyEnv = "live" | "test";

/**
 * Public API-key record. NEVER includes the hash — that stays in the store.
 * If you need the hash to do a comparison, use the internal StoredApiKey type
 * via the store's findByPrefix method.
 */
export interface ApiKeyRecord {
  id: string;
  businessId: string;
  agentName: string;
  keyPrefix: string;
  env: ApiKeyEnv;
  permissions: string[];
  active: boolean;
  lastUsedAt: Date | null;
  createdAt: Date;
  expiresAt: Date | null;
}

/** Internal storage type — adds the hash, and when the row was last known current. */
interface StoredApiKey extends ApiKeyRecord {
  keyHash: string;
  /**
   * When this instance last knew this row to be what the database holds, in
   * ms since the epoch: when it sent the read that brought the row, or when
   * its own write of the row was answered. Infinity while this instance's own
   * insert of the row is still in flight. How OLD the copy is
   * (API_KEY_TRUST_MS, API_KEY_RECHECK_MS); which of two copies is newer is
   * `seq`.
   */
  readAt: number;
  /**
   * The same moment as a place in this instance's order of reads and writes
   * (stampNow): a larger number is newer. Infinity while this instance's own
   * insert of the row is still in flight. Unlike readAt, two reads in the
   * same millisecond get different numbers.
   */
  seq: number;
}

/** Strip the keyHash field for public exposure. */
function stripHash(r: StoredApiKey): ApiKeyRecord {
  // Pick fields explicitly so a future addition to StoredApiKey doesn't
  // accidentally leak through.
  return {
    id: r.id,
    businessId: r.businessId,
    agentName: r.agentName,
    keyPrefix: r.keyPrefix,
    env: r.env,
    permissions: r.permissions,
    active: r.active,
    lastUsedAt: r.lastUsedAt,
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
  };
}

/** A key as generated, before it is saved. */
export interface GeneratedApiKey {
  /** The full plaintext. ONLY returned at creation time, never stored. */
  plaintext: string;
  /** Public prefix (safe to display in UIs and logs). */
  prefix: string;
  /** Database record (without plaintext or hash). */
  record: ApiKeyRecord;
}

export interface NewApiKey extends GeneratedApiKey {
  /**
   * Resolves true once the key's row is in the database (at once with no
   * database configured), false if it could not be written. A key that was
   * not written has been withdrawn here too, and must not be handed out: no
   * other instance could check it, and it would be gone once this one is
   * replaced.
   */
  saved: Promise<boolean>;
}

// ─── Hashing & generation ───────────────────────────────────────────────────

/** SHA-256 hex digest. Pure function for unit testing. */
export function hashApiKey(plaintext: string): string {
  return createHash("sha256").update(plaintext, "utf8").digest("hex");
}

const HEX_PATTERN = /^[0-9a-f]+$/;

/**
 * Constant-time hash comparison. Returns false if either input isn't valid
 * hex of equal length. The hex-format check happens before the byte-level
 * compare so malformed input never reaches timingSafeEqual.
 *
 * Note: Buffer.from(str, "hex") silently drops invalid hex chars rather than
 * throwing, so we cannot rely on a try/catch — explicit validation it is.
 */
export function compareKeyHashes(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  if (a.length === 0) return false;
  if (!HEX_PATTERN.test(a) || !HEX_PATTERN.test(b)) return false;
  try {
    return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}

/**
 * Generate a fresh API key. Returns plaintext (caller must surface to user
 * once and discard) plus a record-shaped object minus the hash.
 *
 * Plaintext format: sp_live_PREFIX_RANDOM (43 chars total before separators).
 */
export function generateApiKey(args: {
  businessId: string;
  agentName: string;
  env?: ApiKeyEnv;
  permissions?: string[];
  expiresAt?: Date | null;
  /** The key's id, when the caller has to record it before the key is made. A uuid. */
  id?: string;
}): GeneratedApiKey {
  const env: ApiKeyEnv = args.env ?? "live";
  const prefixBytes = randomBytes(4);
  const randomBytesBuf = randomBytes(16);
  const prefix = prefixBytes.toString("hex"); // 8 hex chars
  const random = randomBytesBuf.toString("hex"); // 32 hex chars
  const plaintext = `sp_${env}_${prefix}_${random}`;
  // Hash is computed at persist time (in createApiKey) so unit tests that
  // exercise generateApiKey alone don't store anything.
  // api_keys.id is a uuid column, which answers in this form: so one key has
  // one id on every instance.
  const id = args.id ?? randomUUID();
  const now = new Date();
  return {
    plaintext,
    prefix,
    record: {
      id,
      businessId: args.businessId,
      agentName: args.agentName,
      keyPrefix: prefix,
      env,
      permissions: args.permissions ?? [],
      active: true,
      lastUsedAt: null,
      createdAt: now,
      expiresAt: args.expiresAt ?? null,
    },
  };
}

/**
 * Parse a plaintext key into its components. Returns null if the format
 * doesn't match — used to short-circuit lookups for obviously-invalid keys
 * without touching storage.
 */
export function parseApiKey(plaintext: string): {
  env: ApiKeyEnv;
  prefix: string;
  random: string;
} | null {
  const m = /^sp_(live|test)_([0-9a-f]{8})_([0-9a-f]{32})$/.exec(plaintext);
  if (!m) return null;
  return { env: m[1] as ApiKeyEnv, prefix: m[2], random: m[3] };
}

const UUID_PATTERN = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/**
 * A key id the way Postgres answers a uuid (lowercase, hyphenated), or null
 * if it cannot be one. Keys made before ids were uuids had the same 32 hex
 * digits without the hyphens, and the column holds them in this form too.
 */
function canonicalKeyId(id: string): string | null {
  if (!UUID_PATTERN.test(id)) return null;
  const hex = id.replace(/-/g, "").toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ─── This instance's copy of the rows ───────────────────────────────────────

class ApiKeyStore {
  private byId = new Map<string, StoredApiKey>();
  private byPrefix = new Map<string, Set<string>>(); // prefix → Set<id>

  /** Add a row, or replace this instance's copy of it. */
  put(record: StoredApiKey): void {
    this.byId.set(record.id, record);
    let bucket = this.byPrefix.get(record.keyPrefix);
    if (!bucket) {
      bucket = new Set();
      this.byPrefix.set(record.keyPrefix, bucket);
    }
    bucket.add(record.id);
  }

  remove(id: string): void {
    const r = this.byId.get(id);
    if (!r) return;
    this.byId.delete(id);
    const bucket = this.byPrefix.get(r.keyPrefix);
    bucket?.delete(id);
    if (bucket?.size === 0) this.byPrefix.delete(r.keyPrefix);
  }

  /** Find by prefix. Multiple records can share a prefix (8 hex chars = 4B
   *  possibilities, but defense-in-depth — never assume uniqueness). */
  findByPrefix(prefix: string): StoredApiKey[] {
    const ids = this.byPrefix.get(prefix);
    if (!ids) return [];
    const out: StoredApiKey[] = [];
    for (const id of ids) {
      const r = this.byId.get(id);
      if (r) out.push(r);
    }
    return out;
  }

  forBusiness(businessId: string): StoredApiKey[] {
    return [...this.byId.values()].filter((r) => r.businessId === businessId);
  }

  get(id: string): StoredApiKey | null {
    return this.byId.get(id) ?? null;
  }

  touchLastUsed(id: string, now: Date = new Date()): void {
    const r = this.byId.get(id);
    if (r) r.lastUsedAt = now;
  }

  /** Test-only: wipe everything. */
  _reset(): void {
    this.byId.clear();
    this.byPrefix.clear();
  }
}

const store = new ApiKeyStore();

/** The row this key's hash matches, among the rows this instance holds under its prefix. */
function findHeld(plaintext: string, prefix: string): StoredApiKey | null {
  const candidates = store.findByPrefix(prefix);
  if (candidates.length === 0) return null;
  const incomingHash = hashApiKey(plaintext);
  let match: StoredApiKey | null = null;
  for (const c of candidates) {
    if (compareKeyHashes(c.keyHash, incomingHash)) {
      match = c;
      // Don't break early — iterate all candidates to keep timing constant
      // for matched-prefix-but-wrong-key vs matched-everything cases.
    }
  }
  return match;
}

/** Revoked or expired: no later read of the row can let the key in again. */
function isFinal(r: StoredApiKey, now: number): boolean {
  return !r.active || (r.expiresAt !== null && r.expiresAt.getTime() <= now);
}

// ─── How long an answer from the database holds ─────────────────────────────

/**
 * A row this instance read longer ago than this is not trusted: it may have
 * been revoked since, on another instance. verifyApiKey does not let its key
 * in until the row is read again.
 */
const API_KEY_TRUST_MS = 30_000;

/**
 * A request carrying a key reads its row again once the row is this old: a
 * little before API_KEY_TRUST_MS, so the request's own checks, which follow
 * within moments, still find the row current.
 */
const API_KEY_RECHECK_MS = 25_000;

/**
 * Once the database has answered that it holds no key under a prefix, keys
 * under that prefix are refused without asking again for this long. New keys
 * get new random prefixes, so this only spares the database a key that does
 * not exist.
 */
const UNKNOWN_KEY_RECHECK_MS = 5 * 60_000;

/**
 * Lookups for keys this instance holds no row for, the only kind a made-up
 * key can cause: at most this many at once, then UNKNOWN_KEY_LOOKUPS_PER_SECOND.
 * Past that a key is not looked up, and its request is told to retry.
 */
const UNKNOWN_KEY_LOOKUP_BURST = 10;
const UNKNOWN_KEY_LOOKUPS_PER_SECOND = 1;

/**
 * After a failed read, how long before another may start. A request refused
 * meanwhile is told to retry after the same time (Retry-After).
 */
export const API_KEYS_RETRY_AFTER_MS = 5_000;

/**
 * A query that has not answered by then counts as failed. The database
 * connection has a connect timeout but no statement timeout, so a query can
 * hang; without this, its prefix would never be looked up again.
 */
const API_KEYS_QUERY_TIMEOUT_MS = 10_000;

/**
 * The same for a save or a revoke, which a person waits on. Shorter, so the
 * route answers 503 with Retry-After before the platform ends the function
 * (Netlify's default limit is 10 seconds). A write given up on may still
 * commit later: a revoke is safe to repeat, and a key whose save was given
 * up on was never handed out.
 */
const API_KEYS_WRITE_TIMEOUT_MS = 5_000;

// ─── Reading rows from the database ─────────────────────────────────────────

/** Every query here selects these columns. */
const KEY_COLUMNS =
  "id, business_id, agent_name, key_hash, key_prefix, permissions, active, last_used_at, expires_at, created_at";

interface KeyRow {
  id: string;
  business_id: string;
  agent_name: string;
  key_hash: string;
  key_prefix: string;
  permissions: string[] | null;
  active: boolean;
  last_used_at: string | Date | null;
  expires_at: string | Date | null;
  created_at: string | Date;
}

/** When a read was sent, or a write answered: a row copy's readAt and seq. */
interface Stamp {
  readAt: number;
  seq: number;
}

let lastSeq = 0;

/**
 * Stamp a read as it is sent, or a write as the database answers it.
 *
 * Which of two answers is newer is decided by `seq`, a count, never by the
 * time: a key check reads the key by its prefix and the dashboard reads the
 * business's keys, and the two often go out in the same millisecond, where
 * the one sent second must win. A count also never steps back with the clock.
 */
function stampNow(): Stamp {
  lastSeq += 1;
  return { readAt: Date.now(), seq: lastSeq };
}

/** This instance has just written `r` itself: newer than the answer to any read sent before now. */
function markWritten(r: StoredApiKey): void {
  const at = stampNow();
  r.readAt = at.readAt;
  r.seq = at.seq;
}

function fromRow(r: KeyRow, at: Stamp, held: StoredApiKey | null): StoredApiKey {
  const lastUsed = r.last_used_at ? new Date(r.last_used_at) : null;
  const heldUse = held?.lastUsedAt ?? null;
  return {
    id: canonicalKeyId(r.id) ?? r.id,
    businessId: r.business_id,
    agentName: r.agent_name,
    keyHash: r.key_hash,
    keyPrefix: r.key_prefix,
    // Not stored; the plaintext's own "live"/"test" is cosmetic.
    env: held?.env ?? "live",
    permissions: r.permissions ?? [],
    active: r.active,
    // Use is counted in this instance's memory only, so keep its count if newer.
    lastUsedAt: heldUse && (!lastUsed || heldUse > lastUsed) ? heldUse : lastUsed,
    createdAt: new Date(r.created_at),
    expiresAt: r.expires_at ? new Date(r.expires_at) : null,
    readAt: at.readAt,
    seq: at.seq,
  };
}

/**
 * Make this instance's copy of some rows what the database answered. `held`
 * is every row this instance holds in the query's scope (a prefix, or a
 * business), and `rows` the answer to the query stamped `sent` as it went
 * out. A row this instance read or wrote after that (a larger seq) may be
 * newer than the answer, and is kept: a revoke made here while the query was
 * out must not be undone by it. Every other row is replaced by the answer,
 * even one read in the same millisecond, and a row the answer lacks is no
 * longer in the database, and is dropped.
 */
function applyAnswer(held: StoredApiKey[], rows: KeyRow[], sent: Stamp): void {
  const answered = new Map<string, KeyRow>();
  for (const r of rows) answered.set(canonicalKeyId(r.id) ?? r.id, r);
  for (const h of held) {
    if (h.seq < sent.seq && !answered.has(h.id)) store.remove(h.id);
  }
  for (const [id, r] of answered) {
    const h = store.get(id);
    if (h && h.seq > sent.seq) continue;
    store.put(fromRow(r, sent, h));
  }
}

/** When the database last answered a lookup for each prefix, oldest first. */
const prefixAnsweredAt = new Map<string, number>();

function noteAnswered(prefix: string, at: number): void {
  prefixAnsweredAt.delete(prefix);
  prefixAnsweredAt.set(prefix, at);
  // Forget answers too old to use, so made-up prefixes cannot pile up here.
  const now = Date.now();
  for (const [p, t] of prefixAnsweredAt) {
    if (now - t < UNKNOWN_KEY_RECHECK_MS) break;
    prefixAnsweredAt.delete(p);
  }
}

function answeredRecently(prefix: string, now: number): boolean {
  const at = prefixAnsweredAt.get(prefix);
  return at !== undefined && now - at < UNKNOWN_KEY_RECHECK_MS;
}

let lookupTokens = UNKNOWN_KEY_LOOKUP_BURST;
let lookupTokensAt = Date.now();

function takeLookupToken(now: number): boolean {
  const refill = (Math.max(0, now - lookupTokensAt) / 1000) * UNKNOWN_KEY_LOOKUPS_PER_SECOND;
  lookupTokens = Math.min(UNKNOWN_KEY_LOOKUP_BURST, lookupTokens + refill);
  lookupTokensAt = now;
  if (lookupTokens < 1) return false;
  lookupTokens -= 1;
  return true;
}

/** The lookup in flight for each prefix, shared by every request that needs it. */
const lookups = new Map<string, Promise<void>>();
let lastFailedAt = Number.NEGATIVE_INFINITY;

async function lookUpPrefix(prefix: string): Promise<void> {
  const sent = stampNow();
  try {
    const result = await withinTimeout(
      db.query<KeyRow>(`SELECT ${KEY_COLUMNS} FROM api_keys WHERE key_prefix = $1`, [prefix]),
      API_KEYS_QUERY_TIMEOUT_MS,
      "api_keys query",
    );
    applyAnswer(store.findByPrefix(prefix), result.rows.filter((r) => r.key_prefix === prefix), sent);
    noteAnswered(prefix, sent.readAt);
  } catch (e) {
    lastFailedAt = Date.now();
    captureError(e, { source: "api-keys.lookup" });
  }
}

/**
 * Make sure this instance can check `plaintext`: look the key up if this
 * instance holds no row for it, or read its row again once the row is
 * API_KEY_RECHECK_MS old. Never rejects. If the database cannot answer, the
 * key stays unchecked (apiKeyNotYetCheckable), and a route that refuses its
 * request answers 503 with Retry-After rather than 401. Does nothing without
 * a database, or for a key that could never be valid.
 *
 * Made-up keys cannot cost a query each: a prefix the database had no key
 * under is not looked up again for UNKNOWN_KEY_RECHECK_MS, and lookups for
 * keys this instance holds no row for are capped (UNKNOWN_KEY_LOOKUP_BURST,
 * then UNKNOWN_KEY_LOOKUPS_PER_SECOND). A key in use costs a read every
 * API_KEY_RECHECK_MS on each instance that sees it, and only while requests
 * carry it.
 */
export function loadApiKey(plaintext: string): Promise<void> {
  if (!usingDb) return Promise.resolve();
  const parsed = parseApiKey(plaintext);
  if (!parsed) return Promise.resolve();
  const now = Date.now();
  const held = findHeld(plaintext, parsed.prefix);
  if (held) {
    if (isFinal(held, now) || now - held.readAt < API_KEY_RECHECK_MS) return Promise.resolve();
  } else if (answeredRecently(parsed.prefix, now)) {
    return Promise.resolve();
  }
  const pending = lookups.get(parsed.prefix);
  if (pending) return pending;
  if (now - lastFailedAt < API_KEYS_RETRY_AFTER_MS) return Promise.resolve();
  if (!held && !takeLookupToken(now)) return Promise.resolve();
  const lookup = lookUpPrefix(parsed.prefix).finally(() => lookups.delete(parsed.prefix));
  lookups.set(parsed.prefix, lookup);
  return lookup;
}

/**
 * Read a business's keys from the database into this instance, so its key
 * list, revoke and agent activity see the keys made and revoked on every
 * instance. True once read (at once with no database); false if the database
 * could not be read.
 */
export async function loadBusinessApiKeys(businessId: string): Promise<boolean> {
  if (!usingDb) return true;
  const sent = stampNow();
  try {
    const result = await withinTimeout(
      db.query<KeyRow>(`SELECT ${KEY_COLUMNS} FROM api_keys WHERE business_id = $1`, [businessId]),
      API_KEYS_QUERY_TIMEOUT_MS,
      "api_keys query",
    );
    applyAnswer(store.forBusiness(businessId), result.rows.filter((r) => r.business_id === businessId), sent);
    return true;
  } catch (e) {
    captureError(e, { source: "api-keys.business" });
    return false;
  }
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * The statement that saves a new key's row, with apiKeyInsertParams. Exported
 * so a caller that makes a key inside a transaction of its own (the agent
 * token exchange, src/lib/auth/agent-auth.ts) saves it the same way.
 */
export const INSERT_API_KEY_SQL = `INSERT INTO api_keys (id, business_id, agent_name, key_hash, key_prefix, permissions, active, last_used_at, expires_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
         ON CONFLICT (id) DO NOTHING`;

/** INSERT_API_KEY_SQL's parameters for a key: its hash, never its plaintext. */
export function apiKeyInsertParams(input: GeneratedApiKey): unknown[] {
  const r = input.record;
  return [
    r.id,
    r.businessId,
    r.agentName,
    hashApiKey(input.plaintext),
    r.keyPrefix,
    r.permissions,
    r.active,
    r.lastUsedAt,
    r.expiresAt,
    r.createdAt,
  ];
}

/**
 * Hold a key whose row a caller has just committed itself, so this instance
 * checks it at once without reading it back.
 */
export function holdIssuedApiKey(input: GeneratedApiKey): void {
  const held: StoredApiKey = { ...input.record, keyHash: hashApiKey(input.plaintext), readAt: 0, seq: 0 };
  // The caller's write has committed: newer than the answer to any read sent before now.
  markWritten(held);
  store.put(held);
}

/**
 * Save a fresh API key: into this instance at once, and into Postgres.
 * Resolves true once the row is written; false (and the key withdrawn here
 * too) if it could not be.
 */
export async function persistApiKey(input: GeneratedApiKey): Promise<boolean> {
  const stored: StoredApiKey = {
    ...input.record,
    keyHash: hashApiKey(input.plaintext),
    // This instance's own write in flight: newer than any answer a lookup brings back meanwhile.
    readAt: Number.POSITIVE_INFINITY,
    seq: Number.POSITIVE_INFINITY,
  };
  store.put(stored);
  if (!usingDb) {
    markWritten(stored);
    return true;
  }
  try {
    await withinTimeout(
      db.query(INSERT_API_KEY_SQL, apiKeyInsertParams(input)),
      API_KEYS_WRITE_TIMEOUT_MS,
      "api_keys query",
    );
    markWritten(stored);
    return true;
  } catch (e) {
    store.remove(stored.id);
    captureError(e, { source: "api-keys.save" });
    return false;
  }
}

/**
 * High-level helper: generate + persist, return the NewApiKey for the caller
 * to surface to the user. Plaintext is in `result.plaintext` and MUST be
 * shown only once at creation, and only once `result.saved` is true.
 */
export function createApiKey(args: {
  businessId: string;
  agentName: string;
  env?: ApiKeyEnv;
  permissions?: string[];
  expiresAt?: Date | null;
}): NewApiKey {
  const created = generateApiKey(args);
  // `saved` settles after the audit row too, so a route that waits for it
  // answers only once both are written.
  const saved = persistApiKey(created).then(async (ok) => {
    await audit({
      action: "api_key.created",
      actor: `business:${args.businessId}`,
      businessId: args.businessId,
      resourceId: created.record.id,
      ok,
      meta: { agentName: args.agentName, permissions: args.permissions ?? [] },
    });
    return ok;
  });
  return { ...created, saved };
}

/**
 * Verify an `x-api-key` header value. Returns the matching record or null.
 *
 * Steps:
 *   1. Parse the plaintext format (rejects garbage without DB hit).
 *   2. Look up candidates by prefix among the rows this instance holds.
 *   3. Constant-time compare each candidate's hash to the plaintext's hash.
 *   4. Reject inactive / expired keys, and a row not read within
 *      API_KEY_TRUST_MS.
 *   5. Update lastUsedAt (debounced to once per minute per key).
 *
 * Synchronous: it reads only this instance's rows. A request carrying a key
 * has them read first (loadApiKey).
 */
export function verifyApiKey(plaintext: string): ApiKeyRecord | null {
  const parsed = parseApiKey(plaintext);
  if (!parsed) return null;

  const match = findHeld(plaintext, parsed.prefix);
  if (!match) return null;
  const nowMs = Date.now();
  if (isFinal(match, nowMs)) return null;
  // Not read for a while: it may since have been revoked on another instance.
  if (usingDb && nowMs - match.readAt >= API_KEY_TRUST_MS) return null;

  // Debounced last-used update — every 60s max per key. Mutate in place so
  // the next verify() sees the updated timestamp without a re-fetch.
  const last = match.lastUsedAt?.getTime() ?? 0;
  if (nowMs - last > 60_000) {
    const now = new Date(nowMs);
    store.touchLastUsed(match.id, now);
    match.lastUsedAt = now;
  }

  return stripHash(match);
}

/**
 * The business's keys this instance holds, newest first. Read them from the
 * database first (loadBusinessApiKeys) for a list that includes the keys
 * made and revoked on other instances.
 */
export function listApiKeysForBusiness(businessId: string): ApiKeyRecord[] {
  return store
    .forBusiness(businessId)
    .map(stripHash)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

/**
 * Revoke (soft-delete) a key: in Postgres first, then here, so the revoke
 * holds on every instance and survives this one. Resolves true if the key is
 * now revoked (it may have been already), false if no key with that id
 * belongs to the business. Rejects if the database did not confirm the write
 * (it failed, or did not answer within API_KEYS_WRITE_TIMEOUT_MS and may yet
 * commit): the caller must not say the key was revoked, and asking again is
 * safe.
 */
export async function revokeApiKey(args: { id: string; businessId: string }): Promise<boolean> {
  const id = canonicalKeyId(args.id);
  if (!id) return false;
  if (!usingDb) {
    const held = store.get(id);
    if (!held || held.businessId !== args.businessId) return false;
    held.active = false;
    markWritten(held);
  } else {
    const result = await withinTimeout(
      db.query<KeyRow>(
        `UPDATE api_keys SET active = false, updated_at = now() WHERE id = $1 AND business_id = $2 RETURNING ${KEY_COLUMNS}`,
        [id, args.businessId],
      ),
      API_KEYS_WRITE_TIMEOUT_MS,
      "api_keys query",
    );
    const row = result.rows[0];
    if (!row) return false;
    store.put(fromRow(row, stampNow(), store.get(id)));
  }
  await audit({
    action: "api_key.revoked",
    actor: `business:${args.businessId}`,
    businessId: args.businessId,
    resourceId: id,
    ok: true,
  });
  return true;
}

/**
 * True when this key cannot be checked yet: it is well-formed, a database is
 * configured, and this instance has no current answer for it. Either it
 * holds no row for the key and the database has not said lately that there
 * is none, or it holds the key's row as live but has not read it within
 * API_KEY_TRUST_MS. The key may well be valid, so a request refused for want
 * of it should be told to retry, not that it is invalid. A key whose row is
 * revoked or expired is answered: refused.
 */
export function apiKeyNotYetCheckable(plaintext: string): boolean {
  if (!usingDb) return false;
  const parsed = parseApiKey(plaintext);
  if (!parsed) return false;
  const now = Date.now();
  const held = findHeld(plaintext, parsed.prefix);
  if (held) return !isFinal(held, now) && now - held.readAt >= API_KEY_TRUST_MS;
  return !answeredRecently(parsed.prefix, now);
}

/** Test helper. Do not call from production code. */
export function _resetApiKeyStore(): void {
  store._reset();
  prefixAnsweredAt.clear();
  lookups.clear();
  lookupTokens = UNKNOWN_KEY_LOOKUP_BURST;
  lookupTokensAt = Date.now();
  lastFailedAt = Number.NEGATIVE_INFINITY;
}

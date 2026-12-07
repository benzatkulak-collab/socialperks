import crypto from "crypto";
import { captureError } from "@/lib/monitoring";
import { db, InMemoryConnection } from "@/lib/db/connection";

// ══════════════════════════════════════════════════════════════════════════════
// Social Perks — Custom Auth System
// Password hashing using Node.js built-in scrypt (no external deps needed).
// Session tokens, kept in Postgres, with each instance's copy in memory.
// ══════════════════════════════════════════════════════════════════════════════

const usingDb = !(db instanceof InMemoryConnection);

// ─── Password Hashing ────────────────────────────────────────────────────────

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString("hex");
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (err, key) => {
      if (err) reject(err);
      resolve(`${salt}:${key.toString("hex")}`);
    });
  });
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  const [salt, key] = hash.split(":");
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (err, derivedKey) => {
      if (err) reject(err);
      resolve(crypto.timingSafeEqual(Buffer.from(key, "hex"), derivedKey));
    });
  });
}

// ─── Session Token Generation ────────────────────────────────────────────────

export function generateSessionToken(): string {
  return crypto.randomBytes(32).toString("hex");
}

/** A session token is 64 lowercase hex characters (generateSessionToken). */
export function isSessionToken(token: string): boolean {
  return /^[0-9a-f]{64}$/.test(token);
}

// ─── Session Types ───────────────────────────────────────────────────────────

interface Session {
  token: string;
  userId: string;
  userRole: "business" | "influencer" | "enterprise" | "admin";
  businessId: string | null;
  email: string;
  createdAt: number;
  expiresAt: number;
}

/** This instance's copy of a session, and when it was last known current. */
interface HeldSession extends Session {
  /**
   * When this instance last knew this session's row to be what the database
   * holds, in ms since the epoch: when it read the row, or wrote it itself.
   * Infinity while this instance's own insert of the row is still in flight.
   */
  readAt: number;
}

/** A session as sign-in makes it, before its row is known to be written. */
export interface NewSession extends Session {
  /**
   * Resolves true once the session's row is in the database (at once with no
   * database configured), false if it could not be written. A session that
   * was not written has been withdrawn here too, and its token must not be
   * handed out: no other instance could check it, and this one stops letting
   * it in once it is re-read.
   */
  saved: Promise<boolean>;
}

/** What signing a session out did. */
export interface SignedOut {
  /** A session was ended: this instance held it, or the database deleted its row. */
  ended: boolean;
  /**
   * The database has no row for the token: it confirmed the delete, or there
   * is no database, or the token could never have had a row. False when the
   * delete failed or did not answer within SESSIONS_WRITE_TIMEOUT_MS: the
   * session may still be let in on other instances, and signing out again is
   * safe.
   */
  recorded: boolean;
}

/** Copy the public fields, so this instance's bookkeeping never leaks out. */
function publicSession(s: Session): Session {
  return {
    token: s.token,
    userId: s.userId,
    userRole: s.userRole,
    businessId: s.businessId,
    email: s.email,
    createdAt: s.createdAt,
    expiresAt: s.expiresAt,
  };
}

// ─── How long an answer from the database holds ─────────────────────────────

/**
 * A session this instance read longer ago than this is not trusted: it may
 * have been signed out since, on another instance. get() does not let its
 * token in until the row is read again. The same as API keys
 * (API_KEY_TRUST_MS, src/lib/auth/api-keys.ts): both are long-lived Bearer
 * credentials an API client holds, and the 15-minute access JWT, which no
 * sign-out ends, is the loosest bound the platform already has.
 */
const SESSION_TRUST_MS = 30_000;

/**
 * A request carrying a session token reads its row again once the row is
 * this old: a little before SESSION_TRUST_MS, so the request's own checks,
 * which follow within moments, still find the session current.
 */
const SESSION_RECHECK_MS = 25_000;

/**
 * Once the database has answered that it holds no row for a token, the token
 * is refused without asking again for this long. A token is handed out only
 * once its row is written (NewSession.saved), so this only spares the
 * database a token that does not exist.
 */
const UNKNOWN_SESSION_RECHECK_MS = 5 * 60_000;

/**
 * Lookups for tokens this instance holds no session for, the only kind a
 * made-up token can cause: at most this many at once, then
 * UNKNOWN_SESSION_LOOKUPS_PER_SECOND. Past that a token is not looked up, and
 * its request is told to retry.
 */
const UNKNOWN_SESSION_LOOKUP_BURST = 10;
const UNKNOWN_SESSION_LOOKUPS_PER_SECOND = 1;

/**
 * After a failed read, how long before another may start. A request refused
 * meanwhile is told to retry after the same time (Retry-After).
 */
export const SESSIONS_RETRY_AFTER_MS = 5_000;

/**
 * A query that has not answered by then counts as failed. The database
 * connection has a connect timeout but no statement timeout, so a query can
 * hang; without this, its token would never be looked up again.
 */
const SESSIONS_QUERY_TIMEOUT_MS = 10_000;

/**
 * The same for a sign-in's save or a sign-out's delete, which a person waits
 * on. Shorter, so the route answers 503 with Retry-After before the platform
 * ends the function (Netlify's default limit is 10 seconds). A write given up
 * on may still commit later: a delete is safe to repeat, and a session whose
 * save was given up on was never handed out.
 */
const SESSIONS_WRITE_TIMEOUT_MS = 5_000;

/** `work`, failed if it has not settled within `ms`. */
function withinTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gaveUp = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`auth_sessions query did not answer within ${ms} ms`)), ms);
    // Never keep a process alive just to give up on a query.
    (timer as { unref?: () => void }).unref?.();
  });
  return Promise.race([work, gaveUp]).finally(() => clearTimeout(timer));
}

// ─── Session Store ───────────────────────────────────────────────────────────

/** The most signed-out or expired session tokens an instance remembers. */
export const MAX_ENDED_SESSIONS = 10_000;

/** A session token this instance signed out, or dropped as expired. */
interface Ending {
  at: number;
  /** The delete of its row: in flight, or how it went (true: the row is gone). */
  deleted: Promise<boolean> | boolean;
}

/**
 * Session store. The database (auth_sessions) is the record. Each serverless
 * instance keeps the sessions it has read in memory, because every route's
 * auth check is synchronous:
 *   - a request carrying a session token this instance holds no session for
 *     looks the token up first (loadSession, which waitForCredentials in
 *     src/app/api/v1/_shared.ts awaits);
 *   - a session is trusted for SESSION_TRUST_MS after its row was read, and a
 *     request carrying its token reads it again once it is SESSION_RECHECK_MS
 *     old, so a session signed out, or ended, on any instance is refused on
 *     every other within 30 seconds;
 *   - a new token may be handed out only once its row is written
 *     (NewSession.saved), and a sign-out deletes the row before it says the
 *     session is ended (SignedOut.recorded);
 *   - if the database cannot answer, a token that may be valid is not
 *     refused: sessionNotYetCheckable, and the route answers 503 with
 *     Retry-After rather than 401.
 * Without a database (dev, tests) memory is the only store and nothing is
 * looked up.
 */
class SessionStore {
  private sessions = new Map<string, HeldSession>();
  /**
   * Session tokens this instance signed out, or dropped as expired. A lookup
   * sent before the sign-out can answer with the row after it; this keeps
   * that copy out, and answers for such a token without a lookup. At most
   * MAX_ENDED_SESSIONS, oldest dropped first, and none older than a session
   * can live (pruneExpired).
   */
  private ended = new Map<string, Ending>();
  private readonly maxAge = 7 * 24 * 60 * 60 * 1000; // 7 days
  private putCounter = 0;

  create(userId: string, userRole: Session["userRole"], email: string, businessId: string | null): NewSession {
    const token = generateSessionToken();
    const now = Date.now();
    const held: HeldSession = {
      token,
      userId,
      userRole,
      businessId,
      email,
      createdAt: now,
      expiresAt: now + this.maxAge,
      // This instance's own write in flight: newer than any answer a lookup brings back meanwhile.
      readAt: usingDb ? Number.POSITIVE_INFINITY : now,
    };
    this.put(held);
    const saved = persistSession(held).then((ok) => {
      if (ok) held.readAt = Date.now();
      else if (this.sessions.get(token) === held) this.sessions.delete(token);
      return ok;
    });
    return { ...publicSession(held), saved };
  }

  /**
   * The session for this token, or null: none, expired, or (with a database)
   * not read within SESSION_TRUST_MS, so it may have been signed out on
   * another instance. A request carrying the token reads it first
   * (loadSession).
   */
  get(token: string): Session | null {
    const session = this.sessions.get(token);
    if (!session) return null;
    const now = Date.now();
    if (now > session.expiresAt) {
      this.sessions.delete(token);
      this.end(token);
      return null;
    }
    if (usingDb && now - session.readAt >= SESSION_TRUST_MS) return null;
    return publicSession(session);
  }

  /**
   * Sign a session out: here at once, and in Postgres. The stored row is
   * deleted whether or not this instance holds the session, which may have
   * been made on another. Only a well-formed session token can have a row, so
   * anything else (the access JWT a browser's sign-out sends, or junk)
   * touches neither the database nor this store. A token already signed out
   * here is not deleted again, unless that delete was not recorded.
   *
   * A token this instance never held may be made up, and sign-out is never
   * rate-limited, so its delete takes a turn from the same cap as a lookup
   * (UNKNOWN_SESSION_LOOKUP_BURST): past it, nothing is sent and the sign-out
   * is not recorded, so the route answers 503 to retry.
   */
  async destroy(token: string): Promise<SignedOut> {
    const held = this.sessions.delete(token);
    if (!held && !isSessionToken(token)) return { ended: false, recorded: true };
    const prior = this.ended.get(token);
    if (!held && prior) {
      if (prior.deleted === true) return { ended: false, recorded: true };
      // A delete still in flight answers for this sign-out too, so no request
      // waits for two deletes (SESSIONS_WRITE_TIMEOUT_MS each).
      if (prior.deleted !== false) return { ended: false, recorded: await prior.deleted };
      // The earlier delete was refused or given up on: send it again.
    } else if (!held && usingDb && !takeLookupToken(Date.now())) {
      return { ended: false, recorded: false };
    }
    const deleting = this.end(token);
    const { deleted, removedRow } = await deleting;
    return { ended: held || removedRow, recorded: deleted };
  }

  /** Remember a session token as ended here, within MAX_ENDED_SESSIONS, and delete its row. */
  private end(token: string): Promise<{ deleted: boolean; removedRow: boolean }> {
    const deleting = deleteSessionRow(token);
    const deleted = deleting.then((r) => r.deleted);
    const ending: Ending = { at: Date.now(), deleted };
    void deleted.then((done) => {
      ending.deleted = done;
    });
    this.ended.delete(token);
    this.ended.set(token, ending);
    if (this.ended.size > MAX_ENDED_SESSIONS) {
      const oldest = this.ended.keys().next().value;
      if (oldest !== undefined) this.ended.delete(oldest);
    }
    return deleting;
  }

  /** Add a session, or replace this instance's copy of it. */
  private put(session: HeldSession): void {
    this.sessions.set(session.token, session);
    this.putCounter += 1;
    // Prune every 100th add, so the Map cannot grow without bound.
    if (this.putCounter % 100 === 0) this.pruneExpired();
  }

  /** This instance's copy of a session, whatever its age. */
  held(token: string): HeldSession | null {
    return this.sessions.get(token) ?? null;
  }

  /** True when this instance signed the token out, or dropped it as expired. */
  hasEnded(token: string): boolean {
    return this.ended.has(token);
  }

  /**
   * Make this instance's copy of a session what the database answered to a
   * lookup sent at `readAt`: `row` is the token's row, or null if there is
   * none. A session this instance ended, or wrote or read since `readAt` (in
   * the same millisecond included), is newer than the answer and is kept.
   *
   * Milliseconds are fine-grained enough here: a session is read only by its
   * token, one read at a time (`lookups`), and again only once its copy is
   * SESSION_RECHECK_MS old, so no two reads of one token start in the same
   * millisecond. The API-key store reads a key both by its prefix and with
   * its business's keys, two reads that can, so it orders them by a count
   * instead (stampNow, src/lib/auth/api-keys.ts).
   */
  applyAnswer(token: string, row: Session | null, readAt: number): void {
    if (this.ended.has(token)) return;
    const held = this.sessions.get(token);
    if (held && held.readAt >= readAt) return;
    if (!row) {
      if (held) this.sessions.delete(token);
      return;
    }
    this.put({ ...row, readAt });
  }

  /** True when this instance holds the session or ended it, whatever its age. */
  knows(token: string): boolean {
    return this.sessions.has(token) || this.ended.has(token);
  }

  /** Remove all expired sessions from the store. */
  pruneExpired(): number {
    const now = Date.now();
    let pruned = 0;
    for (const [token, session] of this.sessions) {
      if (now > session.expiresAt) {
        this.sessions.delete(token);
        pruned += 1;
      }
    }
    // A token ended longer ago than a session lives has no row a lookup could return.
    for (const [token, ending] of this.ended) {
      if (now - ending.at > this.maxAge) this.ended.delete(token);
    }
    if (pruned > 0) {
      console.warn(`[SessionStore] Pruned ${pruned} expired session(s). Active: ${this.sessions.size}`);
    }
    return pruned;
  }

  /** Test-only: wipe everything. */
  _reset(): void {
    this.sessions.clear();
    this.ended.clear();
    this.putCounter = 0;
  }
}

export const sessionStore = new SessionStore();

// ─── Postgres ───────────────────────────────────────────────────────────────

/** Every lookup selects these columns. */
const SESSION_COLUMNS = "token, user_id, user_role, email, business_id, created_at, expires_at";

interface SessionRow {
  token: string;
  user_id: string;
  user_role: Session["userRole"];
  email: string;
  business_id: string | null;
  created_at: string | Date;
  expires_at: string | Date;
}

function fromRow(r: SessionRow): Session {
  return {
    token: r.token,
    userId: r.user_id,
    userRole: r.user_role,
    email: r.email,
    businessId: r.business_id,
    createdAt: new Date(r.created_at).getTime(),
    expiresAt: new Date(r.expires_at).getTime(),
  };
}

/** Write a new session's row. True once written (at once with no database). */
async function persistSession(s: Session): Promise<boolean> {
  if (!usingDb) return true;
  try {
    await withinTimeout(
      db.query(
        `INSERT INTO auth_sessions (token, user_id, user_role, email, business_id, created_at, expires_at, last_activity_at)
         VALUES ($1, $2, $3, $4, $5, to_timestamp($6/1000.0), to_timestamp($7/1000.0), now())
         ON CONFLICT (token) DO NOTHING`,
        [s.token, s.userId, s.userRole, s.email, s.businessId, s.createdAt, s.expiresAt],
      ),
      SESSIONS_WRITE_TIMEOUT_MS,
    );
    return true;
  } catch (e) {
    captureError(e, { source: "sessions.save" });
    return false;
  }
}

/**
 * Delete a session's row. `deleted`: the database has no row for it now (at
 * once with no database); `removedRow`: this delete removed one.
 */
async function deleteSessionRow(token: string): Promise<{ deleted: boolean; removedRow: boolean }> {
  if (!usingDb) return { deleted: true, removedRow: false };
  try {
    const result = await withinTimeout(
      db.query<{ token: string }>(`DELETE FROM auth_sessions WHERE token = $1 RETURNING token`, [token]),
      SESSIONS_WRITE_TIMEOUT_MS,
    );
    return { deleted: true, removedRow: result.rows.some((r) => r.token === token) };
  } catch (e) {
    captureError(e, { source: "sessions.delete" });
    return { deleted: false, removedRow: false };
  }
}

// ─── Looking sessions up ────────────────────────────────────────────────────

/** When the database last answered that it held no row for each token, oldest first. */
const answeredNoneAt = new Map<string, number>();

function noteNone(token: string, at: number): void {
  answeredNoneAt.delete(token);
  answeredNoneAt.set(token, at);
  // Forget answers too old to use, so made-up tokens cannot pile up here.
  const now = Date.now();
  for (const [t, when] of answeredNoneAt) {
    if (now - when < UNKNOWN_SESSION_RECHECK_MS) break;
    answeredNoneAt.delete(t);
  }
}

function answeredNoneRecently(token: string, now: number): boolean {
  const at = answeredNoneAt.get(token);
  return at !== undefined && now - at < UNKNOWN_SESSION_RECHECK_MS;
}

let lookupTokens = UNKNOWN_SESSION_LOOKUP_BURST;
let lookupTokensAt = Date.now();

function takeLookupToken(now: number): boolean {
  const refill = (Math.max(0, now - lookupTokensAt) / 1000) * UNKNOWN_SESSION_LOOKUPS_PER_SECOND;
  lookupTokens = Math.min(UNKNOWN_SESSION_LOOKUP_BURST, lookupTokens + refill);
  lookupTokensAt = now;
  if (lookupTokens < 1) return false;
  lookupTokens -= 1;
  return true;
}

/** The lookup in flight for each token, shared by every request that needs it. */
const lookups = new Map<string, Promise<void>>();
let lastFailedAt = Number.NEGATIVE_INFINITY;

async function lookUpSession(token: string): Promise<void> {
  const readAt = Date.now();
  try {
    const result = await withinTimeout(
      db.query<SessionRow>(`SELECT ${SESSION_COLUMNS} FROM auth_sessions WHERE token = $1`, [token]),
      SESSIONS_QUERY_TIMEOUT_MS,
    );
    const row = result.rows.find((r) => r.token === token) ?? null;
    sessionStore.applyAnswer(token, row ? fromRow(row) : null, readAt);
    if (!row) noteNone(token, readAt);
  } catch (e) {
    lastFailedAt = Date.now();
    captureError(e, { source: "sessions.lookup" });
  }
}

/** A session this instance holds that no later read can let in again. */
function isFinal(s: Session, now: number): boolean {
  return now > s.expiresAt;
}

/**
 * Make sure this instance can check `token`: look it up if this instance
 * holds no session for it, or read its row again once the row is
 * SESSION_RECHECK_MS old. Never rejects. If the database cannot answer, the
 * token stays unchecked (sessionNotYetCheckable), and a route that refuses
 * its request answers 503 with Retry-After rather than 401. Does nothing
 * without a database, or for a token that could never be a session token, or
 * one this instance ended.
 *
 * Made-up tokens cannot cost a query each: a token the database had no row
 * for is not looked up again for UNKNOWN_SESSION_RECHECK_MS, and lookups for
 * tokens this instance holds no session for are capped
 * (UNKNOWN_SESSION_LOOKUP_BURST, then UNKNOWN_SESSION_LOOKUPS_PER_SECOND). A
 * session in use costs a read every SESSION_RECHECK_MS on each instance that
 * sees it, and only while requests carry it.
 */
export function loadSession(token: string): Promise<void> {
  if (!usingDb || !isSessionToken(token) || sessionStore.hasEnded(token)) return Promise.resolve();
  const now = Date.now();
  const held = sessionStore.held(token);
  if (held) {
    if (isFinal(held, now) || now - held.readAt < SESSION_RECHECK_MS) return Promise.resolve();
  } else if (answeredNoneRecently(token, now)) {
    return Promise.resolve();
  }
  const pending = lookups.get(token);
  if (pending) return pending;
  if (now - lastFailedAt < SESSIONS_RETRY_AFTER_MS) return Promise.resolve();
  if (!held && !takeLookupToken(now)) return Promise.resolve();
  const lookup = lookUpSession(token).finally(() => lookups.delete(token));
  lookups.set(token, lookup);
  return lookup;
}

/**
 * True when this session token cannot be checked yet: it is well-formed, a
 * database is configured, and this instance has no current answer for it.
 * Either it holds no session for the token and the database has not said
 * lately that there is none, or it holds the session as live but has not
 * read it within SESSION_TRUST_MS. The token may well be valid, so a request
 * refused for want of it should be told to retry, not that it is invalid. A
 * token this instance ended, or whose session has expired, is answered:
 * refused.
 */
export function sessionNotYetCheckable(token: string): boolean {
  if (!usingDb || !isSessionToken(token) || sessionStore.hasEnded(token)) return false;
  const now = Date.now();
  const held = sessionStore.held(token);
  if (held) return !isFinal(held, now) && now - held.readAt >= SESSION_TRUST_MS;
  return !answeredNoneRecently(token, now);
}

/** Test helper. Do not call from production code. */
export function _resetSessionStore(): void {
  sessionStore._reset();
  answeredNoneAt.clear();
  lookups.clear();
  lookupTokens = UNKNOWN_SESSION_LOOKUP_BURST;
  lookupTokensAt = Date.now();
  lastFailedAt = Number.NEGATIVE_INFINITY;
}

export type { Session };

// ─── JWT Utilities ─────────────────────────────────────────────────────────

let _jwtSecret: string | undefined;
function getJwtSecret(): string {
  if (_jwtSecret) return _jwtSecret;
  const secret = process.env.AUTH_SECRET;
  if (secret) {
    _jwtSecret = secret;
    return _jwtSecret;
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error("FATAL: AUTH_SECRET environment variable must be set in production");
  }
  console.warn("[AUTH] WARNING: Using default dev secret. Set AUTH_SECRET for production.");
  _jwtSecret = "dev-only-unsafe-secret-do-not-use-in-prod";
  return _jwtSecret;
}
const ACCESS_TOKEN_EXPIRY = 15 * 60; // 15 minutes in seconds
const REFRESH_TOKEN_EXPIRY = 7 * 24 * 60 * 60; // 7 days in seconds

interface JWTPayload {
  sub: string;
  role: string;
  email: string;
  businessId: string | null;
  type: "access" | "refresh";
  iat: number;
  exp: number;
}

function base64urlEncode(data: string): string {
  return Buffer.from(data).toString("base64url");
}

function base64urlDecode(data: string): string {
  return Buffer.from(data, "base64url").toString("utf8");
}

export function signJWT(payload: Omit<JWTPayload, "iat" | "exp">, expiresIn: number = ACCESS_TOKEN_EXPIRY): string {
  const header = base64urlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const now = Math.floor(Date.now() / 1000);
  const fullPayload: JWTPayload = { ...payload, iat: now, exp: now + expiresIn };
  const body = base64urlEncode(JSON.stringify(fullPayload));
  const signature = crypto
    .createHmac("sha256", getJwtSecret())
    .update(`${header}.${body}`)
    .digest("base64url");
  return `${header}.${body}.${signature}`;
}

/**
 * Verify a JWT and (optionally) check its `type` claim matches.
 *
 * SECURITY:
 *  - Pin alg=HS256: reject tokens whose header claims `alg` is anything else
 *    (defense against algorithm-confusion / alg=none attacks if the verifier
 *    is ever swapped).
 *  - Length-check signatures before timingSafeEqual to avoid the throw-then-
 *    catch path that produces a measurable timing side-channel for crafted
 *    short signatures.
 *  - Optional expectedType lets callers reject mismatches (a refresh token
 *    used as an access token, etc.).
 */
export function verifyJWT(token: string, expectedType?: "access" | "refresh"): JWTPayload | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;

    const [header, body, signature] = parts;

    // Pin algorithm to HS256.
    let alg: string | undefined;
    try {
      const headerObj = JSON.parse(base64urlDecode(header));
      alg = headerObj.alg;
    } catch {
      return null;
    }
    if (alg !== "HS256") return null;

    const expectedSig = crypto
      .createHmac("sha256", getJwtSecret())
      .update(`${header}.${body}`)
      .digest("base64url");

    // Length check before timingSafeEqual (which throws on length mismatch
    // and produces a timing side-channel through the catch path).
    if (signature.length !== expectedSig.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSig))) {
      return null;
    }

    const payload: JWTPayload = JSON.parse(base64urlDecode(body));

    // Optional type-check (refresh-vs-access).
    if (expectedType && payload.type !== expectedType) {
      return null;
    }

    // Check expiration
    const now = Math.floor(Date.now() / 1000);
    if (payload.exp < now) return null;

    return payload;
  } catch {
    return null;
  }
}

export function createTokenPair(userId: string, role: string, email: string, businessId: string | null): { accessToken: string; refreshToken: string } {
  const base = { sub: userId, role, email, businessId };
  return {
    accessToken: signJWT({ ...base, type: "access" }, ACCESS_TOKEN_EXPIRY),
    refreshToken: signJWT({ ...base, type: "refresh" }, REFRESH_TOKEN_EXPIRY),
  };
}

export { getJwtSecret, ACCESS_TOKEN_EXPIRY, REFRESH_TOKEN_EXPIRY };
export type { JWTPayload };

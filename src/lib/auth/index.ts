import crypto from "crypto";
import { captureError } from "@/lib/monitoring";

// ══════════════════════════════════════════════════════════════════════════════
// Social Perks — Custom Auth System
// Password hashing using Node.js built-in scrypt (no external deps needed).
// Session management with in-memory store (production: Redis or DB-backed).
// ══════════════════════════════════════════════════════════════════════════════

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

// ─── Session Store ───────────────────────────────────────────────────────────

/**
 * Session store. Two-tier: in-memory cache (synchronous reads — required
 * by every API route's auth check) + Postgres write-through for
 * durability across cold starts.
 *
 * On cold start, the cache is empty. The first request from a user
 * with an existing valid JWT cookie will succeed via JWT verification
 * (no session needed). A session token (sign-in's `token`, sent back as
 * `Authorization: Bearer <token>`) can only be checked once the stored
 * sessions have loaded: a request that carries one waits for the load
 * (waitForCredentials in src/app/api/v1/_shared.ts), and if it still cannot
 * be checked, the route answers 503 with Retry-After rather than 401
 * (sessionNotYetCheckable).
 *
 * The load starts at module load, so reads stay synchronous; a failed load
 * is tried again (ensureSessionsLoaded).
 */
class SessionStore {
  private sessions = new Map<string, Session>();
  /**
   * Session tokens this instance signed out, or dropped as expired, with when.
   * A load from Postgres can read a session before its sign-out deletes the
   * row; this keeps that copy out, and tells such a token apart from one not
   * yet loaded. At most MAX_ENDED_SESSIONS, oldest dropped first, and none
   * older than a session can live (pruneExpired).
   */
  private ended = new Map<string, number>();
  private readonly maxAge = 7 * 24 * 60 * 60 * 1000; // 7 days
  private createCounter = 0;

  create(userId: string, userRole: Session["userRole"], email: string, businessId: string | null): Session {
    this.createCounter += 1;
    // Prune expired sessions every 100th create to avoid unbounded Map growth
    if (this.createCounter % 100 === 0) {
      this.pruneExpired();
    }
    const token = generateSessionToken();
    const now = Date.now();
    const session: Session = { token, userId, userRole, businessId, email, createdAt: now, expiresAt: now + this.maxAge };
    this.sessions.set(token, session);
    // Best-effort write-through. If DB write fails, session still works
    // for this process (and JWT cookie auth still works regardless).
    void persistSession(session).catch(() => { /* logged inside */ });
    return session;
  }

  get(token: string): Session | null {
    const session = this.sessions.get(token);
    if (!session) return null;
    if (Date.now() > session.expiresAt) {
      this.sessions.delete(token);
      this.end(token);
      void destroySessionInDb(token);
      return null;
    }
    return session;
  }

  /**
   * Sign a session out. True when this instance held it.
   *
   * The stored row is deleted whether or not this instance holds the session:
   * on a new instance it may be stored but not loaded yet. Only a well-formed
   * session token can have a row, so anything else (the access JWT a
   * browser's sign-out sends, or junk) touches neither the database nor this
   * store, and a token already signed out here is not deleted again.
   */
  destroy(token: string): boolean {
    const removed = this.sessions.delete(token);
    if (removed || (isSessionToken(token) && !this.ended.has(token))) {
      this.end(token);
      void destroySessionInDb(token);
    }
    return removed;
  }

  /** Remember a session token as ended here, within MAX_ENDED_SESSIONS. */
  private end(token: string): void {
    this.ended.delete(token);
    this.ended.set(token, Date.now());
    if (this.ended.size > MAX_ENDED_SESSIONS) {
      const oldest = this.ended.keys().next().value;
      if (oldest !== undefined) this.ended.delete(oldest);
    }
  }

  /**
   * Hydrate the cache from Postgres on cold start. A session this instance
   * already holds, or ended, is kept as it is: that copy is at least as new as
   * the row, which may have been read before a sign-out here.
   */
  hydrate(rows: Array<Session>): void {
    for (const s of rows) {
      if (this.sessions.has(s.token) || this.ended.has(s.token)) continue;
      if (Date.now() < s.expiresAt) this.sessions.set(s.token, s);
    }
  }

  /** True when this instance holds the session or ended it, so can answer for it without a load. */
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
    // A token ended longer ago than a session lives has no row a load could return.
    for (const [token, endedAt] of this.ended) {
      if (now - endedAt > this.maxAge) this.ended.delete(token);
    }
    if (pruned > 0) {
      console.warn(`[SessionStore] Pruned ${pruned} expired session(s). Active: ${this.sessions.size}`);
    }
    return pruned;
  }
}

export const sessionStore = new SessionStore();

/** The most signed-out or expired session tokens an instance remembers. */
export const MAX_ENDED_SESSIONS = 10_000;

// ─── Postgres write-through ─────────────────────────────────────────────────

async function persistSession(s: Session): Promise<void> {
  const { db, InMemoryConnection } = await import("@/lib/db/connection");
  if (db instanceof InMemoryConnection) return;
  try {
    await db.query(
      `INSERT INTO auth_sessions (token, user_id, user_role, email, business_id, created_at, expires_at, last_activity_at)
       VALUES ($1, $2, $3, $4, $5, to_timestamp($6/1000.0), to_timestamp($7/1000.0), now())
       ON CONFLICT (token) DO NOTHING`,
      [s.token, s.userId, s.userRole, s.email, s.businessId, s.createdAt, s.expiresAt]
    );
  } catch (e) {
    console.error("[sessions] persist failed:", e instanceof Error ? e.message : e);
  }
}

async function destroySessionInDb(token: string): Promise<void> {
  const { db, InMemoryConnection } = await import("@/lib/db/connection");
  if (db instanceof InMemoryConnection) return;
  try {
    await db.query(`DELETE FROM auth_sessions WHERE token = $1`, [token]);
  } catch (e) {
    console.error("[sessions] destroy failed:", e instanceof Error ? e.message : e);
  }
}

/**
 * Load every unexpired session from Postgres into the cache. True once the
 * cache holds them (always, with no database configured); false if the query
 * failed.
 */
async function hydrateSessionsFromDb(): Promise<boolean> {
  const { db, InMemoryConnection } = await import("@/lib/db/connection");
  if (db instanceof InMemoryConnection) return true;
  try {
    const result = await db.query<{
      token: string; user_id: string; user_role: Session["userRole"];
      email: string; business_id: string | null;
      created_at: string; expires_at: string;
    }>(`SELECT token, user_id, user_role, email, business_id, created_at, expires_at
        FROM auth_sessions WHERE expires_at > now()`);
    sessionStore.hydrate(
      result.rows.map((r) => ({
        token: r.token,
        userId: r.user_id,
        userRole: r.user_role,
        email: r.email,
        businessId: r.business_id,
        createdAt: new Date(r.created_at).getTime(),
        expiresAt: new Date(r.expires_at).getTime(),
      }))
    );
    return true;
  } catch (e) {
    console.error("[sessions] hydrate failed:", e instanceof Error ? e.message : e);
    captureError(e, { source: "sessions.hydrate" });
    return false;
  }
}

/**
 * After a failed session load, how long before another may start. A request
 * refused meanwhile is told to retry after the same time (Retry-After).
 */
export const SESSIONS_RETRY_AFTER_MS = 5_000;

/**
 * A load that has not answered by then counts as failed: the database
 * connection has a connect timeout but no statement timeout, so a query can
 * hang. Without this, that instance would hold every session request.
 */
const SESSIONS_LOAD_TIMEOUT_MS = 10_000;

// True once the cache holds every unexpired stored session.
let sessionsAreLoaded = false;
// The load in progress, or the one that succeeded. A failed load is dropped,
// and the next starts no sooner than SESSIONS_RETRY_AFTER_MS later, so a
// database that is down is not queried again by every session request.
let sessionsLoad: Promise<boolean> | null = null;
let lastSessionsLoadFailedAt = Number.NEGATIVE_INFINITY;

function hydrateSessionsWithinTimeout(): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gaveUp = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), SESSIONS_LOAD_TIMEOUT_MS);
    // Never keep a process alive just to give up on a load.
    (timer as { unref?: () => void }).unref?.();
  });
  return Promise.race([hydrateSessionsFromDb(), gaveUp]).finally(() => clearTimeout(timer));
}

function ensureSessionsLoaded(): Promise<boolean> {
  if (sessionsLoad) return sessionsLoad;
  if (Date.now() - lastSessionsLoadFailedAt < SESSIONS_RETRY_AFTER_MS) return Promise.resolve(false);
  sessionsLoad = hydrateSessionsWithinTimeout().then((loaded) => {
    if (loaded) {
      sessionsAreLoaded = true;
    } else {
      lastSessionsLoadFailedAt = Date.now();
      sessionsLoad = null;
    }
    return loaded;
  });
  return sessionsLoad;
}
// Start loading at module load, so sessions are usually in memory before the
// first session request arrives.
void ensureSessionsLoaded();

/**
 * Wait until this instance's cache holds every stored session. Resolves false
 * if that load failed (or failed within the last SESSIONS_RETRY_AFTER_MS); a
 * later call tries again.
 */
export function sessionsLoaded(): Promise<boolean> {
  return ensureSessionsLoaded();
}

/** A session token is 64 lowercase hex characters (generateSessionToken). */
export function isSessionToken(token: string): boolean {
  return /^[0-9a-f]{64}$/.test(token);
}

/**
 * True when this session token cannot be checked yet: it is well-formed, this
 * instance neither holds it nor ended it, and the stored sessions have not
 * loaded. It may well be valid, so a request refused for want of it should be
 * told to retry, not that it is invalid.
 */
export function sessionNotYetCheckable(token: string): boolean {
  return !sessionsAreLoaded && isSessionToken(token) && !sessionStore.knows(token);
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

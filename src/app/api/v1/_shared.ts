/**
 * Shared API route utilities.
 *
 * Every route handler should use these helpers for consistent
 * response format, auth, rate limiting, and request tracing.
 */

import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { checkRateLimit, rateLimitHeaders, type RateLimitTier } from "@/lib/security/rate-limiter";
import {
  verifyJWT,
  sessionStore,
  loadSession,
  sessionNotYetCheckable,
  isSessionToken,
  SESSIONS_RETRY_AFTER_MS,
} from "@/lib/auth";
import {
  verifyApiKey,
  parseApiKey,
  loadApiKey,
  loadBusinessApiKeys,
  apiKeyNotYetCheckable,
  API_KEYS_RETRY_AFTER_MS,
} from "@/lib/auth/api-keys";
import { validateCsrfToken } from "@/lib/security/csrf";
import { metrics, METRIC } from "@/lib/reliability/metrics";
import { getClientIp } from "./_client-ip";
import { countSharedHit } from "@/lib/security/shared-rate-limit";
import { captureError } from "@/lib/monitoring";

export { getClientIp };

// ─── Response Helpers ────────────────────────────────────────────────────────

/**
 * Build a Headers object that allows multiple Set-Cookie entries.
 *
 * If `extra` includes a "Set-Cookie" value, we split on the special
 * separator "\u0000" (null byte) so callers can pass multiple cookies
 * by joining with that sentinel. Each cookie ends up as its own
 * Set-Cookie header line, which is how HTTP requires multiple cookies.
 */
function buildResponseHeaders(extra?: Record<string, string>): Headers {
  const headers = new Headers({
    "X-Request-Id": crypto.randomUUID(),
    "Content-Type": "application/json",
  });
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (k.toLowerCase() === "set-cookie" && v.includes("\u0000")) {
        for (const cookie of v.split("\u0000")) {
          if (cookie) headers.append("Set-Cookie", cookie);
        }
      } else {
        headers.set(k, v);
      }
    }
  }
  return headers;
}

export function ok(data: unknown, status = 200, extra?: Record<string, string>) {
  return NextResponse.json({ success: true, data }, { status, headers: buildResponseHeaders(extra) });
}

export function err(
  code: string,
  message: string,
  status = 400,
  extra?: Record<string, string>
) {
  return NextResponse.json(
    { success: false, error: { code, message } },
    { status, headers: buildResponseHeaders(extra) }
  );
}

/** How long a caller told to retry should wait first, in seconds (Retry-After). */
export const RETRY_AFTER_SECONDS = 5;

/**
 * 503 with Retry-After: something the answer depends on could not be read
 * (the database failed or did not answer). Nothing was refused, so the caller
 * should retry. A read that failed is never answered as "not found", "not
 * yours", or a list that leaves out what could not be read.
 */
export function serviceUnavailable(message: string, extra?: Record<string, string>): NextResponse {
  return err("SERVICE_UNAVAILABLE", message, 503, { ...extra, "Retry-After": String(RETRY_AFTER_SECONDS) });
}

/**
 * serviceUnavailable for when hydrateSubscriptions() resolved false
 * (src/lib/billing/store.ts): the subscriptions could not be read, so the
 * business's plan is not known. It is not "free".
 */
export function subscriptionsUnavailable(): NextResponse {
  return serviceUnavailable("Subscriptions cannot be read right now. Retry shortly.");
}

/**
 * serviceUnavailable for when ensureUsageLoaded() resolved false
 * (src/lib/billing/enforcement.ts): this month's usage could not be read, so
 * whether the business is under its limit is not known. It has not used 0.
 */
export function usageUnavailable(): NextResponse {
  return serviceUnavailable("This month's usage cannot be read right now. Retry shortly.");
}

// ─── Auth Helper ─────────────────────────────────────────────────────────────

export interface AuthUser {
  id: string;
  email: string;
  role: string;
  businessId: string | null;
}

/**
 * Extract authenticated user from request.
 * Checks: Bearer token (JWT or session), cookie, API key.
 * Returns null if unauthenticated.
 *
 * API-key auth path:
 *   • `x-api-key: sp_live_xxxx_yyyy` (preferred — explicit semantics)
 *   • `Authorization: Bearer sp_live_xxxx_yyyy` (fallback — works
 *     with naive HTTP clients that only understand Bearer)
 * Both verify the key against the api-keys store and synthesize an
 * AuthUser representing the agent. The `id` is the api-key record id
 * (so it shows up correctly in audit logs as `agent:<id>`), role is
 * `"agent"` (callers needing the business-owner role check should
 * inspect businessId instead).
 *
 * `keyNeeds` is the permission an API key must hold for this request when it
 * is not a read (see keyAllows): "write" unless the route says otherwise. The
 * submission review route passes "review". It has no effect on any other
 * credential.
 */
export function getUser(req: NextRequest, keyNeeds: KeyPermission = "write"): AuthUser | null {
  return authenticate(req, keyNeeds)?.user ?? null;
}

/** Who a request authenticates as, and until when that credential holds. */
export interface Authenticated {
  user: AuthUser;
  /**
   * When the credential stops being accepted, in ms since the epoch: a JWT's
   * `exp`, a session's or API key's expiry. Null for an API key that never
   * expires. A long-lived response (the realtime stream) ends by then.
   */
  expiresAt: number | null;
}

/** getUser, with the credential's expiry. Same checks, in the same order. */
export function authenticate(req: NextRequest, keyNeeds: KeyPermission = "write"): Authenticated | null {
  // 1. Check Authorization header
  const authHeader = req.headers.get("authorization");
  if (authHeader?.startsWith("Bearer ")) {
    const token = authHeader.slice(7);

    // API-key tokens carry the sp_ prefix. Try those first so we don't
    // pay the JWT-verify CPU cost on every agent call.
    if (token.startsWith("sp_")) {
      const apiKeyUser = tryApiKey(token, req.method, keyNeeds);
      if (apiKeyUser) return apiKeyUser;
    }

    // Try JWT next. Access tokens only: the 7-day refresh token is read only
    // by the auth route's refresh action and its session checks, which renew
    // from it; it is never a credential itself.
    const jwt = verifyJWT(token, "access");
    if (jwt) {
      return {
        user: {
          id: jwt.sub,
          email: jwt.email,
          role: jwt.role,
          businessId: jwt.businessId,
        },
        expiresAt: jwt.exp * 1000,
      };
    }

    // Try session token
    const session = sessionStore.get(token);
    if (session) {
      return {
        user: {
          id: session.userId,
          email: session.email,
          role: session.userRole,
          businessId: session.businessId,
        },
        expiresAt: session.expiresAt,
      };
    }
  }

  // 2. Check x-api-key header explicitly. Agents authenticating via
  //    MCP / OpenAPI clients typically use this header.
  const apiKeyHeader = req.headers.get("x-api-key");
  if (apiKeyHeader) {
    const apiKeyUser = tryApiKey(apiKeyHeader, req.method, keyNeeds);
    if (apiKeyUser) return apiKeyUser;
  }

  // 3. Check cookie
  const cookie = req.cookies.get("sp-access-token")?.value;
  if (cookie) {
    const jwt = verifyJWT(cookie, "access");
    if (jwt) {
      return {
        user: {
          id: jwt.sub,
          email: jwt.email,
          role: jwt.role,
          businessId: jwt.businessId,
        },
        expiresAt: jwt.exp * 1000,
      };
    }
  }

  return null;
}

/**
 * Resolve an API key into the caller it stands for, or null if the key is
 * invalid / expired / revoked.
 *
 * The key store is imported statically. A lazy `require("@/lib/auth/api-keys")`
 * does not resolve the `@/` alias under vitest, so no route test could
 * authenticate with a key. No route runs on the edge runtime.
 *
 * This check is synchronous and reads only the rows this instance holds, and
 * a key may have been made, or revoked, on another instance. So a request
 * carrying a key first has it read from the database (waitForCredentials,
 * through waitForApiKeys), and unauthenticated() answers 503 rather than 401
 * for a key that still could not be checked. Session tokens get the same
 * treatment for this instance's session load.
 */
function tryApiKey(plaintext: string, method: string, keyNeeds: KeyPermission): Authenticated | null {
  const record = verifyApiKey(plaintext);
  if (!record) return null;
  // A key without the permission this request needs authenticates nothing.
  if (!keyAllowsMethod(record.permissions, method, keyNeeds)) return null;
  return {
    user: {
      // Use the api-key record id rather than businessId so audit logs
      // can distinguish between two agents acting on the same business.
      id: `agent:${record.id}`,
      email: `${record.agentName}@agent.local`,
      role: "agent",
      businessId: record.businessId,
    },
    expiresAt: record.expiresAt ? record.expiresAt.getTime() : null,
  };
}

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * What an API key must hold for a request that is not a read: "write" to
 * change data, "review" to approve or reject a submission (the review route
 * asks for it). "admin" covers both.
 */
export type KeyPermission = "write" | "review";

/**
 * API-key permissions: "read", "write", "review", "admin". The dashboard
 * mints "read" and, only if the owner ticks them, "write" and "review"; agent
 * OAuth maps read.* scopes to "read", write.* to "write" and
 * review.submissions to "review". Any key may read (as it always could).
 * Anything else needs the permission the route names in `keyNeeds`, or
 * "admin": "write" for a request that can change data, so a POST that only
 * reads (e.g. billing get_usage) needs a write key too; "review" to approve
 * or reject a submission, which "write" does not cover (Ben, 2026-11-29).
 * "review" covers nothing but that, so it never stands in for "write".
 */
function keyAllowsMethod(permissions: readonly string[], method: string, keyNeeds: KeyPermission = "write"): boolean {
  if (READ_METHODS.has(method.toUpperCase())) return true;
  return permissions.includes(keyNeeds) || permissions.includes("admin");
}

/**
 * True when the request carries a valid API key that lacks the permission it
 * needs (see keyAllowsMethod). getUser treats such a request as
 * unauthenticated; this lets requireAuth / withTenant say why.
 */
function keyLacksPermission(req: NextRequest, keyNeeds: KeyPermission): boolean {
  if (READ_METHODS.has(req.method.toUpperCase())) return false;
  return apiKeysOn(req).some((c) => {
    const record = verifyApiKey(c);
    return !!record && !keyAllowsMethod(record.permissions, req.method, keyNeeds);
  });
}

/** The API keys a request carries: `Authorization: Bearer sp_…` and `x-api-key`. */
function apiKeysOn(req: NextRequest): string[] {
  const keys: string[] = [];
  const authHeader = req.headers.get("authorization");
  if (authHeader?.startsWith("Bearer sp_")) keys.push(authHeader.slice(7));
  const header = req.headers.get("x-api-key");
  if (header) keys.push(header);
  return keys;
}

/** The session token a request carries as `Authorization: Bearer <token>`, if any. */
function sessionTokenOn(req: NextRequest): string | null {
  const authHeader = req.headers.get("authorization");
  if (!authHeader?.startsWith("Bearer ")) return null;
  const token = authHeader.slice(7);
  return isSessionToken(token) ? token : null;
}

/** The longest a request waits for its keys, or its session, to be read from the database. */
const API_KEY_WAIT_MS = 3_000;

/** What `work` resolves to, or `fallback` if it has not within `ms`. */
async function within<T>(ms: number, work: Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gaveUp = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  try {
    return await Promise.race([work, gaveUp]);
  } finally {
    clearTimeout(timer);
  }
}

/** 503 with Retry-After: the keys could not be read or written, so ask the caller to retry. */
export function apiKeysUnavailable(message: string): NextResponse {
  return err("SERVICE_UNAVAILABLE", message, 503, {
    "Retry-After": String(Math.ceil(API_KEYS_RETRY_AFTER_MS / 1000)),
  });
}

/**
 * Hold a request that carries a well-formed API key until this instance can
 * check the key, API_KEY_WAIT_MS at most: a key it holds no row for is looked
 * up in the database, and a row it read API_KEY_RECHECK_MS ago or more is
 * read again (loadApiKey, src/lib/auth/api-keys.ts). getUser checks keys
 * synchronously against the rows this instance holds; this is what lets in a
 * key made on another instance, and refuses within 30 seconds a key revoked
 * there. A request with no key, or with one that could never be valid, does
 * not wait and reads nothing.
 *
 * It only waits: the route then runs as usual, and if it refuses the caller
 * while the credential could not be checked, unauthenticated() answers 503
 * rather than 401. A route that never needed the credential is unaffected.
 *
 * withTiming calls this for every route it wraps. A handler that is not
 * wrapped calls it itself before it reads the caller.
 */
export async function waitForApiKeys(req: NextRequest): Promise<void> {
  const keys = apiKeysOn(req).filter((k) => parseApiKey(k));
  if (keys.length === 0) return;
  await within(API_KEY_WAIT_MS, Promise.all(keys.map((k) => loadApiKey(k))).then(() => undefined), undefined);
}

/**
 * What every route waits for before it reads the caller: the request's API
 * keys (waitForApiKeys), and, for a session token (`Authorization: Bearer
 * <token>` from sign-in), its session, API_KEY_WAIT_MS at most: a token this
 * instance holds no session for is read from the database, and a session it
 * read 25 seconds ago or more is read again (loadSession, src/lib/auth).
 * getUser checks sessions synchronously against the ones this instance
 * holds; this is what lets in a session made on another instance, and
 * refuses within 30 seconds one signed out there. A request with neither
 * waits for nothing. withTiming calls this for every route it wraps; a
 * handler that is not wrapped calls it itself before it reads the caller.
 */
export async function waitForCredentials(req: NextRequest): Promise<void> {
  const session = sessionTokenOn(req);
  await Promise.all([
    waitForApiKeys(req),
    session ? within(API_KEY_WAIT_MS, loadSession(session), undefined) : undefined,
  ]);
}

/**
 * For a session token a route reads from somewhere other than the
 * Authorization header (the sign-in route's body, the realtime stream's
 * `?token=`): wait, as waitForCredentials does, until this instance can
 * check the token.
 */
export async function waitForSessionToken(token: string | null | undefined): Promise<void> {
  if (token && isSessionToken(token)) await within(API_KEY_WAIT_MS, loadSession(token), undefined);
}

/**
 * 503 with Retry-After for a session token this instance could not check yet
 * (the database did not answer in time, or too many unknown tokens were
 * looked up); null for any other token, or none.
 */
export function sessionNotCheckedYet(token: string | null | undefined): NextResponse | null {
  if (!token || !sessionNotYetCheckable(token)) return null;
  return err(
    "SERVICE_UNAVAILABLE",
    "Sessions cannot be checked right now. Retry shortly; the token was not rejected.",
    503,
    { "Retry-After": String(Math.ceil(SESSIONS_RETRY_AFTER_MS / 1000)) },
  );
}

/**
 * For a route that reads the business's keys itself (the dashboard's key
 * list, agent activity): read them from the database first, so keys made or
 * revoked on any instance show. Returns the 503 to answer when they could not
 * be read, so the route never shows a partial list or calls a key "not
 * found"; null to go on.
 */
export async function requireBusinessApiKeys(businessId: string): Promise<NextResponse | null> {
  if (await within(API_KEY_WAIT_MS, loadBusinessApiKeys(businessId), false)) return null;
  return apiKeysUnavailable("API keys cannot be read right now. Retry shortly.");
}

/**
 * The response for a request getUser could not authenticate: 503 when it
 * carried a well-formed API key, or session token, this instance could not
 * check yet (the database did not answer in time, too many unknown keys were
 * looked up, or its session could not be read; the credential may be valid,
 * and a caller told 401 would throw it away), 403 when it carried a valid API
 * key without the permission the request needs (`keyNeeds`, as passed to
 * getUser), else 401.
 */
export function unauthenticated(req: NextRequest, keyNeeds: KeyPermission = "write"): NextResponse {
  if (apiKeysOn(req).some((k) => apiKeyNotYetCheckable(k))) {
    return apiKeysUnavailable("API keys cannot be checked right now. Retry shortly; the key was not rejected.");
  }
  const sessionUnchecked = sessionNotCheckedYet(sessionTokenOn(req));
  if (sessionUnchecked) return sessionUnchecked;
  if (keyLacksPermission(req, keyNeeds)) {
    if (keyNeeds === "review") {
      return err(
        "API_KEY_CANNOT_REVIEW",
        "This API key cannot approve or reject submissions. Use a key with the review permission (review.submissions when an agent signs in).",
        403,
      );
    }
    return err(
      "API_KEY_READ_ONLY",
      "This API key can only read. Use a key with write permission to change data.",
      403,
    );
  }
  return err("NO_TOKEN", "Authentication required", 401);
}

/**
 * Is this request authenticated via an API key (vs. a browser session)?
 * Used to skip CSRF: API keys are out-of-band credentials carried in
 * request headers, not browser cookies, so the CSRF threat model
 * (cookie-bound session abuse from a malicious site) doesn't apply.
 */
export function isApiKeyAuth(req: NextRequest): boolean {
  if (req.headers.get("x-api-key")) return true;
  const auth = req.headers.get("authorization");
  return !!(auth?.startsWith("Bearer sp_"));
}

/**
 * Require authentication — returns AuthUser or error Response.
 */
export function requireAuth(req: NextRequest): AuthUser | NextResponse {
  const user = getUser(req);
  if (!user) return unauthenticated(req);
  return user;
}

/**
 * Require a valid CSRF token. Returns an error NextResponse on failure,
 * or null when the request is allowed to proceed. Pull `sessionId` from
 * the authenticated user when available; for pre-login flows we mirror
 * the anon-session derivation used by /api/v1/csrf so the issued token
 * validates here.
 *
 * Discovery: CSRF was previously "decorative" — generateCsrfToken /
 * validateCsrfToken existed, the endpoint issued tokens, and the
 * client-side fetch helper attached `X-CSRF-Token` — but no API route
 * actually called validateCsrfToken. Live verification confirmed
 * PUT /api/v1/campaigns with a junk token returned 200 OK. This helper
 * closes that hole.
 */
export function requireCsrf(req: NextRequest): NextResponse | null {
  // API-key authenticated requests bypass CSRF. Rationale: the CSRF
  // threat model is cookie-bound session abuse from a malicious origin
  // (the user's browser carries the cookie automatically). API keys
  // are out-of-band credentials — there's no cookie auto-attachment,
  // and an agent has no business presenting a CSRF token (it would
  // require a separate dance to fetch one on every call). Skipping
  // CSRF for API-key callers is the standard pattern.
  if (isApiKeyAuth(req)) return null;

  const token = req.headers.get("x-csrf-token") ?? req.headers.get("X-CSRF-Token");
  if (!token) {
    return err("CSRF_TOKEN_MISSING", "CSRF token is required. Include X-CSRF-Token header.", 403);
  }
  const user = getUser(req);
  const sessionId = user?.id ?? deriveAnonSessionId(req);
  if (!validateCsrfToken(token, sessionId)) {
    return err("CSRF_TOKEN_INVALID", "CSRF token is invalid or expired. Refresh and retry.", 403);
  }
  return null;
}

/**
 * Mirror of the anon-session derivation used by /api/v1/csrf/route.ts.
 * Anon users get a session keyed on IP + truncated UA so the token
 * issued by GET /csrf still validates on the subsequent POST/PUT.
 */
function deriveAnonSessionId(req: NextRequest): string {
  const ip =
    req.headers.get("x-real-ip") ??
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    "unknown";
  const ua = req.headers.get("user-agent") ?? "unknown";
  return `anon:${ip}:${ua.slice(0, 32)}`;
}

// ─── Rate Limiting ───────────────────────────────────────────────────────────

/**
 * Count this request against the caller's address and the route's path.
 * With `bucket`, the request has a counter of its own (path + "#bucket"),
 * so a different kind of request on the same path cannot use it up.
 */
export function rateLimit(
  req: NextRequest,
  tier: RateLimitTier = "standard",
  bucket?: string
): NextResponse | null {
  const ip = getClientIp(req);
  const path = new URL(req.url).pathname;
  const endpoint = bucket ? `${path}#${bucket}` : path;
  const result = checkRateLimit(ip, endpoint, tier);

  if (!result.allowed) {
    metrics.increment(METRIC.RATE_LIMIT_HIT, 1, { endpoint, tier });
    return err("RATE_LIMIT_EXCEEDED", "Too many requests", 429, rateLimitHeaders(result));
  }
  return null; // allowed
}

/**
 * The same limit as rateLimit(), held across every serverless instance: the
 * hit is counted in this instance's memory and in Postgres, and refused when
 * either is over the limit. For the routes an attacker would hammer: sign-in,
 * sign-up, password reset and minting credentials.
 *
 * When Postgres can't count the hit, the failure is reported and this
 * instance's own count decides, as before. Those routes need the database
 * themselves, so a request that gets past here then answers 503.
 */
export async function rateLimitShared(
  req: NextRequest,
  tier: RateLimitTier = "strict",
  bucket?: string
): Promise<NextResponse | null> {
  const local = rateLimit(req, tier, bucket);
  if (local) return local;

  const ip = getClientIp(req);
  const path = new URL(req.url).pathname;
  const endpoint = bucket ? `${path}#${bucket}` : path;
  let result: Awaited<ReturnType<typeof countSharedHit>>;
  try {
    result = await countSharedHit(`${ip}:${endpoint}`, tier);
  } catch (e) {
    captureError(e, { source: "rate_limit.shared" });
    return null;
  }
  if (!result || result.allowed) return null;

  metrics.increment(METRIC.RATE_LIMIT_HIT, 1, { endpoint, tier });
  return err("RATE_LIMIT_EXCEEDED", "Too many requests", 429, rateLimitHeaders(result));
}

// ─── Body Parsing ────────────────────────────────────────────────────────────

export async function parseBody<T = Record<string, unknown>>(
  req: NextRequest
): Promise<T | NextResponse> {
  try {
    return (await req.json()) as T;
  } catch {
    return err("INVALID_BODY", "Request body is not valid JSON", 400);
  }
}

// ─── Query Params ────────────────────────────────────────────────────────────

export function getQuery(req: NextRequest): URLSearchParams {
  return new URL(req.url).searchParams;
}

export function paginate(params: URLSearchParams): { page: number; perPage: number } {
  const page = Math.max(1, parseInt(params.get("page") ?? "1", 10) || 1);
  const perPage = Math.min(100, Math.max(1, parseInt(params.get("perPage") ?? "20", 10) || 20));
  return { page, perPage };
}

// ─── Timing Wrapper ──────────────────────────────────────────────────────────

type Handler = (req: NextRequest, ctx?: unknown) => Promise<NextResponse>;

export function withTiming(handler: Handler): Handler {
  return async (req, ctx) => {
    const start = performance.now();
    const path = new URL(req.url).pathname;

    metrics.increment(METRIC.API_REQUEST, 1, { path, method: req.method });

    await waitForCredentials(req);
    const res = await handler(req, ctx);
    const durationMs = performance.now() - start;
    res.headers.set("X-Response-Time", `${durationMs.toFixed(1)}ms`);
    if (!res.headers.has("X-Request-Id")) {
      res.headers.set("X-Request-Id", crypto.randomUUID());
    }

    // Record latency and errors
    metrics.observe(METRIC.API_LATENCY, durationMs, { path });
    if (res.status >= 400) {
      metrics.increment(METRIC.API_ERROR, 1, { path, status: String(res.status) });
    }

    return res;
  };
}

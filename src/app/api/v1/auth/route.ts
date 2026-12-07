/**
 * Auth API Route — /api/v1/auth
 *
 * GET:  Session check (user object + expiresAt). With no good access token
 *       it renews from the refresh cookie and sets new auth cookies.
 * POST: signup, login, logout, refresh, session, reset-password, confirm-reset
 *
 * In-memory user store with demo account pre-seeding.
 */

import type { NextRequest, NextResponse } from "next/server";
import {
  ok,
  err,
  getUser,
  rateLimit,
  parseBody,
  withTiming,
  sessionNotCheckedYet,
  waitForSessionToken,
  serviceUnavailable,
} from "../_shared";
import { metrics, METRIC } from "@/lib/reliability/metrics";
import {
  hashPassword,
  verifyPassword,
  sessionStore,
  createTokenPair,
  verifyJWT,
} from "@/lib/auth";
import { createSeedData } from "@social-perks/shared/seed";
import { emailProvider, assertSent, passwordResetEmail, welcomeEmail } from "@/lib/email";
import { captureError } from "@/lib/monitoring";
import { eventPublisher } from "@/lib/realtime/publisher";
import { trackReferralSignup, hydrateReferrals, persistReferral } from "@/lib/referrals";
import { findByCode, recordConversion } from "@/lib/referrals/codes";
import {
  ensureUsersSeeded,
  getUserByEmail,
  getUserById,
  hasUser,
  putUser,
  type UserRecord,
} from "@/lib/auth/user-store";

// ─── Password Reset Tokens ──────────────────────────────────────────────────

interface ResetToken {
  email: string;
  token: string;
  expiresAt: number;
}

const resetTokens = new Map<string, ResetToken>();
const RESET_TOKEN_EXPIRY_MS = 60 * 60 * 1000; // 1 hour

// Seeding is delegated to lib/auth/user-store.ts so the admin API can
// share the same in-memory user records.
const ensureSeeded = ensureUsersSeeded;

/**
 * Sign-in's answer when the new session's row could not be written. Its token
 * is not handed out: no other instance could check it (src/lib/auth). Nothing
 * was refused, and signing in again is safe.
 */
const sessionNotSaved = () => serviceUnavailable("Signing in could not be completed right now. Retry shortly.");

// ─── Cookie Helper ──────────────────────────────────────────────────────────

/** How long the refresh cookie, and the session marker with it, live: 7 days. */
const REFRESH_COOKIE_MAX_AGE = 604800;

function buildCookieHeaders(
  userId: string,
  role: string,
  email: string,
  businessId: string | null
): { tokens: { accessToken: string; refreshToken: string }; headers: Record<string, string> } {
  const tokens = createTokenPair(userId, role, email, businessId);
  const secure = process.env.NODE_ENV !== "development";
  const accessCookie = [
    `sp-access-token=${tokens.accessToken}`,
    "HttpOnly",
    "Path=/",
    `Max-Age=900`,
    `SameSite=Lax`,
    secure ? "Secure" : "",
  ]
    .filter(Boolean)
    .join("; ");

  // Refresh token cookie:
  //   - Path scoped to /api/v1/auth (good — limits exposure)
  //   - SameSite=Lax (was Strict, but Strict broke the post-Stripe
  //     redirect flow: when Stripe redirects back to /dashboard the
  //     browser treats it as a cross-site nav and won't send Strict
  //     cookies, so token refresh would fail. Lax is the correct
  //     middle ground given the Path restriction already limits
  //     exposure to our auth endpoints.)
  const refreshCookie = [
    `sp-refresh-token=${tokens.refreshToken}`,
    "HttpOnly",
    "Path=/api/v1/auth",
    `Max-Age=${REFRESH_COOKIE_MAX_AGE}`,
    `SameSite=Lax`,
    secure ? "Secure" : "",
  ]
    .filter(Boolean)
    .join("; ");

  // Non-HttpOnly marker cookie used by the client to short-circuit session
  // restore without exposing the real access token to JS. It lives as long
  // as the refresh cookie, not the 15-minute access cookie: while the refresh
  // cookie can renew the session, a reload must still ask the server.
  const sessionMarker = [
    "sp-session=1",
    "Path=/",
    `Max-Age=${REFRESH_COOKIE_MAX_AGE}`,
    `SameSite=Lax`,
    secure ? "Secure" : "",
  ]
    .filter(Boolean)
    .join("; ");

  return {
    tokens,
    headers: {
      // SECURITY: Use null-byte separator so buildResponseHeaders can
      // emit each cookie as its own Set-Cookie header (HTTP requires
      // multiple Set-Cookie lines, not comma-joined).
      "Set-Cookie": `${accessCookie}\u0000${refreshCookie}\u0000${sessionMarker}`,
      // An answer that carries the auth cookies is never kept by a cache.
      "Cache-Control": "no-store",
    },
  };
}

function clearCookieHeaders(): Record<string, string> {
  const secure = process.env.NODE_ENV !== "development";
  const accessClear = [
    `sp-access-token=`,
    "HttpOnly",
    "Path=/",
    "Max-Age=0",
    "SameSite=Lax",
    secure ? "Secure" : "",
  ]
    .filter(Boolean)
    .join("; ");

  const refreshClear = [
    `sp-refresh-token=`,
    "HttpOnly",
    "Path=/api/v1/auth",
    "Max-Age=0",
    "SameSite=Strict",
    secure ? "Secure" : "",
  ]
    .filter(Boolean)
    .join("; ");

  // Also clear the non-HttpOnly session marker used by the client
  // for fast-path session restore (see app.tsx).
  const markerClear = [
    "sp-session=",
    "Path=/",
    "Max-Age=0",
    "SameSite=Lax",
    secure ? "Secure" : "",
  ]
    .filter(Boolean)
    .join("; ");

  return {
    "Set-Cookie": `${accessClear}\u0000${refreshClear}\u0000${markerClear}`,
    "Cache-Control": "no-store",
  };
}

// ─── Renewal From the Refresh Cookie ────────────────────────────────────────

type Renewal =
  | { ok: true; account: UserRecord; accessToken: string; headers: Record<string, string> }
  // noCookie is true only when the request carries no sp-refresh-token at all.
  | { ok: false; noCookie: boolean; response: NextResponse };

/**
 * Answer from the refresh cookie and the account as it is now.
 *
 * The refresh, and every session check that finds no good access cookie,
 * renew here, so this is where an open tab meets the account again. The answer
 * comes from the account on file, as sign-in does, never from the token's own
 * claims: otherwise a suspension or a role change would never reach a tab left
 * open.
 */
async function renewFromRefreshCookie(req: NextRequest): Promise<Renewal> {
  const refreshCookie = req.cookies.get("sp-refresh-token")?.value;
  if (!refreshCookie) {
    return {
      ok: false,
      noCookie: true,
      response: err("NO_REFRESH_TOKEN", "No refresh token provided", 401),
    };
  }

  const payload = verifyJWT(refreshCookie);
  if (!payload || payload.type !== "refresh") {
    return {
      ok: false,
      noCookie: false,
      response: err("INVALID_REFRESH_TOKEN", "Refresh token is invalid or expired", 401),
    };
  }

  await ensureSeeded();
  const account = getUserById(payload.sub);
  if (!account) {
    // Possibly deleted, possibly a server that failed to load the accounts
    // table. Keep the cookie for a server that can answer.
    return {
      ok: false,
      noCookie: false,
      response: err("INVALID_REFRESH_TOKEN", "Refresh token is invalid or expired", 401),
    };
  }
  if (account.suspendedAt) {
    return {
      ok: false,
      noCookie: false,
      response: err(
        "ACCOUNT_SUSPENDED",
        "This account has been suspended. Contact support.",
        401,
        clearCookieHeaders()
      ),
    };
  }

  const { tokens, headers } = buildCookieHeaders(account.id, account.role, account.email, account.businessId);
  return { ok: true, account, accessToken: tokens.accessToken, headers };
}

/** A session check's answer after a renewal: `{ user, expiresAt }`, with the new cookies. */
function answerRenewed({ account, accessToken, headers }: Extract<Renewal, { ok: true }>): NextResponse {
  const jwt = verifyJWT(accessToken, "access");
  return ok(
    {
      user: { id: account.id, email: account.email, role: account.role, businessId: account.businessId },
      expiresAt: jwt ? new Date(jwt.exp * 1000).toISOString() : null,
    },
    200,
    headers
  );
}

// ─── GET /api/v1/auth — Validate Session ────────────────────────────────────

/** The rate-limit counter of the session checks (GET, POST "session") and the refresh. */
const SESSION_BUCKET = "session";

export const GET = withTiming(async (req: NextRequest) => {
  // A page checks its session on every load: its own counter, so it can
  // neither use up sign-in's five a minute nor be locked out by them.
  const limited = rateLimit(req, "standard", SESSION_BUCKET);
  if (limited) return limited;

  const user = getUser(req);
  if (!user) {
    // No usable access token: the refresh cookie travels with this request
    // (Path=/api/v1/auth), so renew from it rather than make the client ask.
    const renewal = await renewFromRefreshCookie(req);
    if (renewal.ok) return answerRenewed(renewal);
    if (!renewal.noCookie) return renewal.response;
    // A session token this instance could not check yet is not "no session": retry.
    const authHeader = req.headers.get("authorization");
    const unchecked = sessionNotCheckedYet(authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null);
    if (unchecked) return unchecked;
    return err("NO_TOKEN", "No session token provided. Send Authorization: Bearer <token>.", 401);
  }

  // Try to get session expiry from the Bearer token
  const authHeader = req.headers.get("authorization");
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
  let expiresAt: string | null = null;

  if (token) {
    const session = sessionStore.get(token);
    if (session) {
      expiresAt = new Date(session.expiresAt).toISOString();
    } else {
      // Might be a JWT — get exp from payload (access tokens only)
      const jwt = verifyJWT(token, "access");
      if (jwt) {
        expiresAt = new Date(jwt.exp * 1000).toISOString();
      }
    }
  }

  return ok({
    user: {
      id: user.id,
      email: user.email,
      role: user.role,
      businessId: user.businessId,
    },
    expiresAt,
  });
});

// ─── POST /api/v1/auth — Auth Actions ──────────────────────────────────────

export const POST = withTiming(async (req: NextRequest) => {
  // Parse first: which counter applies depends on the action. A body that
  // is not JSON is counted like a sign-in attempt, and refused with the 429
  // before the 400.
  const body = await parseBody<{
    action?: string;
    email?: string;
    password?: string;
    pin?: string;
    name?: string;
    role?: string;
    token?: string;
    newPassword?: string;
    referralCode?: string;
  }>(req);
  if (body instanceof Response) return rateLimit(req, "strict") ?? body;
  // A JSON body that is not an object (null, a number, a string) is counted
  // like any other sign-in attempt, then refused.
  if (body === null || typeof body !== "object") {
    return rateLimit(req, "strict") ?? err("INVALID_BODY", "Request body must be a JSON object", 400);
  }

  const action = body.action ?? "login";

  // A logout is never refused: it only clears cookies and drops a session
  // token the caller already holds, and a refused one would leave the person
  // signed in for the refresh cookie's 7 days. The refresh and the session
  // check share the session counter; every other action shares the strict one.
  if (action !== "logout") {
    const limited =
      action === "refresh" || action === "session"
        ? rateLimit(req, "standard", SESSION_BUCKET)
        : rateLimit(req, "strict");
    if (limited) return limited;
  }

  switch (action) {
    // ── Signup ──────────────────────────────────────────────────────────────
    case "signup": {
      const { email, password, name, role: requestedRole } = body;

      if (!email || !password || !name) {
        return err("MISSING_FIELDS", "email, password, and name are required");
      }
      if (typeof email !== "string" || typeof password !== "string" || typeof name !== "string") {
        return err("INVALID_INPUT", "email, password, and name must be strings");
      }

      const sanitizedEmail = email.slice(0, 254).toLowerCase().trim();
      const sanitizedName = name.slice(0, 200);

      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(sanitizedEmail)) {
        return err("INVALID_EMAIL", "Please provide a valid email address");
      }
      if (password.length < 8) {
        return err("WEAK_PASSWORD", "Password must be at least 8 characters");
      }
      if (password.length > 128) {
        return err("INVALID_INPUT", "Password must be 128 characters or less");
      }

      // SECURITY: Only allow "business" or "influencer" on self-signup.
      // "enterprise" requires admin action — never trust client-supplied role escalation.
      const allowedSignupRoles = ["business", "influencer"] as const;
      const role = allowedSignupRoles.includes(requestedRole as typeof allowedSignupRoles[number])
        ? (requestedRole as "business" | "influencer")
        : "business";

      await ensureSeeded();

      if (hasUser(sanitizedEmail)) {
        return err("SIGNUP_FAILED", "Unable to create account. Please try again or use a different email.", 409);
      }

      const passwordHash = await hashPassword(password);
      const userId = `usr_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const userRole: UserRecord["role"] = role;
      const businessId = userRole === "business" ? `biz_${userId}` : null;

      const record: UserRecord = {
        id: userId,
        email: sanitizedEmail,
        name: sanitizedName,
        passwordHash,
        role: userRole,
        businessId,
        suspendedAt: null,
        suspensionReason: null,
        createdAt: new Date().toISOString(),
      };
      // Await the durable write: on serverless the function freezes after
      // the response is sent, which would abort a fire-and-forget INSERT and
      // lose the account. Awaiting guarantees the row is committed to
      // Postgres before we return. persistUser is best-effort internally
      // (logs DB failures, never throws), so this won't break signup if the
      // DB is briefly unavailable — the in-memory record still works.
      await putUser(record);

      // The session's row is written while the rest of sign-up runs; its token
      // is handed out only once it is (below).
      const session = sessionStore.create(userId, userRole, sanitizedEmail, businessId);
      const { tokens, headers } = buildCookieHeaders(userId, userRole, sanitizedEmail, businessId);

      // Welcome email — sent directly, NOT via the job queue. The queue's
      // worker (startAllQueues) is never started in serverless, so an enqueued
      // job silently never sends. Awaited for the same reason putUser is: a
      // fire-and-forget call is killed when the function freezes after the
      // response. A failed welcome email must never fail signup; it is
      // reported, including a send the provider refused (success: false).
      try {
        assertSent(
          await emailProvider.send({ to: sanitizedEmail, ...welcomeEmail(sanitizedName) }),
          "The welcome email",
        );
      } catch (e) {
        // No address in the report: the user id finds it.
        captureError(e, { source: "auth.signup.welcome_email", userId });
      }

      eventPublisher.publish("user.created", { userId, email: sanitizedEmail, role: userRole });

      // Track referral signup if a referral code was provided
      if (body.referralCode && typeof body.referralCode === "string") {
        try {
          await hydrateReferrals();
          // Key the referee by the SAME id the checkout webhook later credits
          // by: a business converts via metadata.businessId ('biz_usr_*'), not
          // the raw userId ('usr_*'), so indexing by userId here meant
          // findReferralByReferee(businessId) never matched and the referrer was
          // never credited. Influencers (no businessId) fall back to userId.
          const refereeKey = businessId ?? userId;
          // The dashboard's "Refer & Earn" widget shares codes from
          // referrals/codes.ts (e.g. "/?ref=ABC234"). Resolve the referrer
          // through that system — the legacy ledger only knew REF-XXXX-XXXX
          // codes no UI ever issues, so referrers resolved to "unknown" and
          // nobody got credited.
          const shareCode = await findByCode(body.referralCode);
          if (shareCode) {
            // Record the conversion against the shared code so the referrer's
            // dashboard (clicks / conversions / estimated commission) reflects
            // this signup.
            await recordConversion({
              code: body.referralCode,
              attributedType: userRole === "business" ? "business" : "influencer",
              attributedId: refereeKey,
              attributedEmail: sanitizedEmail,
            });
          }
          // Link the ledger to the resolved referrer so the Stripe webhook
          // credits the correct business on paid conversion. The ledger, the
          // legacy /api/v1/referrals dashboard, and the webhook all key
          // referrers by businessId (biz_<userId>), but codes.ts stores the
          // owner as the raw user.id — so convert a business owner's id to the
          // biz_ form here to keep ONE canonical referrer id across all three.
          const resolvedReferrerId = shareCode
            ? shareCode.ownerType === "business"
              ? `biz_${shareCode.ownerId}`
              : shareCode.ownerId
            : undefined;
          const referral = trackReferralSignup(
            body.referralCode,
            refereeKey,
            sanitizedEmail,
            resolvedReferrerId
          );
          await persistReferral(referral);
        } catch {
          // Non-blocking: don't fail signup if referral tracking fails
        }
      }

      const sessionSaved = await session.saved;
      return ok(
        {
          user: { id: userId, email: sanitizedEmail, name: sanitizedName, role: userRole, businessId },
          // The account exists either way, so sign-up still succeeds; without a
          // saved session there is no session token, and signing in gives one.
          token: sessionSaved ? session.token : null,
          accessToken: tokens.accessToken,
          expiresAt: sessionSaved ? new Date(session.expiresAt).toISOString() : null,
        },
        201,
        headers
      );
    }

    // ── Login ──────────────────────────────────────────────────────────────
    case "login": {
      const { email, password, pin } = body;

      if (!email) {
        return err("MISSING_CREDENTIALS", "email is required");
      }
      if (!password && !pin) {
        return err("MISSING_CREDENTIALS", "password or pin is required");
      }

      await ensureSeeded();

      // Password-based login
      if (password) {
        if (typeof email !== "string" || typeof password !== "string") {
          return err("INVALID_INPUT", "email and password must be strings");
        }
        const storedUser = getUserByEmail(String(email));
        if (storedUser && storedUser.suspendedAt) {
          metrics.increment(METRIC.AUTH_FAILURE, 1, { method: "password", reason: "suspended" });
          return err("ACCOUNT_SUSPENDED", "This account has been suspended. Contact support.", 403);
        }
        if (storedUser) {
          const valid = await verifyPassword(password, storedUser.passwordHash);
          if (valid) {
            metrics.increment(METRIC.AUTH_SUCCESS, 1, { method: "password" });
            const session = sessionStore.create(storedUser.id, storedUser.role, storedUser.email, storedUser.businessId);
            if (!(await session.saved)) return sessionNotSaved();
            const { tokens, headers } = buildCookieHeaders(storedUser.id, storedUser.role, storedUser.email, storedUser.businessId);
            return ok(
              {
                user: { id: storedUser.id, email: storedUser.email, name: storedUser.name, role: storedUser.role, businessId: storedUser.businessId },
                token: session.token,
                accessToken: tokens.accessToken,
                expiresAt: new Date(session.expiresAt).toISOString(),
              },
              200,
              headers
            );
          }
        }
        metrics.increment(METRIC.AUTH_FAILURE, 1, { method: "password" });
        return err("INVALID_CREDENTIALS", "Invalid email or password", 401);
      }

      // Legacy PIN-based login for demo accounts.
      // SECURITY: Hard-disabled in production. Demo PINs ("1234") are
      // public knowledge and demo emails (yoga@demo.com, etc.) are
      // documented in the README. Allowing this branch in production
      // would let anyone sign in to demo accounts and harvest a real
      // session/JWT.
      if (pin) {
        if (process.env.NODE_ENV === "production") {
          metrics.increment(METRIC.AUTH_FAILURE, 1, { method: "pin-prod-blocked" });
          return err("INVALID_CREDENTIALS", "Invalid email or password", 401);
        }
        if (typeof email !== "string" || typeof pin !== "string") {
          return err("INVALID_INPUT", "email and pin must be strings");
        }

        const seed = createSeedData();

        // Check businesses
        const biz = seed.businesses.find((b) => b.email === email && b.pin === pin);
        if (biz) {
          const role = biz.size === "enterprise" ? "enterprise" : "business";
          const session = sessionStore.create(biz.id, role as "business" | "influencer" | "enterprise", biz.email, biz.id);
          if (!(await session.saved)) return sessionNotSaved();
          const { tokens, headers } = buildCookieHeaders(biz.id, role, biz.email, biz.id);
          return ok(
            {
              user: { id: biz.id, email: biz.email, name: biz.name, role, businessId: biz.id },
              business: biz,
              token: session.token,
              accessToken: tokens.accessToken,
              expiresAt: new Date(session.expiresAt).toISOString(),
            },
            200,
            headers
          );
        }

        // Check influencers
        const inf = seed.influencers.find((i) => i.email === email && i.pin === pin);
        if (inf) {
          const session = sessionStore.create(inf.id, "influencer", inf.email, null);
          if (!(await session.saved)) return sessionNotSaved();
          const { tokens, headers } = buildCookieHeaders(inf.id, "influencer", inf.email, null);
          return ok(
            {
              user: { id: inf.id, email: inf.email, name: inf.displayName, role: "influencer", influencerId: inf.id },
              influencer: inf,
              token: session.token,
              accessToken: tokens.accessToken,
              expiresAt: new Date(session.expiresAt).toISOString(),
            },
            200,
            headers
          );
        }

        metrics.increment(METRIC.AUTH_FAILURE, 1, { method: "pin" });
        return err("INVALID_CREDENTIALS", "Invalid email or PIN", 401);
      }

      return err("MISSING_CREDENTIALS", "password or pin is required");
    }

    // ── Logout ─────────────────────────────────────────────────────────────
    case "logout": {
      // Prefer the HttpOnly access cookie because JS can't read it to set
      // an Authorization header — that's the whole point of HttpOnly. The
      // dashboard logout button only sends `credentials: include`, so
      // without this fallback every logout 400'd and the marker cookie
      // never cleared.
      const authHeader = req.headers.get("authorization");
      const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
      const cookieToken = req.cookies.get("sp-access-token")?.value ?? null;
      const bodyToken = typeof body.token === "string" ? body.token : null;
      // Every token the request names is signed out, not only the first: a
      // client may send its access JWT (header or cookie) and the session
      // token in the body, and the session token must not outlive it.
      const tokens = [...new Set([bearer, cookieToken, bodyToken].filter((t): t is string => !!t))];

      // Even without a token we still clear cookies — the user wanted out.
      // A session token's row is deleted before the answer says so: until it
      // is, other instances may still let the token in.
      const results = await Promise.all(tokens.map((t) => sessionStore.destroy(t)));
      const signedOut = { ended: results.some((r) => r.ended), recorded: results.every((r) => r.recorded) };
      if (!signedOut.recorded) {
        return serviceUnavailable(
          "Signed out here, but the session could not be ended everywhere yet. Sign out again shortly.",
          clearCookieHeaders(),
        );
      }
      return ok({ loggedOut: true, sessionDestroyed: signedOut.ended }, 200, clearCookieHeaders());
    }

    // ── Refresh ────────────────────────────────────────────────────────────
    case "refresh": {
      const renewal = await renewFromRefreshCookie(req);
      if (!renewal.ok) return renewal.response;
      const { account, accessToken, headers } = renewal;
      return ok(
        {
          user: { id: account.id, email: account.email, role: account.role, businessId: account.businessId },
          accessToken,
        },
        200,
        headers
      );
    }

    // ── Session (same as GET but via POST) ─────────────────────────────────
    case "session": {
      // Same HttpOnly issue as logout: JS can't read the sp-access-token
      // cookie to pass it as a Bearer header. Read the cookie directly.
      const authHeader = req.headers.get("authorization");
      const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
      const cookieToken = req.cookies.get("sp-access-token")?.value ?? null;
      const token = bearer ?? cookieToken ?? body.token ?? null;

      // Try session store. A session token in the body waits for this
      // instance's sessions to load, as one in the header does (withTiming).
      await waitForSessionToken(token);
      const session = token ? sessionStore.get(token) : undefined;
      if (session) {
        return ok({
          user: { id: session.userId, email: session.email, role: session.userRole, businessId: session.businessId },
          expiresAt: new Date(session.expiresAt).toISOString(),
        });
      }

      // Try JWT. Access tokens only: a refresh token is not a session.
      const jwt = token ? verifyJWT(token, "access") : null;
      if (jwt) {
        return ok({
          user: { id: jwt.sub, email: jwt.email, role: jwt.role, businessId: jwt.businessId },
          expiresAt: new Date(jwt.exp * 1000).toISOString(),
        });
      }

      // No token validates: renew from the refresh cookie when there is one.
      const renewal = await renewFromRefreshCookie(req);
      if (renewal.ok) return answerRenewed(renewal);
      if (!renewal.noCookie) return renewal.response;

      // A session token this instance could not check yet is not invalid: retry.
      const unchecked = sessionNotCheckedYet(token);
      if (unchecked) return unchecked;
      return token
        ? err("INVALID_SESSION", "Session is invalid or expired", 401)
        : err("NO_TOKEN", "No session token provided", 401);
    }

    // ── Reset Password ─────────────────────────────────────────────────────
    case "reset-password": {
      const { email } = body;
      if (!email || typeof email !== "string") {
        return err("MISSING_FIELDS", "email is required");
      }

      // In production, refuse to silently fall back to ConsoleEmailProvider
      // — that would leave users stuck (request looks successful, no email
      // ever arrives). Better to tell them email isn't configured.
      if (
        process.env.NODE_ENV === "production" &&
        !process.env.RESEND_API_KEY
      ) {
        return err(
          "EMAIL_UNAVAILABLE",
          "Password reset emails aren't configured on this server. Contact support to recover your account.",
          503,
        );
      }

      // Always return success to prevent email enumeration
      const sanitizedEmail = email.slice(0, 254).toLowerCase().trim();

      const storedUser = getUserByEmail(sanitizedEmail);
      if (storedUser) {
        // Generate token
        const token = crypto.randomUUID().replace(/-/g, "");
        // Clear any existing tokens for this email
        resetTokens.forEach((entry, key) => {
          if (entry.email === sanitizedEmail) resetTokens.delete(key);
        });
        resetTokens.set(token, {
          email: sanitizedEmail,
          token,
          expiresAt: Date.now() + RESET_TOKEN_EXPIRY_MS,
        });

        // Fire-and-forget password reset email. Use the configured site URL
        // (env-driven) instead of the hardcoded socialperks.app domain so
        // the link works on whatever host this is actually deployed to.
        const siteUrl =
          process.env.NEXT_PUBLIC_SITE_URL ??
          (process.env.VERCEL_PROJECT_PRODUCTION_URL
            ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
            : "https://socialperks.app");
        const resetLink = `${siteUrl}/reset-password?token=${token}`;
        const resetEmail = passwordResetEmail(storedUser.name, resetLink);
        emailProvider.send({ to: sanitizedEmail, ...resetEmail }).catch((e: unknown) => console.error("[Email] Password reset email failed:", e instanceof Error ? e.message : e));
      }

      return ok({
        message: "If an account with that email exists, a password reset link has been sent.",
      });
    }

    // ── Confirm Reset ──────────────────────────────────────────────────────
    case "confirm-reset": {
      const { token: resetToken, newPassword } = body;

      if (!resetToken || typeof resetToken !== "string") {
        return err("MISSING_FIELDS", "token is required");
      }
      if (!newPassword || typeof newPassword !== "string") {
        return err("MISSING_FIELDS", "newPassword is required");
      }
      if (newPassword.length < 8) {
        return err("WEAK_PASSWORD", "Password must be at least 8 characters");
      }
      if (newPassword.length > 128) {
        return err("INVALID_INPUT", "Password must be 128 characters or less");
      }

      const resetEntry = resetTokens.get(resetToken);
      if (!resetEntry || Date.now() > resetEntry.expiresAt) {
        resetTokens.delete(resetToken);
        return err("INVALID_TOKEN", "Reset token is invalid or expired", 401);
      }

      const storedUser = getUserByEmail(resetEntry.email);
      if (!storedUser) {
        resetTokens.delete(resetToken);
        return err("USER_NOT_FOUND", "User not found", 404);
      }

      storedUser.passwordHash = await hashPassword(newPassword);
      // Await so the new password hash is durably persisted before responding
      // (serverless aborts fire-and-forget writes after the response).
      await putUser(storedUser);
      resetTokens.delete(resetToken);

      return ok({
        message: "Password has been reset successfully. You can now log in with your new password.",
      });
    }

    default:
      return err(
        "INVALID_ACTION",
        "action must be 'login', 'signup', 'logout', 'refresh', 'session', 'reset-password', or 'confirm-reset'"
      );
  }
});

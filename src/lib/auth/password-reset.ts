/**
 * Password reset links.
 *
 * A link carries a random token. The database keeps only the token's SHA-256,
 * with the account's email and the end of the link's hour, in
 * password_reset_tokens, so a link sent by one serverless instance works on
 * any. An account has at most one link: asking again replaces it. Setting the
 * new password uses the link up and changes the password in one statement,
 * and changes nothing else about the account.
 *
 * Without a database (dev, tests) the links are this instance's own.
 */

import { createHash, randomBytes } from "node:crypto";
import { db, InMemoryConnection } from "@/lib/db/connection";
import { emailProvider, passwordResetEmail } from "@/lib/email";
import { captureError } from "@/lib/monitoring";
import { findUserByEmail, updateUser } from "./user-store";

/** How long a reset link works: an hour, as its email says. */
export const RESET_LINK_LIFETIME_MS = 60 * 60 * 1000;

const usingDb = !(db instanceof InMemoryConnection);

const hashOf = (token: string): string => createHash("sha256").update(token).digest("hex");

/** Without a database: each link's token hash, its account and the end of its hour. */
const memoryLinks = new Map<string, { email: string; expiresAt: number }>();

/** The page a link opens: the configured site, so it works on whichever host this runs. */
function resetLink(token: string): string {
  const siteUrl =
    process.env.NEXT_PUBLIC_SITE_URL ??
    (process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
      : "https://socialperks.app");
  return `${siteUrl}/reset-password?token=${token}`;
}

/**
 * A new link's token for this account, replacing any link it had. Links whose
 * hour is up are cleared out on the way. Rejects when Postgres fails.
 */
async function issueToken(email: string): Promise<string> {
  const token = randomBytes(32).toString("hex");
  const tokenHash = hashOf(token);
  if (!usingDb) {
    const now = Date.now();
    for (const [hash, link] of memoryLinks) {
      if (link.email === email || link.expiresAt <= now) memoryLinks.delete(hash);
    }
    memoryLinks.set(tokenHash, { email, expiresAt: now + RESET_LINK_LIFETIME_MS });
    return token;
  }
  // The clearing leaves this account's row to the upsert: one statement must
  // not both delete and update the same row.
  await db.query(
    `WITH expired AS (
       DELETE FROM password_reset_tokens WHERE expires_at <= now() AND email <> $2
     )
     INSERT INTO password_reset_tokens (token_hash, email, expires_at)
     VALUES ($1, $2, now() + make_interval(secs => $3::float8))
     ON CONFLICT (email) DO UPDATE
       SET token_hash = EXCLUDED.token_hash,
           expires_at = EXCLUDED.expires_at,
           created_at = now()`,
    [tokenHash, email, RESET_LINK_LIFETIME_MS / 1000],
  );
  return token;
}

/**
 * Sends a reset link to the account with this email, if there is one. Meant
 * to run after the answer (next/server's after()), so the answer is the same,
 * and as quick, whether or not the email has an account. Never throws: a
 * failed lookup or write, or a send the provider refuses, is reported by
 * account id, never by address.
 */
export async function sendPasswordReset(email: string): Promise<void> {
  let userId: string | null = null;
  try {
    const account = await findUserByEmail(email);
    if (!account) return;
    userId = account.id;
    const token = await issueToken(account.email);
    const result = await emailProvider.send({
      to: account.email,
      ...passwordResetEmail(account.name, resetLink(token)),
    });
    if (!result.success) {
      throw new Error(`The password reset email was not sent: ${result.error ?? "the email provider refused it"}`);
    }
  } catch (e) {
    captureError(e, { source: "auth.reset_password", userId });
  }
}

/**
 * Sets the password of the account a link's token is for: once, within the
 * link's hour. passwordHash is the new password's hash. Returns the account's
 * email, or null for a token that is unknown, used, replaced or expired (an
 * expired one is used up too). Rejects when Postgres fails, and nothing is
 * changed then.
 */
export async function completeReset(token: string, passwordHash: string): Promise<string | null> {
  const tokenHash = hashOf(token);
  if (!usingDb) {
    const link = memoryLinks.get(tokenHash);
    memoryLinks.delete(tokenHash);
    if (!link || link.expiresAt <= Date.now()) return null;
    const updated = await updateUser(link.email, { passwordHash });
    return updated ? updated.email : null;
  }
  const result = await db.query<{ email: string }>(
    `WITH used AS (
       DELETE FROM password_reset_tokens WHERE token_hash = $1
       RETURNING email, expires_at
     )
     UPDATE auth_users AS account
        SET password_hash = $2
       FROM used
      WHERE account.email = used.email AND used.expires_at > now()
      RETURNING account.email`,
    [tokenHash, passwordHash],
  );
  return result.rows[0]?.email ?? null;
}

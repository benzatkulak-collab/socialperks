/**
 * Agent OAuth: approvals and the token exchange.
 *
 * Flow (OAuth Authorization Code, adapted for API keys):
 *
 *   1. Agent navigates user to /agent/authorize with query params:
 *        - agent_name: human-readable agent identity ("Acme Marketing AI")
 *        - scope: comma-separated permissions ("campaigns.write,submissions.read")
 *        - redirect_uri: where to send the user after approval
 *        - state: opaque agent-supplied token round-tripped back
 *
 *   2. User signs in (if not already), sees the consent screen, approves.
 *
 *   3. The approval is saved (saveAuthorization) under a short-lived (60s)
 *      authorization code, and the user is redirected to:
 *        {redirect_uri}?code={code}&state={state}
 *
 *   4. Agent POSTs to /api/v1/agent-auth/token with {code}. The API key is
 *      made then (redeemAuthorization), bound to the approving business with
 *      the approved scope, and returned once. The code is used up.
 *
 * Why this exists: agents can't go through a browser login + dashboard +
 * copy-paste flow. They need a programmatic way to obtain a scoped key
 * after a human has explicitly approved. This is the standard OAuth
 * pattern for that handoff, adapted to issue API keys instead of OAuth
 * access tokens (we already have an API key system; reusing it is
 * cleaner than introducing a parallel token type).
 *
 * Storage: the database (agent_authorizations), because the approval and
 * the exchange are two requests and usually reach two different serverless
 * instances. A row holds the code's SHA-256, never the code, and the grant
 * the owner approved; no key exists until the exchange, which claims the row
 * and saves the key in one transaction and hands the key out only once that
 * has committed. The database's clock decides the 60 seconds, and a row can
 * be claimed once. Without a database (dev, tests) a map in this instance's
 * memory does the same.
 *
 * Other properties:
 *   - Codes are 256-bit random hex
 *   - The actual API key never appears in a URL or browser history;
 *     only the short-lived code does
 *   - Redirect_uri validation rejects javascript:, data:, and any URL
 *     that doesn't parse as http(s)
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { db, InMemoryConnection } from "@/lib/db/connection";
import { withinTimeout } from "@/lib/db/within-timeout";
import { audit } from "@/lib/audit-log";
import { captureError } from "@/lib/monitoring";
import {
  apiKeyInsertParams,
  generateApiKey,
  holdIssuedApiKey,
  INSERT_API_KEY_SQL,
  persistApiKey,
  type GeneratedApiKey,
} from "./api-keys";

const usingDb = !(db instanceof InMemoryConnection);

// ─── Lifetimes ──────────────────────────────────────────────────────────────

/** A code can be exchanged for this long after its approval. */
export const AGENT_CODE_TTL_SECONDS = 60;

/** An approval's row is deleted once it is this old, when a new one is saved. */
const APPROVAL_KEEP_HOURS = 24;

/**
 * Saving an approval, or an exchange, that has not finished by then answers
 * 503 to retry: inside the platform's own time limit (Netlify's default is
 * 10 seconds).
 */
const AGENT_AUTH_WRITE_TIMEOUT_MS = 5_000;

/**
 * Each statement of the exchange's transaction is ended by the database
 * after this long, so a transaction given up on is rolled back, not left
 * holding its connection and its row.
 */
const EXCHANGE_STATEMENT_TIMEOUT_MS = 4_000;

/**
 * The statements sent about agent_authorizations. Exported so tests that
 * fake the database can tell them apart.
 */
export const AGENT_AUTH_SQL = {
  save: `WITH pruned AS (
  DELETE FROM agent_authorizations WHERE created_at < now() - interval '${APPROVAL_KEEP_HOURS} hours'
)
INSERT INTO agent_authorizations (code_hash, business_id, approved_by, agent_name, scope, redirect_uri, expires_at)
VALUES ($1, $2, $3, $4, $5::text[], $6, now() + interval '${AGENT_CODE_TTL_SECONDS} seconds')`,
  claim: `UPDATE agent_authorizations SET used_at = now(), api_key_id = $2
 WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now()
 RETURNING business_id, agent_name, scope`,
  statementTimeout: `SET LOCAL statement_timeout = ${EXCHANGE_STATEMENT_TIMEOUT_MS}`,
} as const;

// ─── Codes ──────────────────────────────────────────────────────────────────

/** What is stored for a code: its SHA-256, hex. */
export function hashAuthorizationCode(code: string): string {
  return createHash("sha256").update(code, "utf8").digest("hex");
}

/** What the owner approved. */
interface Grant {
  businessId: string;
  agentName: string;
  scope: Scope[];
}

/** An approval held in this instance's memory, when there is no database. */
interface HeldApproval extends Grant {
  createdAt: number;
  expiresAt: number;
  usedAt: number | null;
}

const heldApprovals = new Map<string, HeldApproval>();

/**
 * Save an approval and return its code, to hand to the agent through the
 * owner's browser. Null if it could not be saved (the database failed, or
 * did not answer within AGENT_AUTH_WRITE_TIMEOUT_MS): no code may be handed
 * out then, because no instance could exchange it.
 */
export async function saveAuthorization(args: {
  businessId: string;
  /** The user who approved. */
  approvedBy: string;
  agentName: string;
  scope: Scope[];
  redirectUri: string;
}): Promise<string | null> {
  const code = randomBytes(32).toString("hex");
  const codeHash = hashAuthorizationCode(code);
  if (!usingDb) {
    const now = Date.now();
    for (const [hash, held] of heldApprovals) {
      if (held.createdAt < now - APPROVAL_KEEP_HOURS * 3_600_000) heldApprovals.delete(hash);
    }
    heldApprovals.set(codeHash, {
      businessId: args.businessId,
      agentName: args.agentName,
      scope: [...args.scope],
      createdAt: now,
      expiresAt: now + AGENT_CODE_TTL_SECONDS * 1000,
      usedAt: null,
    });
    return code;
  }
  try {
    await withinTimeout(
      db.query(AGENT_AUTH_SQL.save, [
        codeHash,
        args.businessId,
        args.approvedBy,
        args.agentName,
        args.scope,
        args.redirectUri,
      ]),
      AGENT_AUTH_WRITE_TIMEOUT_MS,
      "agent_authorizations query",
    );
    return code;
  } catch (e) {
    captureError(e, { source: "agent-auth.save" });
    return null;
  }
}

export type Redeemed =
  | { status: "issued"; plaintext: string; keyId: string; businessId: string; agentName: string; scope: Scope[] }
  /** Unknown, already used, or expired. */
  | { status: "invalid" }
  /** The key could not be saved. Nothing was used up: the code works until it expires. */
  | { status: "unavailable" };

/**
 * Exchange a code for the API key its approval grants. The key is made now,
 * and returned only once its row is saved; the code then cannot be used
 * again, on any instance.
 */
export async function redeemAuthorization(code: string): Promise<Redeemed> {
  const codeHash = hashAuthorizationCode(code);
  if (!usingDb) return redeemHeld(codeHash);
  const exchange = { abandoned: false };
  let made: Issued | null;
  try {
    made = await withinTimeout(
      claimAndMakeKey(codeHash, exchange),
      AGENT_AUTH_WRITE_TIMEOUT_MS,
      "agent token exchange",
    );
  } catch (e) {
    exchange.abandoned = true;
    captureError(e, { source: "agent-auth.exchange" });
    return { status: "unavailable" };
  }
  if (!made) return { status: "invalid" };
  holdIssuedApiKey(made.key);
  return issue(made);
}

interface Issued extends Grant {
  key: GeneratedApiKey;
}

interface ClaimedRow {
  business_id: string;
  agent_name: string;
  scope: string[] | null;
}

/**
 * One transaction: claim the approval (once, within its 60 seconds, by the
 * database's clock), then save the key it grants. A failed save rolls the
 * claim back with it. Null if there was nothing to claim. If the caller has
 * given up meanwhile (`exchange.abandoned`), it rolls back rather than
 * commit a key nobody will receive.
 */
async function claimAndMakeKey(codeHash: string, exchange: { abandoned: boolean }): Promise<Issued | null> {
  const tx = await db.transaction("read_committed");
  let committed = false;
  try {
    if (exchange.abandoned) {
      await tx.rollback();
      return null;
    }
    await tx.query(AGENT_AUTH_SQL.statementTimeout);
    const keyId = randomUUID();
    const claimed = await tx.query<ClaimedRow>(AGENT_AUTH_SQL.claim, [codeHash, keyId]);
    const row = claimed.rows[0];
    if (!row) {
      await tx.rollback();
      return null;
    }
    const scope = (row.scope ?? []).filter(isValidScope);
    const key = generateApiKey({
      id: keyId,
      businessId: row.business_id,
      agentName: row.agent_name,
      permissions: scopesToPermissions(scope),
    });
    await tx.query(INSERT_API_KEY_SQL, apiKeyInsertParams(key));
    if (exchange.abandoned) {
      await tx.rollback();
      return null;
    }
    await tx.commit();
    committed = true;
    return { key, businessId: row.business_id, agentName: row.agent_name, scope };
  } catch (e) {
    // Also after a failed COMMIT, which leaves the connection held until it is rolled back.
    if (!committed) await tx.rollback().catch(() => {});
    throw e;
  }
}

/** The exchange without a database: this instance's memory is the only store. */
async function redeemHeld(codeHash: string): Promise<Redeemed> {
  const held = heldApprovals.get(codeHash);
  const now = Date.now();
  if (!held || held.usedAt !== null || held.expiresAt <= now) return { status: "invalid" };
  held.usedAt = now;
  const key = generateApiKey({
    businessId: held.businessId,
    agentName: held.agentName,
    permissions: scopesToPermissions(held.scope),
  });
  if (!(await persistApiKey(key))) {
    held.usedAt = null;
    return { status: "unavailable" };
  }
  return issue({ key, businessId: held.businessId, agentName: held.agentName, scope: held.scope });
}

/** Record the key as made, the way createApiKey does, and say what to hand out. */
async function issue(made: Issued): Promise<Redeemed> {
  await audit({
    action: "api_key.created",
    actor: `business:${made.businessId}`,
    businessId: made.businessId,
    resourceId: made.key.record.id,
    ok: true,
    meta: { agentName: made.agentName, permissions: made.key.record.permissions },
  });
  return {
    status: "issued",
    plaintext: made.key.plaintext,
    keyId: made.key.record.id,
    businessId: made.businessId,
    agentName: made.agentName,
    scope: made.scope,
  };
}

// ─── Scope validation ───────────────────────────────────────────────────────

/**
 * Allow-list of agent-requestable scopes. Mirrors the api-keys
 * permissions vocabulary but uses fine-grained dotted names so we can
 * tighten over time without breaking older keys.
 *
 * Mapping to api-keys permissions:
 *   - read.* → "read"
 *   - write.* → "write"
 *   - review.submissions → "review" (approve or reject a submission)
 *
 * The api-keys permissions are coarser than these scopes; the dotted
 * names give us room to introduce per-resource scopes later
 * (campaigns.read vs submissions.read) without churning client code.
 */
export const VALID_SCOPES = [
  "read.campaigns",
  "read.submissions",
  "read.analytics",
  "write.campaigns",
  "write.submissions",
  "review.submissions",
] as const;

export type Scope = (typeof VALID_SCOPES)[number];

export function isValidScope(s: string): s is Scope {
  return (VALID_SCOPES as readonly string[]).includes(s);
}

/**
 * Translate dotted scopes into the api-keys permissions. read.* → "read",
 * write.* → "write" (any key may read, so "write" includes reading), and
 * review.submissions → "review", which lets the key approve or reject
 * submissions and nothing else: it grants no "write" (Ben, 2026-11-29). Only
 * a key with "review" may review, so the consent screen's "Approve or reject
 * submissions" line is the owner's one way to allow it. "admin" is not
 * obtainable via the agent flow.
 */
export function scopesToPermissions(scopes: Scope[]): string[] {
  const permissions = new Set<string>();
  for (const s of scopes) {
    if (s.startsWith("read.")) {
      permissions.add("read");
    } else if (s === "review.submissions") {
      permissions.add("review");
    } else {
      permissions.add("write");
    }
  }
  return Array.from(permissions);
}

// ─── Redirect URI validation ────────────────────────────────────────────────

/**
 * Reject anything that isn't a parseable http(s) URL. javascript:, data:,
 * file:, and malformed inputs all fail here.
 *
 * Localhost is allowed (development agents) but only at http; everywhere
 * else must be https.
 */
export function isAcceptableRedirectUri(uri: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "http:") {
    // Only localhost dev URLs may use http.
    return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  }
  return false;
}

// ─── Test helpers ───────────────────────────────────────────────────────────

/** Test-only: forget the approvals held in memory (no-database mode). */
export function _resetAgentAuthStore(): void {
  heldApprovals.clear();
}

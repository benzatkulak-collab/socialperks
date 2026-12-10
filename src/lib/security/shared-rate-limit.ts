/**
 * Rate limits that every serverless instance shares.
 *
 * The limiter in ./rate-limiter keeps its counts in this instance's memory.
 * Netlify runs several instances and starts new ones cold, so on its own the
 * "strict" limit (5 a minute) on sign-in, password reset and key minting held
 * per instance only: requests spread across instances, or landing after a
 * cold start, were never refused. This counts each hit in Postgres
 * (rate_limit_hits), in fixed windows of the tier's length, so the limit
 * holds whichever instance a request reaches.
 *
 * Without a database (dev, tests without one) there is nothing shared to
 * count, and the caller relies on this instance's own counter.
 */

import { db, InMemoryConnection } from "@/lib/db/connection";
import { rateLimitBypassed, tierConfig, type RateLimitTier } from "./rate-limiter";

export interface SharedRateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAt: number;
  limit: number;
}

/** How often one instance clears windows older than an hour, on its next hit. */
const SWEEP_EVERY_MS = 5 * 60 * 1000;
let lastSweepAt = 0;

const usingDb = (): boolean => !(db instanceof InMemoryConnection);

/**
 * Count one hit for `key` (the caller's address and the route) in the
 * current window of `tier`, and say whether it is within the limit.
 * Returns null when there is no database to count in. Rejects when Postgres
 * fails; the caller decides what a failed count means.
 */
export async function countSharedHit(
  key: string,
  tier: RateLimitTier,
  now: number = Date.now(),
): Promise<SharedRateLimitResult | null> {
  if (!usingDb() || rateLimitBypassed()) return null;

  const { maxRequests, windowMs } = tierConfig(tier);
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const sweep = now - lastSweepAt >= SWEEP_EVERY_MS;
  if (sweep) lastSweepAt = now;

  // The sweep only removes windows over an hour old, never the current one
  // the upsert below writes, so one statement may do both.
  const { rows } = await db.query<{ hits: number | string }>(
    `WITH swept AS (
       DELETE FROM rate_limit_hits
        WHERE $3::boolean AND window_start < now() - interval '1 hour'
     )
     INSERT INTO rate_limit_hits (bucket_key, window_start, hits)
     VALUES ($1, $2::timestamptz, 1)
     ON CONFLICT (bucket_key, window_start)
       DO UPDATE SET hits = rate_limit_hits.hits + 1
     RETURNING hits`,
    [key.slice(0, 255), new Date(windowStart).toISOString(), sweep],
  );

  const hits = Number(rows[0]?.hits ?? 1);
  return {
    allowed: hits <= maxRequests,
    remaining: Math.max(0, maxRequests - hits),
    resetAt: windowStart + windowMs,
    limit: maxRequests,
  };
}

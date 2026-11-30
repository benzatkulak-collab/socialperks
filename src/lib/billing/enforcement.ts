// ══════════════════════════════════════════════════════════════════════════════
// Social Perks — Billing Plan Enforcement
//
// Checks plan limits for campaigns, completions, AI generations, and feature
// access. Returns structured errors the frontend can use to show upgrade modals.
// ══════════════════════════════════════════════════════════════════════════════

import { campaignManager } from "@/lib/campaign-state-machine";
import { subscriptions, type Subscription } from "@/lib/billing/store";
import { db, InMemoryConnection } from "@/lib/db/connection";
import { captureError } from "@/lib/monitoring";

const usingDb = !(db instanceof InMemoryConnection);

// ─── Plan Limits ────────────────────────────────────────────────────────────
// The table lives in plan-limits.ts (no store import); re-exported here so
// existing importers of "@/lib/billing/enforcement" are unchanged.

export { PLAN_LIMITS, getPlanLimits, type PlanLimits } from "@/lib/billing/plan-limits";
import { getPlanLimits, type PlanLimits } from "@/lib/billing/plan-limits";

// ─── Usage Tracking (in-memory, resets monthly) ─────────────────────────────

interface MonthlyUsage {
  aiGenerations: number;
  completions: number;
  /** YYYY-MM key for reset detection */
  month: string;
}

const usageMap = new Map<string, MonthlyUsage>();

function currentMonth(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

/**
 * This instance's counter for the business's current month. On a new
 * instance it starts at 0: a limit check must first await ensureUsageLoaded,
 * which merges in what earlier instances counted.
 */
function getUsage(businessId: string): MonthlyUsage {
  const month = currentMonth();
  let usage = usageMap.get(businessId);
  if (!usage || usage.month !== month) {
    usage = { aiGenerations: 0, completions: 0, month };
    usageMap.set(businessId, usage);
  }
  return usage;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Subscription statuses that grant the paid plan's entitlements.
 *
 * "trialing" MUST be included: the /try funnel is a card-required 14-day
 * trial, so a converting customer sits in `trialing` for two weeks before
 * Stripe flips them to `active`. Gating on "active" alone would cap a
 * paying trial customer at free limits for the whole trial — the same
 * class of mismatch that once capped paying customers at free limits (see
 * the divergent-registry note in src/lib/stripe.ts). This set is
 * deliberately narrower than the loader query in billing/store.ts, which
 * also hydrates "past_due" so the dunning UI can see those rows without
 * granting them entitlements.
 */
const ENTITLED_STATUSES: ReadonlySet<Subscription["status"]> = new Set([
  "active",
  "trialing",
]);

/**
 * Resolve the plan slug for a business. Falls back to "free" if no
 * entitled subscription is found or the plan is unknown.
 */
export function getBusinessPlan(businessId: string): string {
  for (const sub of subscriptions.values()) {
    if (sub.businessId === businessId && ENTITLED_STATUSES.has(sub.status)) {
      return sub.plan;
    }
  }
  return "free";
}


// ─── Enforcement Error ──────────────────────────────────────────────────────

export interface EnforcementResult {
  allowed: boolean;
  current: number;
  limit: number;
}

export interface PlanLimitError {
  code: "PLAN_LIMIT_EXCEEDED";
  message: string;
  limit: number;
  current: number;
  plan: string;
  upgradeUrl: string;
}

export function buildPlanLimitError(
  message: string,
  limit: number,
  current: number,
  plan: string
): { success: false; error: PlanLimitError } {
  return {
    success: false,
    error: {
      code: "PLAN_LIMIT_EXCEEDED",
      message,
      limit,
      current,
      plan,
      upgradeUrl: "/pricing",
    },
  };
}

// ─── Campaign Limit ─────────────────────────────────────────────────────────

/**
 * Check whether the business can create a new campaign under their plan.
 * Counts only active + paused campaigns (not ended/expired/draft).
 */
export function checkCampaignLimit(
  businessId: string,
  plan: string
): EnforcementResult {
  const limits = getPlanLimits(plan);
  const campaigns = campaignManager.listByBusiness(businessId);
  const activeCampaigns = campaigns.filter(
    (c) => c.state === "active" || c.state === "paused"
  );
  const current = activeCampaigns.length;
  return {
    allowed: current < limits.maxCampaigns,
    current,
    limit: limits.maxCampaigns,
  };
}

// ─── Completion Limit ───────────────────────────────────────────────────────

/**
 * Check whether the business can record another completion this month.
 */
export function checkCompletionLimit(
  businessId: string,
  plan: string
): EnforcementResult {
  const limits = getPlanLimits(plan);
  const usage = getUsage(businessId);
  return {
    allowed: usage.completions < limits.maxCompletionsPerMonth,
    current: usage.completions,
    limit: limits.maxCompletionsPerMonth,
  };
}

/**
 * Increment the monthly completion counter for a business.
 * Call this after a submission is approved and perk awarded.
 *
 * Writes to in-memory cache synchronously AND writes through to Postgres
 * so the counter survives cold starts (was the revenue leak — free tier got
 * effectively unlimited completions across redeploys). The promise resolves
 * once that write has finished: await it before answering, since other
 * instances check the limit against the row, and on Netlify a write still
 * running when the answer is sent may never reach Postgres. It never
 * rejects (persistUsageDelta).
 */
export function recordCompletion(businessId: string): Promise<void> {
  const usage = getUsage(businessId);
  usage.completions += 1;
  return persistUsageDelta(businessId, usage.month, "completions");
}

// ─── AI Generation Limit ───────────────────────────────────────────────────

/**
 * Check whether the business can make another AI generation call this month.
 */
export function checkAiGenerationLimit(
  businessId: string,
  plan: string
): EnforcementResult {
  const limits = getPlanLimits(plan);
  const usage = getUsage(businessId);
  return {
    allowed: usage.aiGenerations < limits.aiGenerations,
    current: usage.aiGenerations,
    limit: limits.aiGenerations,
  };
}

/**
 * Increment the monthly AI generation counter for a business.
 * Call this after a successful AI generation.
 *
 * Writes to in-memory cache synchronously AND writes through to Postgres
 * so the counter survives cold starts. Await the promise before answering,
 * as with recordCompletion. It never rejects.
 */
export function recordAiGeneration(businessId: string): Promise<void> {
  const usage = getUsage(businessId);
  usage.aiGenerations += 1;
  return persistUsageDelta(businessId, usage.month, "aiGenerations");
}

// ─── Postgres write-through + read-through hydration ───────────────────────

/**
 * Atomically increment a usage counter in Postgres. Uses ON CONFLICT
 * upsert so first increment of the month creates the row.
 *
 * Best-effort — silently swallows errors. The in-memory cache stays
 * authoritative for the current process; the DB sync is for durability
 * across cold starts.
 */
async function persistUsageDelta(
  businessId: string,
  month: string,
  counter: "aiGenerations" | "completions"
): Promise<void> {
  if (!usingDb) return;
  const column = counter === "aiGenerations" ? "ai_generations" : "completions";
  try {
    await db.query(
      `INSERT INTO monthly_usage (business_id, month, ${column}, updated_at)
       VALUES ($1, $2, 1, now())
       ON CONFLICT (business_id, month)
       DO UPDATE SET ${column} = monthly_usage.${column} + 1, updated_at = now()`,
      [businessId, month]
    );
  } catch (e) {
    console.error(`[enforcement] usage write failed:`, e instanceof Error ? e.message : e);
  }
}

/**
 * After a business's usage could not be read, how long before it is read
 * again. Meanwhile ensureUsageLoaded resolves false at once, so a database
 * that is down is not queried by every request. Gates answer with
 * Retry-After for the same time.
 */
export const USAGE_RETRY_AFTER_MS = 5_000;

/** In-flight or finished load per `${businessId}:${month}`; a failed one is dropped. */
const usageLoads = new Map<string, Promise<boolean>>();
const usageLoadFailedAt = new Map<string, number>();

/**
 * Read this month's stored usage for a business from Postgres and merge it
 * into this instance's counter with Math.max: the stored count already holds
 * this instance's earlier increments, which it wrote through. (An increment
 * made while the read is in flight can be lost from this instance's count,
 * not from the stored one.) Runs once per (business, month) per process;
 * concurrent callers share the in-flight read.
 *
 * Resolves true once the counter holds the stored usage (or there is no
 * database), false when the read failed. A failed read is not kept, and is
 * not tried again for USAGE_RETRY_AFTER_MS. On false the counter holds only
 * what this instance counted, so a business at its limit would get through:
 * a gate that checks a limit (checkCompletionLimit, checkAiGenerationLimit)
 * or shows the usage (getUsageSummary) answers "retry" instead
 * (serviceUnavailable in src/app/api/v1/_shared.ts).
 */
export function ensureUsageLoaded(businessId: string): Promise<boolean> {
  if (!usingDb) return Promise.resolve(true);
  const target = getUsage(businessId);
  const key = `${businessId}:${target.month}`;
  const existing = usageLoads.get(key);
  if (existing) return existing;
  const failedAt = usageLoadFailedAt.get(key);
  if (failedAt !== undefined && Date.now() - failedAt < USAGE_RETRY_AFTER_MS) return Promise.resolve(false);
  // Start the read on the next microtask, so the load is in usageLoads before
  // any of it runs: a query that throws at once is then dropped like any
  // other failure, not kept as this month's answer.
  const load = Promise.resolve().then(async () => {
    try {
      const result = await db.query<{ ai_generations: number; completions: number }>(
        `SELECT ai_generations, completions FROM monthly_usage
         WHERE business_id = $1 AND month = $2`,
        [businessId, target.month]
      );
      const row = result.rows[0];
      if (row) {
        target.aiGenerations = Math.max(target.aiGenerations, Number(row.ai_generations));
        target.completions = Math.max(target.completions, Number(row.completions));
      }
      usageLoadFailedAt.delete(key);
      return true;
    } catch (e) {
      usageLoads.delete(key); // read again once Retry-After has passed
      usageLoadFailedAt.set(key, Date.now());
      captureError(e, { source: "billing.ensureUsageLoaded", businessId });
      return false;
    }
  });
  usageLoads.set(key, load);
  return load;
}

// ─── Feature Access ─────────────────────────────────────────────────────────

const FEATURE_MAP: Record<string, keyof PlanLimits> = {
  analytics: "hasAnalytics",
  api: "hasApiAccess",
  qrCodes: "hasQrCodes",
};

/**
 * Check whether a plan includes access to a specific feature.
 */
export function checkFeatureAccess(
  plan: string,
  feature: "analytics" | "api" | "qrCodes"
): boolean {
  const limits = getPlanLimits(plan);
  const key = FEATURE_MAP[feature];
  return Boolean(limits[key]);
}

// ─── Lazy import to avoid module cycle ──────────────────────────────────────

/**
 * Tiny import wrapper so the lazy require can stay typed without leaking
 * a top-of-file import that would create a cycle (campaign-state-machine
 * depends on enforcement transitively).
 */
function importCampaignManager(): {
  campaignManager: { listByBusiness: (id: string) => unknown[] };
} {
  // Use dynamic require here intentionally; static import would cycle.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("../campaign-state-machine") as {
    campaignManager: { listByBusiness: (id: string) => unknown[] };
  };
}

// ─── Public usage summary ───────────────────────────────────────────────────

export interface UsageSummary {
  /** YYYY-MM identifier for the current period. */
  month: string;
  campaigns: { used: number; limit: number };
  completions: { used: number; limit: number };
  aiGenerations: { used: number; limit: number };
}

/**
 * Snapshot the calling business's usage for the current month, paired
 * with the plan's limits. Used by the billing dashboard to render usage
 * bars and trigger upgrade prompts when thresholds are crossed.
 *
 * Campaign count is derived live from the campaign manager since
 * campaigns aren't tracked in the monthly usageMap.
 */
export function getUsageSummary(businessId: string): UsageSummary {
  const plan = getBusinessPlan(businessId);
  const limits = getPlanLimits(plan);
  const usage = getUsage(businessId);

  // Live count of campaigns for this business — read from the campaign
  // state machine which is the source of truth for active campaigns.
  // Imported lazily inside a try to avoid a module cycle (campaigns
  // depend on enforcement for the limit check).
  let campaignsUsed = 0;
  try {
    const { campaignManager } = importCampaignManager();
    campaignsUsed = campaignManager.listByBusiness(businessId).length;
  } catch {
    campaignsUsed = 0;
  }

  return {
    month: usage.month,
    campaigns: {
      used: campaignsUsed,
      limit: limits.maxCampaigns === Infinity ? Number.POSITIVE_INFINITY : limits.maxCampaigns,
    },
    completions: {
      used: usage.completions,
      limit: limits.maxCompletionsPerMonth === Infinity ? Number.POSITIVE_INFINITY : limits.maxCompletionsPerMonth,
    },
    aiGenerations: {
      used: usage.aiGenerations,
      limit: limits.aiGenerations === Infinity ? Number.POSITIVE_INFINITY : limits.aiGenerations,
    },
  };
}

// ─── Testing Helpers ────────────────────────────────────────────────────────

/** Clear all usage tracking, including loads and failed reads. For testing only. */
export function _resetUsage(): void {
  usageMap.clear();
  usageLoads.clear();
  usageLoadFailedAt.clear();
}

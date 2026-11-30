/**
 * AI generation limit enforcement helper for routes under /api/v1/ai/*.
 *
 * The /generate route inlines this check; this helper extracts the
 * pattern so the other AI routes (campaign-agent, quick-start, recommend,
 * review) can adopt the same gating without duplicating the response
 * shape and 403 wiring.
 *
 * Usage in a route handler:
 *
 *   const limited = enforceAiLimit(user);
 *   if (limited) return limited;
 *   // ... do AI work ...
 *   await recordAiUse(user);
 */

import { NextResponse } from "next/server";
import { subscriptionsUnavailable, usageUnavailable, type AuthUser } from "../_shared";
import {
  buildPlanLimitError,
  checkAiGenerationLimit,
  ensureUsageLoaded,
  getBusinessPlan,
  recordAiGeneration,
} from "@/lib/billing/enforcement";
import { hydrateSubscriptions } from "@/lib/billing/store";

/**
 * Returns a 403 NextResponse if the caller has hit their AI generation
 * limit for the month, a 503 (retry) if their plan or this month's usage
 * could not be read, or null if they're under the limit.
 *
 * Uses user.businessId when present, falling back to user.id so that
 * users without an attached business (rare) still get rate-limited
 * coherently against their own quota.
 */
export async function enforceAiLimit(user: AuthUser): Promise<NextResponse | null> {
  const businessId = user.businessId ?? user.id;
  // Warm the subscription cache so a paying customer on a cold serverless
  // instance isn't mis-read as "free" and wrongly throttled to the free AI cap.
  // If the read failed, the plan is not known: retry.
  if (!(await hydrateSubscriptions())) return subscriptionsUnavailable();
  // And this month's generations so far, which a new instance has not
  // counted. If that read failed: retry, not "0 used".
  if (!(await ensureUsageLoaded(businessId))) return usageUnavailable();
  const plan = getBusinessPlan(businessId);
  const check = checkAiGenerationLimit(businessId, plan);
  if (check.allowed) return null;

  const planLabel = plan.charAt(0).toUpperCase() + plan.slice(1);
  const body = buildPlanLimitError(
    `${planLabel} plan allows ${check.limit} AI generation${check.limit === 1 ? "" : "s"} per month. Upgrade for more.`,
    check.limit,
    check.current,
    plan
  );
  return NextResponse.json(body, { status: 403 });
}

/**
 * Increment the AI usage counter for this caller. Call on the success
 * path, after the AI work completes, and await it before answering (see
 * recordAiGeneration). Not idempotent: each call adds 1.
 */
export function recordAiUse(user: AuthUser): Promise<void> {
  const businessId = user.businessId ?? user.id;
  return recordAiGeneration(businessId);
}

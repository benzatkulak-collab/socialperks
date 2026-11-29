/**
 * Drip Email API Route -- /api/v1/drip
 *
 * POST: Trigger drip email check (designed for cron / scheduler).
 *       Requires auth (Bearer token) or internal API key.
 * GET:  Return drip sequence status (how many users at each stage).
 */

import type { NextRequest, NextResponse } from "next/server";
import { ok, err, getUser, rateLimit, withTiming, serviceUnavailable, subscriptionsUnavailable } from "../_shared";
import { emailProvider } from "@/lib/email";
import {
  getDueEmails,
  markSent,
  hasSent,
  hydrateDripState,
  persistSent,
  businessSequence,
  influencerSequence,
  type DripUser,
} from "@/lib/email/drip";
import { db, InMemoryConnection } from "@/lib/db/connection";
import { campaignManager } from "@/lib/campaign-state-machine";
import { getBusinessPlan } from "@/lib/billing/enforcement";
import { hydrateSubscriptions } from "@/lib/billing/store";
import { isInternalApiKey } from "@/lib/security/internal-key";
import { createTimeBudget, cronTimeBudgetMs } from "@/lib/cron/time-budget";

// -- Internal API Key Check ---------------------------------------------------

/**
 * The drip emails, and reports on, EVERY account, so only the scheduler and
 * the founder may run it. Any signed-in account used to be enough. Returns an
 * error response, or null when the caller may proceed.
 */
function authorize(req: NextRequest): NextResponse | null {
  // Internal API key (DRIP_API_KEY || INTERNAL_API_KEY || CRON_SECRET),
  // resolved the same way as the onboarding-drip cron that calls us.
  if (isInternalApiKey(req.headers.get("x-api-key"))) {
    return null;
  }

  const user = getUser(req);
  if (!user) return err("UNAUTHORIZED", "Authentication or API key required", 401);
  if (user.role !== "admin") {
    return err("FORBIDDEN", "Only the scheduler or the founder can run the drip", 403);
  }
  return null;
}

// -- User Store Access --------------------------------------------------------
// In production this would query the database. For now we use a simple
// interface that the caller can populate. The POST handler builds DripUser
// objects from whatever user store is available.

/**
 * Build DripUser objects.
 *
 * Production path (when Postgres is wired up): query the users table for
 * real accounts and derive the `hasCampaigns` / `plan` flags from the
 * campaign state machine and billing subscriptions. `signupDate` comes
 * from `users.created_at` so day-1/3/7/14 emails fire on real elapsed
 * time, not on "right now" — which is what the seed fallback used to
 * do, effectively breaking the entire drip sequence in production.
 *
 * Fallback path (no DB / InMemoryConnection): seed data, useful in dev
 * and as a smoke test. Real production deployments will skip this
 * branch entirely once DATABASE_URL is set.
 *
 * Returns null when the users query failed. That is not "no accounts", and
 * never the seed accounts (demo addresses, not anyone who signed up): the
 * handlers answer "retry" and send nothing.
 */
async function fetchDripUsers(): Promise<DripUser[] | null> {
  const usingDb = !(db instanceof InMemoryConnection);

  if (usingDb) {
    try {
      const result = await db.query<{
        id: string;
        email: string;
        name: string;
        role: string;
        business_id: string | null;
        influencer_id: string | null;
        created_at: Date | string;
      }>(
        `SELECT id, email, name, role, business_id, influencer_id, created_at
         FROM users
         WHERE deleted_at IS NULL
           AND email_verified = true
           AND created_at >= NOW() - INTERVAL '60 days'`
      );

      const users: DripUser[] = [];
      for (const row of result.rows) {
        const role: "business" | "influencer" =
          row.influencer_id ? "influencer" : "business";

        // hasCampaigns + plan derive from in-process state. hasCampaigns is
        // best-effort: if the campaign manager is cold for a given business,
        // it reports false and the user falls into the "didn't launch yet"
        // branch — which is exactly the user we most want to email anyway.
        // The plan is not: both handlers read the subscriptions first
        // (hydrateSubscriptions), so a paying business is not sent the day-14
        // upgrade email.
        const businessId = row.business_id ?? "";
        const campaignCount = businessId
          ? campaignManager.listByBusiness(businessId).length
          : 0;
        const plan = businessId ? getBusinessPlan(businessId) : "free";

        users.push({
          id: row.id,
          email: row.email,
          name: row.name,
          role,
          signupDate:
            row.created_at instanceof Date
              ? row.created_at.toISOString()
              : new Date(row.created_at).toISOString(),
          hasCampaigns: campaignCount > 0,
          campaignCount,
          plan,
        });
      }
      return users;
    } catch (e) {
      console.error("[drip] users query failed:", e);
      return null;
    }
  }

  // Fallback: seed data (dev / smoke-test path).
  const { createSeedData } = await import("@social-perks/shared/seed");
  const seed = createSeedData();
  const users: DripUser[] = [];

  // Count campaigns per business from seed data
  const campaignsByBusiness = new Map<string, number>();
  for (const c of seed.campaigns) {
    const bizId = (c as { businessId?: string }).businessId;
    if (bizId) {
      campaignsByBusiness.set(bizId, (campaignsByBusiness.get(bizId) ?? 0) + 1);
    }
  }

  for (const biz of seed.businesses) {
    const count = campaignsByBusiness.get(biz.id) ?? 0;
    users.push({
      id: biz.id,
      email: biz.email,
      name: biz.name,
      role: "business",
      businessType: biz.industry,
      // Seed users get a fixed historical signupDate so the drip can
      // actually fire in dev. Using "now" here was the bug that made
      // the entire drip dead in production — every user stayed at day 0.
      signupDate: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
      hasCampaigns: count > 0,
      campaignCount: count,
      plan: "free",
    });
  }

  for (const inf of seed.influencers) {
    users.push({
      id: inf.id,
      email: inf.email,
      name: inf.displayName,
      role: "influencer",
      signupDate: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
      hasCampaigns: false,
      campaignCount: 0,
      plan: "free",
    });
  }

  return users;
}

const accountsUnavailable = () =>
  serviceUnavailable("Accounts cannot be read right now; no drip email was sent. Retry shortly.");
const sendsUnavailable = () =>
  serviceUnavailable("The drip emails already sent cannot be read right now; none was sent. Retry shortly.");

/** The caller's remaining budget, if it sent one, capped at our own default. */
function requestBudgetMs(req: NextRequest): number {
  const fallback = cronTimeBudgetMs();
  const asked = Number(req.headers.get("x-cron-budget-ms"));
  return Number.isFinite(asked) && asked > 0 ? Math.min(asked, fallback) : fallback;
}

// -- POST /api/v1/drip -- Trigger Drip Check ----------------------------------

export const POST = withTiming(async (req: NextRequest) => {
  // Netlify Free stops a function after 10s. Each send is persisted as it
  // goes, so stopping early is safe: report `more` and the onboarding-drip
  // cron asks again. That cron waits on this request inside its own 10s, so
  // it passes what's left of its budget in x-cron-budget-ms.
  const budget = createTimeBudget(requestBudgetMs(req));

  const limited = rateLimit(req, "strict");
  if (limited) return limited;

  const denied = authorize(req);
  if (denied) return denied;

  // The day-14 upgrade email goes only to a business not on a paid plan, so
  // read the plans first. If that read failed, send nothing: retry.
  if (!(await hydrateSubscriptions())) return subscriptionsUnavailable();
  const users = await fetchDripUsers();
  if (users === null) return accountsUnavailable();
  // Cold-start: load already-sent steps from Postgres so a fresh serverless
  // instance doesn't re-blast the whole onboarding sequence (the in-memory
  // sent-state Map is empty on every cold start). If that read failed, every
  // step would look unsent: send nothing.
  if (!(await hydrateDripState())) return sendsUnavailable();
  const dueEmails = getDueEmails(users);

  let attempted = 0;
  let sent = 0;
  let failed = 0;
  const errors: string[] = [];

  for (const { user, step, stepIndex } of dueEmails) {
    if (budget.expired()) break;
    attempted++;
    const template = step.templateFn(user);

    // Strip HTML tags for plain-text fallback
    const text = template.html
      .replace(/<[^>]*>/g, "")
      .replace(/\s+/g, " ")
      .trim();

    const result = await emailProvider.send({
      to: user.email,
      subject: template.subject,
      html: template.html,
      text,
    });

    if (result.success) {
      markSent(user.id, stepIndex);
      await persistSent(user.id, stepIndex); // durable: survives cold starts
      sent++;
    } else {
      failed++;
      errors.push(`${user.email}: ${result.error ?? "unknown error"}`);
    }
  }

  return ok({
    processed: attempted,
    sent,
    failed,
    more: attempted < dueEmails.length,
    errors: errors.length > 0 ? errors : undefined,
  });
});

// -- GET /api/v1/drip -- Drip Status ------------------------------------------

export const GET = withTiming(async (req: NextRequest) => {
  const limited = rateLimit(req, "standard");
  if (limited) return limited;

  const denied = authorize(req);
  if (denied) return denied;

  // Pending counts apply the day-14 step's plan condition: read the plans first.
  if (!(await hydrateSubscriptions())) return subscriptionsUnavailable();
  const users = await fetchDripUsers();
  if (users === null) return accountsUnavailable();
  // Sent counts read the recorded sends, which a new instance has not loaded.
  if (!(await hydrateDripState())) return sendsUnavailable();

  // Count users at each stage for each sequence
  const businessUsers = users.filter((u) => u.role === "business");
  const influencerUsers = users.filter((u) => u.role === "influencer");

  const businessStages = businessSequence.map((step, i) => {
    const sentCount = businessUsers.filter((u) => hasSent(u.id, i)).length;
    const pendingCount = businessUsers.filter(
      (u) => !hasSent(u.id, i) && (!step.condition || step.condition(u))
    ).length;
    return {
      stepIndex: i,
      delayDays: step.delayDays,
      sent: sentCount,
      pending: pendingCount,
    };
  });

  const influencerStages = influencerSequence.map((step, i) => {
    const sentCount = influencerUsers.filter((u) => hasSent(u.id, i)).length;
    const pendingCount = influencerUsers.filter(
      (u) => !hasSent(u.id, i) && (!step.condition || step.condition(u))
    ).length;
    return {
      stepIndex: i,
      delayDays: step.delayDays,
      sent: sentCount,
      pending: pendingCount,
    };
  });

  return ok({
    totalUsers: users.length,
    business: {
      total: businessUsers.length,
      stages: businessStages,
    },
    influencer: {
      total: influencerUsers.length,
      stages: influencerStages,
    },
  });
});

/**
 * POST /api/v1/ai/generate
 *
 * Generate campaign suggestions for a business.
 * Requires authentication. Standard rate limit.
 *
 * Body: { businessType (required), businessSize?, budget?, preferences?,
 *         excludeCategories?, includeSeasonal? }
 */

import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import {
  ok,
  err,
  requireAuth,
  requireCsrf,
  rateLimit,
  parseBody,
  withTiming,
  subscriptionsUnavailable,
  usageUnavailable,
} from "../../_shared";
import { generateCampaigns, type GenerateOptions } from "@/lib/ai-engine";
import {
  checkAiGenerationLimit,
  ensureUsageLoaded,
  recordAiGeneration,
  getBusinessPlan,
  buildPlanLimitError,
} from "@/lib/billing/enforcement";
import { hydrateSubscriptions } from "@/lib/billing/store";

interface GenerateBody {
  businessType?: string;
  businessSize?: "solo" | "small" | "medium" | "enterprise";
  budget?: "low" | "medium" | "high";
  preferences?: string[];
  excludeCategories?: string[];
  includeSeasonal?: boolean;
}

export const POST = withTiming(async (req: NextRequest) => {
  // Auth
  const user = requireAuth(req);
  if (user instanceof Response) return user;

  // Rate limit
  const rl = rateLimit(req, "standard");
  if (rl) return rl;

  // CSRF — live audit found bypass
  const csrfErr = requireCsrf(req);
  if (csrfErr) return csrfErr;

  // Parse body
  const body = await parseBody<GenerateBody>(req);
  if (body instanceof Response) return body;

  // Validate
  if (!body.businessType || typeof body.businessType !== "string") {
    return err("MISSING_FIELD", "businessType is required", 400);
  }

  if (
    body.businessSize &&
    !["solo", "small", "medium", "enterprise"].includes(body.businessSize)
  ) {
    return err("INVALID_FIELD", "businessSize must be solo, small, medium, or enterprise", 400);
  }

  if (body.budget && !["low", "medium", "high"].includes(body.budget)) {
    return err("INVALID_FIELD", "budget must be low, medium, or high", 400);
  }

  // ── Plan enforcement: AI generation limit ──────────────────────────────────
  // Warm the subscription cache so a paying customer on a cold serverless
  // instance isn't mis-read as "free" and wrongly throttled. If the read
  // failed, the plan is not known: retry.
  if (!(await hydrateSubscriptions())) return subscriptionsUnavailable();
  const businessId = user.businessId ?? user.id;
  // And this month's generations so far, which a new instance has not
  // counted. If that read failed: retry, not "0 used".
  if (!(await ensureUsageLoaded(businessId))) return usageUnavailable();
  const plan = getBusinessPlan(businessId);
  const aiCheck = checkAiGenerationLimit(businessId, plan);
  if (!aiCheck.allowed) {
    const planLabel = plan.charAt(0).toUpperCase() + plan.slice(1);
    const body403 = buildPlanLimitError(
      `${planLabel} plan allows ${aiCheck.limit} AI generation${aiCheck.limit === 1 ? "" : "s"} per month. Upgrade for more.`,
      aiCheck.limit,
      aiCheck.current,
      plan
    );
    return NextResponse.json(body403, { status: 403 });
  }

  // Generate
  const options: GenerateOptions = {
    businessType: body.businessType,
    businessSize: body.businessSize ?? "small",
    budget: body.budget,
    preferences: body.preferences,
    excludeCategories: body.excludeCategories,
    includeSeasonal: body.includeSeasonal ?? true,
  };

  let suggestions = generateCampaigns(options);

  // Record usage after successful generation. Awaited before answering, so
  // the monthly limit sees it on every instance (see recordAiGeneration).
  await recordAiGeneration(businessId);

  // Apply category exclusions
  if (body.excludeCategories && body.excludeCategories.length > 0) {
    const excluded = new Set(body.excludeCategories.map((c) => c.toLowerCase()));
    suggestions = suggestions.filter(
      (s) => !excluded.has(s.category.toLowerCase())
    );
  }

  return ok({
    suggestions,
    count: suggestions.length,
    businessType: body.businessType,
    businessSize: options.businessSize,
  });
});

/**
 * POST /api/v1/submissions/public — Anonymous customer submissions
 *
 * Public-facing campaign pages (/c/[campaignId]) are visited by
 * end-customers who don't have an account on Social Perks. The main
 * /api/v1/submissions endpoint requires `requireAuth` for impersonation
 * resistance, so anonymous customers need a different path.
 *
 * Guards (in order):
 *   1. Strict rate-limit (anonymous flood vector)
 *   2. Honeypot field (`website`) — bots that fill every input get rejected
 *   3. Campaign must exist + be in `active` state
 *   4. Action must be one of the campaign's allowed actions
 *   5. Email-derived userId — derives a stable customer id from the email
 *      so the same email mapping persists across submissions
 *
 * No CSRF: third-party widgets embed the form from arbitrary origins;
 * CSRF would block the legitimate cross-origin POST.
 */

import type { NextRequest } from "next/server";
import {
  ok,
  err,
  rateLimit,
  parseBody,
  withTiming,
  serviceUnavailable,
} from "../../_shared";
import { validateId, validateString, validateEnum } from "@/lib/security/validate";
import { createSubmission, hydrateSubmissions } from "@/lib/submissions";
import { customerByEmail } from "@/lib/submissions/customer";
import type { ProofType } from "@/lib/types";
import { campaignManager } from "@/lib/campaign-state-machine";
import { loadLifecycleChecked, type CampaignRead } from "@/lib/campaign-state-machine/persist";
import { findAction } from "@/lib/platforms";

/**
 * Durable campaign lookup: in-memory map → event-store rehydrate → Postgres row.
 * The claim page (/c/[id]) already does this; the public SUBMIT path did not,
 * so on a cold serverless instance (routinely a different lambda than the one
 * that rendered the page) `getState` returned undefined and a live campaign
 * 404'd at the exact moment a customer submitted proof. Mirrors page.tsx.
 */
async function resolveCampaign(campaignId: string): Promise<CampaignRead> {
  let lifecycle = campaignManager.getState(campaignId);
  if (!lifecycle) lifecycle = campaignManager.rehydrate(campaignId) ?? undefined;
  if (lifecycle) return { ok: true, lifecycle };
  // A read that failed is not "no such campaign" (see the caller).
  const read = await loadLifecycleChecked(campaignId);
  if (read.ok && read.lifecycle) campaignManager.register(read.lifecycle);
  return read;
}

export const POST = withTiming(async (req: NextRequest) => {
  // 1. Strict rate-limit — anonymous endpoint, no auth bucket to attribute
  //    to, so we rate-limit harder than the authed equivalent.
  const limited = rateLimit(req, "strict");
  if (limited) return limited;

  // 2. Parse body
  const body = await parseBody<{
    campaignId?: string;
    actionId?: string;
    email?: string;
    proofUrl?: string;
    proofType?: string;
    website?: string; // honeypot
    metadata?: Record<string, unknown>;
  }>(req);
  if (body instanceof Response) return body;

  // 3. Honeypot — real users never see this field. Bots filling every
  //    input get rejected with a 200 to avoid signaling that the
  //    honeypot was detected.
  if (typeof body.website === "string" && body.website.length > 0) {
    return ok({ submission: null, queued: false }, 200);
  }

  // 4. Validate campaignId
  const cv = validateId(body.campaignId);
  if (!cv.success) return err("INVALID_CAMPAIGN_ID", cv.error, 400);

  // 5. Campaign must exist and be active. Stops submissions to ended /
  //    paused campaigns that would otherwise accumulate noise. Uses the durable
  //    lookup (DB fallback) so a cold lambda doesn't 404 a live campaign.
  //    A read that failed gets 503 with Retry-After: the campaign may well be
  //    live, and the customer's form can try again.
  const read = await resolveCampaign(cv.data);
  if (!read.ok) return serviceUnavailable("The campaign cannot be read right now. Retry shortly.");
  const lifecycle = read.lifecycle;
  if (!lifecycle) return err("CAMPAIGN_NOT_FOUND", "Campaign not found", 404);
  if (lifecycle.state !== "active") {
    return err(
      "CAMPAIGN_NOT_ACTIVE",
      `Campaign is "${lifecycle.state}". Only active campaigns accept submissions.`,
      409,
    );
  }

  // 6. Validate actionId
  const av = validateId(body.actionId);
  if (!av.success) return err("INVALID_ACTION_ID", av.error, 400);
  // ActionId must be one of the campaign's allowed actions — otherwise
  // a customer could submit a high-reward action under a low-reward
  // campaign.
  const allowed = lifecycle.actions;
  if (Array.isArray(allowed) && allowed.length > 0 && !allowed.includes(av.data)) {
    return err("ACTION_NOT_ALLOWED", "Action is not part of this campaign", 400);
  }
  if (!findAction(av.data)) {
    return err("INVALID_ACTION_ID", `Unknown action: ${av.data}`, 400);
  }

  // 7. Validate email — required so we can derive a stable userId
  const customer = customerByEmail(body.email);
  if (!customer.ok) return err("INVALID_EMAIL", customer.message, 400);

  // 8. Validate proofUrl + proofType
  const pv = validateString(body.proofUrl, "proofUrl", { min: 1, max: 2048 });
  if (!pv.success) return err("INVALID_PROOF_URL", pv.error, 400);
  const pt = validateEnum(body.proofType, "proofType", ["screenshot", "url", "video", "api_verified"] as const);
  if (!pt.success) return err("INVALID_PROOF_TYPE", pt.error, 400);

  // 9. Create the submission via the engine, under the customer's stable id:
  //    derived from the email (customerByEmail), so repeat submissions from
  //    the same email roll up, including ones an API key files for them.
  //    Cold-start: load the stored submissions first, so the one-per-action
  //    duplicate check sees them. Only the server says which API key filed a
  //    submission, so a filedBy in the request is dropped. Without the stored
  //    submissions the check cannot rule a duplicate out: retry.
  if (!(await hydrateSubmissions())) {
    return serviceUnavailable("Submissions cannot be read right now. Retry shortly.");
  }
  const metadata: Record<string, unknown> = { ...(body.metadata ?? {}) };
  delete metadata.filedBy;
  const result = createSubmission(
    cv.data,
    customer.userId,
    av.data,
    pv.data,
    pt.data as ProofType,
    { ...metadata, anonymous: true, email: customer.email },
  );

  if (!result.success) {
    return err(result.error!.code, result.error!.message, 400);
  }
  // Answer only once the proof's row is written (see SubmissionResult.saved).
  await result.saved;

  return ok({ submission: result.data }, 201);
});

/**
 * The referral code a campaign page links with. Here, not in
 * src/app/c/[campaignId]/page.tsx, so a test can call it (a page file may not
 * export it).
 */

import { findBusinessAccount } from "@/lib/auth/user-store";
import { getOrCreateCode } from "@/lib/referrals/codes";
import { captureError } from "@/lib/monitoring";

/**
 * The referral code of a campaign's business, for the customer-facing
 * "Powered by" link and QR poster, so a signup through them credits the RIGHT
 * business.
 *
 * Keyed on the owner's user id, to match the dashboard's share widget
 * (getOrCreateCode("business", user.id) in /api/v1/referrals/code): for a real
 * signup the user id differs from the business id, and a code keyed on the
 * business id would be a second code the owner never sees. The owner is read
 * from auth_users when asked (findBusinessAccount), so a business that signed
 * up on another instance after this one loaded its accounts is found too. A
 * business with no account (a seeded demo business) falls back to its
 * business id. Best effort: a failure is reported and returns null, so the
 * public page never breaks.
 */
export async function ownerReferralCode(businessId: string): Promise<string | null> {
  try {
    const owner = await findBusinessAccount(businessId);
    const code = await getOrCreateCode("business", owner?.id ?? businessId);
    return code.code;
  } catch (e) {
    captureError(e, { source: "referrals.owner_code", businessId });
    return null;
  }
}

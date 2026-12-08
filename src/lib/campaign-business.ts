/**
 * The business a campaign shows: the one rule the public /c page and the
 * campaign list share.
 *
 * Seeded demo businesses live in seed data; real signed-up businesses live in
 * auth_users (keyed by `biz_<userId>`), so a business not in the seed is
 * looked up there, as the table is now: a business that signed up on another
 * instance is not in this instance's copy of the accounts. A business found in
 * neither has no name here: callers show none rather than invent one.
 */

import { createSeedData } from "@/lib/seed";
import { findUsersByBusinessIds, type UserRecord } from "@/lib/auth/user-store";

export interface CampaignBusiness {
  name: string;
  avatar: string;
  type: string;
  location: string;
}

/** The business behind each id, or null for an id with none. */
export async function getCampaignBusinesses(
  businessIds: readonly string[],
): Promise<Map<string, CampaignBusiness | null>> {
  const found = new Map<string, CampaignBusiness | null>();
  const seeded = new Map(createSeedData().businesses.map((b) => [b.id, b]));
  const unseeded: string[] = [];

  for (const id of new Set(businessIds)) {
    const biz = seeded.get(id);
    if (biz) {
      found.set(id, { name: biz.name, avatar: biz.avatar ?? "🏪", type: biz.type ?? "", location: biz.location ?? "" });
    } else {
      unseeded.push(id);
    }
  }
  if (unseeded.length === 0) return found;

  let accounts = new Map<string, UserRecord>();
  try {
    accounts = await findUsersByBusinessIds(unseeded);
  } catch {
    // the names stay unknown; nothing is made up
  }
  for (const id of unseeded) {
    const user = accounts.get(id);
    found.set(id, user ? { name: user.name, avatar: "🏪", type: "", location: "" } : null);
  }
  return found;
}

/** The business behind one id, or null. */
export async function getCampaignBusiness(businessId: string): Promise<CampaignBusiness | null> {
  return (await getCampaignBusinesses([businessId])).get(businessId) ?? null;
}

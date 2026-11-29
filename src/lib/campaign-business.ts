/**
 * The business a campaign shows: the one rule the public /c page and the
 * campaign list share.
 *
 * Seeded demo businesses live in seed data; real signed-up businesses live in
 * auth_users (keyed by `biz_<userId>`), so a business not in the seed is
 * looked up in the user store. A business found in neither has no name here:
 * callers show none rather than invent one.
 */

import { createSeedData } from "@/lib/seed";
import { ensureUsersSeeded, getUserByBusinessId } from "@/lib/auth/user-store";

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

  let usersReady = true;
  try {
    // Hydrates the in-memory user map from Postgres on a cold start.
    await ensureUsersSeeded();
  } catch {
    usersReady = false; // the names stay unknown; nothing is made up
  }
  for (const id of unseeded) {
    const user = usersReady ? getUserByBusinessId(id) : undefined;
    found.set(id, user ? { name: user.name, avatar: "🏪", type: "", location: "" } : null);
  }
  return found;
}

/** The business behind one id, or null. */
export async function getCampaignBusiness(businessId: string): Promise<CampaignBusiness | null> {
  return (await getCampaignBusinesses([businessId])).get(businessId) ?? null;
}

/**
 * The active campaigns an account with no business finds with
 * GET /api/v1/campaigns: the list the influencer portal's Discover tab shows.
 *
 * Each serverless instance holds only the campaigns it has touched, so the
 * list is read from the durable table: a campaign launched on another
 * instance must be listed, by its real id, with its own actions and reward.
 * Each campaign carries the name of its business, as its /c page shows it.
 *
 * Real handlers; the durable table is the in-memory store tests run on.
 * All ids, names and emails here are made up.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "../route";
import { signJWT } from "@/lib/auth";
import { campaignManager, type CampaignLifecycle } from "@/lib/campaign-state-machine";
import { clearCampaignStore, ensureCampaignLoaded, persistLifecycle } from "@/lib/campaign-state-machine/persist";
import { putUser } from "@/lib/auth/user-store";

const BIZ_NAMED = "biz_test_named_bakery";
const BIZ_NO_ACCOUNT = "biz_test_no_account";
const NAMED_ACTIVE = "camp_test_named_active";
const NAMED_PAUSED = "camp_test_named_paused";
const NO_ACCOUNT_ACTIVE = "camp_test_no_account_active";

let ipCounter = 0;

function influencer(): string {
  return signJWT({
    sub: "usr_test_influencer",
    role: "influencer",
    email: "usr_test_influencer@example.test",
    businessId: null,
    type: "access",
  });
}

async function get(path: string) {
  ipCounter += 1;
  const res = await GET(
    new NextRequest(`http://localhost${path}`, {
      headers: { authorization: `Bearer ${influencer()}`, "x-nf-client-connection-ip": `10.7.0.${ipCounter}` },
    }),
  );
  return { status: res.status, json: await res.json() };
}

/**
 * A campaign another instance launched: its row is in the durable table, and
 * this instance's campaign manager has never held it.
 */
async function launchedElsewhere(
  id: string,
  businessId: string,
  state: CampaignLifecycle["state"],
  actions: string[],
  reward: { allocated: number; type: "pct" | "dol" },
): Promise<void> {
  await persistLifecycle({
    id,
    businessId,
    state,
    name: `Test campaign ${id}`,
    actions,
    budget: { allocated: reward.allocated, spent: 3, type: reward.type },
    completions: { current: 1, max: 40 },
    expiry: { launchedAt: "2026-11-20T15:00:00.000Z", expiresAt: "2026-12-20T15:00:00.000Z" },
    transitions: [{ from: "draft", to: "active", triggeredBy: "usr_test_owner", reason: "Launched", timestamp: "2026-11-20T15:00:00.000Z" }],
  } as CampaignLifecycle);
}

type Listed = {
  id: string;
  state: string;
  businessId: string;
  businessName: string | null;
  name: string;
  actions: string[];
  budget: { allocated: number; type: string; spent?: unknown };
  transitions?: unknown;
};

function listed(json: { data: { campaigns: Listed[] } }): Map<string, Listed> {
  return new Map(json.data.campaigns.map((c) => [c.id, c]));
}

const sortedIds = (json: { data: { campaigns: Listed[] } }) => [...listed(json).keys()].sort();

beforeEach(async () => {
  campaignManager._reset();
  clearCampaignStore();

  await putUser({
    id: "usr_test_named_owner",
    email: "owner.named@example.test",
    name: "Test Bakery Co",
    passwordHash: "not-a-real-hash",
    role: "business",
    businessId: BIZ_NAMED,
    suspendedAt: null,
    suspensionReason: null,
    createdAt: "2026-11-01T12:00:00.000Z",
  });

  await launchedElsewhere(NAMED_ACTIVE, BIZ_NAMED, "active", ["ig_st", "tt_vd"], { allocated: 20, type: "pct" });
  await launchedElsewhere(NAMED_PAUSED, BIZ_NAMED, "paused", ["ig_rl"], { allocated: 10, type: "dol" });
  await launchedElsewhere(NO_ACCOUNT_ACTIVE, BIZ_NO_ACCOUNT, "active", ["go_ph"], { allocated: 5, type: "dol" });
});

describe("GET /api/v1/campaigns, for an account with no business, on an instance that has not seen the campaigns", () => {
  it("lists the active campaigns from the durable table, by their real ids", async () => {
    const { status, json } = await get("/api/v1/campaigns?state=active&perPage=100");

    expect(status).toBe(200);
    expect(sortedIds(json)).toEqual([NAMED_ACTIVE, NO_ACCOUNT_ACTIVE].sort());
    expect(json.data.total).toBe(2);
  });

  it("gives each campaign its own actions and reward, without history or spend", async () => {
    const { json } = await get("/api/v1/campaigns?state=active&perPage=100");
    const campaign = listed(json).get(NAMED_ACTIVE)!;

    expect(campaign.name).toBe(`Test campaign ${NAMED_ACTIVE}`);
    expect(campaign.actions).toEqual(["ig_st", "tt_vd"]);
    expect(campaign.budget.allocated).toBe(20);
    expect(campaign.budget.type).toBe("pct");
    expect(campaign.budget.spent).toBeUndefined();
    expect(campaign.transitions).toBeUndefined();
  });

  it("lists them when no state is named, and with status=active (the agents page)", async () => {
    const all = await get("/api/v1/campaigns");
    const byStatus = await get("/api/v1/campaigns?status=active");

    expect(sortedIds(all.json)).toEqual([NAMED_ACTIVE, NO_ACCOUNT_ACTIVE].sort());
    expect(sortedIds(byStatus.json)).toEqual([NAMED_ACTIVE, NO_ACCOUNT_ACTIVE].sort());
  });

  it("names each campaign's business from its account, and invents no name", async () => {
    const { json } = await get("/api/v1/campaigns?state=active&perPage=100");

    expect(listed(json).get(NAMED_ACTIVE)!.businessName).toBe("Test Bakery Co");
    expect(listed(json).get(NO_ACCOUNT_ACTIVE)!.businessName).toBeNull();
  });

  it("lists a campaign launched elsewhere after this instance's first list", async () => {
    await get("/api/v1/campaigns?state=active");
    await launchedElsewhere("camp_test_launched_later", BIZ_NAMED, "active", ["ig_fp"], { allocated: 15, type: "pct" });

    const { json } = await get("/api/v1/campaigns?state=active&perPage=100");

    expect(listed(json).has("camp_test_launched_later")).toBe(true);
  });

  it("goes by this instance's own copy: a campaign just paused here is not listed", async () => {
    // This instance loaded the campaign (its /c page or a submission did),
    // then its owner paused it here. The durable row still says active until
    // that write lands.
    await ensureCampaignLoaded(NO_ACCOUNT_ACTIVE);
    campaignManager.pause(NO_ACCOUNT_ACTIVE, "usr_test_other_owner", "Paused on this instance");

    const { json } = await get("/api/v1/campaigns?state=active&perPage=100");

    expect(sortedIds(json)).toEqual([NAMED_ACTIVE]);
  });

  it("lists an active campaign only this instance holds", async () => {
    campaignManager.launch("camp_test_only_here", BIZ_NAMED, {
      name: "Test campaign only here",
      budgetAllocated: 8,
      budgetType: "dol",
      maxCompletions: 10,
      expiresInDays: 30,
      actions: ["ig_st"],
    });

    const { json } = await get("/api/v1/campaigns?state=active&perPage=100");

    expect(listed(json).has("camp_test_only_here")).toBe(true);
  });

  it("leaves this instance holding no copy, so a campaign paused elsewhere drops off", async () => {
    await get("/api/v1/campaigns?state=active");
    // Another instance pauses it and writes the row.
    await launchedElsewhere(NO_ACCOUNT_ACTIVE, BIZ_NO_ACCOUNT, "paused", ["go_ph"], { allocated: 5, type: "dol" });

    const { json } = await get("/api/v1/campaigns?state=active&perPage=100");

    expect(sortedIds(json)).toEqual([NAMED_ACTIVE]);
    expect(campaignManager.getState(NO_ACCOUNT_ACTIVE)).toBeUndefined();
  });
});

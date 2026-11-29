/**
 * GET /api/v1/graph's two questions that span the whole platform:
 *   - `viral_campaigns` ranks campaigns. The founder (role "admin" with no
 *     business) sees every business's; a business sees only its own, whether
 *     it asks with a login, an admin login of its own, or an API key; an
 *     account with no business is refused.
 *   - `influencer_network` maps one influencer's businesses, campaigns and
 *     community. It is answered for that influencer's own account or the
 *     founder, and refused for everyone else (another influencer, a business,
 *     a business's admin login or API key).
 *
 * The graph is built once, on the module's first request, so every campaign
 * and submission below is created before any request is made.
 *
 * "b1", "b2" (businesses) and "i1"–"i3" (influencers) are demo seed accounts;
 * the campaigns, submissions and every other id here are made up.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "../route";
import { signJWT } from "@/lib/auth";
import { campaignManager } from "@/lib/campaign-state-machine";
import { createSubmission, reviewSubmission, clearStore as clearSubmissions } from "@/lib/submissions";
import { createApiKey } from "@/lib/auth/api-keys";

const B1_CAMPAIGN = "camp_test_graph_b1";
const B2_CAMPAIGN = "camp_test_graph_b2";

interface Caller {
  sub: string;
  role: string;
  businessId: string | null;
}

const ownerOfB1: Caller = { sub: "usr_test_owner_b1", role: "business", businessId: "b1" };
const ownerOfB2: Caller = { sub: "usr_test_owner_b2", role: "business", businessId: "b2" };
const influencerI1: Caller = { sub: "i1", role: "influencer", businessId: null };
const founder: Caller = { sub: "usr_test_founder", role: "admin", businessId: null };
/** An admin login that belongs to a business counts as that business, not as the founder. */
const adminOfB1: Caller = { sub: "usr_test_admin_b1", role: "admin", businessId: "b1" };

let b1Key: string;
let b2Key: string;
let ipCounter = 0;

async function graph(query: string, who: Caller) {
  ipCounter += 1;
  const token = signJWT({
    sub: who.sub,
    role: who.role,
    email: `${who.sub}@example.test`,
    businessId: who.businessId,
    type: "access",
  });
  const res = await GET(
    new NextRequest(`http://localhost/api/v1/graph?${query}`, {
      headers: {
        authorization: `Bearer ${token}`,
        "x-nf-client-connection-ip": `10.9.0.${ipCounter}`,
      },
    }),
  );
  return { status: res.status, json: await res.json() };
}

/** The same request made with a business's read-only API key. */
async function graphWithKey(query: string, plaintext: string) {
  ipCounter += 1;
  const res = await GET(
    new NextRequest(`http://localhost/api/v1/graph?${query}`, {
      headers: {
        "x-api-key": plaintext,
        "x-nf-client-connection-ip": `10.9.1.${ipCounter}`,
      },
    }),
  );
  return { status: res.status, json: await res.json() };
}

async function approvedSubmission(campaignId: string, influencerId: string) {
  const created = createSubmission(campaignId, influencerId, "ig_st", `https://example.test/proof/${influencerId}`, "url");
  if (!created.success || !created.data) throw new Error(`fixture submission failed: ${created.error?.message}`);
  const reviewed = await reviewSubmission(created.data.id, "usr_test_reviewer", "approve");
  if (!reviewed.success) throw new Error(`fixture approval failed: ${reviewed.error?.message}`);
}

function campaignIds(json: { data: { campaignId: string }[] }) {
  return json.data.map((row) => row.campaignId);
}

beforeAll(async () => {
  campaignManager._reset();
  clearSubmissions();
  for (const [campaignId, businessId] of [
    [B1_CAMPAIGN, "b1"],
    [B2_CAMPAIGN, "b2"],
  ] as const) {
    campaignManager.launch(campaignId, businessId, {
      name: `Graph test campaign ${businessId}`,
      budgetAllocated: 10,
      budgetType: "pct",
      maxCompletions: null,
      expiresInDays: 30,
      actions: ["ig_st"],
    });
  }
  // i1 and i2 take part in b2's campaign, i3 in b1's.
  await approvedSubmission(B2_CAMPAIGN, "i1");
  await approvedSubmission(B2_CAMPAIGN, "i2");
  await approvedSubmission(B1_CAMPAIGN, "i3");
  b1Key = createApiKey({ businessId: "b1", agentName: "graph-test-agent-b1", permissions: ["read"] }).plaintext;
  b2Key = createApiKey({ businessId: "b2", agentName: "graph-test-agent-b2", permissions: ["read"] }).plaintext;
});

describe("GET /api/v1/graph?type=viral_campaigns", () => {
  it("ranks every business's campaigns for the founder", async () => {
    const { status, json } = await graph("type=viral_campaigns", founder);
    expect(status).toBe(200);
    expect(campaignIds(json).sort()).toEqual([B1_CAMPAIGN, B2_CAMPAIGN].sort());
  });

  it("gives a business only its own campaigns", async () => {
    const { status, json } = await graph("type=viral_campaigns", ownerOfB1);
    expect(status).toBe(200);
    expect(campaignIds(json)).toEqual([B1_CAMPAIGN]);
    expect(json.data.every((row: { businessId: string }) => row.businessId === "b1")).toBe(true);
  });

  it("applies the limit to the business's own campaigns, not to the platform's top ones", async () => {
    // Ask as the business whose campaign ranks last platform-wide. A limit
    // taken before keeping only its own campaigns would return the other
    // business's campaign, or nothing.
    const { json: all } = await graph("type=viral_campaigns", founder);
    const last = all.data[all.data.length - 1] as { campaignId: string; businessId: string };
    const owner = last.businessId === "b1" ? ownerOfB1 : ownerOfB2;
    const { json } = await graph("type=viral_campaigns&limit=1", owner);
    expect(campaignIds(json)).toEqual([last.campaignId]);
  });

  it("gives the other business its own campaigns", async () => {
    const { json } = await graph("type=viral_campaigns", ownerOfB2);
    expect(campaignIds(json)).toEqual([B2_CAMPAIGN]);
  });

  it("refuses an account with no business", async () => {
    const { status, json } = await graph("type=viral_campaigns", influencerI1);
    expect(status).toBe(403);
    expect(json.success).toBe(false);
  });

  it("gives an admin login that belongs to a business only that business's campaigns", async () => {
    const { status, json } = await graph("type=viral_campaigns", adminOfB1);
    expect(status).toBe(200);
    expect(campaignIds(json)).toEqual([B1_CAMPAIGN]);
  });

  it("gives a business's API key only that business's campaigns", async () => {
    const { status, json } = await graphWithKey("type=viral_campaigns", b2Key);
    expect(status).toBe(200);
    expect(campaignIds(json)).toEqual([B2_CAMPAIGN]);
  });
});

describe("GET /api/v1/graph?type=influencer_network", () => {
  it("answers an influencer about their own network", async () => {
    const { status, json } = await graph("type=influencer_network&influencerId=i1", influencerI1);
    expect(status).toBe(200);
    expect(json.data.connectedCampaigns).toEqual([B2_CAMPAIGN]);
  });

  it("refuses an influencer asking about another influencer", async () => {
    const { status, json } = await graph("type=influencer_network&influencerId=i2", influencerI1);
    expect(status).toBe(403);
    expect(json.success).toBe(false);
  });

  it("refuses a business asking about an influencer, even one in its own campaign", async () => {
    const { status, json } = await graph("type=influencer_network&influencerId=i3", ownerOfB1);
    expect(status).toBe(403);
    expect(json.success).toBe(false);
  });

  it("refuses an admin login that belongs to a business", async () => {
    const { status, json } = await graph("type=influencer_network&influencerId=i3", adminOfB1);
    expect(status).toBe(403);
    expect(json.success).toBe(false);
  });

  it("refuses a business's API key", async () => {
    const { status, json } = await graphWithKey("type=influencer_network&influencerId=i3", b1Key);
    expect(status).toBe(403);
    expect(json.success).toBe(false);
  });

  it("answers the founder about any influencer", async () => {
    const { status, json } = await graph("type=influencer_network&influencerId=i2", founder);
    expect(status).toBe(200);
    expect(json.data.connectedCampaigns).toEqual([B2_CAMPAIGN]);
  });

  it("still reports a missing influencerId as a bad request", async () => {
    const { status } = await graph("type=influencer_network", founder);
    expect(status).toBe(400);
  });
});

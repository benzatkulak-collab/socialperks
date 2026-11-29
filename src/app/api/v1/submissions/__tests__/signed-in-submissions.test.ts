/**
 * A signed-in account's POST /api/v1/submissions gets the checks the public
 * /c form and API keys already make: the campaign exists, is active, and
 * offers the action (Ben, 2026-11-29). Before, a signed-in proof was filed
 * against any campaign id, including ones no business launched, where no
 * business would ever review it.
 *
 * A signed-in account (an influencer, say) may file on any business's
 * campaign, and files as itself. A campaign that could not be read gets 503
 * (see read-failures.test.ts). All ids, names and emails here are made up.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "../route";
import { signJWT } from "@/lib/auth";
import { generateCsrfToken } from "@/lib/security/csrf";
import { campaignManager } from "@/lib/campaign-state-machine";
import { clearStore as clearSubmissions, getStore } from "@/lib/submissions";

const BIZ = "biz_test_signed_in";
const CAMPAIGN = "camp_test_signed_in";
const INFLUENCER = "usr_test_signed_in_influencer";

let ip = 0;

async function submit(body: Record<string, unknown>) {
  ip += 1;
  const token = signJWT({
    sub: INFLUENCER,
    role: "influencer",
    email: `${INFLUENCER}@example.test`,
    businessId: null,
    type: "access",
  });
  const res = await POST(
    new NextRequest("http://localhost/api/v1/submissions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "x-csrf-token": generateCsrfToken(INFLUENCER),
        "content-type": "application/json",
        "x-nf-client-connection-ip": `10.12.0.${ip}`,
      },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, json: await res.json() };
}

const proof = (extra: Record<string, unknown> = {}) => ({
  campaignId: CAMPAIGN,
  actionId: "ig_st",
  proofUrl: "https://example.test/proof/story-6",
  proofType: "url",
  ...extra,
});

beforeEach(() => {
  campaignManager._reset();
  clearSubmissions();
  campaignManager.launch(CAMPAIGN, BIZ, {
    name: "Signed-in test campaign",
    budgetAllocated: 10,
    budgetType: "pct",
    maxCompletions: null,
    expiresInDays: 30,
    actions: ["ig_st"],
  });
});

describe("a signed-in account's proof", () => {
  it("is filed, as the account itself, on an active campaign that offers the action", async () => {
    const { status, json } = await submit(proof());

    expect(status).toBe(201);
    expect(json.data.submission.userId).toBe(INFLUENCER);
    expect(json.data.submission.campaignId).toBe(CAMPAIGN);
  });

  it("is refused 404 for a campaign no business launched", async () => {
    const { status, json } = await submit(proof({ campaignId: "mkt-test-made-up-1" }));

    expect(status).toBe(404);
    expect(json.error.code).toBe("CAMPAIGN_NOT_FOUND");
    expect(getStore().size).toBe(0);
  });

  it("is refused 409 for a campaign that is not active", async () => {
    campaignManager.pause(CAMPAIGN, "usr_test_signed_in_owner", "Test pause");

    const { status, json } = await submit(proof());

    expect(status).toBe(409);
    expect(json.error.code).toBe("CAMPAIGN_NOT_ACTIVE");
    expect(getStore().size).toBe(0);
  });

  it("is refused 400 for an action the campaign does not offer", async () => {
    const { status, json } = await submit(proof({ actionId: "tt_vd" }));

    expect(status).toBe(400);
    expect(json.error.code).toBe("ACTION_NOT_ALLOWED");
    expect(getStore().size).toBe(0);
  });
});

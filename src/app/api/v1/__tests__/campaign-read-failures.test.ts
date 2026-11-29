/**
 * Every other route that reads a campaign, or a business's campaigns, when
 * that read fails.
 *
 * On a new instance these reads go to Postgres. A read that failed is not an
 * answer, so the route says "retry" (503 with Retry-After). It does not say
 * the campaign is not found (404), list or count the business's campaigns
 * without the stored ones, or check a plan limit against them. The
 * submission routes have their own tests (submissions/__tests__/read-failures).
 *
 * Only the database (and monitoring) is faked. All ids, names and emails here
 * are made up.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const { dbQuery } = vi.hoisted(() => ({ dbQuery: vi.fn() }));

vi.mock("@/lib/db/connection", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db/connection")>();
  // A configured database, with no in-memory stand-in: every read goes to it.
  return { ...real, db: { query: (...args: unknown[]) => dbQuery(...args) }, getInMemoryStore: () => null };
});
vi.mock("@/lib/monitoring", () => ({ captureError: vi.fn() }));

import { GET as adminGet, POST as adminPost } from "../admin/campaigns/route";
import { GET as campaignsGet, POST as campaignsPost, PUT as campaignsPut } from "../campaigns/route";
import { POST as publicSubmit } from "../submissions/public/route";
import { GET as widgetConfig } from "../widget/config/route";
import { GET as redemptions } from "../businesses/redemptions/route";
import { signJWT } from "@/lib/auth";
import { generateCsrfToken } from "@/lib/security/csrf";
import { campaignManager } from "@/lib/campaign-state-machine";
import { __resetCampaignHydrationForTests } from "@/lib/campaign-state-machine/persist";
import { clearStore as clearSubmissions } from "@/lib/submissions";
import { getPlanLimits } from "@/lib/billing/enforcement";
import { __resetSubscriptionsForTests } from "@/lib/billing/store";

const BIZ = "biz_test_campaign_reads";
const OWNER = "usr_test_campaign_reads_owner";
const CAMPAIGN = "camp_test_campaign_reads";

// ─── The database ───────────────────────────────────────────────────────────

type Read = () => unknown[] | Promise<unknown[]>;

/** What each read returns (or throws); any other query finds nothing. */
let reads: { campaign: Read; businessCampaigns: Read; submissions: Read };

const fails: Read = () => {
  throw new Error("connection terminated");
};

async function fakeQuery(sql: string) {
  const s = sql.replace(/\s+/g, " ").trim();
  let read: Read | undefined;
  if (/^select/i.test(s)) {
    if (/from launched_campaign_state where id = /i.test(s)) read = reads.campaign;
    else if (/from launched_campaign_state where business_id = /i.test(s)) read = reads.businessCampaigns;
    else if (/from campaign_submissions_v2/i.test(s)) read = reads.submissions;
  }
  const rows = read ? await read() : [];
  return { rows, rowCount: rows.length, duration: 0 };
}

/** The campaign's stored row, as `launched_campaign_state` holds it. */
function campaignRow(id = CAMPAIGN) {
  return {
    id,
    business_id: BIZ,
    name: "Campaign reads test",
    description: null,
    guidelines: null,
    actions: JSON.stringify(["ig_st"]),
    state: "active",
    budget_allocated: 10,
    budget_spent: 0,
    budget_type: "pct",
    discount_value: 10,
    discount_type: "pct",
    completions: 0,
    max_completions: null,
    ftc_disclosures: null,
    launched_at: "2026-11-01T00:00:00.000Z",
    expires_at: "2099-01-01T00:00:00.000Z",
    transitions: "[]",
  };
}

// ─── Requests ───────────────────────────────────────────────────────────────

let ip = 0;

function bearer(claims: { sub: string; role: string; businessId: string | null }): string {
  return `Bearer ${signJWT({ ...claims, email: `${claims.sub}@example.test`, type: "access" })}`;
}

const asOwner = () => bearer({ sub: OWNER, role: "business", businessId: BIZ });
const asFounder = () => bearer({ sub: "usr_test_campaign_reads_founder", role: "admin", businessId: null });
const asInfluencer = () => bearer({ sub: "usr_test_campaign_reads_influencer", role: "influencer", businessId: null });

function request(
  path: string,
  init: { method?: string; authorization?: string; csrfFor?: string; body?: unknown } = {},
): NextRequest {
  ip += 1;
  const headers: Record<string, string> = { "x-nf-client-connection-ip": `10.8.${ip >> 8}.${ip & 255}` };
  if (init.authorization) headers.authorization = init.authorization;
  if (init.csrfFor) headers["x-csrf-token"] = generateCsrfToken(init.csrfFor);
  if (init.body !== undefined) headers["content-type"] = "application/json";
  return new NextRequest(`http://localhost${path}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

const publicProof = {
  campaignId: CAMPAIGN,
  actionId: "ig_st",
  email: "pat.sample@example.test",
  proofUrl: "https://example.test/proof/story-3",
  proofType: "url",
};

const newCampaign = {
  businessId: BIZ,
  name: "A new test campaign",
  description: "Tag us in a story for 10% off your next visit.",
  guidelines: "Show the storefront and tag the business.",
  actions: ["ig_st"],
  discountValue: 10,
  discountType: "pct",
  expiresInDays: 30,
};

async function expectRetryLater(res: Response): Promise<void> {
  expect(res.status).toBe(503);
  expect((await res.json()).error.code).toBe("SERVICE_UNAVAILABLE");
  expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
}

beforeEach(() => {
  dbQuery.mockReset();
  dbQuery.mockImplementation(fakeQuery);
  reads = { campaign: () => [], businessCampaigns: () => [], submissions: () => [] };
  // A new instance: nothing in memory, nothing loaded yet.
  campaignManager._reset();
  __resetCampaignHydrationForTests();
  __resetSubscriptionsForTests();
  clearSubmissions();
});

afterEach(() => {
  vi.useRealTimers();
});

// ─── One campaign ───────────────────────────────────────────────────────────

describe("a route that reads one campaign, when that read fails", () => {
  const cases: Array<[string, () => Promise<Response>]> = [
    ["GET /api/v1/admin/campaigns", () => adminGet(request(`/api/v1/admin/campaigns?id=${CAMPAIGN}`, { authorization: asFounder() }))],
    [
      "POST /api/v1/admin/campaigns",
      () =>
        adminPost(
          request("/api/v1/admin/campaigns", {
            method: "POST",
            authorization: asFounder(),
            body: { campaignId: CAMPAIGN, action: "pause", reason: "Test pause" },
          }),
        ),
    ],
    [
      "PUT /api/v1/campaigns",
      () =>
        campaignsPut(
          request("/api/v1/campaigns", {
            method: "PUT",
            authorization: asOwner(),
            csrfFor: OWNER,
            body: { campaignId: CAMPAIGN, action: "pause" },
          }),
        ),
    ],
    [
      "POST /api/v1/submissions/public",
      () => publicSubmit(request("/api/v1/submissions/public", { method: "POST", body: publicProof })),
    ],
  ];

  it.each(cases)("%s answers 503 with Retry-After, not 404", async (_route, call) => {
    reads.campaign = fails;
    await expectRetryLater(await call());
  });

  it.each(cases)("%s still answers 404 when the read works and finds no such campaign", async (_route, call) => {
    const res = await call();
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe("CAMPAIGN_NOT_FOUND");
  });
});

describe("POST /api/v1/submissions/public, when the stored submissions cannot be read", () => {
  // The one-per-action duplicate rule needs them, so the route cannot say yes.
  it("answers 503, not 201", async () => {
    reads.campaign = () => [campaignRow()];
    reads.submissions = fails;
    await expectRetryLater(await publicSubmit(request("/api/v1/submissions/public", { method: "POST", body: publicProof })));
  });

  it("still files the proof when the read works", async () => {
    reads.campaign = () => [campaignRow()];
    const res = await publicSubmit(request("/api/v1/submissions/public", { method: "POST", body: publicProof }));
    expect(res.status).toBe(201);
  });
});

// ─── A business's campaigns ─────────────────────────────────────────────────

describe("a route that reads a business's campaigns, when that read fails", () => {
  const cases: Array<[string, () => Promise<Response>]> = [
    ["GET /api/v1/campaigns (the business's own)", () => campaignsGet(request("/api/v1/campaigns", { authorization: asOwner() }))],
    [
      "GET /api/v1/campaigns?businessId= (the business's own)",
      () => campaignsGet(request(`/api/v1/campaigns?businessId=${BIZ}`, { authorization: asOwner() })),
    ],
    [
      "GET /api/v1/campaigns?businessId= (an account with no business)",
      () => campaignsGet(request(`/api/v1/campaigns?businessId=${BIZ}`, { authorization: asInfluencer() })),
    ],
    ["GET /api/v1/widget/config", () => widgetConfig(request(`/api/v1/widget/config?businessId=${BIZ}`))],
    [
      "GET /api/v1/businesses/redemptions",
      () => redemptions(request(`/api/v1/businesses/redemptions?businessId=${BIZ}`, { authorization: asOwner() })),
    ],
  ];

  it.each(cases)("%s answers 503 with Retry-After", async (_route, call) => {
    reads.businessCampaigns = fails;
    await expectRetryLater(await call());
  });

  it.each(cases)("%s reads them again once Retry-After has passed", async (_route, call) => {
    reads.businessCampaigns = fails;
    await call();

    reads.businessCampaigns = () => [campaignRow()];
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 5_000);
    const res = await call();
    expect(res.status).toBeLessThan(300);
    // The stored campaign is now in this instance's manager.
    expect(campaignManager.getState(CAMPAIGN)?.businessId).toBe(BIZ);
  });
});

describe("the widget config's 503", () => {
  it("is not cached, and still answers the embedding site", async () => {
    reads.businessCampaigns = fails;
    const res = await widgetConfig(request(`/api/v1/widget/config?businessId=${BIZ}`));

    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });
});

describe("POST /api/v1/campaigns, when the business's campaigns cannot be read", () => {
  // The plan's campaign limit counts them, so the route cannot say yes.
  const create = () =>
    campaignsPost(request("/api/v1/campaigns", { method: "POST", authorization: asOwner(), csrfFor: OWNER, body: newCampaign }));

  it("answers 503 with Retry-After, and creates no campaign", async () => {
    reads.businessCampaigns = fails;
    await expectRetryLater(await create());
    expect(campaignManager.listByBusiness(BIZ)).toEqual([]);
  });

  it("still refuses a business at its plan's limit when the read works", async () => {
    const atLimit = Array.from({ length: getPlanLimits("free").maxCampaigns }, (_, i) => campaignRow(`${CAMPAIGN}_${i}`));
    reads.businessCampaigns = () => atLimit;
    const res = await create();
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("PLAN_LIMIT_EXCEEDED");
  });

  it("still creates the campaign when the read works", async () => {
    expect((await create()).status).toBe(201);
  });
});

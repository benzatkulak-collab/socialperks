/**
 * Every route that decides by a business's plan, when the subscriptions
 * cannot be read.
 *
 * A route reads the plan from the subscription cache, which a new instance
 * fills from `business_subscriptions` in Postgres. A read that failed is not
 * an answer: the business is not "free" because its subscription could not be
 * read. The route says "retry" (503 with Retry-After), not a plan-limit 403,
 * "API access is a Pro feature", a free plan on the dashboard, or a free-plan
 * pause of a paying business's campaigns. The next request reads again once
 * Retry-After has passed.
 *
 * Each test starts on a new instance (vi.resetModules): fresh stores, and the
 * billing store's warm-up read runs again when the route is imported. Only
 * the database (and monitoring) is faked. All ids, names and emails here are
 * made up.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const { dbQuery, emailSend } = vi.hoisted(() => ({ dbQuery: vi.fn(), emailSend: vi.fn() }));

vi.mock("@/lib/db/connection", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db/connection")>();
  // A configured database, with no in-memory stand-in: every read goes to it.
  return { ...real, db: { query: (...args: unknown[]) => dbQuery(...args) }, getInMemoryStore: () => null };
});
vi.mock("@/lib/monitoring", () => ({ captureError: vi.fn() }));
vi.mock("@/lib/email", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/email")>();
  return { ...real, emailProvider: { send: (...args: unknown[]) => emailSend(...args) } };
});

const BIZ = "biz_test_plan_reads";
const OWNER = "usr_test_plan_reads_owner";
const FREE_BIZ = "biz_test_plan_reads_free";
const CAMPAIGN = "camp_test_plan_reads";
const STORED = "sub_test_plan_reads_stored";
const CRON_SECRET = "test-cron-secret-plan-reads";
const DRIP_KEY = "test-drip-key-plan-reads";
const UPGRADE_SUBJECT = "Unlock more with Social Perks Pro";

// ─── The database ───────────────────────────────────────────────────────────

type Read = () => unknown[] | Promise<unknown[]>;

/** What each read returns (or throws); any other query finds nothing. */
let reads: {
  subscriptions: Read;
  campaign: Read;
  businessCampaigns: Read;
  submissions: Read;
  activeCampaigns: Read;
  users: Read;
  dripSends: Read;
};

const fails: Read = () => {
  throw new Error("connection terminated");
};

/**
 * The stored subscription, read as slowly as a real database: the billing
 * store's warm-up read, started when the route loads, has not finished when
 * the route reads the plan unless the route waits for it.
 */
const proSubscriptionSlowly: Read = () =>
  new Promise((resolve) => setTimeout(() => resolve([proSubscriptionRow()]), 20));

async function fakeQuery(sql: string) {
  const s = sql.replace(/\s+/g, " ").trim();
  let read: Read | undefined;
  if (/^select/i.test(s)) {
    if (/from business_subscriptions/i.test(s)) read = reads.subscriptions;
    else if (/from launched_campaign_state where id = /i.test(s)) read = reads.campaign;
    else if (/from launched_campaign_state where business_id = /i.test(s)) read = reads.businessCampaigns;
    else if (/from launched_campaign_state where state = 'active' order by/i.test(s)) read = reads.activeCampaigns;
    else if (/from campaign_submissions_v2/i.test(s)) read = reads.submissions;
    else if (/from users where deleted_at is null and email_verified/i.test(s)) read = reads.users;
    else if (/from drip_sends/i.test(s)) read = reads.dripSends;
    else if (/count\(\*\)/i.test(s)) read = () => [{ count: 0 }];
  }
  const rows = read ? await read() : [];
  return { rows, rowCount: rows.length, duration: 0 };
}

/** BIZ's Professional subscription, as `business_subscriptions` holds it. */
function proSubscriptionRow() {
  return {
    stripe_subscription_id: "sub_stripe_test_plan_reads",
    business_id: BIZ,
    stripe_customer_id: "cus_test_plan_reads",
    plan: "professional",
    billing_period: "monthly",
    status: "active",
    current_period_start: "2026-11-01T00:00:00.000Z",
    current_period_end: "2026-12-01T00:00:00.000Z",
    cancel_at_period_end: false,
    created_at: "2026-11-01T00:00:00.000Z",
  };
}

/** An active campaign of BIZ's, as `launched_campaign_state` holds it. */
function campaignRow(id = CAMPAIGN) {
  return {
    id,
    business_id: BIZ,
    name: "Plan reads test campaign",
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

/** A pending submission on that campaign, as `campaign_submissions_v2` holds it. */
function storedSubmissionRow() {
  return {
    id: STORED,
    campaign_id: CAMPAIGN,
    user_id: "usr_test_plan_reads_customer",
    action_id: "ig_st",
    proof_url: "https://example.test/proof/story-1",
    proof_type: "url",
    status: "pending",
    submitted_at: "2026-11-20T00:00:00.000Z",
    reviewed_at: null,
    reviewed_by: null,
    review_note: null,
    perk_awarded: false,
    metadata: {},
  };
}

/** The owner of `businessId`, signed up 15 days ago, as the drip reads `users`. */
function ownerUserRow(businessId = BIZ) {
  return {
    id: `${OWNER}_${businessId}`,
    email: "pat.sample@example.test",
    name: "Pat Sample",
    role: "business",
    business_id: businessId,
    influencer_id: null,
    created_at: new Date(Date.now() - 15 * 86_400_000).toISOString(),
  };
}

/** Steps 0-2 of the business sequence already sent, so only day 14's upgrade email is due. */
const firstThreeSent = (userId: string) => () => [0, 1, 2].map((step_index) => ({ user_id: userId, step_index }));

/** The subjects of the emails sent. */
const sentSubjects = () => emailSend.mock.calls.map(([msg]) => (msg as { subject: string }).subject);

/** The queries that paused campaigns. */
const pauses = () =>
  dbQuery.mock.calls.filter(([sql]) => /set state = 'paused'/i.test(String(sql).replace(/\s+/g, " ")));

/** How many times the subscriptions have been read. */
const subscriptionReads = () =>
  dbQuery.mock.calls.filter(([sql]) => /^\s*select/i.test(String(sql)) && /from business_subscriptions/i.test(String(sql))).length;

// ─── Requests ───────────────────────────────────────────────────────────────

let ip = 0;

/** Headers for a signed-in owner of BIZ, with a CSRF token from this instance. */
async function ownerHeaders(): Promise<Record<string, string>> {
  const { signJWT } = await import("@/lib/auth");
  const { generateCsrfToken } = await import("@/lib/security/csrf");
  ip += 1;
  const token = signJWT({ sub: OWNER, role: "business", email: `${OWNER}@example.test`, businessId: BIZ, type: "access" });
  return {
    authorization: `Bearer ${token}`,
    "x-csrf-token": generateCsrfToken(OWNER),
    "content-type": "application/json",
    "x-nf-client-connection-ip": `10.7.0.${ip}`,
  };
}

async function post(path: string, body: unknown): Promise<NextRequest> {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: await ownerHeaders(),
    body: JSON.stringify(body),
  });
}

async function billing(body: Record<string, unknown>): Promise<Response> {
  const { POST } = await import("../route");
  return POST(await post("/api/v1/billing", { businessId: BIZ, ...body }));
}

async function drip(): Promise<Response> {
  const { POST } = await import("../../drip/route");
  ip += 1;
  return POST(new NextRequest("http://localhost/api/v1/drip", {
    method: "POST",
    headers: { "x-api-key": DRIP_KEY, "x-nf-client-connection-ip": `10.7.1.${ip}` },
  }));
}

async function founderOverview(): Promise<Response> {
  const { GET } = await import("../../admin/founder-overview/route");
  const { signJWT } = await import("@/lib/auth");
  ip += 1;
  const founder = "usr_test_plan_reads_founder";
  return GET(new NextRequest("http://localhost/api/v1/admin/founder-overview", {
    headers: {
      authorization: `Bearer ${signJWT({ sub: founder, role: "admin", email: `${founder}@example.test`, businessId: null, type: "access" })}`,
      "x-nf-client-connection-ip": `10.7.2.${ip}`,
    },
  }));
}

async function sweep(): Promise<Response> {
  const { GET } = await import("../../cron/campaign-sweeps/route");
  return GET(new NextRequest("http://localhost/api/v1/cron/campaign-sweeps", {
    headers: { authorization: `Bearer ${CRON_SECRET}` },
  }));
}

async function expectRetryLater(res: Response): Promise<void> {
  expect(res.status).toBe(503);
  expect((await res.json()).error.code).toBe("SERVICE_UNAVAILABLE");
  expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
}

/** Past the Retry-After a failed read set (5 seconds). */
function afterRetryAfter(): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 5_000);
}

beforeEach(() => {
  dbQuery.mockReset();
  dbQuery.mockImplementation(fakeQuery);
  emailSend.mockReset();
  emailSend.mockResolvedValue({ success: true });
  reads = {
    subscriptions: () => [proSubscriptionRow()],
    campaign: () => [],
    businessCampaigns: () => [],
    submissions: () => [],
    activeCampaigns: () => [],
    users: () => [],
    dripSends: () => [],
  };
  vi.stubEnv("CRON_SECRET", CRON_SECRET);
  vi.stubEnv("DRIP_API_KEY", DRIP_KEY);
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "http://localhost");
  // A new instance: every store empty, every warm-up read still to run.
  vi.resetModules();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

// ─── POST /api/v1/billing ───────────────────────────────────────────────────

describe("POST /api/v1/billing when the subscriptions cannot be read", () => {
  it("get_subscription answers 503 with Retry-After, not the free plan", async () => {
    reads.subscriptions = fails;
    await expectRetryLater(await billing({ action: "get_subscription" }));
  });

  it("get_subscription still finds the stored subscription when the read works", async () => {
    const res = await billing({ action: "get_subscription" });
    expect(res.status).toBe(200);
    const data = (await res.json()).data;
    expect(data.plan).toBe("professional");
    expect(data.subscription.customerId).toBe("cus_test_plan_reads");
  });

  it("get_usage answers 503, not the free plan's limits", async () => {
    reads.subscriptions = fails;
    await expectRetryLater(await billing({ action: "get_usage" }));
  });

  it("create_checkout answers 503, not a checkout under a new customer", async () => {
    reads.subscriptions = fails;
    await expectRetryLater(await billing({
      action: "create_checkout",
      plan: "professional",
      billingPeriod: "monthly",
      successUrl: "http://localhost/dashboard/billing?ok=1",
      cancelUrl: "http://localhost/dashboard/billing",
    }));
  });

  it("create_portal answers 503, not a portal for a made-up customer", async () => {
    reads.subscriptions = fails;
    await expectRetryLater(await billing({ action: "create_portal", returnUrl: "http://localhost/dashboard/billing" }));
  });

  it("create_portal opens the stored customer's portal on a new instance", async () => {
    reads.subscriptions = proSubscriptionSlowly;
    const res = await billing({ action: "create_portal", returnUrl: "http://localhost/dashboard/billing" });
    expect(res.status).toBe(200);
    expect((await res.json()).data.customerId).toBe("cus_test_plan_reads");
  });

  it("does not read the subscriptions again before Retry-After has passed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); // both calls inside the 5 s, however slow the run
    reads.subscriptions = fails;
    await billing({ action: "get_subscription" });
    reads.subscriptions = () => [proSubscriptionRow()];

    await expectRetryLater(await billing({ action: "get_subscription" }));
    expect(subscriptionReads()).toBe(1);
  });

  it("reads the subscriptions again after a read that threw at once, rather than keeping that failure", async () => {
    // A database client can throw before it returns a promise. That failure
    // must be dropped like any other, not kept for the life of the instance.
    dbQuery.mockImplementation((sql: string) => {
      if (/from business_subscriptions/i.test(sql)) throw new Error("connection is closed");
      return fakeQuery(sql);
    });
    await expectRetryLater(await billing({ action: "get_subscription" }));

    dbQuery.mockImplementation(fakeQuery);
    afterRetryAfter();
    const res = await billing({ action: "get_subscription" });
    expect(res.status).toBe(200);
    expect((await res.json()).data.plan).toBe("professional");
  });

  it("reads the subscriptions again once Retry-After has passed", async () => {
    reads.subscriptions = fails;
    await billing({ action: "get_subscription" });

    reads.subscriptions = () => [proSubscriptionRow()];
    afterRetryAfter();
    const res = await billing({ action: "get_subscription" });
    expect(res.status).toBe(200);
    expect((await res.json()).data.plan).toBe("professional");
  });
});

// ─── API access (Pro and up) ────────────────────────────────────────────────

describe("API access when the subscriptions cannot be read", () => {
  it("POST /api/v1/api-keys answers 503, not \"API access is a Pro feature\"", async () => {
    reads.subscriptions = fails;
    const { POST } = await import("../../api-keys/route");
    await expectRetryLater(await POST(await post("/api/v1/api-keys", { agentName: "test agent" })));
  });

  it("POST /api/v1/api-keys still makes the key for a Pro business when the read works", async () => {
    const { POST } = await import("../../api-keys/route");
    expect((await POST(await post("/api/v1/api-keys", { agentName: "test agent" }))).status).toBe(201);
  });

  it("POST /api/v1/agent-auth/approve answers 503, not \"API access is a Pro feature\"", async () => {
    reads.subscriptions = fails;
    const { POST } = await import("../../agent-auth/approve/route");
    await expectRetryLater(await POST(await post("/api/v1/agent-auth/approve", {
      agentName: "test agent",
      scope: ["read.campaigns"],
      redirectUri: "https://example.test/callback",
    })));
  });
});

// ─── AI generations ─────────────────────────────────────────────────────────

describe("AI generation limits when the subscriptions cannot be read", () => {
  it("POST /api/v1/ai/generate answers 503, not the free plan's limit", async () => {
    reads.subscriptions = fails;
    const { POST } = await import("../../ai/generate/route");
    await expectRetryLater(await POST(await post("/api/v1/ai/generate", { businessType: "cafe" })));
  });

  it("POST /api/v1/ai/generate still generates when the read works", async () => {
    const { POST } = await import("../../ai/generate/route");
    expect((await POST(await post("/api/v1/ai/generate", { businessType: "cafe" }))).status).toBe(200);
  });

  it("POST /api/v1/ai/quick-start answers 503, not the free plan's limit", async () => {
    reads.subscriptions = fails;
    const { POST } = await import("../../ai/quick-start/route");
    await expectRetryLater(await POST(await post("/api/v1/ai/quick-start", { businessType: "cafe" })));
  });

  // recommend, campaign-agent and quick-start all gate through enforceAiLimit.
  it("enforceAiLimit answers 503 rather than letting the call through", async () => {
    reads.subscriptions = fails;
    const { enforceAiLimit } = await import("../../ai/_enforce-ai-limit");
    const refused = await enforceAiLimit({ id: OWNER, email: `${OWNER}@example.test`, role: "business", businessId: BIZ });
    expect(refused).not.toBeNull();
    await expectRetryLater(refused as Response);
  });

  it("enforceAiLimit lets a Pro business through when the read works", async () => {
    const { enforceAiLimit } = await import("../../ai/_enforce-ai-limit");
    expect(await enforceAiLimit({ id: OWNER, email: `${OWNER}@example.test`, role: "business", businessId: BIZ })).toBeNull();
  });
});

// ─── POST /api/v1/campaigns ─────────────────────────────────────────────────

describe("POST /api/v1/campaigns when the subscriptions cannot be read", () => {
  // BIZ already runs one active campaign: the free plan's limit, well under Professional's.
  const newCampaign = {
    businessId: BIZ,
    name: "Second plan reads campaign",
    description: "Post a story about your visit.",
    actions: ["ig_st"],
    discountValue: 10,
    discountType: "pct",
  };

  it("answers 503, not the free plan's campaign limit", async () => {
    reads.businessCampaigns = () => [campaignRow()];
    reads.subscriptions = fails;
    const { POST } = await import("../../campaigns/route");
    await expectRetryLater(await POST(await post("/api/v1/campaigns", newCampaign)));
  });

  it("still creates the campaign for a Pro business when the read works", async () => {
    reads.businessCampaigns = () => [campaignRow()];
    const { POST } = await import("../../campaigns/route");
    expect((await POST(await post("/api/v1/campaigns", newCampaign))).status).toBe(201);
  });
});

// ─── POST /api/v1/submissions/review ────────────────────────────────────────

describe("POST /api/v1/submissions/review when the subscriptions cannot be read", () => {
  it("answers 503 to an approval and leaves the submission pending", async () => {
    reads.campaign = () => [campaignRow()];
    reads.submissions = () => [storedSubmissionRow()];
    reads.subscriptions = fails;
    const { POST } = await import("../../submissions/review/route");
    await expectRetryLater(await POST(await post("/api/v1/submissions/review", { submissionId: STORED, decision: "approve" })));

    const { getSubmissionById } = await import("@/lib/submissions");
    expect(getSubmissionById(STORED)?.status).toBe("pending");
  });
});

// ─── GET /api/v1/cron/campaign-sweeps ───────────────────────────────────────

describe("GET /api/v1/cron/campaign-sweeps when the subscriptions cannot be read", () => {
  // BIZ (Professional) runs two active campaigns, one more than the free plan allows.
  const twoActive = () => [
    { id: `${CAMPAIGN}_new`, business_id: BIZ },
    { id: `${CAMPAIGN}_old`, business_id: BIZ },
  ];

  it("pauses no campaign and answers 503, so the run shows it did not finish", async () => {
    reads.activeCampaigns = twoActive;
    reads.subscriptions = fails;
    const res = await sweep();
    expect(pauses()).toHaveLength(0);
    await expectRetryLater(res);
  });

  it("leaves a Pro business's campaigns running when the read works", async () => {
    reads.activeCampaigns = twoActive;
    const res = await sweep();
    expect(res.status).toBe(200);
    expect(pauses()).toHaveLength(0);
  });

  it("still pauses a free business's campaigns over its limit when the read works", async () => {
    reads.activeCampaigns = () => [
      { id: `${CAMPAIGN}_free_new`, business_id: FREE_BIZ },
      { id: `${CAMPAIGN}_free_old`, business_id: FREE_BIZ },
    ];
    const res = await sweep();
    expect(res.status).toBe(200);
    expect(pauses()).toHaveLength(1);
    expect(pauses()[0][1]).toEqual([[`${CAMPAIGN}_free_old`]]);
  });
});

// ─── POST /api/v1/drip ──────────────────────────────────────────────────────

describe("POST /api/v1/drip and the day-14 upgrade email", () => {
  it("is not sent to a Professional business on a new instance", async () => {
    reads.subscriptions = proSubscriptionSlowly;
    reads.users = () => [ownerUserRow()];
    reads.dripSends = firstThreeSent(ownerUserRow().id);
    expect((await drip()).status).toBe(200);
    expect(sentSubjects()).not.toContain(UPGRADE_SUBJECT);
  });

  it("is still sent to a free business", async () => {
    reads.users = () => [ownerUserRow(FREE_BIZ)];
    reads.dripSends = firstThreeSent(ownerUserRow(FREE_BIZ).id);
    expect((await drip()).status).toBe(200);
    expect(sentSubjects()).toEqual([UPGRADE_SUBJECT]);
  });

  it("answers 503 and sends nothing when the subscriptions cannot be read", async () => {
    reads.users = () => [ownerUserRow()];
    reads.dripSends = firstThreeSent(ownerUserRow().id);
    reads.subscriptions = fails;
    const res = await drip();
    expect(emailSend).not.toHaveBeenCalled();
    await expectRetryLater(res);
  });
});

// ─── GET /api/v1/admin/founder-overview ─────────────────────────────────────

describe("GET /api/v1/admin/founder-overview", () => {
  it("counts the stored subscriptions on a new instance", async () => {
    reads.subscriptions = proSubscriptionSlowly;
    const res = await founderOverview();
    expect(res.status).toBe(200);
    const data = (await res.json()).data;
    expect(data.mrr.current).toBe(79);
    expect(data.planMix.professional).toBe(1);
  });

  it("answers 503 when the subscriptions cannot be read, not $0 of revenue", async () => {
    reads.subscriptions = fails;
    await expectRetryLater(await founderOverview());
  });
});

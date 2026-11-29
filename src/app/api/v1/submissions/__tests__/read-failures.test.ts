/**
 * GET /api/v1/submissions, POST /api/v1/submissions and
 * POST /api/v1/submissions/review when the database cannot be read.
 *
 * These routes read campaigns and the stored submissions, on a new instance
 * from Postgres. A read that failed is not an answer. The route says "retry"
 * (503 with Retry-After), not "not yours" (403), "not found" (404), or a list
 * that leaves out what could not be read. The next request reads again.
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

import { GET, POST } from "../route";
import { POST as REVIEW } from "../review/route";
import { signJWT } from "@/lib/auth";
import { generateCsrfToken } from "@/lib/security/csrf";
import { createApiKey } from "@/lib/auth/api-keys";
import { campaignManager } from "@/lib/campaign-state-machine";
import { __resetCampaignHydrationForTests } from "@/lib/campaign-state-machine/persist";
import { clearStore as clearSubmissions } from "@/lib/submissions";

const BIZ = "biz_test_reads";
const OWNER = "usr_test_reads_owner";
const CAMPAIGN = "camp_test_reads";
const STORED = "sub_test_reads_stored";

// ─── The database ───────────────────────────────────────────────────────────

type Read = () => unknown[] | Promise<unknown[]>;

/** What each read returns (or throws); any other query finds nothing. */
let reads: { campaign?: Read; businessCampaigns?: Read; submissions?: Read };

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
function campaignRow() {
  return {
    id: CAMPAIGN,
    business_id: BIZ,
    name: "Reads test campaign",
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
    user_id: "usr_test_reads_customer",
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

// ─── Requests ───────────────────────────────────────────────────────────────

let ip = 0;

function token(claims: { sub: string; role: string; businessId: string | null }): string {
  return signJWT({ ...claims, email: `${claims.sub}@example.test`, type: "access" });
}

const ownerToken = () => token({ sub: OWNER, role: "business", businessId: BIZ });

async function list(query: string, bearer = ownerToken()): Promise<Response> {
  ip += 1;
  return GET(
    new NextRequest(`http://localhost/api/v1/submissions${query}`, {
      headers: { authorization: `Bearer ${bearer}`, "x-nf-client-connection-ip": `10.6.0.${ip}` },
    }),
  );
}

async function review(submissionId: string): Promise<Response> {
  ip += 1;
  return REVIEW(
    new NextRequest("http://localhost/api/v1/submissions/review", {
      method: "POST",
      headers: {
        authorization: `Bearer ${ownerToken()}`,
        "x-csrf-token": generateCsrfToken(OWNER),
        "content-type": "application/json",
        "x-nf-client-connection-ip": `10.6.1.${ip}`,
      },
      body: JSON.stringify({ submissionId, decision: "reject", note: "Test note" }),
    }),
  );
}

const proof = {
  campaignId: CAMPAIGN,
  actionId: "ig_st",
  proofUrl: "https://example.test/proof/story-2",
  proofType: "url",
};

async function submitWithKey(): Promise<Response> {
  ip += 1;
  const key = createApiKey({ businessId: BIZ, agentName: "test agent", permissions: ["read", "write"] }).plaintext;
  return POST(
    new NextRequest("http://localhost/api/v1/submissions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key, "x-nf-client-connection-ip": `10.6.2.${ip}` },
      body: JSON.stringify({ ...proof, customerEmail: "pat.sample@example.test" }),
    }),
  );
}

async function submitSignedIn(): Promise<Response> {
  ip += 1;
  const influencer = "usr_test_reads_influencer";
  return POST(
    new NextRequest("http://localhost/api/v1/submissions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token({ sub: influencer, role: "influencer", businessId: null })}`,
        "x-csrf-token": generateCsrfToken(influencer),
        "content-type": "application/json",
        "x-nf-client-connection-ip": `10.6.3.${ip}`,
      },
      body: JSON.stringify(proof),
    }),
  );
}

async function expectRetryLater(res: Response): Promise<void> {
  expect(res.status).toBe(503);
  expect((await res.json()).error.code).toBe("SERVICE_UNAVAILABLE");
  expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
}

async function listedIds(res: Response): Promise<string[]> {
  expect(res.status).toBe(200);
  return ((await res.json()).data.submissions as { id: string }[]).map((s) => s.id);
}

beforeEach(() => {
  dbQuery.mockReset();
  dbQuery.mockImplementation(fakeQuery);
  reads = { campaign: () => [], businessCampaigns: () => [], submissions: () => [] };
  // A new instance: nothing in memory, nothing loaded yet.
  campaignManager._reset();
  __resetCampaignHydrationForTests();
  clearSubmissions();
});

afterEach(() => {
  vi.useRealTimers();
});

/** How many times each read has gone to the database. */
const readsOf = (table: RegExp) =>
  dbQuery.mock.calls.filter(([sql]) => /^\s*select/i.test(String(sql)) && table.test(String(sql))).length;

/** Past the Retry-After a failed read set (5 seconds). */
function afterRetryAfter(): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 5_000);
}

// ─── GET /api/v1/submissions ────────────────────────────────────────────────

describe("GET /api/v1/submissions when a read fails", () => {
  it("answers 503 with Retry-After when the named campaign cannot be read, not 403", async () => {
    reads.campaign = fails;
    await expectRetryLater(await list(`?campaignId=${CAMPAIGN}`));
  });

  it("still answers 403 when the read works and finds no such campaign", async () => {
    const res = await list(`?campaignId=${CAMPAIGN}`);
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("TENANT_ACCESS_DENIED");
  });

  it("answers 503 when the business's campaigns cannot be read, not an empty list", async () => {
    reads.businessCampaigns = fails;
    reads.submissions = () => [storedSubmissionRow()];
    await expectRetryLater(await list(""));
  });

  it("reads the business's campaigns again once Retry-After has passed", async () => {
    reads.businessCampaigns = fails;
    reads.submissions = () => [storedSubmissionRow()];
    await list("");

    reads.businessCampaigns = () => [campaignRow()];
    afterRetryAfter();
    expect(await listedIds(await list(""))).toEqual([STORED]);
  });

  it("does not read the business's campaigns again before Retry-After has passed", async () => {
    reads.businessCampaigns = fails;
    await list("");
    reads.businessCampaigns = () => [campaignRow()];

    await expectRetryLater(await list(""));
    expect(readsOf(/where business_id = /i)).toBe(1);
  });

  it.each([
    ["the founder", { sub: "usr_test_reads_founder", role: "admin", businessId: null }],
    ["an influencer", { sub: "usr_test_reads_influencer", role: "influencer", businessId: null }],
  ])("answers 503 when %s narrows to a business whose campaigns cannot be read", async (_who, claims) => {
    reads.businessCampaigns = fails;
    await expectRetryLater(await list(`?businessId=${BIZ}`, token(claims)));
  });

  it("answers 503 when the stored submissions cannot be read, not a list without them", async () => {
    reads.businessCampaigns = () => [campaignRow()];
    reads.submissions = fails;
    await expectRetryLater(await list(""));
  });

  it("reads the stored submissions again once Retry-After has passed", async () => {
    reads.businessCampaigns = () => [campaignRow()];
    reads.submissions = fails;
    await list("");

    reads.submissions = () => [storedSubmissionRow()];
    afterRetryAfter();
    expect(await listedIds(await list(""))).toEqual([STORED]);
  });

  it("does not read the stored submissions again before Retry-After has passed", async () => {
    reads.businessCampaigns = () => [campaignRow()];
    reads.submissions = fails;
    await list("");
    reads.submissions = () => [storedSubmissionRow()];

    await expectRetryLater(await list(""));
    expect(readsOf(/from campaign_submissions_v2/i)).toBe(1);
  });
});

// ─── POST /api/v1/submissions/review ────────────────────────────────────────

describe("POST /api/v1/submissions/review when a read fails", () => {
  it("answers 503 with Retry-After when the submission's campaign cannot be read, not 404", async () => {
    reads.submissions = () => [storedSubmissionRow()];
    reads.campaign = fails;
    await expectRetryLater(await review(STORED));
  });

  it("still answers 404 when the read works and finds no such campaign", async () => {
    reads.submissions = () => [storedSubmissionRow()];
    const res = await review(STORED);
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe("NOT_FOUND");
  });

  it("answers 503 when the stored submissions cannot be read, not 404", async () => {
    reads.campaign = () => [campaignRow()];
    reads.submissions = fails;
    await expectRetryLater(await review(STORED));
  });

  it("still answers 404 when the read works and finds no such submission", async () => {
    reads.campaign = () => [campaignRow()];
    const res = await review("sub_test_reads_missing");
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe("NOT_FOUND");
  });
});

// ─── POST /api/v1/submissions ───────────────────────────────────────────────

describe("POST /api/v1/submissions when the stored submissions cannot be read", () => {
  // The one-per-action duplicate rule needs them, so the route cannot say yes.
  it("answers 503 to an API key", async () => {
    reads.campaign = () => [campaignRow()];
    reads.submissions = fails;
    await expectRetryLater(await submitWithKey());
  });

  it("answers 503 to a signed-in account", async () => {
    reads.campaign = () => [campaignRow()];
    reads.submissions = fails;
    await expectRetryLater(await submitSignedIn());
  });

  it("still files the proof when the read works", async () => {
    reads.campaign = () => [campaignRow()];
    expect((await submitWithKey()).status).toBe(201);
  });
});

describe("POST /api/v1/submissions when the campaign cannot be read", () => {
  // A signed-in proof is checked against its campaign, as a key's and the public form's are.
  it("answers 503 to a signed-in account, not 404 and not 201", async () => {
    reads.campaign = fails;
    await expectRetryLater(await submitSignedIn());
  });
});

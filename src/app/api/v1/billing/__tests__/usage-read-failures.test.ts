/**
 * The plan limits that count this month's usage, on a new instance.
 *
 * Completions and AI generations are counted per business per month in
 * memory and in `monthly_usage` in Postgres. A new instance starts every
 * counter at 0 and has to read the stored count before a limit check means
 * anything. The check used to start that read and not wait for it, and a
 * failed read left the counter at 0, so a business at its limit got through.
 * A gate now waits for the read and, if it failed, says "retry" (503 with
 * Retry-After), not "you have used 0".
 *
 * Each test starts on a new instance (vi.resetModules). Only the database and
 * monitoring are faked. The business has no subscription, so it is on the
 * free plan: 3 AI generations and 50 completions a month. All ids, names and
 * emails here are made up.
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

const BIZ = "biz_test_usage_reads";
const OWNER = "usr_test_usage_reads_owner";
const CAMPAIGN = "camp_test_usage_reads";
const STORED = "sub_test_usage_reads_stored";
const FREE_AI = 3;
const FREE_COMPLETIONS = 50;

// ─── The database ───────────────────────────────────────────────────────────

type Read = () => unknown[] | Promise<unknown[]>;

/** What each read returns (or throws); any other query finds nothing. */
let reads: { usage: Read; campaign: Read; submissions: Read };

const fails: Read = () => {
  throw new Error("connection terminated");
};

/** This month's stored usage, read as slowly as a real database answers. */
const storedUsage = (row: { ai_generations: number; completions: number }): Read => () =>
  new Promise((resolve) => setTimeout(() => resolve([row]), 20));

async function fakeQuery(sql: string) {
  const s = sql.replace(/\s+/g, " ").trim();
  let read: Read | undefined;
  if (/^select/i.test(s)) {
    if (/from monthly_usage/i.test(s)) read = reads.usage;
    else if (/from launched_campaign_state where id = /i.test(s)) read = reads.campaign;
    else if (/from campaign_submissions_v2/i.test(s)) read = reads.submissions;
  }
  const rows = read ? await read() : [];
  return { rows, rowCount: rows.length, duration: 0 };
}

/** How many times this month's usage has been read. */
const usageReads = () =>
  dbQuery.mock.calls.filter(([sql]) => /^\s*select/i.test(String(sql)) && /from monthly_usage/i.test(String(sql))).length;

/** BIZ's active campaign, as `launched_campaign_state` holds it. */
function campaignRow() {
  return {
    id: CAMPAIGN,
    business_id: BIZ,
    name: "Usage reads test campaign",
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
    user_id: "usr_test_usage_reads_customer",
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

async function post(path: string, body: unknown): Promise<NextRequest> {
  const { signJWT } = await import("@/lib/auth");
  const { generateCsrfToken } = await import("@/lib/security/csrf");
  ip += 1;
  const token = signJWT({ sub: OWNER, role: "business", email: `${OWNER}@example.test`, businessId: BIZ, type: "access" });
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "x-csrf-token": generateCsrfToken(OWNER),
      "content-type": "application/json",
      "x-nf-client-connection-ip": `10.9.0.${ip}`,
    },
    body: JSON.stringify(body),
  });
}

const owner = { id: OWNER, email: `${OWNER}@example.test`, role: "business", businessId: BIZ };

async function generate(): Promise<Response> {
  const { POST } = await import("../../ai/generate/route");
  return POST(await post("/api/v1/ai/generate", { businessType: "cafe" }));
}

async function enforce(): Promise<Response | null> {
  const { enforceAiLimit } = await import("../../ai/_enforce-ai-limit");
  return enforceAiLimit(owner);
}

async function approve(): Promise<Response> {
  const { POST } = await import("../../submissions/review/route");
  return POST(await post("/api/v1/submissions/review", { submissionId: STORED, decision: "approve" }));
}

async function usage(): Promise<Response> {
  const { POST } = await import("../route");
  return POST(await post("/api/v1/billing", { action: "get_usage", businessId: BIZ }));
}

async function expectRetryLater(res: Response): Promise<void> {
  expect(res.status).toBe(503);
  expect((await res.json()).error.code).toBe("SERVICE_UNAVAILABLE");
  expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
}

async function expectPlanLimit(res: Response): Promise<void> {
  expect(res.status).toBe(403);
  expect((await res.json()).error.code).toBe("PLAN_LIMIT_EXCEEDED");
}

/** Past the Retry-After a failed read set (5 seconds). */
function afterRetryAfter(): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 5_000);
}

beforeEach(() => {
  dbQuery.mockReset();
  dbQuery.mockImplementation(fakeQuery);
  reads = {
    usage: () => [],
    campaign: () => [campaignRow()],
    submissions: () => [storedSubmissionRow()],
  };
  // A new instance: every store empty, every warm-up read still to run.
  vi.resetModules();
});

afterEach(() => {
  vi.useRealTimers();
});

// ─── AI generations ─────────────────────────────────────────────────────────

describe("the AI generation limit on a new instance", () => {
  it("POST /api/v1/ai/generate refuses a business that has used its month's generations", async () => {
    reads.usage = storedUsage({ ai_generations: FREE_AI, completions: 0 });
    await expectPlanLimit(await generate());
  });

  it("POST /api/v1/ai/generate answers 503 when the usage cannot be read, not \"0 used\"", async () => {
    reads.usage = fails;
    await expectRetryLater(await generate());
  });

  it("POST /api/v1/ai/generate still generates for a business under its limit", async () => {
    reads.usage = storedUsage({ ai_generations: FREE_AI - 1, completions: 0 });
    expect((await generate()).status).toBe(200);
  });

  // recommend, campaign-agent and quick-start all gate through enforceAiLimit.
  it("enforceAiLimit refuses a business that has used its month's generations", async () => {
    reads.usage = storedUsage({ ai_generations: FREE_AI, completions: 0 });
    const refused = await enforce();
    expect(refused).not.toBeNull();
    await expectPlanLimit(refused as Response);
  });

  it("enforceAiLimit answers 503 when the usage cannot be read, rather than letting the call through", async () => {
    reads.usage = fails;
    const refused = await enforce();
    expect(refused).not.toBeNull();
    await expectRetryLater(refused as Response);
  });

  it("enforceAiLimit lets a business under its limit through", async () => {
    reads.usage = storedUsage({ ai_generations: FREE_AI - 1, completions: 0 });
    expect(await enforce()).toBeNull();
  });
});

// ─── Completions ────────────────────────────────────────────────────────────

describe("the completion limit on a new instance", () => {
  it("POST /api/v1/submissions/review refuses an approval past the month's completions", async () => {
    reads.usage = storedUsage({ ai_generations: 0, completions: FREE_COMPLETIONS });
    await expectPlanLimit(await approve());
    const { getSubmissionById } = await import("@/lib/submissions");
    expect(getSubmissionById(STORED)?.status).toBe("pending");
  });

  it("POST /api/v1/submissions/review answers 503 when the usage cannot be read, and leaves the submission pending", async () => {
    reads.usage = fails;
    await expectRetryLater(await approve());
    const { getSubmissionById } = await import("@/lib/submissions");
    expect(getSubmissionById(STORED)?.status).toBe("pending");
  });

  it("POST /api/v1/submissions/review still approves under the limit", async () => {
    reads.usage = storedUsage({ ai_generations: 0, completions: FREE_COMPLETIONS - 1 });
    expect((await approve()).status).toBe(200);
  });
});

// ─── POST /api/v1/billing get_usage ─────────────────────────────────────────

describe("billing get_usage on a new instance", () => {
  it("shows the stored usage, not 0", async () => {
    reads.usage = storedUsage({ ai_generations: 2, completions: 7 });
    const res = await usage();
    expect(res.status).toBe(200);
    const data = (await res.json()).data;
    expect(data.usage.aiGenerations.used).toBe(2);
    expect(data.usage.completions.used).toBe(7);
  });

  it("answers 503 when the usage cannot be read", async () => {
    reads.usage = fails;
    await expectRetryLater(await usage());
  });
});

// ─── Reading again ──────────────────────────────────────────────────────────

describe("after a failed read of the usage", () => {
  it("does not read it again before Retry-After has passed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); // both calls inside the 5 s, however slow the run
    reads.usage = fails;
    await generate();
    reads.usage = storedUsage({ ai_generations: 0, completions: 0 });

    await expectRetryLater(await generate());
    expect(usageReads()).toBe(1);
  });

  it("reads it again once Retry-After has passed", async () => {
    reads.usage = fails;
    await generate();

    reads.usage = storedUsage({ ai_generations: FREE_AI, completions: 0 });
    afterRetryAfter();
    await expectPlanLimit(await generate());
  });

  it("reads it again after a read that threw at once, rather than keeping that failure", async () => {
    // A database client can throw before it returns a promise. That failure
    // must be dropped like any other, not kept as this month's answer.
    dbQuery.mockImplementation((sql: string) => {
      if (/from monthly_usage/i.test(sql)) throw new Error("connection is closed");
      return fakeQuery(sql);
    });
    await expectRetryLater(await generate());

    dbQuery.mockImplementation(fakeQuery);
    reads.usage = storedUsage({ ai_generations: FREE_AI, completions: 0 });
    afterRetryAfter();
    await expectPlanLimit(await generate());
  });
});

// ─── One read per business per month ────────────────────────────────────────

describe("the usage read", () => {
  it("is shared by requests that arrive together, and kept for the rest of the month", async () => {
    reads.usage = storedUsage({ ai_generations: 1, completions: 0 });
    const [a, b] = await Promise.all([enforce(), enforce()]);
    expect(a).toBeNull();
    expect(b).toBeNull();
    expect(await enforce()).toBeNull();
    expect(usageReads()).toBe(1);
  });

  it("keeps what this instance counted while the read was in flight", async () => {
    reads.usage = storedUsage({ ai_generations: 0, completions: 0 });
    const { ensureUsageLoaded, recordAiGeneration, checkAiGenerationLimit } = await import("@/lib/billing/enforcement");
    const loading = ensureUsageLoaded(BIZ);
    recordAiGeneration(BIZ);
    expect(await loading).toBe(true);
    expect(checkAiGenerationLimit(BIZ, "free").current).toBe(1);
  });

  it("is made again for a new month", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 10, 30, 12));
    reads.usage = storedUsage({ ai_generations: 0, completions: 0 });
    expect(await enforce()).toBeNull();

    vi.setSystemTime(new Date(2026, 11, 1, 12));
    reads.usage = storedUsage({ ai_generations: FREE_AI, completions: 0 });
    await expectPlanLimit((await enforce()) as Response);
    expect(usageReads()).toBe(2);
  });
});

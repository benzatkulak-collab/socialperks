/**
 * POST /api/v1/submissions/review answers an approval only once the
 * campaign's row in launched_campaign_state carries the new completion count
 * (and, at the campaign's limit, its end), on production's path (Postgres,
 * no in-memory store).
 *
 * Other instances check submissions against that row. On Netlify a write
 * still running when the answer is sent may never reach Postgres, and a
 * campaign that reached its limit would keep taking submissions elsewhere.
 *
 * Only the database is faked: the row's write waits on a promise each test
 * releases. All ids, names and emails here are made up.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

// Answers from the start, so the reads modules make as they load (submissions,
// subscriptions) find nothing rather than fail. A failed subscriptions read
// makes routes answer "retry" for a while.
const { dbQuery } = vi.hoisted(() => ({ dbQuery: vi.fn(async () => ({ rows: [], rowCount: 0, duration: 0 })) }));

vi.mock("@/lib/db/connection", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db/connection")>();
  // A configured database, with no in-memory stand-in: every read and write goes to it.
  return { ...real, db: { query: (...args: unknown[]) => dbQuery(...args) }, getInMemoryStore: () => null };
});
vi.mock("@/lib/monitoring", () => ({ captureError: vi.fn() }));

import { POST } from "../route";
import { signJWT } from "@/lib/auth";
import { generateCsrfToken } from "@/lib/security/csrf";
import { campaignManager } from "@/lib/campaign-state-machine";
import { createSubmission, clearStore as clearSubmissions } from "@/lib/submissions";
import { clearStore as clearWallets } from "@/lib/perk-wallet";
import { _resetUsage } from "@/lib/billing/enforcement";
import { emailProvider } from "@/lib/email";

const BIZ = "biz_test_reviewer";
const OWNER = "usr_test_reviewer_owner";
const CAMPAIGN = "camp_test_reviewed";
const CUSTOMER = "usr_test_reviewed_customer";

/** Where each value sits in persistLifecycle's INSERT parameters. */
const COL = { id: 0, state: 6, completions: 12 } as const;

let ip = 0;

/**
 * Every query finds nothing, except that a write of launched_campaign_state
 * waits until `release()` is called. `writes` holds each write's parameters.
 */
function holdCampaignWrites(): { writes: unknown[][]; release: () => void } {
  const writes: unknown[][] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  dbQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
    if (/^\s*insert into launched_campaign_state\b/i.test(sql)) {
      writes.push(params ?? []);
      await held;
    }
    return { rows: [], rowCount: 0, duration: 0 };
  });
  return { writes, release };
}

const pause = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs a request while its campaign write is held, and reports whether the
 * route answered before the write was released.
 */
async function answerWhileWriteHeld(
  send: () => Promise<Response>,
): Promise<{ answeredBeforeWrite: boolean; res: Response; writes: unknown[][] }> {
  const { writes, release } = holdCampaignWrites();
  let answered = false;
  const pending = send().then((res) => {
    answered = true;
    return res;
  });
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  // The write has started and is held. Give the route time to answer anyway.
  await pause();
  const answeredBeforeWrite = answered;
  release();
  return { answeredBeforeWrite, res: await pending, writes };
}

function approve(submissionId: string): Promise<Response> {
  ip += 1;
  const token = signJWT({
    sub: OWNER,
    role: "business",
    email: `${OWNER}@example.test`,
    businessId: BIZ,
    type: "access",
  });
  return POST(
    new NextRequest("http://localhost/api/v1/submissions/review", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "x-csrf-token": generateCsrfToken(OWNER),
        "content-type": "application/json",
        "x-nf-client-connection-ip": `10.9.2.${ip}`,
      },
      body: JSON.stringify({ submissionId, decision: "approve" }),
    }),
  );
}

/** An active campaign this instance holds, with one pending submission on it. */
function campaignWithSubmission(maxCompletions: number | null): string {
  campaignManager.launch(CAMPAIGN, BIZ, {
    name: "Test campaign under review",
    budgetAllocated: 10,
    budgetType: "pct",
    maxCompletions,
    expiresInDays: 30,
    actions: ["ig_st"],
  });
  const created = createSubmission(CAMPAIGN, CUSTOMER, "ig_st", "https://example.test/proof", "url", {
    email: "pat.placeholder@example.test",
    name: "Pat Placeholder",
  });
  if (!created.success || !created.data) throw new Error(`fixture submission failed: ${created.error?.message}`);
  return created.data.id;
}

beforeEach(() => {
  campaignManager._reset();
  clearSubmissions();
  clearWallets();
  _resetUsage();
  dbQuery.mockReset();
  dbQuery.mockResolvedValue({ rows: [], rowCount: 0, duration: 0 });
  vi.spyOn(emailProvider, "send").mockResolvedValue({ success: true, messageId: "msg_test" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("POST /api/v1/submissions/review waits for the campaign's completion to be written", () => {
  it("answers an approval only after the row carries the new completion count", async () => {
    const submissionId = campaignWithSubmission(20);

    const { answeredBeforeWrite, res, writes } = await answerWhileWriteHeld(() => approve(submissionId));

    expect(answeredBeforeWrite).toBe(false);
    expect(res.status).toBe(200);
    expect(writes[0][COL.id]).toBe(CAMPAIGN);
    expect(writes[0][COL.completions]).toBe(1);
    expect(writes[0][COL.state]).toBe("active");
  });

  it("answers the approval that reaches the limit only after the row says ended", async () => {
    const submissionId = campaignWithSubmission(1);

    const { answeredBeforeWrite, res, writes } = await answerWhileWriteHeld(() => approve(submissionId));

    expect(answeredBeforeWrite).toBe(false);
    expect(res.status).toBe(200);
    expect(writes[0][COL.completions]).toBe(1);
    expect(writes[0][COL.state]).toBe("ended");
  });
});

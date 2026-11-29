/**
 * POST and PUT /api/v1/campaigns answer only once the campaign's row in
 * launched_campaign_state has been written, on production's path (Postgres,
 * no in-memory store).
 *
 * The other instances know a campaign only from that row: the influencer
 * list, the /c page and the submission checks read it. On Netlify a function
 * can be frozen as soon as its answer is sent, so a write still running then
 * may never reach Postgres. A launch would then be missing elsewhere, and a
 * paused or ended campaign would still be active there.
 *
 * Only the database is faked: the row's write waits on a promise each test
 * releases. All ids and names here are made up.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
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

import { POST, PUT } from "../route";
import { signJWT } from "@/lib/auth";
import { generateCsrfToken } from "@/lib/security/csrf";
import { campaignManager } from "@/lib/campaign-state-machine";
import { clearCampaignStore } from "@/lib/campaign-state-machine/persist";

const BIZ = "biz_test_write";
const OWNER = "usr_test_write_owner";
const CAMPAIGN = "camp_test_write";

/** Where each value sits in persistLifecycle's INSERT parameters. */
const COL = { id: 0, businessId: 1, name: 2, state: 6, budgetAllocated: 7, maxCompletions: 13 } as const;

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

function asOwner(method: "POST" | "PUT", body: Record<string, unknown>): NextRequest {
  ip += 1;
  const token = signJWT({
    sub: OWNER,
    role: "business",
    email: `${OWNER}@example.test`,
    businessId: BIZ,
    type: "access",
  });
  return new NextRequest("http://localhost/api/v1/campaigns", {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "x-csrf-token": generateCsrfToken(OWNER),
      "content-type": "application/json",
      "x-nf-client-connection-ip": `10.9.0.${ip}`,
    },
    body: JSON.stringify(body),
  });
}

/** An active campaign this instance holds (a warm instance). */
function launchHere(): void {
  campaignManager.launch(CAMPAIGN, BIZ, {
    name: "Test campaign to change",
    budgetAllocated: 10,
    budgetType: "pct",
    maxCompletions: 20,
    expiresInDays: 30,
    actions: ["ig_st"],
  });
}

beforeEach(() => {
  campaignManager._reset();
  clearCampaignStore();
  dbQuery.mockReset();
  dbQuery.mockResolvedValue({ rows: [], rowCount: 0, duration: 0 });
});

describe("POST /api/v1/campaigns waits for the launch's row", () => {
  it("answers 201 only after the new campaign's row is written", async () => {
    const { answeredBeforeWrite, res, writes } = await answerWhileWriteHeld(() =>
      POST(
        asOwner("POST", {
          businessId: BIZ,
          name: "Test launch",
          description: "A made-up offer for this test",
          actions: ["ig_st"],
          discountValue: 15,
          discountType: "pct",
        }),
      ),
    );

    expect(answeredBeforeWrite).toBe(false);
    expect(res.status).toBe(201);
    const { campaign } = (await res.json()).data;
    expect(writes[0][COL.id]).toBe(campaign.id);
    expect(writes[0][COL.businessId]).toBe(BIZ);
    expect(writes[0][COL.state]).toBe("active");
    expect(writes[0][COL.name]).toBe("Test launch");
  });
});

describe("PUT /api/v1/campaigns waits for a pause, resume or end to be written", () => {
  beforeEach(launchHere);

  it("pause: answers 200 only after the row says paused", async () => {
    const { answeredBeforeWrite, res, writes } = await answerWhileWriteHeld(() =>
      PUT(asOwner("PUT", { campaignId: CAMPAIGN, action: "pause", reason: "Test pause" })),
    );

    expect(answeredBeforeWrite).toBe(false);
    expect(res.status).toBe(200);
    expect((await res.json()).data.campaign.state).toBe("paused");
    expect(writes[0][COL.id]).toBe(CAMPAIGN);
    expect(writes[0][COL.state]).toBe("paused");
  });

  it("resume: answers 200 only after the row says active", async () => {
    campaignManager.pause(CAMPAIGN, OWNER, "Paused before this test");

    const { answeredBeforeWrite, res, writes } = await answerWhileWriteHeld(() =>
      PUT(asOwner("PUT", { campaignId: CAMPAIGN, action: "resume" })),
    );

    expect(answeredBeforeWrite).toBe(false);
    expect(res.status).toBe(200);
    expect(writes[0][COL.state]).toBe("active");
  });

  it("end: answers 200 only after the row says ended", async () => {
    const { answeredBeforeWrite, res, writes } = await answerWhileWriteHeld(() =>
      PUT(asOwner("PUT", { campaignId: CAMPAIGN, action: "end", reason: "Test end" })),
    );

    expect(answeredBeforeWrite).toBe(false);
    expect(res.status).toBe(200);
    expect(writes[0][COL.state]).toBe("ended");
  });
});

describe("PUT /api/v1/campaigns waits for a field edit to be written", () => {
  beforeEach(launchHere);

  it("answers 200 only after the row carries the new name, reward and limit", async () => {
    const { answeredBeforeWrite, res, writes } = await answerWhileWriteHeld(() =>
      PUT(
        asOwner("PUT", {
          campaignId: CAMPAIGN,
          name: "Test campaign renamed",
          discountValue: 25,
          maxCompletions: 40,
        }),
      ),
    );

    expect(answeredBeforeWrite).toBe(false);
    expect(res.status).toBe(200);
    expect(writes[0][COL.id]).toBe(CAMPAIGN);
    expect(writes[0][COL.name]).toBe("Test campaign renamed");
    expect(writes[0][COL.budgetAllocated]).toBe(25);
    expect(writes[0][COL.maxCompletions]).toBe(40);
  });
});

/**
 * POST /api/v1/admin/campaigns (the founder's force pause, resume or end)
 * answers only once the campaign's row in launched_campaign_state has been
 * written, on production's path (Postgres, no in-memory store).
 *
 * A force-ended campaign must stay ended on every instance. Those instances
 * read the row, and on Netlify a write still running when the answer is sent
 * may never reach Postgres.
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

import { POST } from "../route";
import { signJWT } from "@/lib/auth";
import { campaignManager } from "@/lib/campaign-state-machine";

const BIZ = "biz_test_moderated";
const CAMPAIGN = "camp_test_moderated";
const FOUNDER = "usr_test_founder";

/** Where each value sits in persistLifecycle's INSERT parameters. */
const COL = { id: 0, state: 6 } as const;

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

/** The founder: an admin with no business of their own. */
function asFounder(body: Record<string, unknown>): NextRequest {
  ip += 1;
  const token = signJWT({
    sub: FOUNDER,
    role: "admin",
    email: `${FOUNDER}@example.test`,
    businessId: null,
    type: "access",
  });
  return new NextRequest("http://localhost/api/v1/admin/campaigns", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-nf-client-connection-ip": `10.9.1.${ip}`,
    },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  campaignManager._reset();
  dbQuery.mockReset();
  dbQuery.mockResolvedValue({ rows: [], rowCount: 0, duration: 0 });
  // An active campaign this instance holds (a warm instance).
  campaignManager.launch(CAMPAIGN, BIZ, {
    name: "Test campaign under review",
    budgetAllocated: 10,
    budgetType: "pct",
    maxCompletions: 20,
    expiresInDays: 30,
    actions: ["ig_st"],
  });
});

describe("POST /api/v1/admin/campaigns waits for the override to be written", () => {
  it("force pause: answers 200 only after the row says paused", async () => {
    const { answeredBeforeWrite, res, writes } = await answerWhileWriteHeld(() =>
      POST(asFounder({ campaignId: CAMPAIGN, action: "pause", reason: "Test moderation" })),
    );

    expect(answeredBeforeWrite).toBe(false);
    expect(res.status).toBe(200);
    expect((await res.json()).data.campaign.state).toBe("paused");
    expect(writes[0][COL.id]).toBe(CAMPAIGN);
    expect(writes[0][COL.state]).toBe("paused");
  });

  it("force resume: answers 200 only after the row says active", async () => {
    campaignManager.pause(CAMPAIGN, FOUNDER, "Paused before this test");

    const { answeredBeforeWrite, res, writes } = await answerWhileWriteHeld(() =>
      POST(asFounder({ campaignId: CAMPAIGN, action: "resume" })),
    );

    expect(answeredBeforeWrite).toBe(false);
    expect(res.status).toBe(200);
    expect(writes[0][COL.state]).toBe("active");
  });

  it("force end: answers 200 only after the row says ended", async () => {
    const { answeredBeforeWrite, res, writes } = await answerWhileWriteHeld(() =>
      POST(asFounder({ campaignId: CAMPAIGN, action: "end", reason: "Test moderation" })),
    );

    expect(answeredBeforeWrite).toBe(false);
    expect(res.status).toBe(200);
    expect(writes[0][COL.state]).toBe("ended");
  });
});

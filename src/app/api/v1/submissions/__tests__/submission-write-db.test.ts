/**
 * POST /api/v1/submissions and POST /api/v1/submissions/public answer a new
 * proof only once its row in campaign_submissions_v2 is written, on
 * production's path (Postgres, no in-memory store).
 *
 * The business reviews the proof on whatever instance its console reaches,
 * which reads that row. On Netlify a write still running when the answer is
 * sent may never reach Postgres, and the customer would be told their proof
 * was received when no reviewer will ever see it.
 *
 * Only the database is faked: the row's write waits on a promise each test
 * releases. All ids, names and emails here are made up.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

// Every query answers "no rows" from the start: the stores read Postgres when
// their modules load, and a read that fails there is not tried again at once.
const { dbQuery } = vi.hoisted(() => ({ dbQuery: vi.fn(async () => ({ rows: [], rowCount: 0, duration: 0 })) }));

vi.mock("@/lib/db/connection", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db/connection")>();
  // A configured database, with no in-memory stand-in: every read and write goes to it.
  return { ...real, db: { query: (...args: unknown[]) => dbQuery(...args) }, getInMemoryStore: () => null };
});
vi.mock("@/lib/monitoring", () => ({ captureError: vi.fn() }));

import { POST as submitSignedIn } from "../route";
import { POST as submitPublic } from "../public/route";
import { signJWT } from "@/lib/auth";
import { generateCsrfToken } from "@/lib/security/csrf";
import { campaignManager } from "@/lib/campaign-state-machine";
import { clearStore as clearSubmissions } from "@/lib/submissions";

const BIZ = "biz_test_submission_writes";
const CAMPAIGN = "camp_test_submission_writes";
const CUSTOMER = "usr_test_submission_writer";

/** Where each value sits in persistSubmission's INSERT parameters. */
const COL = { campaignId: 1, actionId: 3, status: 6 } as const;

const ok = { rows: [], rowCount: 0, duration: 0 };

let ip = 0;

/**
 * Every query finds nothing, except that a write of campaign_submissions_v2
 * waits until `release()` is called. `writes` holds each write's parameters.
 */
function holdSubmissionWrites(): { writes: unknown[][]; release: () => void } {
  const writes: unknown[][] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  dbQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
    if (/^\s*insert into campaign_submissions_v2\b/i.test(sql)) {
      writes.push(params ?? []);
      await held;
    }
    return ok;
  });
  return { writes, release };
}

const pause = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs a request while its submission write is held, and reports whether the
 * route answered before the write was released.
 */
async function answerWhileWriteHeld(
  send: () => Promise<Response>,
): Promise<{ answeredBeforeWrite: boolean; res: Response; writes: unknown[][] }> {
  const { writes, release } = holdSubmissionWrites();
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

function post(url: string, body: Record<string, unknown>, signedIn: boolean): NextRequest {
  ip += 1;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-nf-client-connection-ip": `10.9.7.${ip}`,
  };
  if (signedIn) {
    headers.authorization = `Bearer ${signJWT({
      sub: CUSTOMER,
      role: "influencer",
      email: `${CUSTOMER}@example.test`,
      businessId: null,
      type: "access",
    })}`;
    headers["x-csrf-token"] = generateCsrfToken(CUSTOMER);
  }
  return new NextRequest(url, { method: "POST", headers, body: JSON.stringify(body) });
}

const proof = {
  campaignId: CAMPAIGN,
  actionId: "ig_st",
  proofUrl: "https://example.test/proof.png",
  proofType: "screenshot",
};

beforeEach(() => {
  campaignManager._reset();
  clearSubmissions();
  dbQuery.mockReset();
  dbQuery.mockResolvedValue(ok);
  // An active campaign this instance holds, taking the action.
  campaignManager.launch(CAMPAIGN, BIZ, {
    name: "Test campaign taking proofs",
    budgetAllocated: 10,
    budgetType: "pct",
    maxCompletions: 20,
    expiresInDays: 30,
    actions: ["ig_st"],
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a new submission is written before the route answers", () => {
  it("POST /api/v1/submissions answers only after the proof's row is written", async () => {
    const { answeredBeforeWrite, res, writes } = await answerWhileWriteHeld(() =>
      submitSignedIn(post("http://localhost/api/v1/submissions", proof, true)),
    );

    expect(answeredBeforeWrite).toBe(false);
    expect(res.status).toBe(201);
    expect(writes[0][COL.campaignId]).toBe(CAMPAIGN);
    expect(writes[0][COL.actionId]).toBe("ig_st");
    expect(writes[0][COL.status]).toBe("pending");
  });

  it("POST /api/v1/submissions/public answers only after the proof's row is written", async () => {
    const { answeredBeforeWrite, res, writes } = await answerWhileWriteHeld(() =>
      submitPublic(
        post(
          "http://localhost/api/v1/submissions/public",
          { ...proof, email: "pat.placeholder@example.test" },
          false,
        ),
      ),
    );

    expect(answeredBeforeWrite).toBe(false);
    expect(res.status).toBe(201);
    expect(writes[0][COL.campaignId]).toBe(CAMPAIGN);
    expect(writes[0][COL.status]).toBe("pending");
  });
});

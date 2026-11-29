/**
 * POST /api/v1/submissions/review answers an approval only once the
 * business's monthly_usage row counts the completion, on production's path
 * (Postgres, no in-memory store).
 *
 * The plan's monthly completion limit is checked against that row on every
 * other instance and after a cold start. On Netlify a write still running
 * when the answer is sent may never reach Postgres, and the approval would
 * never count against the limit.
 *
 * Only the database is faked: the usage write waits on a promise each test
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

import { POST } from "../route";
import { signJWT } from "@/lib/auth";
import { generateCsrfToken } from "@/lib/security/csrf";
import { campaignManager } from "@/lib/campaign-state-machine";
import { createSubmission, clearStore as clearSubmissions } from "@/lib/submissions";
import { clearStore as clearWallets } from "@/lib/perk-wallet";
import { _resetUsage } from "@/lib/billing/enforcement";
import { emailProvider } from "@/lib/email";

const BIZ = "biz_test_usage_reviewer";
const OWNER = "usr_test_usage_reviewer_owner";
const CAMPAIGN = "camp_test_usage_reviewed";
const CUSTOMER = "usr_test_usage_reviewed_customer";

const ok = { rows: [], rowCount: 0, duration: 0 };

let ip = 0;

/**
 * Every query finds nothing, except that a write of monthly_usage waits until
 * `release()` is called. `writes` holds each write's SQL and parameters.
 */
function holdUsageWrites(): { writes: Array<{ sql: string; params: unknown[] }>; release: () => void } {
  const writes: Array<{ sql: string; params: unknown[] }> = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  dbQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
    if (/^\s*insert into monthly_usage\b/i.test(sql)) {
      writes.push({ sql, params: params ?? [] });
      await held;
    }
    return ok;
  });
  return { writes, release };
}

const pause = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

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
        "x-nf-client-connection-ip": `10.9.5.${ip}`,
      },
      body: JSON.stringify({ submissionId, decision: "approve" }),
    }),
  );
}

/** An active campaign this instance holds, with one pending submission on it. */
function campaignWithSubmission(): string {
  campaignManager.launch(CAMPAIGN, BIZ, {
    name: "Test campaign under review",
    budgetAllocated: 10,
    budgetType: "pct",
    maxCompletions: 20,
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
  dbQuery.mockResolvedValue(ok);
  vi.spyOn(emailProvider, "send").mockResolvedValue({ success: true, messageId: "msg_test" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("POST /api/v1/submissions/review waits for the completion to be counted", () => {
  it("answers an approval only after monthly_usage counts the completion", async () => {
    const submissionId = campaignWithSubmission();
    const { writes, release } = holdUsageWrites();
    let answered = false;
    const pending = approve(submissionId).then((res) => {
      answered = true;
      return res;
    });
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    // The write has started and is held. Give the route time to answer anyway.
    await pause();
    const answeredBeforeWrite = answered;
    release();
    const res = await pending;

    expect(answeredBeforeWrite).toBe(false);
    expect(res.status).toBe(200);
    expect(writes[0].sql).toMatch(/completions/);
    expect(writes[0].params[0]).toBe(BIZ);
  });
});

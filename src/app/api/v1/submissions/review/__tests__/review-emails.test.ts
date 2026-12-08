/**
 * POST /api/v1/submissions/review sends the customer's approval or rejection
 * email before it answers, and reports one that is not sent.
 *
 * The approval email carries the customer's perk link: they have no account,
 * so it is the only way they see their reward. The route used to start the
 * send and answer without waiting. On Netlify, work left running after the
 * answer can be cut off when the function is frozen, and a send the provider
 * refused (it answers success: false, never throws) was not even logged.
 *
 * Only the database is faked, as in review-completion-write-db.test.ts. All
 * ids, names and emails here are made up.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const { dbQuery } = vi.hoisted(() => ({ dbQuery: vi.fn(async () => ({ rows: [], rowCount: 0, duration: 0 })) }));

vi.mock("@/lib/db/connection", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db/connection")>();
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
import { emailProvider, type SendResult } from "@/lib/email";
import { captureError } from "@/lib/monitoring";

const BIZ = "biz_test_email_reviewer";
const OWNER = "usr_test_email_reviewer_owner";
const CAMPAIGN = "camp_test_email_reviewed";
const CUSTOMER = "usr_test_email_reviewed_customer";
const CUSTOMER_EMAIL = "pat.placeholder@example.test";

let ip = 0;

function review(submissionId: string, decision: "approve" | "reject"): Promise<Response> {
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
        "x-nf-client-connection-ip": `10.9.3.${ip}`,
      },
      body: JSON.stringify({ submissionId, decision, note: "Made-up note" }),
    }),
  );
}

/** An active campaign this instance holds, with one pending submission on it. */
function campaignWithSubmission(): string {
  campaignManager.launch(CAMPAIGN, BIZ, {
    name: "Made-up campaign under review",
    budgetAllocated: 10,
    budgetType: "pct",
    maxCompletions: 20,
    expiresInDays: 30,
    actions: ["ig_st"],
  });
  const created = createSubmission(CAMPAIGN, CUSTOMER, "ig_st", "https://example.test/proof", "url", {
    email: CUSTOMER_EMAIL,
    name: "Pat Placeholder",
  });
  if (!created.success || !created.data) throw new Error(`fixture submission failed: ${created.error?.message}`);
  return created.data.id;
}

const pause = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  campaignManager._reset();
  clearSubmissions();
  clearWallets();
  _resetUsage();
  dbQuery.mockReset();
  dbQuery.mockResolvedValue({ rows: [], rowCount: 0, duration: 0 });
  vi.mocked(captureError).mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("POST /api/v1/submissions/review sends the customer's email before it answers", () => {
  it.each([
    { decision: "approve", what: "an approval" },
    { decision: "reject", what: "a rejection" },
  ] as const)("$what answers only after its email is sent", async ({ decision }) => {
    let release!: () => void;
    const held = new Promise<SendResult>((resolve) => {
      release = () => resolve({ success: true, messageId: "msg_madeup" });
    });
    const send = vi.spyOn(emailProvider, "send").mockReturnValue(held);
    const submissionId = campaignWithSubmission();

    let answered = false;
    const pending = review(submissionId, decision).then((res) => {
      answered = true;
      return res;
    });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    // The send has started and is held. Give the route time to answer anyway.
    await pause();
    const answeredBeforeSent = answered;
    release();
    const res = await pending;

    expect(answeredBeforeSent).toBe(false);
    expect(res.status).toBe(200);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: CUSTOMER_EMAIL }));
    expect(captureError).not.toHaveBeenCalled();
  });

  it.each([
    { decision: "approve", what: "an approval" },
    { decision: "reject", what: "a rejection" },
  ] as const)(
    "$what whose email the provider refuses is reported, and the review still answers",
    async ({ decision }) => {
      vi.spyOn(emailProvider, "send").mockResolvedValue({
        success: false,
        messageId: "",
        error: "Resend API error: HTTP 422",
      });
      const submissionId = campaignWithSubmission();

      const res = await review(submissionId, decision);

      expect(res.status).toBe(200);
      expect(captureError).toHaveBeenCalledTimes(1);
      expect(captureError).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining("HTTP 422") }),
        { source: "submissions.review.email", decision, submissionId },
      );
    },
  );

  it("a send that throws is reported, and the approval still answers", async () => {
    vi.spyOn(emailProvider, "send").mockRejectedValue(new Error("made-up failure"));
    const submissionId = campaignWithSubmission();

    const res = await review(submissionId, "approve");

    expect(res.status).toBe(200);
    expect(captureError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "made-up failure" }),
      { source: "submissions.review.email", decision: "approve", submissionId },
    );
  });
});

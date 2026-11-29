/**
 * The weekly digest when a read fails.
 *
 * The cron runs on a new instance, so it reads the stored submissions and
 * each business's campaigns from Postgres before building a digest. A read
 * that failed is not "nothing happened this week": no digest goes out built
 * on it. When the submissions cannot be read the run sends nothing and fails
 * (the cron route answers 500). A business whose campaigns cannot be read is
 * counted as failed, not skipped.
 *
 * Only the database, the business list and monitoring are faked. All ids,
 * names and emails here are made up.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { dbQuery } = vi.hoisted(() => ({ dbQuery: vi.fn() }));

vi.mock("@/lib/db/connection", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db/connection")>();
  // A configured database, with no in-memory stand-in: every read goes to it.
  return { ...real, db: { query: (...args: unknown[]) => dbQuery(...args) }, getInMemoryStore: () => null };
});
vi.mock("@/lib/monitoring", () => ({ captureError: vi.fn() }));
vi.mock("@/lib/db/repositories", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db/repositories")>();
  const owner = { id: "biz_test_digest_reads", name: "Digest Reads Cafe", email: "owner@example.test" };
  return { ...real, businessRepo: { ...real.businessRepo, findMany: async () => ({ data: [owner] }) } };
});

import { sendWeeklyDigests } from "../send-weekly-digests";
import { emailProvider } from "@/lib/email";
import { campaignManager } from "@/lib/campaign-state-machine";
import { __resetCampaignHydrationForTests } from "@/lib/campaign-state-machine/persist";
import { clearStore as clearSubmissions } from "@/lib/submissions";

const BIZ = "biz_test_digest_reads";

let reads: { businessCampaigns: () => unknown[]; submissions: () => unknown[] };

const fails = () => {
  throw new Error("connection terminated");
};

async function fakeQuery(sql: string) {
  const s = sql.replace(/\s+/g, " ").trim();
  let rows: unknown[] = [];
  if (/^select/i.test(s)) {
    if (/from launched_campaign_state where business_id = /i.test(s)) rows = reads.businessCampaigns();
    else if (/from campaign_submissions_v2/i.test(s)) rows = reads.submissions();
  }
  return { rows, rowCount: rows.length, duration: 0 };
}

/** An active campaign of the business, as `launched_campaign_state` holds it. */
function activeCampaignRow() {
  return {
    id: "camp_test_digest_reads",
    business_id: BIZ,
    name: "Digest reads campaign",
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

let send: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  dbQuery.mockReset();
  dbQuery.mockImplementation(fakeQuery);
  reads = { businessCampaigns: () => [activeCampaignRow()], submissions: () => [] };
  campaignManager._reset();
  __resetCampaignHydrationForTests();
  clearSubmissions();
  send = vi.spyOn(emailProvider, "send").mockResolvedValue({ success: true, messageId: "test" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the weekly digest when a read fails", () => {
  it("sends nothing, and fails the run, when the stored submissions cannot be read", async () => {
    reads.submissions = fails;
    await expect(sendWeeklyDigests()).rejects.toThrow(/cannot be read/i);
    expect(send).not.toHaveBeenCalled();
  });

  it("counts a business whose campaigns cannot be read as failed, and sends it nothing", async () => {
    reads.businessCampaigns = fails;
    const result = await sendWeeklyDigests();
    expect(result).toMatchObject({ processed: 1, sent: 0, skipped: 0, failed: 1 });
    expect(send).not.toHaveBeenCalled();
  });

  it("still sends the digest when both reads work", async () => {
    const result = await sendWeeklyDigests();
    expect(result).toMatchObject({ processed: 1, sent: 1, failed: 0 });
    expect(send).toHaveBeenCalledTimes(1);
  });
});

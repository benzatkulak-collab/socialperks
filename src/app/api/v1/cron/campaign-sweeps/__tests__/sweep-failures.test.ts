/**
 * GET /api/v1/cron/campaign-sweeps when a step's database query fails.
 *
 * The sweep runs three steps: archive old ended campaigns, count campaigns
 * near capacity, pause campaigns over their plan's limit. A step whose query
 * failed did not find zero; it did not run. The sweep still runs the other
 * steps, then answers 503 naming what did not run, so the scheduled run
 * fails visibly instead of reporting "0 archived, 0 paused".
 *
 * Only the database (and monitoring) is faked. All ids here are made up.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const { dbQuery } = vi.hoisted(() => ({ dbQuery: vi.fn() }));

vi.mock("@/lib/db/connection", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db/connection")>();
  // A configured database, with no in-memory stand-in: every query goes to it.
  return { ...real, db: { query: (...args: unknown[]) => dbQuery(...args) }, getInMemoryStore: () => null };
});
vi.mock("@/lib/monitoring", () => ({ captureError: vi.fn() }));

const CRON_SECRET = "test-cron-secret-sweep-failures";
const FREE_BIZ = "biz_test_sweep_free";

type Answer = () => unknown[] | Promise<unknown[]>;

/** What each of the sweep's queries returns (or throws). */
let answers: { archive: Answer; nearCapacity: Answer; actives: Answer; pause: Answer };

const fails: Answer = () => {
  throw new Error("connection terminated");
};

async function fakeQuery(sql: string) {
  const s = sql.replace(/\s+/g, " ").trim();
  let answer: Answer = () => [];
  if (/set state = 'archived'/i.test(s)) answer = answers.archive;
  else if (/count\(\*\)/i.test(s)) answer = answers.nearCapacity;
  else if (/^select id, business_id from launched_campaign_state/i.test(s)) answer = answers.actives;
  else if (/set state = 'paused'/i.test(s)) answer = answers.pause;
  const rows = await answer();
  return { rows, rowCount: rows.length, duration: 0 };
}

const pauses = () =>
  dbQuery.mock.calls.filter(([sql]) => /set state = 'paused'/i.test(String(sql).replace(/\s+/g, " ")));

async function sweep(): Promise<Response> {
  const { GET } = await import("../route");
  return GET(new NextRequest("http://localhost/api/v1/cron/campaign-sweeps", {
    headers: { authorization: `Bearer ${CRON_SECRET}` },
  }));
}

async function expectRetryLater(res: Response, mentions: RegExp): Promise<void> {
  expect(res.status).toBe(503);
  const body = await res.json();
  expect(body.error.code).toBe("SERVICE_UNAVAILABLE");
  expect(body.error.message).toMatch(mentions);
  expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
}

beforeEach(() => {
  dbQuery.mockReset();
  dbQuery.mockImplementation(fakeQuery);
  answers = {
    archive: () => [{ id: "camp_test_sweep_archived" }],
    nearCapacity: () => [{ count: 2 }],
    // A free business with two active campaigns: one over the free plan's limit.
    actives: () => [
      { id: "camp_test_sweep_new", business_id: FREE_BIZ },
      { id: "camp_test_sweep_old", business_id: FREE_BIZ },
    ],
    pause: () => [{ id: "camp_test_sweep_old" }],
  };
  vi.stubEnv("CRON_SECRET", CRON_SECRET);
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GET /api/v1/cron/campaign-sweeps", () => {
  it("reports each step's count when every query works", async () => {
    const res = await sweep();
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ ran: true, archived: 1, nearCapacity: 2, pausedOverLimit: 1 });
  });

  it("answers 503 when the archive step fails, and still runs the other steps", async () => {
    answers.archive = fails;
    const res = await sweep();
    expect(pauses()).toHaveLength(1);
    await expectRetryLater(res, /archive/i);
  });

  it("answers 503 when the near-capacity count fails, not a count of 0", async () => {
    answers.nearCapacity = fails;
    await expectRetryLater(await sweep(), /near.capacity/i);
  });

  it("answers 503 when the active campaigns cannot be read, not 0 paused", async () => {
    answers.actives = fails;
    const res = await sweep();
    expect(pauses()).toHaveLength(0);
    await expectRetryLater(res, /over.*limit/i);
  });

  it("answers 503 when the pause itself fails, not 0 paused", async () => {
    answers.pause = fails;
    await expectRetryLater(await sweep(), /over.*limit/i);
  });
});

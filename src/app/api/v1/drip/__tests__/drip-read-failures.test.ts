/**
 * POST and GET /api/v1/drip when the database cannot be read.
 *
 * The drip emails real people, so it decides from two reads: the accounts
 * (`users`) and the steps already sent (`drip_sends`). A read that failed is
 * not an answer. If the sent steps cannot be read, every step would look
 * unsent and go out again; if the accounts cannot be read, the drip used to
 * fall back to the demo seed accounts and email those addresses. Either way
 * the route now sends nothing and says "retry" (503 with Retry-After).
 *
 * Each test starts on a new instance (vi.resetModules). Only the database,
 * monitoring and the email provider are faked. All ids, names and emails here
 * are made up.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const { dbQuery, emailSend } = vi.hoisted(() => ({ dbQuery: vi.fn(), emailSend: vi.fn() }));

vi.mock("@/lib/db/connection", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db/connection")>();
  // A configured database, with no in-memory stand-in: every read goes to it.
  return { ...real, db: { query: (...args: unknown[]) => dbQuery(...args) }, getInMemoryStore: () => null };
});
vi.mock("@/lib/monitoring", () => ({ captureError: vi.fn() }));
vi.mock("@/lib/email", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/email")>();
  return { ...real, emailProvider: { send: (...args: unknown[]) => emailSend(...args) } };
});

const DRIP_KEY = "test-drip-key-drip-reads";
const USER = "usr_test_drip_reads";

// ─── The database ───────────────────────────────────────────────────────────

type Read = () => unknown[] | Promise<unknown[]>;

/** What each read returns (or throws); any other query finds nothing. */
let reads: { users: Read; dripSends: Read };

const fails: Read = () => {
  throw new Error("connection terminated");
};

async function fakeQuery(sql: string) {
  const s = sql.replace(/\s+/g, " ").trim();
  let read: Read | undefined;
  if (/^select/i.test(s)) {
    if (/from users where deleted_at is null and email_verified/i.test(s)) read = reads.users;
    else if (/from drip_sends/i.test(s)) read = reads.dripSends;
  }
  const rows = read ? await read() : [];
  return { rows, rowCount: rows.length, duration: 0 };
}

/** A business owner on the free plan who signed up 15 days ago, as `users` holds them. */
function userRow() {
  return {
    id: USER,
    email: "pat.sample@example.test",
    name: "Pat Sample",
    role: "business",
    business_id: "biz_test_drip_reads",
    influencer_id: null,
    created_at: new Date(Date.now() - 15 * 86_400_000).toISOString(),
  };
}

/** All four business steps already sent to USER, as `drip_sends` holds them. */
const allFourSent: Read = () => [0, 1, 2, 3].map((step_index) => ({ user_id: USER, step_index }));

// ─── Requests ───────────────────────────────────────────────────────────────

let ip = 0;

async function call(method: "GET" | "POST"): Promise<Response> {
  const route = await import("../route");
  ip += 1;
  return route[method](new NextRequest("http://localhost/api/v1/drip", {
    method,
    headers: { "x-api-key": DRIP_KEY, "x-nf-client-connection-ip": `10.8.0.${ip}` },
  }));
}

async function expectRetryLater(res: Response): Promise<void> {
  expect(res.status).toBe(503);
  expect((await res.json()).error.code).toBe("SERVICE_UNAVAILABLE");
  expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
}

const recipients = () => emailSend.mock.calls.map(([msg]) => (msg as { to: string }).to);

/** Past the Retry-After a failed read set (5 seconds). */
function afterRetryAfter(): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 5_000);
}

beforeEach(() => {
  dbQuery.mockReset();
  dbQuery.mockImplementation(fakeQuery);
  emailSend.mockReset();
  emailSend.mockResolvedValue({ success: true });
  reads = { users: () => [userRow()], dripSends: () => [] };
  vi.stubEnv("DRIP_API_KEY", DRIP_KEY);
  // A new instance: every store empty, every warm-up read still to run.
  vi.resetModules();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

// ─── POST /api/v1/drip ──────────────────────────────────────────────────────

describe("POST /api/v1/drip when the sent emails cannot be read", () => {
  it("sends nothing and answers 503, rather than sending every step again", async () => {
    reads.dripSends = fails;
    const res = await call("POST");
    expect(emailSend).not.toHaveBeenCalled();
    await expectRetryLater(res);
  });

  it("still sends nothing already sent when the read works", async () => {
    reads.dripSends = allFourSent;
    expect((await call("POST")).status).toBe(200);
    expect(emailSend).not.toHaveBeenCalled();
  });

  it("still sends the due steps when the read works and finds none sent", async () => {
    expect((await call("POST")).status).toBe(200);
    expect(recipients()).toEqual(Array(4).fill("pat.sample@example.test"));
  });

  it("reads the sent emails again once Retry-After has passed", async () => {
    reads.dripSends = fails;
    await call("POST");

    reads.dripSends = allFourSent;
    afterRetryAfter();
    expect((await call("POST")).status).toBe(200);
    expect(emailSend).not.toHaveBeenCalled();
  });
});

describe("POST /api/v1/drip when the accounts cannot be read", () => {
  it("sends nothing and answers 503, rather than emailing the demo seed accounts", async () => {
    reads.users = fails;
    const res = await call("POST");
    expect(recipients()).toEqual([]);
    await expectRetryLater(res);
  });
});

// ─── GET /api/v1/drip ───────────────────────────────────────────────────────

describe("GET /api/v1/drip when a read fails", () => {
  it("answers 503 when the sent emails cannot be read, not every step pending", async () => {
    reads.dripSends = fails;
    await expectRetryLater(await call("GET"));
  });

  it("answers 503 when the accounts cannot be read, not the seed accounts' stages", async () => {
    reads.users = fails;
    await expectRetryLater(await call("GET"));
  });

  it("counts the stored sends on a new instance when the reads work", async () => {
    reads.dripSends = allFourSent;
    const res = await call("GET");
    expect(res.status).toBe(200);
    const body = JSON.stringify((await res.json()).data);
    expect(body).toContain('"sent":1');
    expect(body).not.toMatch(/"pending":[1-9]/);
  });
});

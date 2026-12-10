/**
 * The strict rate limit on sign-in holds across two instances of the app
 * that share one Postgres, as Netlify runs them.
 *
 * Each instance's own limiter counts in its memory, so on its own the limit
 * of 5 sign-in attempts a minute held per instance: attempts spread over
 * instances, or landing after a cold start, were never refused. The hits are
 * now also counted in rate_limit_hits.
 *
 * Runs only when TEST_DATABASE_URL names a Postgres server where it may create,
 * and then drop, a database of its own; CI's test job sets one. Skipped
 * otherwise. All names, addresses and passwords here are made up.
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import postgres from "postgres";

const { captureError } = vi.hoisted(() => ({ captureError: vi.fn() }));

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  // Nothing in these tests needs work done after the answer.
  after: () => {},
}));
vi.mock("@/lib/email", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/email")>();
  return {
    ...real,
    emailProvider: { send: async () => ({ success: true, messageId: "msg_madeup" }) },
  };
});
vi.mock("@/lib/monitoring", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/monitoring")>()),
  captureError: (...args: unknown[]) => captureError(...args),
}));

import { NextRequest } from "next/server";

const SERVER = process.env.TEST_DATABASE_URL;
const DATABASE = `sp_rate_limit_instances_test_${process.pid}`;
/** The strict tier's limit: sign-in attempts per address per minute. */
const STRICT_LIMIT = 5;

interface Instance {
  route: typeof import("@/app/api/v1/auth/route");
  close: () => Promise<void>;
}

let admin: postgres.Sql;
let direct: postgres.Sql;
let a: Instance;
let b: Instance;
const previousUrl = process.env.DATABASE_URL;
let address = 0;

/** One instance of the app: its own modules, so its own in-memory counters. */
async function instance(): Promise<Instance> {
  vi.resetModules();
  const connection = await import("@/lib/db/connection");
  return {
    route: await import("@/app/api/v1/auth/route"),
    close: () => connection.db.close(),
  };
}

/** A made-up address no other test in this file uses. */
function newAddress(): string {
  address += 1;
  return `10.77.${Math.floor(address / 250)}.${address % 250}`;
}

async function login(on: Instance, ip: string): Promise<number> {
  const res = await on.route.POST(
    new NextRequest("http://localhost/api/v1/auth", {
      method: "POST",
      headers: { "content-type": "application/json", "x-nf-client-connection-ip": ip },
      body: JSON.stringify({ action: "login", email: "nobody.madeup@example.test", password: "made-up-password" }),
    }),
  );
  return res.status;
}

/** Waits out the end of a minute, so a burst of attempts stays in one window. */
async function startOfWindow(): Promise<void> {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 15_000) await new Promise((resolve) => setTimeout(resolve, left + 100));
}

// In CI these tests must run: skipped there, the per-instance limit would pass again.
it.runIf(process.env.CI)("runs in CI, where TEST_DATABASE_URL is set, so the tests below are not skipped", () => {
  expect(SERVER, "TEST_DATABASE_URL is not set in CI").toBeTruthy();
});

describe.skipIf(!SERVER)("the sign-in rate limit on two instances that share one Postgres", () => {
  beforeAll(async () => {
    admin = postgres(SERVER!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin.unsafe(`CREATE DATABASE ${DATABASE}`);
    const url = new URL(SERVER!);
    url.pathname = `/${DATABASE}`;
    process.env.DATABASE_URL = url.toString();
    direct = postgres(url.toString(), { max: 1, onnotice: () => {} });

    vi.resetModules();
    const { generateSQL } = await import("@/lib/db/migrate");
    await direct.unsafe(generateSQL());

    a = await instance();
    b = await instance();
  }, 60_000);

  beforeEach(() => {
    captureError.mockClear();
  });

  afterAll(async () => {
    await a?.close().catch(() => {});
    await b?.close().catch(() => {});
    await direct?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
  });

  it("refuses the sixth attempt in a minute, though no one instance has seen more than three", async () => {
    await startOfWindow();
    const ip = newAddress();
    const statuses: number[] = [];
    for (let i = 0; i < STRICT_LIMIT + 1; i += 1) {
      statuses.push(await login(i % 2 === 0 ? a : b, ip));
    }

    expect(statuses.slice(0, STRICT_LIMIT)).toEqual(Array(STRICT_LIMIT).fill(401));
    expect(statuses[STRICT_LIMIT]).toBe(429);
    expect(captureError).not.toHaveBeenCalled();
  }, 30_000);

  it("counts each address on its own", async () => {
    await startOfWindow();
    const busy = newAddress();
    for (let i = 0; i < STRICT_LIMIT + 1; i += 1) await login(i % 2 === 0 ? a : b, busy);

    expect(await login(b, newAddress())).toBe(401);
  }, 30_000);

  it("keeps one row per address, route and window, holding the count", async () => {
    await startOfWindow();
    const ip = newAddress();
    await login(a, ip);
    await login(b, ip);
    await login(a, ip);

    const rows = await direct`
      select bucket_key, hits from rate_limit_hits where bucket_key = ${`${ip}:/api/v1/auth`}`;
    expect([...rows]).toEqual([{ bucket_key: `${ip}:/api/v1/auth`, hits: 3 }]);
  }, 30_000);

  it("clears windows over an hour old", async () => {
    await direct`
      insert into rate_limit_hits (bucket_key, window_start, hits)
      values ('10.77.250.1:/api/v1/auth', now() - interval '2 hours', 9)`;
    // A new instance clears old windows on its first hit.
    const c = await instance();
    try {
      await login(c, newAddress());
    } finally {
      await c.close().catch(() => {});
    }

    const [{ count }] = await direct`
      select count(*)::int as count from rate_limit_hits where window_start < now() - interval '1 hour'`;
    expect(count).toBe(0);
  });

  it("when Postgres can't count the hit, reports it and goes by this instance's count", async () => {
    await direct.unsafe(`ALTER TABLE rate_limit_hits RENAME TO rate_limit_hits_away`);
    try {
      const ip = newAddress();
      expect(await login(a, ip)).toBe(401);
      expect(captureError).toHaveBeenCalledWith(
        expect.objectContaining({ code: "42P01" }),
        { source: "rate_limit.shared" },
      );
    } finally {
      await direct.unsafe(`ALTER TABLE rate_limit_hits_away RENAME TO rate_limit_hits`);
    }
  });
});

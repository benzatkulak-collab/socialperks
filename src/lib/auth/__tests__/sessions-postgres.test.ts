/**
 * Session tokens against a real Postgres, so the session store's SQL is
 * checked too, not only a fake's reading of it.
 *
 * Two instances, each with its own connection, as two serverless instances
 * would have: a session made on one is let in on the other, a sign-out on
 * either is refused on the other within 30 seconds, and a token is handed out
 * only once its row is in the table.
 *
 * Runs only when TEST_DATABASE_URL names a Postgres server where it may
 * create, and then drop, a database of its own; CI's test job sets one
 * (api-keys-postgres.test.ts fails CI if it is missing). Skipped otherwise.
 * All tokens, ids and emails here are made up.
 */

import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import postgres from "postgres";

const SERVER = process.env.TEST_DATABASE_URL;
const DATABASE = `sp_sessions_test_${process.pid}`;
const OWNER = "usr_0e1d2c3b4a596877";
const BIZ = `biz_${OWNER}`;

let admin: postgres.Sql;
let direct: postgres.Sql;
const closers: Array<() => Promise<void>> = [];
const previousUrl = process.env.DATABASE_URL;

/** A new instance: every module loads again, with a connection of its own. */
async function instance() {
  vi.resetModules();
  const connection = await import("@/lib/db/connection");
  closers.push(() => connection.db.close());
  return {
    auth: await import("@/lib/auth"),
    migrate: await import("@/lib/db/migrate"),
  };
}

async function rowsFor(token: string) {
  return direct`select user_id, business_id, expires_at from auth_sessions where token = ${token}`;
}

describe.skipIf(!SERVER)("session tokens on a real Postgres", () => {
  beforeAll(async () => {
    admin = postgres(SERVER!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin.unsafe(`CREATE DATABASE ${DATABASE}`);
    const url = new URL(SERVER!);
    url.pathname = `/${DATABASE}`;
    process.env.DATABASE_URL = url.toString();
    direct = postgres(url.toString(), { max: 1, onnotice: () => {} });

    // Every table as a new database gets it.
    const { migrate } = await instance();
    await direct.unsafe(migrate.generateSQL());
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    for (const close of closers) await close().catch(() => {});
    await direct?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
  });

  it("a session's row is in the table once it is saved, with its expiry", async () => {
    const { auth } = await instance();

    const made = auth.sessionStore.create(OWNER, "business", "owner@example.test", BIZ);

    expect(await made.saved).toBe(true);
    const [row] = await rowsFor(made.token);
    expect(row.user_id).toBe(OWNER);
    expect(row.business_id).toBe(BIZ);
    expect(new Date(row.expires_at).getTime()).toBe(made.expiresAt);
  });

  it("a session made on one instance is let in on another; signed out there, it is refused here within 30 seconds", async () => {
    const there = await instance();
    const here = await instance();
    const made = there.auth.sessionStore.create(OWNER, "business", "owner@example.test", BIZ);
    expect(await made.saved).toBe(true);

    await here.auth.loadSession(made.token);
    const found = here.auth.sessionStore.get(made.token);
    expect(found?.userId).toBe(OWNER);
    expect(found?.businessId).toBe(BIZ);
    expect(found?.expiresAt).toBe(made.expiresAt);

    vi.useFakeTimers({ toFake: ["Date"] });
    expect(await there.auth.sessionStore.destroy(made.token)).toEqual({ ended: true, recorded: true });
    expect(await rowsFor(made.token)).toHaveLength(0);
    vi.setSystemTime(Date.now() + 30_000);

    await here.auth.loadSession(made.token);
    expect(here.auth.sessionStore.get(made.token)).toBeNull();
    expect(here.auth.sessionNotYetCheckable(made.token)).toBe(false); // refused, not "retry"
  });

  it("an instance that never held a session signs it out: the row is deleted, and the session reported ended", async () => {
    const there = await instance();
    const here = await instance();
    const made = there.auth.sessionStore.create(OWNER, "business", "owner@example.test", BIZ);
    expect(await made.saved).toBe(true);

    expect(await here.auth.sessionStore.destroy(made.token)).toEqual({ ended: true, recorded: true });
    expect(await rowsFor(made.token)).toHaveLength(0);
  });

  it("a token with no row is refused, and answered: not told to retry", async () => {
    const { auth } = await instance();
    const unknown = "0d".repeat(32);

    await auth.loadSession(unknown);

    expect(auth.sessionStore.get(unknown)).toBeNull();
    expect(auth.sessionNotYetCheckable(unknown)).toBe(false);
  });
});

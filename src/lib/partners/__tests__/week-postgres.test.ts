/**
 * The partner API's reads against a real Postgres, with business_subscriptions
 * in both of the shapes it has.
 *
 * A new database gets business_subscriptions.business_id as text, as
 * schema.ts has it now. Production's table is older: its first schema was
 * migrated on 2026-05-29, when schema.ts still made business_id a uuid with a
 * foreign key to businesses, and CREATE TABLE IF NOT EXISTS never changed it
 * (the boot fix-up changeBusinessSubscriptionsBusinessIdToText now does).
 * auth_users.business_id is a varchar, so a plain comparison of the two
 * failed every partner call there with "operator does not exist: uuid =
 * character varying", while a fake database, and a new one, accepted it.
 *
 * Runs only when TEST_DATABASE_URL names a Postgres server where it may
 * create, and then drop, a database of its own; CI's test job sets one.
 * Skipped otherwise. All ids, names and keys here are made up.
 */

import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import postgres from "postgres";

const SERVER = process.env.TEST_DATABASE_URL;
const DATABASE = `sp_partner_week_test_${process.pid}`;
const OWNER = "usr_0f1e2d3c4b5a6978";
const BIZ = `biz_${OWNER}`;

/**
 * auth_users as src/lib/auth/user-store.ts (hydrateFromDb) creates it;
 * generateSQL does not make it. Its business_id is a varchar.
 */
const AUTH_USERS = `
  CREATE TABLE IF NOT EXISTS auth_users (
    id                varchar(64) NOT NULL,
    email             varchar(255) NOT NULL UNIQUE,
    name              varchar(255) NOT NULL,
    password_hash     text NOT NULL,
    role              varchar(50) NOT NULL DEFAULT 'business',
    business_id       varchar(64),
    suspended_at      timestamptz,
    suspension_reason text,
    created_at        timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (id)
  );
`;

/**
 * business_subscriptions as production has it: business_id a uuid with a
 * foreign key to businesses, as the schema of 2026-05-29 made it. No row for
 * a real business (biz_usr_…) can be stored in it.
 */
const PRODUCTION_SHAPE = `
  DELETE FROM business_subscriptions;
  ALTER TABLE business_subscriptions ALTER COLUMN business_id TYPE uuid USING business_id::uuid;
  ALTER TABLE business_subscriptions ADD CONSTRAINT business_subscriptions_business_id_fkey
    FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE CASCADE;
`;

let admin: postgres.Sql;
let direct: postgres.Sql;
let partnerId: string;
const closers: Array<() => Promise<void>> = [];
const previousUrl = process.env.DATABASE_URL;

/** A new instance: every module loads again, with a connection of its own. */
async function instance() {
  vi.resetModules();
  const connection = await import("@/lib/db/connection");
  closers.push(() => connection.db.close());
  return {
    week: await import("@/lib/partners/week"),
    migrate: await import("@/lib/db/migrate"),
  };
}

/** The seven days up to now, as the routes' default window. */
function lastSevenDays() {
  const to = new Date();
  return { from: new Date(to.getTime() - 7 * 24 * 60 * 60 * 1000), to };
}

// In CI these tests must run: skipped there, the comparison that failed in
// production would pass again.
it.runIf(process.env.CI)("runs in CI, where TEST_DATABASE_URL is set, so the tests below are not skipped", () => {
  expect(SERVER, "TEST_DATABASE_URL is not set in CI").toBeTruthy();
});

describe.skipIf(!SERVER)("the partner API's reads on a real Postgres", () => {
  beforeAll(async () => {
    admin = postgres(SERVER!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin.unsafe(`CREATE DATABASE ${DATABASE}`);
    const url = new URL(SERVER!);
    url.pathname = `/${DATABASE}`;
    process.env.DATABASE_URL = url.toString();
    direct = postgres(url.toString(), { max: 1, onnotice: () => {} });

    // Every table as a new database gets it, and auth_users as the user store makes it.
    const { migrate } = await instance();
    await direct.unsafe(migrate.generateSQL());
    await direct.unsafe(AUTH_USERS);

    // One business, granted to one partner, with three completions this month.
    await direct`
      insert into auth_users (id, email, name, password_hash, role, business_id)
      values (${OWNER}, 'owner@example.test', 'Made-up Cafe', 'not-a-hash', 'business', ${BIZ})`;
    const [partner] = await direct`
      insert into partners (name, key_hash, key_prefix)
      values ('Made-up Partner', ${"ab".repeat(32)}, 'spp_live_0bad') returning id`;
    partnerId = partner.id;
    await direct`
      insert into partner_businesses (partner_id, business_id, granted_by)
      values (${partnerId}, ${BIZ}, 'founder')`;
    const now = new Date();
    const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
    await direct`insert into monthly_usage (business_id, month, completions) values (${BIZ}, ${month}, 3)`;
  });

  afterAll(async () => {
    for (const close of closers) await close().catch(() => {});
    await direct?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
  });

  it("a new database: the business's stored subscription is its plan", async () => {
    await direct`
      insert into business_subscriptions (id, business_id, stripe_customer_id, stripe_subscription_id, plan,
        billing_period, status, current_period_start, current_period_end)
      values ('5f0c2a9e-4b1d-4c7e-9a3b-2d6e8f1a0c4b', ${BIZ}, 'cus_madeup0001', 'sub_madeup0001', 'professional',
        'monthly', 'active', now(), now() + interval '30 days')`;
    const { week } = await instance();

    expect(await week.grantedBusinesses(partnerId)).toEqual([
      { id: BIZ, name: "Made-up Cafe", plan: "professional", planStatus: "active", grantedAt: expect.any(String) },
    ]);
  });

  describe("business_subscriptions as production has it (business_id a uuid)", () => {
    beforeAll(async () => {
      await direct.unsafe(PRODUCTION_SHAPE);
    });

    it("GET /partner/businesses lists the granted business, on the free plan", async () => {
      const { week } = await instance();

      await expect(week.grantedBusinesses(partnerId)).resolves.toEqual([
        { id: BIZ, name: "Made-up Cafe", plan: "free", planStatus: null, grantedAt: expect.any(String) },
      ]);
    });

    it("GET /partner/overview and GET /partner/businesses/{id}/week give the business's week", async () => {
      const { week } = await instance();

      const overview = await week.businessWeeks(partnerId, "all", lastSevenDays(), 10);
      const one = await week.businessWeeks(partnerId, [BIZ], lastSevenDays(), 50);

      for (const weeks of [overview, one]) {
        expect(weeks).toHaveLength(1);
        expect(weeks[0].businessId).toBe(BIZ);
        expect(weeks[0].businessName).toBe("Made-up Cafe");
        expect(weeks[0].plan).toMatchObject({ name: "free", status: null, completionsThisMonth: 3 });
      }
    });
  });
});

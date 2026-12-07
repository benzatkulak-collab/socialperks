/**
 * business_subscriptions.business_id as production has it, against a real
 * Postgres, and the boot fix-up that changes it to text.
 *
 * Production's first schema (2026-05-29) made business_subscriptions.business_id
 * a uuid with a foreign key to businesses, and CREATE TABLE IF NOT EXISTS never
 * changed it. Business ids are biz_<user id>, not uuids, so Postgres refused
 * every subscription the Stripe webhook tried to store ("invalid input syntax
 * for type uuid"), the webhook answered 500, and Stripe retried until it gave
 * up: no paid checkout was stored. runMigrations now changes such a column to
 * text, on every start until it is done, and a failure to change it never
 * stops the schema.
 *
 * Runs only when TEST_DATABASE_URL names a Postgres server where it may create,
 * and then drop, a database of its own; CI's test job sets one. Skipped
 * otherwise. All ids, names and events here are made up.
 */

import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import postgres from "postgres";
import { NextRequest } from "next/server";
import type { Subscription } from "@/lib/billing/store";
import type { FixupOutcome } from "@/lib/db/migrate";

const { captureError } = vi.hoisted(() => ({ captureError: vi.fn() }));
vi.mock("@/lib/monitoring", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/monitoring")>()),
  captureError: (...args: unknown[]) => captureError(...args),
}));

const SERVER = process.env.TEST_DATABASE_URL;
const DATABASE = `sp_subscription_business_id_test_${process.pid}`;
const OWNER = "usr_0a1b2c3d4e5f6071";
const BIZ = `biz_${OWNER}`;
const EVENT = "evt_madeup_checkout_0001";
const CHECKOUT_SUBSCRIPTION = "sub_madeup_checkout_0001";
const COLUMN = "business_subscriptions.business_id";

/** A subscription for the business, as the webhook builds one. */
const SUBSCRIPTION: Subscription = {
  id: "sub_madeup_direct_0001",
  businessId: BIZ,
  customerId: "cus_madeup_0001",
  plan: "professional",
  billingPeriod: "monthly",
  status: "active",
  currentPeriodStart: "2026-11-30T00:00:00.000Z",
  currentPeriodEnd: "2026-12-30T00:00:00.000Z",
  cancelAtPeriodEnd: false,
  createdAt: "2026-11-30T00:00:00.000Z",
};

/**
 * business_subscriptions as production's first schema (2026-05-29) made it:
 * id a uuid primary key defaulting to gen_random_uuid(), business_id a uuid
 * with a foreign key to businesses(id) ON DELETE CASCADE. Its indexes (the
 * unique one on stripe_subscription_id, the one on business_id and two more)
 * and its updated_at trigger are the ones a new database gets.
 */
const PRODUCTION_SHAPE = `
  DELETE FROM business_subscriptions;
  ALTER TABLE business_subscriptions DROP CONSTRAINT IF EXISTS business_subscriptions_business_id_fkey;
  ALTER TABLE business_subscriptions ALTER COLUMN id TYPE uuid USING id::uuid;
  ALTER TABLE business_subscriptions ALTER COLUMN id SET DEFAULT gen_random_uuid();
  ALTER TABLE business_subscriptions ALTER COLUMN business_id TYPE uuid USING business_id::uuid;
  ALTER TABLE business_subscriptions ADD CONSTRAINT business_subscriptions_business_id_fkey
    FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE CASCADE;
`;

const TEXT = { type: "text", length: null };
const VARCHAR_100 = { type: "character varying", length: 100 };
const UUID = { type: "uuid", length: null };
const NOT_NEEDED = [{ column: COLUMN, status: "not-needed" }];
const CHANGED = [{ column: COLUMN, status: "changed", to: "text" }];

/** What runMigrations reported for this column (the fix-ups now cover other tables' columns too). */
function own(result: { fixups?: Array<{ column: string }> }) {
  return (result.fixups ?? []).filter((f) => f.column === COLUMN);
}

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
    migrate: await import("@/lib/db/migrate"),
    store: await import("@/lib/billing/store"),
    enforcement: await import("@/lib/billing/enforcement"),
    webhook: await import("@/app/api/v1/billing/webhook/route"),
  };
}

/** A Stripe event as the webhook takes it without a signing secret (as in webhook-provisioning.test.ts). */
function webhookReq(event: unknown): NextRequest {
  const t = Math.floor(Date.now() / 1000);
  return new NextRequest("http://localhost/api/v1/billing/webhook", {
    method: "POST",
    headers: { "stripe-signature": `t=${t},v1=test`, "content-type": "application/json" },
    body: JSON.stringify(event),
  });
}

function checkoutCompleted(eventId: string, subscriptionId: string) {
  return {
    id: eventId,
    type: "checkout.session.completed",
    data: {
      object: {
        customer: "cus_madeup_0002",
        subscription: subscriptionId,
        metadata: { businessId: BIZ, plan: "professional", billingPeriod: "monthly" },
      },
    },
  };
}

async function businessIdType() {
  const [row] = await direct`
    select data_type, character_maximum_length::int as length from information_schema.columns
     where table_schema = current_schema() and table_name = 'business_subscriptions' and column_name = 'business_id'`;
  return { type: row.data_type as string, length: row.length as number | null };
}

async function businessIdForeignKeys(): Promise<string[]> {
  const rows = await direct`
    select con.conname from pg_constraint con
      join pg_attribute att on att.attrelid = con.conrelid and att.attnum = any (con.conkey)
     where con.conrelid = 'business_subscriptions'::regclass and con.contype = 'f' and att.attname = 'business_id'`;
  return rows.map((r) => r.conname as string);
}

async function indexes() {
  const rows = await direct`
    select i.relname as name, x.indisunique as unique, array_agg(a.attname::text order by k.ord) as columns
      from pg_index x
      join pg_class i on i.oid = x.indexrelid
      join lateral unnest(x.indkey) with ordinality as k(attnum, ord) on true
      join pg_attribute a on a.attrelid = x.indrelid and a.attnum = k.attnum
     where x.indrelid = 'business_subscriptions'::regclass
     group by i.relname, x.indisunique
     order by 1`;
  return rows.map((r) => ({ name: r.name as string, unique: r.unique as boolean, columns: r.columns as string[] }));
}

async function triggerNames(): Promise<string[]> {
  const rows = await direct`
    select tgname from pg_trigger where tgrelid = 'business_subscriptions'::regclass and not tgisinternal order by 1`;
  return rows.map((r) => r.tgname as string);
}

async function subscriptionRows() {
  const rows = await direct`
    select stripe_subscription_id, business_id, plan, status from business_subscriptions order by stripe_subscription_id`;
  return rows.map((r) => ({ stripe_subscription_id: r.stripe_subscription_id, business_id: r.business_id, plan: r.plan, status: r.status }));
}

async function policies() {
  const rows = await direct`
    select policyname, permissive, roles::text[] as roles, cmd, qual, with_check
      from pg_policies where tablename = 'business_subscriptions' order by policyname`;
  return rows.map((r) => ({
    name: r.policyname as string,
    permissive: r.permissive as string,
    roles: r.roles as string[],
    cmd: r.cmd as string,
    // Each still compares business_id with the tenant set for the session.
    usesTenant: [r.qual, r.with_check].every((e) => e === null || /business_id.*app\.tenant_id/.test(String(e))),
    hasUsing: r.qual !== null,
    hasCheck: r.with_check !== null,
  }));
}

async function eventProcessed(id: string): Promise<boolean> {
  const rows = await direct`select 1 from webhook_events where event_id = ${id} and source = 'stripe'`;
  return rows.length > 0;
}

async function recordedMigrations(): Promise<string[]> {
  return (await direct`select name from _migrations order by version`).map((r) => r.name as string);
}

/**
 * Wait until n sessions are queued for an exclusive lock on
 * business_subscriptions, for at most 3 seconds: under the fix-up's own
 * 5-second lock_timeout, so the test lets go before the waiters give up.
 */
async function waitersForTheTable(n: number): Promise<void> {
  for (let i = 0; i < 150; i++) {
    const [row] = await direct`
      select count(*)::int as n from pg_locks
       where locktype = 'relation' and relation = 'business_subscriptions'::regclass
         and mode = 'AccessExclusiveLock' and not granted`;
    if (row.n >= n) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`fewer than ${n} sessions waited for a lock on business_subscriptions`);
}

// In CI these tests must run: skipped there, the uuid column would pass again.
it.runIf(process.env.CI)("runs in CI, where TEST_DATABASE_URL is set, so the tests below are not skipped", () => {
  expect(SERVER, "TEST_DATABASE_URL is not set in CI").toBeTruthy();
});

describe.skipIf(!SERVER)("business_subscriptions.business_id on a real Postgres", () => {
  beforeAll(async () => {
    admin = postgres(SERVER!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin.unsafe(`CREATE DATABASE ${DATABASE}`);
    const url = new URL(SERVER!);
    url.pathname = `/${DATABASE}`;
    process.env.DATABASE_URL = url.toString();
    direct = postgres(url.toString(), { max: 1, onnotice: () => {} });

    // Every table as a new database gets it.
    vi.resetModules();
    const connection = await import("@/lib/db/connection");
    closers.push(() => connection.db.close());
    const { generateSQL } = await import("@/lib/db/migrate");
    await direct.unsafe(generateSQL());
  });

  afterAll(async () => {
    for (const close of closers) await close().catch(() => {});
    await direct?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
  });

  it("a new database: business_id is text, and the fix-up finds nothing to change", async () => {
    const { migrate } = await instance();

    const result = await migrate.runMigrations();

    expect(result).toMatchObject({ success: true, skipped: false });
    expect(own(result)).toEqual(NOT_NEEDED);
    expect(await businessIdType()).toEqual(TEXT);
  });

  it("a varchar(100) business_id, as a database made from 2026-05-31 has it, is left as it is", async () => {
    await direct.unsafe(`ALTER TABLE business_subscriptions ALTER COLUMN business_id TYPE varchar(100)`);
    const { migrate } = await instance();

    const result = await migrate.runMigrations();

    expect(own(result)).toEqual(NOT_NEEDED);
    expect(await businessIdType()).toEqual(VARCHAR_100);
  });

  it("production's business_subscriptions refuses a subscription for a business id; the webhook answers 500 and stores nothing", async () => {
    await direct.unsafe(PRODUCTION_SHAPE);
    const { store, webhook } = await instance();

    await expect(store.persistSubscription(SUBSCRIPTION)).rejects.toMatchObject({
      code: "22P02",
      message: `invalid input syntax for type uuid: "${BIZ}"`,
    });

    captureError.mockClear();
    const res = await webhook.POST(webhookReq(checkoutCompleted(EVENT, CHECKOUT_SUBSCRIPTION)));

    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ success: false, error: { code: "PROCESSING_FAILED" } });
    expect(captureError).toHaveBeenCalledWith(
      expect.objectContaining({ code: "22P02" }),
      expect.objectContaining({ source: "billing.webhook.checkout_completed", eventId: EVENT }),
    );
    expect(await subscriptionRows()).toEqual([]);
    // Not recorded as processed, so Stripe's next try (or a resend) is processed, not taken for a duplicate.
    expect(await eventProcessed(EVENT)).toBe(false);
  });

  it("runMigrations, with the schema already recorded, changes it to text, keeping its indexes and trigger; then subscriptions are stored, read back and updated", async () => {
    const { migrate } = await instance();

    const result = await migrate.runMigrations();

    expect(result).toMatchObject({ success: true, skipped: true });
    expect(own(result)).toEqual(CHANGED);
    expect(await businessIdType()).toEqual(TEXT);
    expect(await businessIdForeignKeys()).toEqual([]);
    expect(await indexes()).toEqual(
      expect.arrayContaining([
        { name: "business_subs_stripe_sub_unique", unique: true, columns: ["stripe_subscription_id"] },
        { name: "business_subs_business_idx", unique: false, columns: ["business_id"] },
      ]),
    );
    expect(await triggerNames()).toContain("business_subscriptions_updated_at");

    // The store writes one; Stripe's next try of the refused event is processed.
    const app = await instance();
    await expect(app.store.persistSubscription(SUBSCRIPTION)).resolves.toBeUndefined();
    const res = await app.webhook.POST(webhookReq(checkoutCompleted(EVENT, CHECKOUT_SUBSCRIPTION)));
    expect(res.status).toBe(200);
    expect(await subscriptionRows()).toEqual([
      { stripe_subscription_id: CHECKOUT_SUBSCRIPTION, business_id: BIZ, plan: "professional", status: "trialing" },
      { stripe_subscription_id: SUBSCRIPTION.id, business_id: BIZ, plan: "professional", status: "active" },
    ]);

    // Another instance reads them back as the business's plan, and the lifecycle UPDATE finds its row.
    const cold = await instance();
    expect(await cold.store.hydrateSubscriptions()).toBe(true);
    expect(cold.enforcement.getBusinessPlan(BIZ)).toBe("professional");
    expect(await cold.store.updateSubscriptionStatus(SUBSCRIPTION.id, { status: "past_due" })).toBe(true);
    expect((await subscriptionRows()).find((r) => r.stripe_subscription_id === SUBSCRIPTION.id)?.status).toBe("past_due");
  });

  it("a second runMigrations changes nothing and reports no error", async () => {
    const { migrate } = await instance();

    const result = await migrate.runMigrations();

    expect(result).toMatchObject({ success: true, skipped: true });
    expect(result.error).toBeUndefined();
    expect(own(result)).toEqual(NOT_NEEDED);
    expect(await businessIdType()).toEqual(TEXT);
    expect(await businessIdForeignKeys()).toEqual([]);
    expect(await subscriptionRows()).toHaveLength(2);
  });

  it("two instances that both find a uuid and wait for the table: one changes it, the other then finds it done, and neither fails", async () => {
    await direct.unsafe(PRODUCTION_SHAPE);
    const a = await instance();
    const b = await instance();
    // Each instance reads the subscriptions as it starts; let those reads finish first.
    await Promise.all([a.store.hydrateSubscriptions(), b.store.hydrateSubscriptions()]);

    // A third connection holds the table, so both fix-ups get past their first
    // check (still a uuid) and wait for its lock; then it lets go.
    const holder = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
    let both: Promise<FixupOutcome[]> | undefined;
    try {
      await holder.begin(async (tx) => {
        await tx`lock table business_subscriptions in access share mode`;
        both = Promise.all([
          a.migrate.changeBusinessSubscriptionsBusinessIdToText(),
          b.migrate.changeBusinessSubscriptionsBusinessIdToText(),
        ]);
        await waitersForTheTable(2);
      });
      const outcomes = await both!;

      expect(outcomes.map((o) => o.status).sort()).toEqual(["changed", "not-needed"]);
      expect(outcomes.map((o) => o.error)).toEqual([undefined, undefined]);
    } finally {
      await both?.catch(() => {});
      await holder.end();
    }
    expect(await businessIdType()).toEqual(TEXT);
    expect(await businessIdForeignKeys()).toEqual([]);
  });

  it("a view on the column: the schema is still applied and recorded, the failure is reported and nothing is half done; without the view, the next start changes it", async () => {
    await direct.unsafe(PRODUCTION_SHAPE);
    await direct.unsafe(`CREATE VIEW subscription_business_ids AS SELECT business_id FROM business_subscriptions`);
    try {
      await direct`delete from _migrations`;
      const { migrate } = await instance();

      const result = await migrate.runMigrations();

      expect(result).toMatchObject({ success: true, skipped: false });
      expect(await recordedMigrations()).toEqual([result.migrationName]);
      expect(own(result)).toEqual([
        {
          column: COLUMN,
          status: "failed",
          to: "text",
          error: expect.stringContaining("cannot alter type of a column used by a view or rule"),
        },
      ]);
      expect(await businessIdType()).toEqual(UUID);
      expect(await businessIdForeignKeys()).toEqual(["business_subscriptions_business_id_fkey"]);

      await direct.unsafe(`DROP VIEW subscription_business_ids`);
      const next = await instance();
      const again = await next.migrate.runMigrations();

      expect(again).toMatchObject({ success: true, skipped: true });
      expect(own(again)).toEqual(CHANGED);
      expect(await businessIdType()).toEqual(TEXT);
    } finally {
      // Whatever happened above, the view goes: left behind, it would stop every
      // later test from changing business_id's type ("cannot alter type of a
      // column used by a view or rule").
      await direct.unsafe(`DROP VIEW IF EXISTS subscription_business_ids`);
    }
  });

  it("a row already there keeps its business_id, as text, and the table's row-security policies are re-created as they were", async () => {
    await direct.unsafe(PRODUCTION_SHAPE);
    const [business] = await direct`
      insert into businesses (name, type, email) values ('Made-up Cafe', 'cafe', 'owner@example.test') returning id`;
    await direct`
      insert into business_subscriptions (business_id, stripe_customer_id, stripe_subscription_id, plan,
        billing_period, status, current_period_start, current_period_end)
      values (${business.id}, 'cus_madeup_0003', 'sub_madeup_seeded_0001', 'starter', 'monthly', 'active',
        now(), now() + interval '30 days')`;
    const tenant = "current_setting('app.tenant_id', true)";
    await direct.unsafe(`
      ALTER TABLE business_subscriptions ENABLE ROW LEVEL SECURITY;
      CREATE POLICY business_subscriptions_tenant_select ON business_subscriptions
        FOR SELECT USING (business_id::text = ${tenant});
      CREATE POLICY business_subscriptions_tenant_insert ON business_subscriptions
        FOR INSERT WITH CHECK (business_id::text = ${tenant});
    `);
    try {
      const policiesBefore = await policies();
      expect(policiesBefore).toHaveLength(2);
      const { migrate } = await instance();

      const result = await migrate.runMigrations();

      expect(own(result)).toEqual(CHANGED);
      expect(await businessIdType()).toEqual(TEXT);
      expect(await policies()).toEqual(policiesBefore);
      const [row] = await direct`
        select business_id from business_subscriptions where stripe_subscription_id = 'sub_madeup_seeded_0001'`;
      expect(row.business_id).toBe(business.id);
    } finally {
      await direct.unsafe(`
        DROP POLICY IF EXISTS business_subscriptions_tenant_select ON business_subscriptions;
        DROP POLICY IF EXISTS business_subscriptions_tenant_insert ON business_subscriptions;
        ALTER TABLE business_subscriptions DISABLE ROW LEVEL SECURITY;
      `);
    }
  });
});

/**
 * Six columns that hold the app's ids, as production has them, against a real
 * Postgres, and the boot fix-up that changes them to text.
 *
 * schema.ts made each a uuid with a foreign key to businesses or influencers,
 * tables the app never fills, and CREATE TABLE IF NOT EXISTS never changed an
 * existing column. The app's ids are text (usr_<16 hex>, biz_usr_<16 hex>), so
 * Postgres refused every one ("invalid input syntax for type uuid"):
 * - referral_codes: no referral code could be saved, and GET
 *   /api/v1/referrals/code and /referrals/me threw (a 500);
 * - referral_attributions: a signup through a code saved no attribution, and
 *   the error was swallowed;
 * - influencer_earnings: a creator's earnings read threw, which read as $0.
 * runMigrations now changes such a column to text, on every start until it is
 * done; a failure to change one never stops the schema.
 *
 * Runs only when TEST_DATABASE_URL names a Postgres server where it may create,
 * and then drop, a database of its own; CI's test job sets one. Skipped
 * otherwise. All ids, codes, names and amounts here are made up.
 */

import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import postgres from "postgres";
import { NextRequest } from "next/server";
import type { FixupOutcome, MigrationResult } from "@/lib/db/migrate";

const SERVER = process.env.TEST_DATABASE_URL;
const DATABASE = `sp_text_id_columns_test_${process.pid}`;
const OWNER = "usr_2b3c4d5e6f708192";
const BIZ = `biz_${OWNER}`;
const CREATOR = "usr_3c4d5e6f708192a3";
const REFERRED_OWNER = "usr_4d5e6f708192a3b4";
const REFERRED_BIZ = `biz_${REFERRED_OWNER}`;
const LATE_OWNER = "usr_5e6f708192a3b4c5";
const LATE_BIZ = `biz_${LATE_OWNER}`;

/** Each column, the table its old foreign key pointed at, and that key's name. */
const COLUMNS = [
  { table: "referral_codes", column: "business_id", refers: "businesses" },
  { table: "referral_codes", column: "influencer_id", refers: "influencers" },
  { table: "referral_attributions", column: "attributed_business_id", refers: "businesses" },
  { table: "referral_attributions", column: "attributed_influencer_id", refers: "influencers" },
  { table: "influencer_earnings", column: "influencer_id", refers: "influencers" },
  { table: "influencer_earnings", column: "business_id", refers: "businesses" },
] as const;
const NAMES = COLUMNS.map((c) => `${c.table}.${c.column}`);
const TABLES = ["referral_codes", "referral_attributions", "influencer_earnings"] as const;

/** A column as production has it: a uuid with a foreign key, ON DELETE CASCADE. */
function uuidShape(c: (typeof COLUMNS)[number]): string {
  const fk = `${c.table}_${c.column}_fkey`;
  return `
    ALTER TABLE ${c.table} DROP CONSTRAINT IF EXISTS ${fk};
    ALTER TABLE ${c.table} ALTER COLUMN ${c.column} TYPE uuid USING ${c.column}::uuid;
    ALTER TABLE ${c.table} ADD CONSTRAINT ${fk} FOREIGN KEY (${c.column}) REFERENCES ${c.refers}(id) ON DELETE CASCADE;`;
}

/** All six as production has them, with the tables emptied. */
const PRODUCTION_SHAPE =
  TABLES.map((t) => `DELETE FROM ${t};`).join("\n") + COLUMNS.map(uuidShape).join("\n");

/**
 * The two referral tables as the retired hand-written migrations made them
 * (src/lib/db/migrations.ts until #247): business and influencer ids as TEXT,
 * with no foreign key. A database made that way needs no change there.
 */
const REFERRALS_AS_TEXT = COLUMNS.filter((c) => c.table !== "influencer_earnings")
  .map(
    (c) => `
    ALTER TABLE ${c.table} DROP CONSTRAINT IF EXISTS ${c.table}_${c.column}_fkey;
    ALTER TABLE ${c.table} ALTER COLUMN ${c.column} TYPE text USING ${c.column}::text;`,
  )
  .join("\n");

let admin: postgres.Sql;
let direct: postgres.Sql;
const closers: Array<() => Promise<void>> = [];
const previousUrl = process.env.DATABASE_URL;
let ip = 0;

/** A new instance: every module loads again, with a connection of its own. */
async function instance() {
  vi.resetModules();
  const connection = await import("@/lib/db/connection");
  closers.push(() => connection.db.close());
  return {
    migrate: await import("@/lib/db/migrate"),
    codes: await import("@/lib/referrals/codes"),
    earnings: await import("@/lib/earnings"),
    auth: await import("@/lib/auth"),
    codeRoute: await import("@/app/api/v1/referrals/code/route"),
    meRoute: await import("@/app/api/v1/referrals/me/route"),
    earningsRoute: await import("@/app/api/v1/influencers/me/earnings/route"),
    users: await import("@/lib/auth/user-store"),
    ownerCode: await import("@/lib/referrals/owner-code"),
  };
}
type Instance = Awaited<ReturnType<typeof instance>>;

/** A signed-in GET, as the dashboard sends one. */
function signedInGet(app: Instance, url: string, who: { id: string; role: "business" | "influencer"; businessId: string | null }) {
  ip += 1;
  return new NextRequest(url, {
    method: "GET",
    headers: {
      "x-nf-client-connection-ip": `10.9.9.${ip}`,
      authorization: `Bearer ${app.auth.signJWT({
        sub: who.id,
        role: who.role,
        email: `${who.id}@example.test`,
        businessId: who.businessId,
        type: "access",
      })}`,
    },
  });
}

const OWNER_LOGIN = { id: OWNER, role: "business", businessId: BIZ } as const;
const CREATOR_LOGIN = { id: CREATOR, role: "influencer", businessId: null } as const;

async function columnTypes(): Promise<Record<string, string>> {
  const rows = await direct`
    select table_name, column_name, data_type from information_schema.columns
     where table_schema = current_schema() and table_name in ${direct(TABLES as unknown as string[])}`;
  const types: Record<string, string> = {};
  for (const r of rows) {
    const name = `${r.table_name}.${r.column_name}`;
    if (NAMES.includes(name)) types[name] = r.data_type as string;
  }
  return types;
}

const all = (type: string) => Object.fromEntries(NAMES.map((n) => [n, type]));

/** The foreign keys still on the six columns, as table.column. */
async function foreignKeys(): Promise<string[]> {
  const rows = await direct`
    select cl.relname as table_name, att.attname as column_name
      from pg_constraint con
      join pg_class cl on cl.oid = con.conrelid
      join pg_attribute att on att.attrelid = con.conrelid and att.attnum = any (con.conkey)
     where con.contype = 'f' and cl.relname in ${direct(TABLES as unknown as string[])}`;
  return rows.map((r) => `${r.table_name}.${r.column_name}`).filter((n) => NAMES.includes(n)).sort();
}

async function indexNames(): Promise<string[]> {
  const rows = await direct`
    select indexname from pg_indexes where tablename in ${direct(TABLES as unknown as string[])} order by 1`;
  return rows.map((r) => r.indexname as string);
}

/** What runMigrations reported for the six columns, by column. */
function outcomes(result: MigrationResult | FixupOutcome[]): Record<string, string> {
  const list = Array.isArray(result) ? result : (result.fixups ?? []);
  return Object.fromEntries(list.filter((f) => NAMES.includes(f.column)).map((f) => [f.column, f.status]));
}

const allStatus = (status: string) => Object.fromEntries(NAMES.map((n) => [n, status]));

async function count(table: string): Promise<number> {
  return (await direct.unsafe(`select count(*)::int as n from ${table}`))[0].n as number;
}

async function recordedMigrations(): Promise<string[]> {
  return (await direct`select name from _migrations order by version`).map((r) => r.name as string);
}

/**
 * Wait until n sessions are queued for an exclusive lock on the table, for at
 * most 3 seconds: under the fix-up's own 5-second lock_timeout, so the test
 * lets go before the waiters give up.
 */
async function waitersFor(table: string, n: number): Promise<void> {
  for (let i = 0; i < 150; i++) {
    const [row] = await direct`
      select count(*)::int as n from pg_locks
       where locktype = 'relation' and relation = ${table}::regclass
         and mode = 'AccessExclusiveLock' and not granted`;
    if (row.n >= n) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`fewer than ${n} sessions waited for a lock on ${table}`);
}

// In CI these tests must run: skipped there, the uuid columns would pass again.
it.runIf(process.env.CI)("runs in CI, where TEST_DATABASE_URL is set, so the tests below are not skipped", () => {
  expect(SERVER, "TEST_DATABASE_URL is not set in CI").toBeTruthy();
});

describe.skipIf(!SERVER)("columns that hold the app's ids, on a real Postgres", () => {
  beforeAll(async () => {
    admin = postgres(SERVER!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin.unsafe(`CREATE DATABASE ${DATABASE}`);
    const url = new URL(SERVER!);
    url.pathname = `/${DATABASE}`;
    process.env.DATABASE_URL = url.toString();
    direct = postgres(url.toString(), { max: 1, onnotice: () => {} });

    // Every table as a new database gets it, then the six as production has them.
    vi.resetModules();
    const connection = await import("@/lib/db/connection");
    closers.push(() => connection.db.close());
    const { generateSQL } = await import("@/lib/db/migrate");
    await direct.unsafe(generateSQL());
    await direct.unsafe(PRODUCTION_SHAPE);
  });

  afterAll(async () => {
    for (const close of closers) await close().catch(() => {});
    await direct?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
  });

  it("production's columns refuse the app's ids: no referral code, no attribution, no earning is saved, and the code routes throw", async () => {
    const app = await instance();

    await expect(app.codes.getOrCreateCode("business", OWNER)).rejects.toMatchObject({ code: "22P02" });
    await expect(app.codes.getOrCreateCode("influencer", CREATOR)).rejects.toMatchObject({ code: "22P02" });
    await expect(
      app.codeRoute.GET(signedInGet(app, "http://localhost/api/v1/referrals/code", OWNER_LOGIN)),
    ).rejects.toMatchObject({ code: "22P02" });
    await expect(
      app.meRoute.GET(signedInGet(app, "http://localhost/api/v1/referrals/me", OWNER_LOGIN)),
    ).rejects.toMatchObject({ code: "22P02" });

    // A code the business can share (made by hand: the app cannot make one here).
    await direct`insert into referral_codes (code) values ('MADEUP2')`;
    await app.codes.recordConversion({
      code: "MADEUP2",
      attributedType: "business",
      attributedId: REFERRED_BIZ,
      attributedEmail: "referred.madeup@example.test",
    });
    await app.earnings.recordEarning({
      influencerId: CREATOR,
      campaignId: "camp_madeup_0001",
      businessId: BIZ,
      submissionId: "subm_madeup_0001",
      amountCents: 1500,
      currency: "USD",
      payoutId: null,
      payoutAt: null,
    });

    expect(await count("referral_codes")).toBe(1);
    expect(await count("referral_attributions")).toBe(0);
    expect(await count("influencer_earnings")).toBe(0);
    // The read throws, and reads as nothing earned.
    expect(await app.earnings.totalEarnedCents(CREATOR)).toBe(0);
    await direct`delete from referral_codes`;
  });

  it("runMigrations, with the schema already recorded, changes all six to text and drops their foreign keys, keeping their indexes", async () => {
    const first = await instance();
    const applied = await first.migrate.runMigrations();
    expect(applied.success).toBe(true);
    await direct.unsafe(PRODUCTION_SHAPE);
    const indexesBefore = await indexNames();
    const { migrate } = await instance();

    const result = await migrate.runMigrations();

    expect(result).toMatchObject({ success: true, skipped: true });
    expect(outcomes(result)).toEqual(allStatus("changed"));
    expect(result.fixups?.filter((f) => NAMES.includes(f.column)).every((f) => f.to === "text" && !f.error)).toBe(true);
    expect(await columnTypes()).toEqual(all("text"));
    expect(await foreignKeys()).toEqual([]);
    expect(await indexNames()).toEqual(indexesBefore);
    expect(indexesBefore).toEqual(
      expect.arrayContaining([
        "referral_codes_business_idx",
        "referral_codes_influencer_idx",
        "referral_attrs_business_idx",
        "referral_attrs_influencer_idx",
        "influencer_earnings_influencer_idx",
        "influencer_earnings_business_idx",
      ]),
    );
  });

  it("then a business and a creator each get one referral code, which another instance finds, and the code route answers", async () => {
    const a = await instance();
    const ownerCode = await a.codes.getOrCreateCode("business", OWNER);
    const creatorCode = await a.codes.getOrCreateCode("influencer", CREATOR);

    const b = await instance();
    expect((await b.codes.getOrCreateCode("business", OWNER)).code).toBe(ownerCode.code);
    expect(await b.codes.findByCode(ownerCode.code)).toMatchObject({ ownerType: "business", ownerId: OWNER });
    expect(await b.codes.findByCode(creatorCode.code)).toMatchObject({ ownerType: "influencer", ownerId: CREATOR });
    expect(await count("referral_codes")).toBe(2);

    const res = await b.codeRoute.GET(signedInGet(b, "http://localhost/api/v1/referrals/code", OWNER_LOGIN));
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ code: ownerCode.code });
  });

  it("then a signup through a business's code is saved as its attribution, and /referrals/me counts it", async () => {
    const app = await instance();
    const { code } = await app.codes.getOrCreateCode("business", OWNER);

    // As signup records it (src/app/api/v1/auth/route.ts): the new business's id.
    await app.codes.recordConversion({
      code,
      attributedType: "business",
      attributedId: REFERRED_BIZ,
      attributedEmail: "referred.madeup@example.test",
    });

    const [row] = await direct`select attributed_business_id, attributed_influencer_id from referral_attributions`;
    expect(row).toEqual({ attributed_business_id: REFERRED_BIZ, attributed_influencer_id: null });

    const res = await app.meRoute.GET(signedInGet(app, "http://localhost/api/v1/referrals/me", OWNER_LOGIN));
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({
      code,
      metrics: { conversions: 1, businessConversions: 1 },
      recentAttributions: [{ type: "business" }],
    });
  });

  it("then a creator's earning is saved and read back, by the earnings route too", async () => {
    const app = await instance();
    await app.earnings.recordEarning({
      influencerId: CREATOR,
      campaignId: "camp_madeup_0002",
      businessId: BIZ,
      submissionId: "subm_madeup_0002",
      amountCents: 2500,
      currency: "USD",
      payoutId: null,
      payoutAt: null,
    });

    const cold = await instance();
    expect(await cold.earnings.totalEarnedCents(CREATOR)).toBe(2500);
    expect(await cold.earnings.recentEarnings(CREATOR)).toEqual([
      expect.objectContaining({ influencerId: CREATOR, businessId: BIZ, amountCents: 2500 }),
    ]);
    const res = await cold.earningsRoute.GET(signedInGet(cold, "http://localhost/api/v1/influencers/me/earnings", CREATOR_LOGIN));
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ lifetime: { cents: 2500 }, recent: [{ businessId: BIZ }] });
  });

  it("a second runMigrations changes nothing and reports no error", async () => {
    const { migrate } = await instance();

    const result = await migrate.runMigrations();

    expect(result).toMatchObject({ success: true, skipped: true });
    expect(result.error).toBeUndefined();
    expect(outcomes(result)).toEqual(allStatus("not-needed"));
    expect(await columnTypes()).toEqual(all("text"));
    expect(await count("referral_codes")).toBe(2);
    expect(await count("referral_attributions")).toBe(1);
    expect(await count("influencer_earnings")).toBe(1);
  });

  it("the campaign page links with the owner's own code, the one the dashboard shows, for a business that signed up after the instance loaded its accounts", async () => {
    const app = await instance();
    // This instance loads its accounts (and makes auth_users); the business signs up after.
    await app.users.ensureUsersSeeded();
    await direct`
      insert into auth_users (id, email, name, password_hash, role, business_id)
      values (${LATE_OWNER}, 'late.madeup@example.test', 'Made-up Florist', 'not-a-real-hash', 'business', ${LATE_BIZ})`;

    const fromPage = await app.ownerCode.ownerReferralCode(LATE_BIZ);
    const fromDashboard = await app.codes.getOrCreateCode("business", LATE_OWNER);

    expect(fromPage).toBe(fromDashboard.code);
    const owners = await direct`
      select business_id from referral_codes where business_id in (${LATE_OWNER}, ${LATE_BIZ})`;
    expect(owners.map((r) => r.business_id)).toEqual([LATE_OWNER]);
  });

  it("referral columns already text, as the retired migrations made them, are left as they are; a uuid earnings table is still changed", async () => {
    await direct.unsafe(PRODUCTION_SHAPE);
    await direct.unsafe(REFERRALS_AS_TEXT);
    const { migrate } = await instance();

    const result = await migrate.runMigrations();

    expect(outcomes(result)).toEqual({
      "referral_codes.business_id": "not-needed",
      "referral_codes.influencer_id": "not-needed",
      "referral_attributions.attributed_business_id": "not-needed",
      "referral_attributions.attributed_influencer_id": "not-needed",
      "influencer_earnings.influencer_id": "changed",
      "influencer_earnings.business_id": "changed",
    });
    expect(await columnTypes()).toEqual(all("text"));
  });

  it("a row already there keeps its id, as text, and the table's row-security policies are re-created as they were", async () => {
    await direct.unsafe(PRODUCTION_SHAPE);
    const [business] = await direct`
      insert into businesses (name, type, email) values ('Made-up Cafe', 'cafe', 'cafe.madeup@example.test') returning id`;
    await direct`insert into referral_codes (business_id, code) values (${business.id}, 'MADEUP3')`;
    const tenant = "current_setting('app.tenant_id', true)";
    await direct.unsafe(`
      ALTER TABLE referral_codes ENABLE ROW LEVEL SECURITY;
      CREATE POLICY referral_codes_tenant_select ON referral_codes
        FOR SELECT USING (business_id::text = ${tenant} OR influencer_id::text = ${tenant});
      CREATE POLICY referral_codes_tenant_insert ON referral_codes
        FOR INSERT WITH CHECK (business_id::text = ${tenant});
    `);
    const policies = async () =>
      (
        await direct`
          select policyname, permissive, roles::text[] as roles, cmd, qual is not null as has_using,
                 with_check is not null as has_check
            from pg_policies where tablename = 'referral_codes' order by policyname`
      ).map((r) => ({ ...r }));
    try {
      const before = await policies();
      expect(before).toHaveLength(2);
      const { migrate } = await instance();

      const result = await migrate.runMigrations();

      expect(outcomes(result)).toEqual(allStatus("changed"));
      expect(await policies()).toEqual(before);
      const [row] = await direct`select business_id from referral_codes where code = 'MADEUP3'`;
      expect(row.business_id).toBe(business.id);
    } finally {
      await direct.unsafe(`
        DROP POLICY IF EXISTS referral_codes_tenant_select ON referral_codes;
        DROP POLICY IF EXISTS referral_codes_tenant_insert ON referral_codes;
        ALTER TABLE referral_codes DISABLE ROW LEVEL SECURITY;
      `);
    }
  });

  it("two instances that both find uuids and wait for a table: each column is changed once, the other instance finds it done, and neither fails", async () => {
    await direct.unsafe(PRODUCTION_SHAPE);
    const a = await instance();
    const b = await instance();

    // A third connection holds referral_codes, so both fix-ups get past their
    // first check (still a uuid) and wait for its lock; then it lets go.
    const holder = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
    let both: Promise<FixupOutcome[][]> | undefined;
    try {
      await holder.begin(async (tx) => {
        await tx`lock table referral_codes in access share mode`;
        both = Promise.all([a.migrate.changeUuidColumnsToText(), b.migrate.changeUuidColumnsToText()]);
        await waitersFor("referral_codes", 2);
      });
      const [fromA, fromB] = await both!;

      for (const name of NAMES) {
        const statuses = [outcomes(fromA)[name], outcomes(fromB)[name]].sort();
        expect(statuses, name).toEqual(["changed", "not-needed"]);
      }
      expect([...fromA, ...fromB].map((o) => o.error).filter(Boolean)).toEqual([]);
    } finally {
      await both?.catch(() => {});
      await holder.end();
    }
    expect(await columnTypes()).toEqual(all("text"));
    expect(await foreignKeys()).toEqual([]);
  });

  it("a view on one table's column: that table is reported and left whole, the others are changed, and the schema is recorded; without the view, the next start changes it", async () => {
    await direct.unsafe(PRODUCTION_SHAPE);
    await direct.unsafe(`CREATE VIEW earnings_by_business AS SELECT business_id FROM influencer_earnings`);
    try {
      await direct`delete from _migrations`;
      const { migrate } = await instance();

      const result = await migrate.runMigrations();

      expect(result).toMatchObject({ success: true, skipped: false });
      expect(await recordedMigrations()).toEqual([result.migrationName]);
      expect(outcomes(result)).toEqual({
        "referral_codes.business_id": "changed",
        "referral_codes.influencer_id": "changed",
        "referral_attributions.attributed_business_id": "changed",
        "referral_attributions.attributed_influencer_id": "changed",
        "influencer_earnings.influencer_id": "failed",
        "influencer_earnings.business_id": "failed",
      });
      for (const f of result.fixups!.filter((f) => f.column.startsWith("influencer_earnings."))) {
        expect(f).toMatchObject({ to: "text", error: expect.stringContaining("cannot alter type of a column used by a view or rule") });
      }
      expect(await columnTypes()).toMatchObject({
        "influencer_earnings.influencer_id": "uuid",
        "influencer_earnings.business_id": "uuid",
      });
      expect(await foreignKeys()).toEqual(["influencer_earnings.business_id", "influencer_earnings.influencer_id"]);

      await direct.unsafe(`DROP VIEW earnings_by_business`);
      const next = await instance();
      const again = await next.migrate.runMigrations();

      expect(again).toMatchObject({ success: true, skipped: true });
      expect(outcomes(again)).toMatchObject({
        "influencer_earnings.influencer_id": "changed",
        "influencer_earnings.business_id": "changed",
      });
      expect(await columnTypes()).toEqual(all("text"));
    } finally {
      // Whatever happened above, the view goes: left behind, it would stop every
      // later test from changing business_id's type.
      await direct.unsafe(`DROP VIEW IF EXISTS earnings_by_business`);
    }
  });

  it("a new database gets all six as text, with no foreign key, and the fix-up finds nothing to change", async () => {
    await direct.unsafe(`DROP TABLE referral_codes, referral_attributions, influencer_earnings CASCADE`);
    await direct`delete from _migrations`;
    const { migrate } = await instance();

    const result = await migrate.runMigrations();

    expect(result).toMatchObject({ success: true, skipped: false });
    expect(outcomes(result)).toEqual(allStatus("not-needed"));
    expect(await columnTypes()).toEqual(all("text"));
    expect(await foreignKeys()).toEqual([]);
  });
});

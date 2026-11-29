/**
 * The API-key store against a real Postgres, so its SQL is checked too.
 *
 * A fake database takes a value of any type and returns whatever a test tells
 * it to. That is how a store that could save no key at all passed every test:
 * api_keys.business_id was a uuid, business ids are not, and the store only
 * logged the refusal. Here the real statements run: the boot migration's
 * change of an existing api_keys table, then keys made, read and revoked by
 * two instances, each with its own connection, as two serverless instances
 * would.
 *
 * Runs only when TEST_DATABASE_URL names a Postgres server where it may
 * create, and then drop, a database of its own; CI's test job sets one.
 * Skipped otherwise. All keys, ids and names here are made up.
 */

import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import postgres from "postgres";

const SERVER = process.env.TEST_DATABASE_URL;
const DATABASE = `sp_api_keys_test_${process.pid}`;
const BIZ = "biz_usr_0f1e2d3c4b5a6978";

const TENANT = "current_setting('app.tenant_id', true)";

/**
 * api_keys as production has it: business_id a uuid with a foreign key to
 * businesses, under the four row-security policies the migrations made.
 */
const PRODUCTION_SHAPE = `
  DELETE FROM api_keys;
  DROP POLICY IF EXISTS api_keys_tenant_select ON api_keys;
  DROP POLICY IF EXISTS api_keys_tenant_insert ON api_keys;
  DROP POLICY IF EXISTS api_keys_tenant_update ON api_keys;
  DROP POLICY IF EXISTS api_keys_tenant_delete ON api_keys;
  ALTER TABLE api_keys DROP CONSTRAINT IF EXISTS api_keys_business_id_fkey;
  ALTER TABLE api_keys ALTER COLUMN business_id TYPE uuid USING business_id::uuid;
  ALTER TABLE api_keys ADD CONSTRAINT api_keys_business_id_fkey
    FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE CASCADE;
  ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;
  ALTER TABLE api_keys FORCE ROW LEVEL SECURITY;
  CREATE POLICY api_keys_tenant_select ON api_keys FOR SELECT USING (business_id::text = ${TENANT});
  CREATE POLICY api_keys_tenant_insert ON api_keys FOR INSERT WITH CHECK (business_id::text = ${TENANT});
  CREATE POLICY api_keys_tenant_update ON api_keys FOR UPDATE
    USING (business_id::text = ${TENANT}) WITH CHECK (business_id::text = ${TENANT});
  CREATE POLICY api_keys_tenant_delete ON api_keys FOR DELETE USING (business_id::text = ${TENANT});
`;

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
    keys: await import("@/lib/auth/api-keys"),
    migrate: await import("@/lib/db/migrate"),
  };
}

async function columnType(): Promise<string> {
  const [row] = await direct`
    select data_type from information_schema.columns
     where table_schema = current_schema() and table_name = 'api_keys' and column_name = 'business_id'`;
  return row.data_type;
}

async function businessIdForeignKeys(): Promise<string[]> {
  const rows = await direct`
    select con.conname from pg_constraint con
      join pg_attribute att on att.attrelid = con.conrelid and att.attnum = any (con.conkey)
     where con.conrelid = 'api_keys'::regclass and con.contype = 'f' and att.attname = 'business_id'`;
  return rows.map((r) => r.conname as string);
}

async function policies() {
  const rows = await direct`
    select policyname, permissive, roles::text[] as roles, cmd, qual, with_check
      from pg_policies where tablename = 'api_keys' order by policyname`;
  return rows.map((r) => ({
    name: r.policyname as string,
    permissive: r.permissive as string,
    roles: r.roles as string[],
    cmd: r.cmd as string,
    // Each still compares business_id, as text, with the tenant set for the session.
    usesTenant: [r.qual, r.with_check].every((e) => e === null || /business_id.*app\.tenant_id/.test(String(e))),
    hasUsing: r.qual !== null,
    hasCheck: r.with_check !== null,
  }));
}

// In CI these tests must run: skipped there, a broken statement would pass
// again the way the uuid column did.
it.runIf(process.env.CI)("runs in CI, where TEST_DATABASE_URL is set, so the tests below are not skipped", () => {
  expect(SERVER, "TEST_DATABASE_URL is not set in CI").toBeTruthy();
});

describe.skipIf(!SERVER)("API keys on a real Postgres", () => {
  beforeAll(async () => {
    admin = postgres(SERVER!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin.unsafe(`CREATE DATABASE ${DATABASE}`);
    const url = new URL(SERVER!);
    url.pathname = `/${DATABASE}`;
    process.env.DATABASE_URL = url.toString();
    direct = postgres(url.toString(), { max: 1, onnotice: () => {} });

    // Every table as a new database gets it, then api_keys as production has it.
    const { migrate } = await instance();
    await direct.unsafe(migrate.generateSQL());
    await direct.unsafe(PRODUCTION_SHAPE);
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

  it("production's api_keys refuses a key for a business id, which is why none was ever stored", async () => {
    const { keys } = await instance();

    const made = keys.createApiKey({ businessId: BIZ, agentName: "made-up agent", permissions: ["read"] });

    expect(await made.saved).toBe(false);
    expect((await direct`select count(*)::int as n from api_keys`)[0].n).toBe(0);
  });

  it("the boot migration changes business_id to text, keeping its rows, indexes and policies", async () => {
    const [business] = await direct`
      insert into businesses (name, type, email) values ('Made-up Cafe', 'cafe', 'owner@example.test') returning id`;
    await direct`
      insert into api_keys (business_id, agent_name, key_hash, key_prefix)
      values (${business.id}, 'older key', ${"ab".repeat(32)}, '0badc0de')`;
    const policiesBefore = await policies();
    expect(policiesBefore).toHaveLength(4);
    const { migrate } = await instance();

    const result = await migrate.runMigrations();

    expect(result.success).toBe(true);
    expect(await columnType()).toBe("text");
    expect(await businessIdForeignKeys()).toEqual([]);
    expect(await policies()).toEqual(policiesBefore);
    const [older] = await direct`select business_id from api_keys where key_prefix = '0badc0de'`;
    expect(older.business_id).toBe(business.id);
    const [index] = await direct`select 1 as found from pg_indexes where indexname = 'api_keys_business_id_idx'`;
    expect(index?.found).toBe(1);
  });

  it("two instances starting at once both get through: one changes the column, the other finds it done", async () => {
    await direct.unsafe(PRODUCTION_SHAPE);
    const policiesBefore = await policies();
    const a = await instance();
    const b = await instance();

    await Promise.all([a.migrate.changeApiKeysBusinessIdToText(), b.migrate.changeApiKeysBusinessIdToText()]);

    expect(await columnType()).toBe("text");
    expect(await businessIdForeignKeys()).toEqual([]);
    expect(await policies()).toEqual(policiesBefore);
  });

  it("a key made on one instance is let in on another; revoked there, it is refused here within 30 seconds", async () => {
    const there = await instance();
    const here = await instance();
    const made = there.keys.createApiKey({ businessId: BIZ, agentName: "made-up agent", permissions: ["read", "write"] });
    expect(await made.saved).toBe(true);

    await here.keys.loadApiKey(made.plaintext);
    expect(here.keys.verifyApiKey(made.plaintext)?.id).toBe(made.record.id);

    vi.useFakeTimers({ toFake: ["Date"] });
    expect(await there.keys.revokeApiKey({ id: made.record.id, businessId: BIZ })).toBe(true);
    vi.setSystemTime(Date.now() + 30_000);

    await here.keys.loadApiKey(made.plaintext);
    expect(here.keys.verifyApiKey(made.plaintext)).toBeNull();
    expect(here.keys.apiKeyNotYetCheckable(made.plaintext)).toBe(false); // refused, not "retry"
  });

  it("another instance lists the key, and revokes it for its own business only", async () => {
    const there = await instance();
    const here = await instance();
    const made = there.keys.createApiKey({ businessId: BIZ, agentName: "made-up agent", permissions: ["read"] });
    expect(await made.saved).toBe(true);

    expect(await here.keys.loadBusinessApiKeys(BIZ)).toBe(true);
    expect(here.keys.listApiKeysForBusiness(BIZ).map((k) => k.id)).toContain(made.record.id);
    expect(await here.keys.revokeApiKey({ id: made.record.id, businessId: "biz_usr_another000000000" })).toBe(false);
    expect(await here.keys.revokeApiKey({ id: made.record.id, businessId: BIZ })).toBe(true);

    const [row] = await direct`select active from api_keys where id = ${made.record.id}`;
    expect(row.active).toBe(false);
  });

  it("a made-up key is refused after one lookup that finds nothing", async () => {
    const { keys } = await instance();
    const madeUp = `sp_live_0e0e0e0e_${"cd".repeat(16)}`;

    await keys.loadApiKey(madeUp);

    expect(keys.verifyApiKey(madeUp)).toBeNull();
    expect(keys.apiKeyNotYetCheckable(madeUp)).toBe(false);
  });
});

/**
 * Agent sign-in against a real Postgres, so its SQL is checked too.
 *
 * The two-instance test (src/app/api/v1/__tests__/agent-auth-other-instance.test.ts)
 * fakes the database, so it cannot show that the statements do what they
 * say: that the database's clock decides the 60 seconds, that a code is
 * claimed once even by two instances at the same moment, or that a key the
 * database refused rolls its claim back. Here the real statements run, and
 * each instance has its own connection, as two serverless instances would.
 *
 * Runs only when TEST_DATABASE_URL names a Postgres server where it may
 * create, and then drop, a database of its own; CI's test job sets one.
 * Skipped otherwise. All ids and names here are made up.
 */

import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { createHash } from "node:crypto";
import postgres from "postgres";

const SERVER = process.env.TEST_DATABASE_URL;
const DATABASE = `sp_agent_auth_test_${process.pid}`;
const BIZ = "biz_usr_0f1e2d3c4b5a6978";
const OWNER = "usr_0f1e2d3c4b5a6978";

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
    agentAuth: await import("@/lib/auth/agent-auth"),
    keys: await import("@/lib/auth/api-keys"),
    migrate: await import("@/lib/db/migrate"),
  };
}

type Instance = Awaited<ReturnType<typeof instance>>;

let agentCount = 0;

/** Approve a made-up agent on `on` and return its code and name. */
async function approve(on: Instance, agentName = `made-up agent ${++agentCount}`) {
  const code = await on.agentAuth.saveAuthorization({
    businessId: BIZ,
    approvedBy: OWNER,
    agentName,
    scope: ["read.campaigns", "write.campaigns"],
    redirectUri: "https://agent.example.test/callback",
  });
  expect(code).toMatch(/^[0-9a-f]{64}$/);
  return { code: code!, agentName };
}

const hashOf = (code: string) => createHash("sha256").update(code, "utf8").digest("hex");

async function approvalRow(code: string) {
  const [row] = await direct`select * from agent_authorizations where code_hash = ${hashOf(code)}`;
  return row;
}

async function keysNamed(agentName: string) {
  return direct`select id, business_id, agent_name, permissions, active from api_keys where agent_name = ${agentName}`;
}

// In CI these tests must run: skipped there, a broken statement would pass.
it.runIf(process.env.CI)("runs in CI, where TEST_DATABASE_URL is set, so the tests below are not skipped", () => {
  expect(SERVER, "TEST_DATABASE_URL is not set in CI").toBeTruthy();
});

describe.skipIf(!SERVER)("agent sign-in on a real Postgres", () => {
  let a: Instance;
  let b: Instance;

  beforeAll(async () => {
    admin = postgres(SERVER!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin.unsafe(`CREATE DATABASE ${DATABASE}`);
    const url = new URL(SERVER!);
    url.pathname = `/${DATABASE}`;
    process.env.DATABASE_URL = url.toString();
    direct = postgres(url.toString(), { max: 1, onnotice: () => {} });

    // Every table as the first start after the deploy makes it.
    const { migrate } = await instance();
    await direct.unsafe(migrate.generateSQL());

    a = await instance();
    b = await instance();
  });

  afterAll(async () => {
    for (const close of closers) await close().catch(() => {});
    await direct?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
  });

  it("an approval saved on one instance is exchanged on another, for a key every instance can check", async () => {
    const { code, agentName } = await approve(a);

    const redeemed = await b.agentAuth.redeemAuthorization(code);

    expect(redeemed.status).toBe("issued");
    if (redeemed.status !== "issued") return;
    expect(redeemed).toMatchObject({ businessId: BIZ, agentName, scope: ["read.campaigns", "write.campaigns"] });
    const rows = await keysNamed(agentName);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: redeemed.keyId, business_id: BIZ, active: true });
    expect([...rows[0].permissions].sort()).toEqual(["read", "write"]);
    expect((await approvalRow(code)).api_key_id).toBe(redeemed.keyId);

    expect(b.keys.verifyApiKey(redeemed.plaintext)?.id).toBe(redeemed.keyId);
    await a.keys.loadApiKey(redeemed.plaintext);
    expect(a.keys.verifyApiKey(redeemed.plaintext)?.id).toBe(redeemed.keyId);
  });

  it("a code is exchanged once: again on either instance, it is refused", async () => {
    const { code, agentName } = await approve(a);
    expect((await b.agentAuth.redeemAuthorization(code)).status).toBe("issued");

    expect((await a.agentAuth.redeemAuthorization(code)).status).toBe("invalid");
    expect((await b.agentAuth.redeemAuthorization(code)).status).toBe("invalid");
    expect(await keysNamed(agentName)).toHaveLength(1);
  });

  it("two instances exchanging one code at the same moment make exactly one key", async () => {
    for (let round = 0; round < 5; round++) {
      const { code, agentName } = await approve(a);

      const both = await Promise.all([a.agentAuth.redeemAuthorization(code), b.agentAuth.redeemAuthorization(code)]);

      expect(both.map((r) => r.status).sort()).toEqual(["invalid", "issued"]);
      expect(await keysNamed(agentName)).toHaveLength(1);
    }
  });

  it("the database's clock decides the 60 seconds", async () => {
    const { code, agentName } = await approve(a);
    const row = await approvalRow(code);
    expect(new Date(row.expires_at).getTime() - new Date(row.created_at).getTime()).toBe(60_000);

    await direct`update agent_authorizations set expires_at = now() - interval '1 second' where code_hash = ${hashOf(code)}`;

    expect((await b.agentAuth.redeemAuthorization(code)).status).toBe("invalid");
    expect(await keysNamed(agentName)).toHaveLength(0);
  });

  it("a key the database refuses rolls the claim back: the code works once the key can be saved", async () => {
    const { code, agentName } = await approve(a, "refused agent");
    await direct.unsafe(`ALTER TABLE api_keys ADD CONSTRAINT refuse_agent CHECK (agent_name <> 'refused agent')`);
    try {
      expect((await b.agentAuth.redeemAuthorization(code)).status).toBe("unavailable");
      const row = await approvalRow(code);
      expect(row.used_at).toBeNull();
      expect(row.api_key_id).toBeNull();
      expect(await keysNamed(agentName)).toHaveLength(0);
    } finally {
      await direct.unsafe(`ALTER TABLE api_keys DROP CONSTRAINT refuse_agent`);
    }

    expect((await b.agentAuth.redeemAuthorization(code)).status).toBe("issued");
    expect(await keysNamed(agentName)).toHaveLength(1);
  });

  it("a commit the database refuses leaves no key and the code unused, and gives the connection back", async () => {
    await direct.unsafe(`
      CREATE FUNCTION refuse_at_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'refused at commit'; END $$;
      CREATE CONSTRAINT TRIGGER refuse_claim_at_commit AFTER UPDATE ON agent_authorizations
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
        WHEN (NEW.agent_name = 'refused at commit') EXECUTE FUNCTION refuse_at_commit();
    `);
    const { code, agentName } = await approve(a, "refused at commit");
    try {
      // More times than an instance has connections (3): one not given back would show.
      for (let attempt = 0; attempt < 4; attempt++) {
        expect((await b.agentAuth.redeemAuthorization(code)).status).toBe("unavailable");
      }
      const row = await approvalRow(code);
      expect(row.used_at).toBeNull();
      expect(row.api_key_id).toBeNull();
      expect(await keysNamed(agentName)).toHaveLength(0);
    } finally {
      await direct.unsafe(`
        DROP TRIGGER refuse_claim_at_commit ON agent_authorizations;
        DROP FUNCTION refuse_at_commit();
      `);
    }

    expect((await b.agentAuth.redeemAuthorization(code)).status).toBe("issued");
    expect(await keysNamed(agentName)).toHaveLength(1);
  });

  it("stores the code's hash and what was approved, never the code or a key", async () => {
    const { code, agentName } = await approve(a);
    const redeemed = await b.agentAuth.redeemAuthorization(code);
    if (redeemed.status !== "issued") throw new Error(`not issued: ${redeemed.status}`);

    const row = await approvalRow(code);
    expect(row).toMatchObject({
      business_id: BIZ,
      approved_by: OWNER,
      agent_name: agentName,
      scope: ["read.campaigns", "write.campaigns"],
      redirect_uri: "https://agent.example.test/callback",
    });
    const everything = JSON.stringify([
      await direct`select * from agent_authorizations`,
      await direct`select * from api_keys`,
    ]);
    expect(everything).not.toContain(code);
    expect(everything).not.toContain(redeemed.plaintext);
  });

  it("approvals more than a day old are deleted when a new one is saved", async () => {
    await direct`
      insert into agent_authorizations (code_hash, business_id, approved_by, agent_name, scope, redirect_uri, expires_at, created_at)
      values (${"0".repeat(64)}, ${BIZ}, ${OWNER}, 'old agent', '{read.campaigns}', 'https://agent.example.test/callback',
              now() - interval '25 hours', now() - interval '25 hours')`;

    await approve(b);

    expect(await direct`select 1 from agent_authorizations where agent_name = 'old agent'`).toHaveLength(0);
  });
});

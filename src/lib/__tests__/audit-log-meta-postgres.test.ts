/**
 * The audit log saves an entry's `meta` as a JSON object and reads it back as
 * one, against a real Postgres.
 *
 * `audit_log.meta` is jsonb. The writer sent JSON.stringify(meta), and
 * postgres.js serializes a jsonb parameter itself, so every row's meta was one
 * JSON string holding the object: `meta->>'reason'` found nothing, and the
 * admin audit view got a string where it expected an object. Rows already
 * saved that way are still read back as objects. A fake database stores the
 * string either way, so no test saw it.
 *
 * Runs only when TEST_DATABASE_URL names a Postgres server where it may create,
 * and then drop, a database of its own; CI's test job sets one. Skipped
 * otherwise. All values here are made up.
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import postgres from "postgres";

const SERVER = process.env.TEST_DATABASE_URL;
const DATABASE = `sp_audit_meta_test_${process.pid}`;

let admin: postgres.Sql;
let direct: postgres.Sql;
let closeDb: (() => Promise<void>) | undefined;
const previousUrl = process.env.DATABASE_URL;
let auditLog: typeof import("@/lib/audit-log");

// In CI these tests must run: skipped there, the string meta would pass again.
it.runIf(process.env.CI)("runs in CI, where TEST_DATABASE_URL is set, so the tests below are not skipped", () => {
  expect(SERVER, "TEST_DATABASE_URL is not set in CI").toBeTruthy();
});

describe.skipIf(!SERVER)("audit_log.meta on a real Postgres", () => {
  beforeAll(async () => {
    admin = postgres(SERVER!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin.unsafe(`CREATE DATABASE ${DATABASE}`);
    const url = new URL(SERVER!);
    url.pathname = `/${DATABASE}`;
    process.env.DATABASE_URL = url.toString();
    direct = postgres(url.toString(), { max: 1, onnotice: () => {} });

    vi.resetModules();
    const connection = await import("@/lib/db/connection");
    closeDb = () => connection.db.close();
    const { generateSQL } = await import("@/lib/db/migrate");
    await direct.unsafe(generateSQL());
    auditLog = await import("@/lib/audit-log");
  });

  beforeEach(async () => {
    await direct`delete from audit_log`;
  });

  afterAll(async () => {
    await closeDb?.().catch(() => {});
    await direct?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
  });

  it("saves meta as an object Postgres can read inside", async () => {
    await auditLog.audit({
      action: "auth.login_failed",
      actor: "user:usr_madeup000000001",
      ok: false,
      meta: { reason: "made-up reason", attempts: 2 },
    });

    const rows = await direct`select jsonb_typeof(meta) as kind, meta->>'reason' as reason from audit_log`;
    expect(rows).toEqual([{ kind: "object", reason: "made-up reason" }]);
  });

  it("reads meta back as the object it was given", async () => {
    await auditLog.audit({
      action: "auth.login_failed",
      actor: "user:usr_madeup000000002",
      ok: false,
      meta: { reason: "made-up reason", attempts: 2 },
    });

    const { entries, fromDb } = await auditLog.queryAuditLog({ actor: "user:usr_madeup000000002" });

    expect(fromDb).toBe(true);
    expect(entries).toHaveLength(1);
    expect(entries[0].meta).toEqual({ reason: "made-up reason", attempts: 2 });
  });

  it("a write that fails is logged, never swallowed, and audit() still resolves", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await direct.unsafe(`ALTER TABLE audit_log RENAME TO audit_log_away`);
    try {
      await expect(
        auditLog.audit({ action: "auth.login_failed", actor: "user:usr_madeup000000004", ok: false }),
      ).resolves.toBeUndefined();

      expect(logged).toHaveBeenCalledWith("[audit] db write failed:", expect.stringContaining("audit_log"));
    } finally {
      await direct.unsafe(`ALTER TABLE audit_log_away RENAME TO audit_log`);
      logged.mockRestore();
    }
  });

  it("reads a row saved the old way, meta as one JSON string, back as its object", async () => {
    await direct`
      insert into audit_log (action, actor, ok, meta)
      values ('auth.login_failed', 'user:usr_madeup000000003', false,
              to_jsonb(${JSON.stringify({ reason: "saved the old way" })}::text))`;

    const { entries } = await auditLog.queryAuditLog({ actor: "user:usr_madeup000000003" });

    expect(entries).toHaveLength(1);
    expect(entries[0].meta).toEqual({ reason: "saved the old way" });
  });
});

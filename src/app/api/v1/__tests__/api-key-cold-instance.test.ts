/**
 * An API key on a cold instance.
 *
 * Each instance keeps API keys in memory, and key checks are synchronous. A
 * key request that reached a fresh instance before its keys were read from
 * Postgres was refused 401 as if the key were invalid, and a read that failed
 * was never tried again, so the instance went on refusing every key it had
 * not made itself.
 *
 * Now:
 *   - a request that carries a well-formed key has the key read from the
 *     database first, 3 seconds at most; a request with no key, or one that
 *     could never be valid, does not wait;
 *   - where a route refuses the caller and a well-formed key could not be
 *     checked (the database did not answer), the answer is 503 with
 *     Retry-After, never 401, so an agent does not throw away a good key; a
 *     route that never needed the key answers as it always did;
 *   - a failed read is tried again once Retry-After has passed;
 *   - the dashboard's key list, revoke and agent activity read from the
 *     database too, and answer 503 rather than an empty list or a false "not
 *     found".
 * Keys made and revoked on other instances: api-key-other-instance.test.ts.
 *
 * Only the database is faked. The key store, the auth helpers and the routes
 * are the real ones, loaded fresh for each test the way a new instance loads
 * them. All keys, ids and URLs here are made up.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { readApiKeysStatement, pick, answer } from "@/__tests__/helpers/fake-api-keys-sql";

const { dbQuery, captureError } = vi.hoisted(() => ({ dbQuery: vi.fn(), captureError: vi.fn() }));

vi.mock("@/lib/monitoring", () => ({ captureError: (...args: unknown[]) => captureError(...args) }));

vi.mock("@/lib/db/connection", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db/connection")>();
  // Not an InMemoryConnection, so the key store (and every other module that
  // checks) treats this as a configured database and loads from it.
  return { ...real, db: { query: (...args: unknown[]) => dbQuery(...args) } };
});

const BIZ = "biz_test_cold";
const PREFIX = "0c01d5a7";
/** A key whose row is in the database but not yet in this instance's memory. */
const KEY = `sp_live_${PREFIX}_${"9f".repeat(16)}`;
/** KEY's id. api_keys.id is a uuid column. */
const KEY_ID = "0c01d5a7-0000-4000-8000-000000000001";
/** Same prefix, different secret: well-formed, and no row has it. */
const UNKNOWN_KEY = `sp_live_${PREFIX}_${"00".repeat(16)}`;

type KeyRow = {
  id: string;
  business_id: string;
  agent_name: string;
  key_hash: string;
  key_prefix: string;
  permissions: string[];
  active: boolean;
  last_used_at: string | null;
  expires_at: string | null;
  created_at: string;
};

function rowFor(plaintext: string, id: string): KeyRow {
  const prefix = plaintext.split("_")[2];
  return {
    id,
    business_id: BIZ,
    agent_name: "test agent",
    key_hash: createHash("sha256").update(plaintext, "utf8").digest("hex"),
    key_prefix: prefix,
    permissions: ["read", "write"],
    active: true,
    last_used_at: null,
    expires_at: null,
    created_at: "2026-11-01T12:00:00.000Z",
  };
}

/** The rows the key store wrote itself: inserted, and revoked. */
let written: Array<Record<string, unknown>> = [];

/**
 * The database. A read of api_keys finds the rows `keyRows()` gives at that
 * moment (it may wait, or throw to fail the read), and the rows the key store
 * wrote itself that keyRows() does not mention. Writes succeed, and a revoke
 * returns the row it changed. Every other query finds nothing.
 */
function database(keyRows: () => Promise<KeyRow[]>): void {
  written = [];
  dbQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
    const statement = readApiKeysStatement(sql, params);
    switch (statement.kind) {
      case "other":
        return answer([]);
      case "insert":
        written.push(statement.row);
        return answer([]);
      case "update": {
        let row = written.find((r) => r.id === statement.id);
        if (!row) {
          const read = (await keyRows()).find((r) => r.id === statement.id);
          if (read) written.push((row = { ...read }));
        }
        if (!row || row.business_id !== statement.businessId) return answer([]);
        if (statement.setsInactive) row.active = false;
        return answer([pick(row, statement.returning)]);
      }
      case "select": {
        const rows: Array<Record<string, unknown>> = await keyRows();
        const all = [...rows, ...written.filter((w) => !rows.some((r) => r.id === w.id))];
        return answer(all.filter((r) => r[statement.column] === statement.value).map((r) => pick(r, statement.columns)));
      }
    }
  });
}

/** How many times the key store has read api_keys. */
const keyReads = () => dbQuery.mock.calls.filter(([sql]) => /\bfrom api_keys\b/i.test(String(sql))).length;

function gate(): { opened: Promise<void>; open: () => void } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

/** Long enough for a request to get as far as it can while its key is read. */
const pause = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

let ip = 0;
function request(path: string, headers: Record<string, string>, method = "GET"): NextRequest {
  ip += 1;
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers: { "x-nf-client-connection-ip": `10.7.0.${ip}`, ...headers },
  });
}

/** The business owner, signed in: an access JWT and a CSRF token from this instance's modules. */
async function ownerHeaders(): Promise<Record<string, string>> {
  const { signJWT } = await import("@/lib/auth");
  const { generateCsrfToken } = await import("@/lib/security/csrf");
  const sub = "usr_test_cold_owner";
  const token = signJWT({ sub, role: "business", email: "owner@example.test", businessId: BIZ, type: "access" });
  return { authorization: `Bearer ${token}`, "x-csrf-token": generateCsrfToken(sub) };
}

type Call = (headers: Record<string, string>) => Promise<Response>;

/**
 * Every way a route takes its caller: through withTiming (most routes), and
 * the handlers that are not wrapped in it.
 */
const ENTRY_POINTS: Array<{ name: string; load: () => Promise<Call> }> = [
  {
    name: "GET /webhooks (withTiming, requireAuth)",
    load: async () => {
      const { GET } = await import("../webhooks/route");
      return (h) => GET(request("/api/v1/webhooks", h));
    },
  },
  {
    name: "GET /businesses/redemptions (withTenant)",
    load: async () => {
      const { GET } = await import("../businesses/redemptions/route");
      return (h) => GET(request(`/api/v1/businesses/redemptions?businessId=${BIZ}`, h));
    },
  },
  {
    name: "HEAD /events (authenticate)",
    load: async () => {
      const { HEAD } = await import("../events/route");
      return (h) => HEAD(request("/api/v1/events", h, "HEAD"));
    },
  },
  {
    name: "GET /influencers/me/earnings (requireAuth)",
    load: async () => {
      const { GET } = await import("../influencers/me/earnings/route");
      return (h) => GET(request("/api/v1/influencers/me/earnings", h));
    },
  },
];

/**
 * Two more handlers outside withTiming. Once past the key check they write a
 * referral code, which this fake database cannot answer, so they are checked
 * for the 503 only: a key reaches them only once the keys are loaded.
 */
const REFERRAL_ENTRY_POINTS: typeof ENTRY_POINTS = [
  {
    name: "GET /referrals/me (requireAuth)",
    load: async () => {
      const { GET } = await import("../referrals/me/route");
      return (h) => GET(request("/api/v1/referrals/me", h));
    },
  },
  {
    name: "GET /referrals/code (requireAuth)",
    load: async () => {
      const { GET } = await import("../referrals/code/route");
      return (h) => GET(request("/api/v1/referrals/code", h));
    },
  },
];

const webhooks = ENTRY_POINTS[0];

beforeEach(() => {
  // A new instance: every module, the key store included, loads again.
  vi.resetModules();
  dbQuery.mockReset();
  captureError.mockReset();
});

describe("a key request on a cold instance", () => {
  it.each(ENTRY_POINTS)("$name waits for the keys to load, then lets the key in", async ({ load }) => {
    const keys = gate();
    database(async () => {
      await keys.opened;
      return [rowFor(KEY, KEY_ID)];
    });
    const call = await load();

    const pending = call({ "x-api-key": KEY });
    await pause();
    keys.open();

    expect((await pending).status).toBe(200);
  });

  it("is let in with the key as a Bearer token too", async () => {
    const keys = gate();
    database(async () => {
      await keys.opened;
      return [rowFor(KEY, KEY_ID)];
    });
    const call = await webhooks.load();

    const pending = call({ authorization: `Bearer ${KEY}` });
    await pause();
    keys.open();

    expect((await pending).status).toBe(200);
  });

  it("is still refused 401 for a key that has no row, once the keys have loaded", async () => {
    database(async () => [rowFor(KEY, KEY_ID)]);
    const call = await webhooks.load();

    const res = await call({ "x-api-key": UNKNOWN_KEY });

    expect(res.status).toBe(401);
  });

  it("does not hold up a request that carries no key", async () => {
    database(() => new Promise<KeyRow[]>(() => {})); // the key load never answers
    const call = await webhooks.load();
    const { authorization } = await ownerHeaders();

    const res = await Promise.race([call({ authorization }), pause(2_000).then(() => null)]);

    expect(res?.status).toBe(200);
  });
});

describe("a key request when the database cannot be read", () => {
  it.each([...ENTRY_POINTS, ...REFERRAL_ENTRY_POINTS])("$name answers 503 with Retry-After, never 401", async ({ load }) => {
    database(async () => {
      throw new Error("connection terminated");
    });
    const call = await load();

    const res = await call({ "x-api-key": KEY });

    expect(res.status).toBe(503);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("says so in the body, so an agent knows to retry rather than replace the key", async () => {
    database(async () => {
      throw new Error("connection terminated");
    });
    const call = await webhooks.load();

    const res = await call({ "x-api-key": KEY });

    expect((await res.json()).error.code).toBe("SERVICE_UNAVAILABLE");
  });

  it("reports the failed read to monitoring", async () => {
    database(async () => {
      throw new Error("connection terminated");
    });
    const call = await webhooks.load();

    await call({ "x-api-key": KEY });

    const reports = captureError.mock.calls.filter(([, context]) => (context as { source?: string })?.source === "api-keys.lookup");
    expect(reports.length).toBeGreaterThan(0);
  });

  it("still lets in a key this instance made itself", async () => {
    database(async () => {
      throw new Error("connection terminated");
    });
    const call = await webhooks.load();
    const { createApiKey } = await import("@/lib/auth/api-keys");
    const made = createApiKey({ businessId: BIZ, agentName: "test agent made here", permissions: ["read"] });
    expect(await made.saved).toBe(true); // the write went through; only reads fail

    const res = await call({ "x-api-key": made.plaintext });

    expect(res.status).toBe(200);
  });

  it("refuses 401, not 503, a key this instance revoked itself", async () => {
    database(async () => {
      throw new Error("connection terminated");
    });
    const call = await webhooks.load();
    const { createApiKey, revokeApiKey } = await import("@/lib/auth/api-keys");
    const made = createApiKey({ businessId: BIZ, agentName: "test agent revoked here", permissions: ["read"] });
    expect(await revokeApiKey({ id: made.record.id, businessId: BIZ })).toBe(true);

    const res = await call({ "x-api-key": made.plaintext });

    expect(res.status).toBe(401);
  });

  it("refuses a malformed key 401, since no read could make it valid", async () => {
    database(async () => {
      throw new Error("connection terminated");
    });
    const call = await webhooks.load();

    const res = await call({ "x-api-key": "not-a-key" });

    expect(res.status).toBe(401);
  });

  it("does not change the answer of a route that never reads the key", async () => {
    database(async () => {
      throw new Error("connection terminated");
    });
    const { GET } = await import("../pricing/route");

    const res = await GET(request("/api/v1/pricing?actionId=ig_st", { "x-api-key": KEY }));

    expect(res.status).toBe(200);
  });

  it("does not refuse a signed-in caller that also sends a key", async () => {
    database(async () => {
      throw new Error("connection terminated");
    });
    const call = await webhooks.load();
    const { authorization } = await ownerHeaders();

    const res = await call({ authorization, "x-api-key": UNKNOWN_KEY });

    expect(res.status).toBe(200);
  });
});

describe("a request whose key could never be valid", () => {
  it("does not wait for the keys, whether malformed or not a Social Perks key at all", async () => {
    database(() => new Promise<KeyRow[]>(() => {})); // a read of the keys never answers
    const call = await webhooks.load();

    for (const value of ["not-a-key", "an-internal-cron-secret"]) {
      const res = await Promise.race([call({ "x-api-key": value }), pause(2_000).then(() => null)]);
      expect(res?.status).toBe(401);
    }
  });
});

describe("a key read that does not answer", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("holds a key request no longer than 3 seconds, then answers 503 to retry", async () => {
    database(() => new Promise<KeyRow[]>(() => {}));
    const call = await webhooks.load();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const pending = call({ "x-api-key": KEY });
    await vi.advanceTimersByTimeAsync(3_000);
    const res = await Promise.race([pending, new Promise<null>((resolve) => setImmediate(() => resolve(null)))]);

    expect(res?.status).toBe(503);
  });
});

describe("a key read that never answers", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is given up after 10 seconds, so a key request once Retry-After has passed reads the key again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let databaseAnswers = false;
    database(() => (databaseAnswers ? Promise.resolve([rowFor(KEY, KEY_ID)]) : new Promise<KeyRow[]>(() => {})));
    const call = await webhooks.load();
    const first = call({ "x-api-key": KEY }); // its read of the key starts, and hangs
    await vi.advanceTimersByTimeAsync(3_000);
    expect((await first).status).toBe(503);
    await vi.advanceTimersByTimeAsync(7_000); // 10 seconds: the read is given up
    databaseAnswers = true;
    await vi.advanceTimersByTimeAsync(5_000); // and Retry-After has passed

    const pending = call({ "x-api-key": KEY });
    await vi.advanceTimersByTimeAsync(0);
    const res = await Promise.race([pending, new Promise<null>((resolve) => setImmediate(() => resolve(null)))]);

    expect(res?.status).toBe(200);
    expect(keyReads()).toBe(2);
  });
});

describe("after a failed key read", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not query the database again until Retry-After has passed, then reads the key and lets it in", async () => {
    let databaseUp = false;
    database(async () => {
      if (!databaseUp) throw new Error("connection terminated");
      return [rowFor(KEY, KEY_ID)];
    });
    const call = await webhooks.load();
    vi.useFakeTimers({ toFake: ["Date"] });

    expect((await call({ "x-api-key": KEY })).status).toBe(503); // the read failed
    expect(keyReads()).toBe(1);
    databaseUp = true;
    expect((await call({ "x-api-key": KEY })).status).toBe(503); // not asked again yet
    expect(keyReads()).toBe(1);

    vi.setSystemTime(Date.now() + 5_000);
    expect((await call({ "x-api-key": KEY })).status).toBe(200);
    expect(keyReads()).toBe(2);
  });
});

describe("a key revoked on this instance while its row is being read again", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stays revoked when the read returns the row as it was before the revoke", async () => {
    const keys = gate();
    let rows: KeyRow[] = [];
    database(async () => {
      await keys.opened;
      return rows;
    });
    const call = await webhooks.load();
    const { createApiKey, revokeApiKey } = await import("@/lib/auth/api-keys");
    const made = createApiKey({ businessId: BIZ, agentName: "test agent revoked", permissions: ["read"] });
    expect(await made.saved).toBe(true);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 25_000); // the row is due to be read again
    // The read finds the row as it was while the key was still active.
    rows = [rowFor(made.plaintext, made.record.id)];
    const pending = call({ "x-api-key": made.plaintext });
    await pause();
    expect(await revokeApiKey({ id: made.record.id, businessId: BIZ })).toBe(true);

    keys.open();

    expect((await pending).status).toBe(401);
    expect((await call({ "x-api-key": made.plaintext })).status).toBe(401);
  });
});

describe("the dashboard's key pages on a cold instance", () => {
  it("list the business's keys once they have loaded", async () => {
    const keys = gate();
    database(async () => {
      await keys.opened;
      return [rowFor(KEY, KEY_ID)];
    });
    const { GET } = await import("../api-keys/route");

    const pending = GET(request("/api/v1/api-keys", await ownerHeaders()));
    await pause();
    keys.open();
    const res = await pending;

    expect(res.status).toBe(200);
    expect((await res.json()).data.keys.map((k: { id: string }) => k.id)).toEqual([KEY_ID]);
  });

  it("answer 503, not an empty list, when the keys cannot be loaded", async () => {
    database(async () => {
      throw new Error("connection terminated");
    });
    const { GET } = await import("../api-keys/route");

    const res = await GET(request("/api/v1/api-keys", await ownerHeaders()));

    expect(res.status).toBe(503);
  });

  it("revoke a key this instance has not loaded yet, and the key stops working", async () => {
    const keys = gate();
    database(async () => {
      await keys.opened;
      return [rowFor(KEY, KEY_ID)];
    });
    const { DELETE } = await import("../api-keys/[id]/route");
    const call = await webhooks.load();

    const pending = DELETE(request(`/api/v1/api-keys/${KEY_ID}`, await ownerHeaders(), "DELETE"), {
      params: Promise.resolve({ id: KEY_ID }),
    });
    await pause();
    keys.open();

    expect((await pending).status).toBe(200);
    expect((await call({ "x-api-key": KEY })).status).toBe(401);
  });

  it("show the agent's activity once the keys have loaded", async () => {
    const keys = gate();
    database(async () => {
      await keys.opened;
      return [rowFor(KEY, KEY_ID)];
    });
    const { GET } = await import("../agent-activity/route");

    const pending = GET(request("/api/v1/agent-activity", await ownerHeaders()));
    await pause();
    keys.open();
    const res = await pending;

    expect(res.status).toBe(200);
    expect((await res.json()).data.agents.map((a: { apiKeyId: string }) => a.apiKeyId)).toEqual([KEY_ID]);
  });
});

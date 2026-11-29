/**
 * An API key on a cold instance.
 *
 * Each instance keeps its API keys in memory and loads every active key from
 * Postgres when the key store's module first loads. Key checks are
 * synchronous, and until that query answered the store was empty, so a key
 * request that reached a fresh instance in that window was refused 401 as if
 * the key were invalid. A load that failed was never tried again, so the
 * instance went on refusing every key it had not made itself.
 *
 * Now a request that carries a key waits for the load, a failed load is tried
 * again by the next key request, and while the keys cannot be loaded a
 * well-formed key the store does not hold gets 503 with Retry-After, never
 * 401, so an agent does not throw away a good key.
 *
 * Only the database is faked. The key store, the auth helpers and the routes
 * are the real ones, loaded fresh for each test the way a new instance loads
 * them. All keys, ids and URLs here are made up.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";

const { dbQuery } = vi.hoisted(() => ({ dbQuery: vi.fn() }));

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
/** Same prefix, different secret: well-formed, and no row has it. */
const UNKNOWN_KEY = `sp_live_${PREFIX}_${"00".repeat(16)}`;

interface KeyRow {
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
}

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

/** Answer the key store's load with `keyRows()`; every other query finds nothing. */
function database(keyRows: () => Promise<KeyRow[]>): void {
  dbQuery.mockImplementation(async (sql: string) => {
    if (/\bfrom api_keys\b/i.test(sql)) {
      const rows = await keyRows();
      return { rows, rowCount: rows.length, duration: 0 };
    }
    return { rows: [], rowCount: 0, duration: 0 };
  });
}

function gate(): { opened: Promise<void>; open: () => void } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

/** Long enough for a request to get as far as it can while the keys load. */
const pause = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

let ip = 0;
function request(path: string, headers: Record<string, string>, method = "GET"): NextRequest {
  ip += 1;
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers: { "x-nf-client-connection-ip": `10.7.0.${ip}`, ...headers },
  });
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
});

describe("a key request on a cold instance", () => {
  it.each(ENTRY_POINTS)("$name waits for the keys to load, then lets the key in", async ({ load }) => {
    const keys = gate();
    database(async () => {
      await keys.opened;
      return [rowFor(KEY, "key_test_cold")];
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
      return [rowFor(KEY, "key_test_cold")];
    });
    const call = await webhooks.load();

    const pending = call({ authorization: `Bearer ${KEY}` });
    await pause();
    keys.open();

    expect((await pending).status).toBe(200);
  });

  it("is still refused 401 for a key that has no row, once the keys have loaded", async () => {
    database(async () => [rowFor(KEY, "key_test_cold")]);
    const call = await webhooks.load();

    const res = await call({ "x-api-key": UNKNOWN_KEY });

    expect(res.status).toBe(401);
  });

  it("does not hold up a request that carries no key", async () => {
    database(() => new Promise<KeyRow[]>(() => {})); // the key load never answers
    const call = await webhooks.load();
    const { signJWT } = await import("@/lib/auth");
    const owner = signJWT({ sub: "usr_test_cold_owner", role: "business", email: "owner@example.test", businessId: BIZ, type: "access" });

    const res = await Promise.race([
      call({ authorization: `Bearer ${owner}` }),
      pause(2_000).then(() => null),
    ]);

    expect(res?.status).toBe(200);
  });
});

describe("a key request when the keys cannot be loaded", () => {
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

  it("loads the keys again on the next key request, and lets the key in", async () => {
    let databaseUp = false;
    database(async () => {
      if (!databaseUp) throw new Error("connection terminated");
      return [rowFor(KEY, "key_test_cold")];
    });
    const call = await webhooks.load();

    expect((await call({ "x-api-key": KEY })).status).toBe(503);
    databaseUp = true;
    expect((await call({ "x-api-key": KEY })).status).toBe(200);
  });

  it("still lets in a key this instance made itself", async () => {
    database(async () => {
      throw new Error("connection terminated");
    });
    const call = await webhooks.load();
    const { createApiKey } = await import("@/lib/auth/api-keys");
    const made = createApiKey({ businessId: BIZ, agentName: "test agent made here", permissions: ["read"] });

    const res = await call({ "x-api-key": made.plaintext });

    expect(res.status).toBe(200);
  });

  it("refuses a malformed key 401, since no load could make it valid", async () => {
    database(async () => {
      throw new Error("connection terminated");
    });
    const call = await webhooks.load();

    const res = await call({ "x-api-key": "not-a-key" });

    expect(res.status).toBe(401);
  });
});

describe("a key revoked on this instance while the keys load", () => {
  it("stays revoked when the load returns the row read before the revoke", async () => {
    const keys = gate();
    let rows: KeyRow[] = [];
    database(async () => {
      await keys.opened;
      return rows;
    });
    const call = await webhooks.load();
    const { createApiKey, revokeApiKey } = await import("@/lib/auth/api-keys");
    const made = createApiKey({ businessId: BIZ, agentName: "test agent revoked", permissions: ["read"] });
    // The load read the row while the key was still active.
    rows = [rowFor(made.plaintext, made.record.id)];
    expect(revokeApiKey({ id: made.record.id, businessId: BIZ })).toBe(true);

    keys.open();
    await pause(); // the load finishes and writes what it read

    expect((await call({ "x-api-key": made.plaintext })).status).toBe(401);
  });
});

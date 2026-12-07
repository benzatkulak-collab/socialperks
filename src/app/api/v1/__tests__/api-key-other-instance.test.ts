/**
 * An API key made or revoked on another instance.
 *
 * Production runs as serverless functions. Each instance keeps API keys in
 * its own memory, and an instance runs one request at a time, so an agent's
 * calls land on whichever instance is free; the MCP route forwards every tool
 * call to the REST API over HTTP, which always reaches another instance.
 * An instance used to read the keys once, when it started, so a key made
 * after that was refused there with 401, and its dashboard did not list it.
 *
 * What holds:
 *   - a key this instance does not hold is looked up in the database (by its
 *     prefix, which is indexed) before the request is refused;
 *   - a key's row is read again once it is 30 seconds old, so a key revoked
 *     on any instance is refused here within 30 seconds;
 *   - the dashboard reads the business's keys from the database, and a revoke
 *     is made in the database first, so either works on any instance;
 *   - of two reads, the one sent later wins, even within one millisecond;
 *     and a read sent before this instance's own write was answered never
 *     undoes it: a key revoked here stays revoked, and a key being saved here
 *     stays held;
 *   - a new key is handed out only once its row is in the database, and a
 *     revoke answers "revoked" only once the database says so; otherwise 503;
 *   - the lookups are bounded: a made-up key's prefix is looked up at most
 *     once every 5 minutes, and an instance looks up at most 10 keys it does
 *     not hold at once, then 1 a second; past that it answers 503 to retry.
 *
 * Two instances share one fake api_keys table, which understands only the
 * statements the key store sends; everything else is the real code, loaded
 * once per instance the way a new instance loads it. All keys, ids, emails
 * and URLs here are made up.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { readApiKeysStatement, pick, answer, type KeyRow } from "@/__tests__/helpers/fake-api-keys-sql";

const { dbQuery } = vi.hoisted(() => ({ dbQuery: vi.fn() }));

vi.mock("@/lib/monitoring", () => ({ captureError: () => {} }));

vi.mock("@/lib/db/connection", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db/connection")>();
  // Not an InMemoryConnection, so every store treats this as a configured
  // database: every instance in a test talks to the same one.
  return { ...real, db: { query: (...args: unknown[]) => dbQuery(...args) } };
});

/** Shaped like a real business id (biz_<user id>): not a uuid. */
const BIZ = "biz_usr_0f1e2d3c4b5a6978";
const OWNER = "usr_0f1e2d3c4b5a6978";

/** The api_keys table every instance in a test reads and writes. */
let table: KeyRow[] = [];
/** While true, the database refuses every write to api_keys. */
let writesFail = false;
/** While true, a write to api_keys never answers. */
let writesHang = false;
/** While true, the database refuses every read of api_keys. */
let readsFail = false;
/** How many times the instances have read api_keys. */
let readCount = 0;
/** While set, a write to api_keys takes effect, and answers, only once this settles. */
let writesHeld: Promise<void> | null = null;
/**
 * While set, a read of api_keys answers only once this settles, with the
 * table as it was when the read was sent, as a Postgres read sees it.
 */
let readsHeld: Promise<void> | null = null;

/** A promise to hold reads or writes with, and the function that lets them go. */
function gate(): { opened: Promise<void>; open: () => void } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

/** Answer a statement about api_keys from `table`, as Postgres would; anything else finds nothing. */
async function database(sql: string, params: unknown[] = []) {
  const statement = readApiKeysStatement(sql, params);
  if (statement.kind === "insert" || statement.kind === "update") {
    if (writesHang) await new Promise(() => {});
    if (writesHeld) await writesHeld;
    if (writesFail) throw new Error("connection terminated");
  }
  switch (statement.kind) {
    case "other":
      return answer([]);
    case "insert":
      if (!table.some((r) => r.id === statement.row.id)) table.push(statement.row);
      return answer([]);
    case "update": {
      const hit = table.filter((r) => r.id === statement.id && r.business_id === statement.businessId);
      if (statement.setsInactive) for (const r of hit) r.active = false;
      return answer(hit.map((r) => pick(r, statement.returning)));
    }
    case "select": {
      readCount += 1;
      if (readsFail) throw new Error("connection terminated");
      const rows = table.filter((r) => r[statement.column] === statement.value).map((r) => pick(r, statement.columns));
      if (readsHeld) await readsHeld;
      return answer(rows);
    }
  }
}

const reads = () => readCount;

const pause = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

let ip = 0;
function request(path: string, headers: Record<string, string>, method = "GET", body?: unknown): NextRequest {
  ip += 1;
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers: {
      "x-nf-client-connection-ip": `10.8.${Math.floor(ip / 250)}.${ip % 250}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

interface Instance {
  keys: typeof import("@/lib/auth/api-keys");
  /** GET /api/v1/webhooks: a route that needs a caller. */
  webhooks(headers: Record<string, string>): Promise<Response>;
  /** The owner's dashboard calls, signed in on this instance. */
  listKeys(): Promise<Response>;
  createKey(): Promise<Response>;
  revokeKey(id: string): Promise<Response>;
  approveAgent(): Promise<Response>;
}

/** A new instance: every module, the key store included, loads again. */
async function startInstance(): Promise<Instance> {
  vi.resetModules();
  const keys = await import("@/lib/auth/api-keys");
  const webhooksRoute = await import("../webhooks/route");
  const keysRoute = await import("../api-keys/route");
  const keyRoute = await import("../api-keys/[id]/route");
  const approveRoute = await import("../agent-auth/approve/route");
  const { signJWT } = await import("@/lib/auth");
  const { generateCsrfToken } = await import("@/lib/security/csrf");
  const { subscriptions } = await import("@/lib/billing/store");

  // The business is on Pro, so it may mint keys.
  const now = new Date();
  subscriptions.set(`sub_${BIZ}`, {
    id: `sub_${BIZ}`,
    businessId: BIZ,
    customerId: `cus_${BIZ}`,
    plan: "professional",
    billingPeriod: "monthly",
    status: "active",
    currentPeriodStart: now.toISOString(),
    currentPeriodEnd: new Date(now.getTime() + 30 * 86_400_000).toISOString(),
    cancelAtPeriodEnd: false,
    createdAt: now.toISOString(),
  });

  const owner = () => ({
    authorization: `Bearer ${signJWT({ sub: OWNER, role: "business", email: "owner@example.test", businessId: BIZ, type: "access" })}`,
    "x-csrf-token": generateCsrfToken(OWNER),
  });

  // Whatever the instance reads as it starts has finished before the test goes on.
  await pause();

  return {
    keys,
    webhooks: (headers) => webhooksRoute.GET(request("/api/v1/webhooks", headers)),
    listKeys: () => keysRoute.GET(request("/api/v1/api-keys", owner())),
    createKey: () =>
      keysRoute.POST(request("/api/v1/api-keys", owner(), "POST", { agentName: "made-up agent", permissions: ["read", "write"] })),
    revokeKey: (id) =>
      keyRoute.DELETE(request(`/api/v1/api-keys/${id}`, owner(), "DELETE"), { params: Promise.resolve({ id }) }),
    approveAgent: () =>
      approveRoute.POST(
        request("/api/v1/agent-auth/approve", owner(), "POST", {
          agentName: "made-up agent",
          scope: ["read.campaigns", "write.campaigns"],
          redirectUri: "https://agent.example.test/callback",
        }),
      ),
  };
}

/** Make a key on `instance`, and wait until it has been saved. */
async function makeKeyOn(instance: Instance): Promise<{ plaintext: string; id: string }> {
  const made = instance.keys.createApiKey({ businessId: BIZ, agentName: "made-up agent", permissions: ["read", "write"] });
  await made.saved;
  return { plaintext: made.plaintext, id: made.record.id };
}

/** A key that is well-formed and has no row, under its own prefix. */
const madeUpKey = (n: number) => `sp_live_${n.toString(16).padStart(8, "0")}_${"ab".repeat(16)}`;

beforeEach(() => {
  table = [];
  writesFail = false;
  writesHang = false;
  readsFail = false;
  readCount = 0;
  writesHeld = null;
  readsHeld = null;
  dbQuery.mockReset();
  dbQuery.mockImplementation(database);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a key made on another instance after this one started", () => {
  it("is let in here", async () => {
    const here = await startInstance();
    const there = await startInstance();
    const key = await makeKeyOn(there);

    expect((await here.webhooks({ "x-api-key": key.plaintext })).status).toBe(200);
  });

  it("is let in here as a Bearer token too", async () => {
    const here = await startInstance();
    const there = await startInstance();
    const key = await makeKeyOn(there);

    expect((await here.webhooks({ authorization: `Bearer ${key.plaintext}` })).status).toBe(200);
  });

  it("is in this instance's dashboard list", async () => {
    const here = await startInstance();
    const there = await startInstance();
    const key = await makeKeyOn(there);

    const res = await here.listKeys();

    expect(res.status).toBe(200);
    expect((await res.json()).data.keys.map((k: { id: string }) => k.id)).toContain(key.id);
  });

  it("can be revoked through this instance, and then stops working on the one that made it", async () => {
    const here = await startInstance();
    const there = await startInstance();
    const key = await makeKeyOn(there);
    vi.useFakeTimers({ toFake: ["Date"] });

    expect((await here.revokeKey(key.id)).status).toBe(200);
    expect((await here.webhooks({ "x-api-key": key.plaintext })).status).toBe(401);

    vi.setSystemTime(Date.now() + 30_000);
    expect((await there.webhooks({ "x-api-key": key.plaintext })).status).toBe(401);
  });
});

describe("a key revoked on another instance", () => {
  it("is refused here within 30 seconds", async () => {
    const there = await startInstance();
    const key = await makeKeyOn(there);
    const here = await startInstance();
    expect((await here.webhooks({ "x-api-key": key.plaintext })).status).toBe(200);
    vi.useFakeTimers({ toFake: ["Date"] });

    expect(await there.keys.revokeApiKey({ id: key.id, businessId: BIZ })).toBe(true);
    vi.setSystemTime(Date.now() + 30_000);

    expect((await here.webhooks({ "x-api-key": key.plaintext })).status).toBe(401);
  });

  it("is not let in here once its row is 30 seconds old, even while the database cannot be read (503, to retry)", async () => {
    const there = await startInstance();
    const key = await makeKeyOn(there);
    const here = await startInstance();
    expect((await here.webhooks({ "x-api-key": key.plaintext })).status).toBe(200);
    vi.useFakeTimers({ toFake: ["Date"] });

    expect(await there.keys.revokeApiKey({ id: key.id, businessId: BIZ })).toBe(true);
    readsFail = true;
    vi.setSystemTime(Date.now() + 30_000);

    const res = await here.webhooks({ "x-api-key": key.plaintext });
    expect(res.status).toBe(503);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("is shown as revoked in this instance's dashboard list at once", async () => {
    const there = await startInstance();
    const key = await makeKeyOn(there);
    const here = await startInstance();
    // The key check and the list below read the key in the same millisecond,
    // as two quick requests often do: the list's later read must still win.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-29T20:00:00.000Z"));
    expect((await here.webhooks({ "x-api-key": key.plaintext })).status).toBe(200);

    expect(await there.keys.revokeApiKey({ id: key.id, businessId: BIZ })).toBe(true);
    const res = await here.listKeys();

    const listed = (await res.json()).data.keys.find((k: { id: string }) => k.id === key.id);
    expect(listed?.active).toBe(false);
  });
});

describe("a key whose row is no longer in the database", () => {
  it("leaves this instance's dashboard list at once, even when its key was checked in the same millisecond", async () => {
    const there = await startInstance();
    const key = await makeKeyOn(there);
    const here = await startInstance();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-29T20:00:00.000Z"));
    expect((await here.webhooks({ "x-api-key": key.plaintext })).status).toBe(200);

    // Nothing in the app deletes a key's row: this one was removed by hand.
    table = table.filter((r) => r.id !== key.id);
    const res = await here.listKeys();

    expect(res.status).toBe(200);
    expect((await res.json()).data.keys.map((k: { id: string }) => k.id)).not.toContain(key.id);
  });
});

describe("the dashboard's list read, answered after this instance's own write", () => {
  // All of it within one millisecond: which answer is newer must not depend on the clock.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-29T20:00:00.000Z"));
  });

  const listedKey = async (res: Response, id: string) =>
    (await res.json()).data.keys.find((k: { id: string }) => k.id === id) as { active: boolean } | undefined;

  it("does not undo a revoke made here after the list was asked for", async () => {
    const here = await startInstance();
    const key = await makeKeyOn(here);
    const heldReads = gate();
    readsHeld = heldReads.opened;
    const listing = here.listKeys(); // its read finds the key active
    await pause();

    expect((await here.revokeKey(key.id)).status).toBe(200);
    heldReads.open();

    expect((await listedKey(await listing, key.id))?.active).toBe(false);
    expect((await here.webhooks({ "x-api-key": key.plaintext })).status).toBe(401);
  });

  it("does not undo a revoke made here that was answered after the list was asked for", async () => {
    const here = await startInstance();
    const key = await makeKeyOn(here);
    const heldWrites = gate();
    writesHeld = heldWrites.opened;
    const revoking = here.revokeKey(key.id); // sent, not yet in the table
    await pause();
    const heldReads = gate();
    readsHeld = heldReads.opened;
    const listing = here.listKeys(); // its read still finds the key active
    await pause();

    heldWrites.open();
    expect((await revoking).status).toBe(200);
    heldReads.open();

    expect((await listedKey(await listing, key.id))?.active).toBe(false);
    expect((await here.webhooks({ "x-api-key": key.plaintext })).status).toBe(401);
  });

  it("does not drop a key being saved here when the list, read before the save, lacks it", async () => {
    const here = await startInstance();
    const heldWrites = gate();
    writesHeld = heldWrites.opened;
    const made = here.keys.createApiKey({ businessId: BIZ, agentName: "made-up agent", permissions: ["read", "write"] });
    await pause();
    const heldReads = gate();
    readsHeld = heldReads.opened;
    const listing = here.listKeys(); // its read finds no key yet
    await pause();

    heldReads.open();
    expect((await listing).status).toBe(200);
    heldWrites.open();
    expect(await made.saved).toBe(true);

    // This instance still holds the key it saved, so it lets it in without
    // asking the database, even while the database cannot be read.
    readsFail = true;
    expect((await here.webhooks({ "x-api-key": made.plaintext })).status).toBe(200);
  });
});

describe("writes the other instances depend on", () => {
  it("a key whose row the database refused is not handed out by the dashboard", async () => {
    const here = await startInstance();
    writesFail = true;

    const res = await here.createKey();

    expect(res.status).toBe(503);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(JSON.stringify(await res.json())).not.toMatch(/sp_(live|test)_/);
  });

  it("a save the database does not answer within 5 seconds answers 503, inside the platform's own time limit", async () => {
    const here = await startInstance();
    writesHang = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const pending = here.createKey();
    await vi.advanceTimersByTimeAsync(5_000);
    const res = await Promise.race([pending, new Promise<null>((resolve) => setImmediate(() => resolve(null)))]);

    expect(res?.status).toBe(503);
  });

  it("an agent approval whose key the database refused hands out no code", async () => {
    const here = await startInstance();
    writesFail = true;

    const res = await here.approveAgent();

    expect(res.status).toBe(503);
    expect((await res.json()).data?.code).toBeUndefined();
  });

  it("a revoke the database did not record answers 503, not revoked, and the key still works", async () => {
    const here = await startInstance();
    const key = await makeKeyOn(here);
    writesFail = true;

    const res = await here.revokeKey(key.id);

    expect(res.status).toBe(503);
    expect((await here.webhooks({ "x-api-key": key.plaintext })).status).toBe(200);
  });
});

describe("what the lookups cost", () => {
  it("a key in use is read from the database once, then once every 30 seconds, not on every request", async () => {
    const there = await startInstance();
    const key = await makeKeyOn(there);
    const here = await startInstance();
    readCount = 0;
    vi.useFakeTimers({ toFake: ["Date"] });

    for (let i = 0; i < 5; i++) expect((await here.webhooks({ "x-api-key": key.plaintext })).status).toBe(200);
    expect(reads()).toBe(1);

    vi.setSystemTime(Date.now() + 30_000);
    for (let i = 0; i < 5; i++) expect((await here.webhooks({ "x-api-key": key.plaintext })).status).toBe(200);
    expect(reads()).toBe(2);
  });

  it("a made-up key is looked up once, then refused without a lookup for 5 minutes; no key, or a malformed one, reads nothing", async () => {
    const here = await startInstance();
    readCount = 0;
    vi.useFakeTimers({ toFake: ["Date"] });

    await here.webhooks({});
    await here.webhooks({ "x-api-key": "not-a-key" });
    await here.webhooks({ authorization: "Bearer sp_live_short" });
    expect(reads()).toBe(0);

    for (let i = 0; i < 5; i++) expect((await here.webhooks({ "x-api-key": madeUpKey(1) })).status).toBe(401);
    expect(reads()).toBe(1);

    vi.setSystemTime(Date.now() + 5 * 60_000);
    expect((await here.webhooks({ "x-api-key": madeUpKey(1) })).status).toBe(401);
    expect(reads()).toBe(2);
  });

  it("made-up keys get at most 10 lookups at once, then 1 a second; past that, 503 to retry", async () => {
    const here = await startInstance();
    readCount = 0;
    vi.useFakeTimers({ toFake: ["Date"] });

    for (let n = 1; n <= 10; n++) expect((await here.webhooks({ "x-api-key": madeUpKey(n) })).status).toBe(401);
    expect(reads()).toBe(10);

    const capped = await here.webhooks({ "x-api-key": madeUpKey(11) });
    expect(capped.status).toBe(503);
    expect(Number(capped.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(reads()).toBe(10);

    vi.setSystemTime(Date.now() + 1_000);
    expect((await here.webhooks({ "x-api-key": madeUpKey(12) })).status).toBe(401);
    expect(reads()).toBe(11);
  });
});

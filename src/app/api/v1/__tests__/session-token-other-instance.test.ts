/**
 * A session token made or signed out on another instance.
 *
 * Sign-in returns `token`, a 7-day session token sent back as
 * `Authorization: Bearer <token>` (API.md). For an account without API keys
 * (they are Pro-only) it is the only long-lived Bearer credential. Production
 * runs as serverless functions, each keeping sessions in its own memory, and
 * a client's calls land on whichever instance is free. An instance read every
 * stored session once, when it started, and never again, so:
 *   - a token made on another instance after that was refused here with 401;
 *   - a token signed out on another instance was still let in here, for as
 *     long as this instance lived;
 *   - sign-in handed out a token before its row was written, and a sign-out
 *     answered before its row was deleted, so on an instance frozen after the
 *     answer neither might reach the database at all.
 *
 * What holds (the same design as API keys, api-key-other-instance.test.ts):
 *   - a token this instance does not hold is looked up in the database (one
 *     row, by the token, its primary key) before the request is refused;
 *   - a session's row is read again once it is 30 seconds old, so a token
 *     signed out, or ended, on any instance is refused here within 30 seconds;
 *   - sign-in hands out a token only once its row is written, and sign-out
 *     answers "signed out" only once the database has deleted the row;
 *     otherwise 503;
 *   - the lookups are bounded: a made-up token is looked up at most once
 *     every 5 minutes, and an instance looks up at most 10 tokens it does not
 *     hold at once, then 1 a second; past that it answers 503 to retry.
 *
 * Two instances share one fake auth_sessions table and one fake auth_users
 * table, which understand only the statements the session store and the user
 * store send; everything else is the real code,
 * loaded once per instance the way a new instance loads it. All tokens, ids,
 * emails and passwords here are made up.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { readAuthSessionsStatement, pick, answer, type SessionRow } from "@/__tests__/helpers/fake-auth-sessions-sql";

const { dbQuery } = vi.hoisted(() => ({ dbQuery: vi.fn() }));

vi.mock("@/lib/monitoring", () => ({ captureError: () => {} }));

vi.mock("@/lib/db/connection", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db/connection")>();
  // Not an InMemoryConnection, so every store treats this as a configured
  // database: every instance in a test talks to the same one.
  return { ...real, db: { query: (...args: unknown[]) => dbQuery(...args) } };
});

const OWNER = "usr_0e1d2c3b4a596877";
const BIZ = `biz_${OWNER}`;
const EMAIL = "session-owner@example.test";
const PASSWORD = "made-up-password-7";

/** The auth_sessions table every instance in a test reads and writes. */
let table: SessionRow[] = [];
/** While true, the database refuses every write to auth_sessions. */
let writesFail = false;
/** While true, a write to auth_sessions never answers. */
let writesHang = false;
/** While true, the database refuses every read of auth_sessions. */
let readsFail = false;
/** How many times the instances have read auth_sessions. */
let readCount = 0;

/** The auth_users table every instance in a test reads and writes. */
let accounts: Record<string, unknown>[] = [];

/** Answer a statement the user store sends about auth_users from `accounts`, or undefined for any other. */
function accountsAnswer(sql: string, params: unknown[]) {
  const found = (rows: Record<string, unknown>[]) => ({ rows, rowCount: rows.length, duration: 0 });
  if (/^\s*select \* from auth_users where email = \$1/i.test(sql)) return found(accounts.filter((r) => r.email === params[0]));
  if (/^\s*select \* from auth_users where id = \$1/i.test(sql)) return found(accounts.filter((r) => r.id === params[0]));
  if (/^\s*insert into auth_users\b/i.test(sql)) {
    const [id, email, name, password_hash, role, business_id, suspended_at, suspension_reason, created_at] = params;
    const row = { id, email, name, password_hash, role, business_id, suspended_at, suspension_reason, created_at };
    const at = accounts.findIndex((r) => r.email === email || r.id === id);
    // createUser: never over an account that is there.
    if (/on conflict do nothing/i.test(sql)) {
      if (at >= 0) return found([]);
      accounts.push(row);
      return found([{ id }]);
    }
    // putUser: the whole account, over any with its email.
    if (at >= 0) accounts[at] = row;
    else accounts.push(row);
    return found([]);
  }
  return undefined;
}

/** Answer a statement about auth_sessions from `table`, or about auth_users from `accounts`, as Postgres would; anything else finds nothing. */
async function database(sql: string, params: unknown[] = []) {
  const account = accountsAnswer(sql, params);
  if (account) return account;
  const statement = readAuthSessionsStatement(sql, params);
  if (statement.kind === "insert" || statement.kind === "delete") {
    if (writesHang) await new Promise(() => {});
    if (writesFail) throw new Error("connection terminated");
  }
  switch (statement.kind) {
    case "other":
      return answer([]);
    case "insert":
      if (!table.some((r) => r.token === statement.row.token)) table.push(statement.row);
      return answer([]);
    case "delete": {
      const hit = table.filter((r) => r.token === statement.token);
      table = table.filter((r) => r.token !== statement.token);
      return answer(hit.map((r) => pick(r, statement.returning)));
    }
    case "select":
      readCount += 1;
      if (readsFail) throw new Error("connection terminated");
      return answer(table.filter((r) => r.token === statement.token).map((r) => pick(r, statement.columns)));
    case "select-unexpired":
      readCount += 1;
      if (readsFail) throw new Error("connection terminated");
      return answer(
        table.filter((r) => new Date(String(r.expires_at)).getTime() > Date.now()).map((r) => pick(r, statement.columns)),
      );
  }
}

const reads = () => readCount;

/** True once an instance has sent a session's INSERT. */
const sessionInsertSent = () =>
  dbQuery.mock.calls.some(([sql]) => /^\s*insert into auth_sessions\b/i.test(String(sql)));

const pause = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

let ip = 0;
function request(path: string, headers: Record<string, string>, method = "GET", body?: unknown): NextRequest {
  ip += 1;
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers: {
      "x-nf-client-connection-ip": `10.12.${Math.floor(ip / 250)}.${ip % 250}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

let passwordHash: string | undefined;

interface Instance {
  /** POST /api/v1/auth {action: "login"}, as the owner. */
  signIn(): Promise<Response>;
  /** POST /api/v1/auth {action: "signup"}, for a new account with this email. */
  signUp(email: string): Promise<Response>;
  /** POST /api/v1/auth {action: "logout"}, with the token in the Authorization header. */
  signOut(token: string): Promise<Response>;
  /** POST /api/v1/auth {action: "logout", token}, with these headers. */
  signOutNaming(token: string, headers?: Record<string, string>): Promise<Response>;
  /** POST /api/v1/auth {action: "session"}, with the token in the body. */
  session(token: string): Promise<Response>;
  /** GET /api/v1/webhooks: a route that needs a caller. */
  webhooks(headers: Record<string, string>): Promise<Response>;
  /** HEAD /api/v1/events?token=: the realtime stream, signed in by its query. */
  events(token: string): Promise<Response>;
}

/** A new instance: every module, the session store included, loads again. */
async function startInstance(): Promise<Instance> {
  vi.resetModules();
  const authRoute = await import("../auth/route");
  const webhooksRoute = await import("../webhooks/route");
  const eventsRoute = await import("../events/route");
  const { hashPassword } = await import("@/lib/auth");
  const { putUser, ensureUsersSeeded } = await import("@/lib/auth/user-store");

  passwordHash ??= await hashPassword(PASSWORD);
  await ensureUsersSeeded();
  await putUser({
    id: OWNER,
    email: EMAIL,
    name: "Made-up Owner",
    passwordHash,
    role: "business",
    businessId: BIZ,
    suspendedAt: null,
    suspensionReason: null,
    createdAt: "2026-11-01T15:00:00.000Z",
  });

  // Whatever the instance reads as it starts has finished before the test goes on.
  await pause();

  return {
    signIn: () => authRoute.POST(request("/api/v1/auth", {}, "POST", { action: "login", email: EMAIL, password: PASSWORD })),
    signUp: (email) =>
      authRoute.POST(
        request("/api/v1/auth", {}, "POST", { action: "signup", email, password: PASSWORD, name: "Made-up Newcomer", role: "influencer" }),
      ),
    signOut: (token) => authRoute.POST(request("/api/v1/auth", bearer(token), "POST", { action: "logout" })),
    signOutNaming: (token, headers = {}) => authRoute.POST(request("/api/v1/auth", headers, "POST", { action: "logout", token })),
    session: (token) => authRoute.POST(request("/api/v1/auth", {}, "POST", { action: "session", token })),
    webhooks: (headers) => webhooksRoute.GET(request("/api/v1/webhooks", headers)),
    events: (token) => eventsRoute.HEAD(request(`/api/v1/events?token=${token}`, {}, "HEAD")),
  };
}

/** Sign in on `instance`, and return the session token and access JWT it handed out. */
async function signInFully(instance: Instance): Promise<{ token: string; accessToken: string }> {
  const res = await instance.signIn();
  expect(res.status).toBe(200);
  const { token, accessToken } = (await res.json()).data as { token: string; accessToken: string };
  expect(token).toMatch(/^[0-9a-f]{64}$/);
  return { token, accessToken };
}

/** Sign in on `instance`, and return the session token it handed out. */
async function signInOn(instance: Instance): Promise<string> {
  return (await signInFully(instance)).token;
}

/** How many session deletes the instances have sent. */
const deletes = () => dbQuery.mock.calls.filter(([sql]) => /^\s*delete from auth_sessions\b/i.test(String(sql))).length;

/** A token that is well-formed and has no row. */
const madeUpToken = (n: number) => n.toString(16).padStart(64, "0");

/** Every 64-hex string in a response body: a session token, if one was handed out. */
const tokensIn = (body: unknown) => JSON.stringify(body).match(/\b[0-9a-f]{64}\b/g) ?? [];

beforeEach(() => {
  table = [];
  accounts = [];
  writesFail = false;
  writesHang = false;
  readsFail = false;
  readCount = 0;
  dbQuery.mockReset();
  dbQuery.mockImplementation(database);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a session made on another instance after this one started", () => {
  it("is let in here", async () => {
    const here = await startInstance();
    const there = await startInstance();
    const token = await signInOn(there);

    expect((await here.webhooks(bearer(token))).status).toBe(200);
  });

  it("is found by the sign-in route's session check here", async () => {
    const here = await startInstance();
    const there = await startInstance();
    const token = await signInOn(there);

    const res = await here.session(token);

    expect(res.status).toBe(200);
    expect((await res.json()).data.user.id).toBe(OWNER);
  });

  it("opens the realtime stream here, given as ?token=", async () => {
    const here = await startInstance();
    const there = await startInstance();
    const token = await signInOn(there);

    expect((await here.events(token)).status).toBe(200);
  });

  it("can be signed out through this instance, and then stops working on the one that made it", async () => {
    const here = await startInstance();
    const there = await startInstance();
    const token = await signInOn(there);
    vi.useFakeTimers({ toFake: ["Date"] });

    expect((await here.signOut(token)).status).toBe(200);
    expect((await here.webhooks(bearer(token))).status).toBe(401);

    vi.setSystemTime(Date.now() + 30_000);
    expect((await there.webhooks(bearer(token))).status).toBe(401);
  });
});

describe("a session signed out on another instance", () => {
  it("is refused here within 30 seconds", async () => {
    const there = await startInstance();
    const token = await signInOn(there);
    const here = await startInstance();
    expect((await here.webhooks(bearer(token))).status).toBe(200);
    vi.useFakeTimers({ toFake: ["Date"] });

    expect((await there.signOut(token)).status).toBe(200);
    vi.setSystemTime(Date.now() + 30_000);

    expect((await here.webhooks(bearer(token))).status).toBe(401);
  });

  it("is not let in here once its row is 30 seconds old, even while the database cannot be read (503, to retry)", async () => {
    const there = await startInstance();
    const token = await signInOn(there);
    const here = await startInstance();
    expect((await here.webhooks(bearer(token))).status).toBe(200);
    vi.useFakeTimers({ toFake: ["Date"] });

    expect((await there.signOut(token)).status).toBe(200);
    readsFail = true;
    vi.setSystemTime(Date.now() + 30_000);

    const res = await here.webhooks(bearer(token));
    expect(res.status).toBe(503);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it.each([
    { carrying: "the access JWT as Bearer", headers: (jwt: string) => ({ authorization: `Bearer ${jwt}` }) },
    { carrying: "the access cookie", headers: (jwt: string) => ({ cookie: `sp-access-token=${jwt}` }) },
  ])("is ended by a sign-out that names it in the body while carrying $carrying", async ({ headers }) => {
    const here = await startInstance();
    const there = await startInstance();
    const { token, accessToken } = await signInFully(there);

    const res = await here.signOutNaming(token, headers(accessToken));

    expect(res.status).toBe(200);
    expect((await res.json()).data.sessionDestroyed).toBe(true);
    expect(table).toEqual([]);
    expect((await here.webhooks(bearer(token))).status).toBe(401);
  });

  it("is reported ended by the sign-out, though that instance had not seen it", async () => {
    const here = await startInstance();
    const there = await startInstance();
    const token = await signInOn(there);

    const res = await here.signOut(token);

    expect(res.status).toBe(200);
    expect((await res.json()).data.sessionDestroyed).toBe(true);
    expect(table).toEqual([]);
  });
});

describe("a session whose stored expiry has passed", () => {
  it("is refused here within 30 seconds of its row saying so", async () => {
    const there = await startInstance();
    const token = await signInOn(there);
    const here = await startInstance();
    expect((await here.webhooks(bearer(token))).status).toBe(200);
    vi.useFakeTimers({ toFake: ["Date"] });

    // The row is the record: its expiry, brought forward, holds on every instance.
    for (const r of table) r.expires_at = new Date(Date.now() - 1_000).toISOString();
    vi.setSystemTime(Date.now() + 30_000);

    expect((await here.webhooks(bearer(token))).status).toBe(401);
    expect((await there.webhooks(bearer(token))).status).toBe(401);
  });
});

describe("writes the other instances depend on", () => {
  it("a sign-in whose session the database refused hands out no token", async () => {
    const here = await startInstance();
    writesFail = true;

    const res = await here.signIn();

    expect(res.status).toBe(503);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(tokensIn(await res.json())).toEqual([]);
    expect(res.headers.get("set-cookie") ?? "").not.toMatch(/sp-access-token=[^;]/);
  });

  it("a sign-in whose session save does not answer within 5 seconds answers 503, inside the platform's own time limit", async () => {
    const here = await startInstance();
    writesHang = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const pending = here.signIn();
    // The password check runs first, off the event loop; the save starts after it.
    for (let i = 0; i < 100_000 && !sessionInsertSent(); i++) await new Promise((resolve) => setImmediate(resolve));
    expect(sessionInsertSent()).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    const res = await Promise.race([pending, new Promise<null>((resolve) => setImmediate(() => resolve(null)))]);

    expect(res?.status).toBe(503);
  });

  it("a sign-up whose session the database refused still creates the account, and hands out no session token", async () => {
    const here = await startInstance();
    writesFail = true;

    const res = await here.signUp("newcomer@example.test");

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data.user.email).toBe("newcomer@example.test");
    expect(body.data.token).toBeNull();
    expect(tokensIn(body)).toEqual([]);
  });

  it("two sign-outs of one token while the database hangs both answer 503 within 5 seconds, inside the platform's own time limit", async () => {
    const here = await startInstance();
    const token = await signInOn(here);
    writesHang = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const both = Promise.all([here.signOut(token), here.signOut(token)]);
    await vi.advanceTimersByTimeAsync(5_000);
    const res = await Promise.race([both, new Promise<null>((resolve) => setImmediate(() => resolve(null)))]);

    expect(res?.map((r) => r.status)).toEqual([503, 503]);
  });

  it("a sign-out the database did not record answers 503, not signed out; asked again, it deletes the row", async () => {
    const here = await startInstance();
    const token = await signInOn(here);
    writesFail = true;

    const refused = await here.signOut(token);

    expect(refused.status).toBe(503);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(table.map((r) => r.token)).toEqual([token]);

    writesFail = false;
    expect((await here.signOut(token)).status).toBe(200);
    expect(table).toEqual([]);
  });
});

describe("what the lookups cost", () => {
  it("a new instance reads no sessions until a request carries one", async () => {
    const there = await startInstance();
    await signInOn(there);
    readCount = 0;

    await startInstance();

    expect(reads()).toBe(0);
  });

  it("a session in use is read from the database once, then once every 30 seconds, not on every request", async () => {
    const there = await startInstance();
    const token = await signInOn(there);
    const here = await startInstance();
    readCount = 0;
    vi.useFakeTimers({ toFake: ["Date"] });

    for (let i = 0; i < 5; i++) expect((await here.webhooks(bearer(token))).status).toBe(200);
    expect(reads()).toBe(1);

    vi.setSystemTime(Date.now() + 30_000);
    for (let i = 0; i < 5; i++) expect((await here.webhooks(bearer(token))).status).toBe(200);
    expect(reads()).toBe(2);
  });

  it("a made-up token is looked up once, then refused without a lookup for 5 minutes; no token, or a malformed one, reads nothing", async () => {
    const here = await startInstance();
    readCount = 0;
    vi.useFakeTimers({ toFake: ["Date"] });

    await here.webhooks({});
    await here.webhooks(bearer("not-a-session-token"));
    await here.webhooks(bearer("AB".repeat(32))); // a session token is lowercase
    expect(reads()).toBe(0);

    for (let i = 0; i < 5; i++) expect((await here.webhooks(bearer(madeUpToken(1)))).status).toBe(401);
    expect(reads()).toBe(1);

    vi.setSystemTime(Date.now() + 5 * 60_000);
    expect((await here.webhooks(bearer(madeUpToken(1)))).status).toBe(401);
    expect(reads()).toBe(2);
  });

  it("made-up tokens get at most 10 lookups in a burst, then 1 a second; past that, 503 to retry", async () => {
    const here = await startInstance();
    readCount = 0;
    vi.useFakeTimers({ toFake: ["Date"] });

    for (let n = 1; n <= 10; n++) expect((await here.webhooks(bearer(madeUpToken(n)))).status).toBe(401);
    expect(reads()).toBe(10);

    const capped = await here.webhooks(bearer(madeUpToken(11)));
    expect(capped.status).toBe(503);
    expect(Number(capped.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(reads()).toBe(10);

    vi.setSystemTime(Date.now() + 1_000);
    expect((await here.webhooks(bearer(madeUpToken(12)))).status).toBe(401);
    expect(reads()).toBe(11);
  });

  it("sign-outs of tokens this instance never held get at most 10 deletes in a burst, then 1 a second; past that, 503 to retry", async () => {
    const here = await startInstance();
    vi.useFakeTimers({ toFake: ["Date"] });

    for (let n = 1; n <= 10; n++) expect((await here.signOutNaming(madeUpToken(n))).status).toBe(200);
    expect(deletes()).toBe(10);

    const capped = await here.signOutNaming(madeUpToken(11));
    expect(capped.status).toBe(503);
    expect(Number(capped.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(deletes()).toBe(10);

    vi.setSystemTime(Date.now() + 1_000);
    expect((await here.signOutNaming(madeUpToken(12))).status).toBe(200);
    expect(deletes()).toBe(11);
  });
});

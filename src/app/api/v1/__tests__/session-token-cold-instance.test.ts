/**
 * A session token on a cold instance.
 *
 * Sign-in and sign-up return `token`: a 7-day session token, sent back as
 * `Authorization: Bearer <token>`, and documented that way in API.md. Each
 * instance keeps sessions in memory. It used to load them from Postgres when
 * the auth module first loaded; session checks are synchronous, so a session
 * request that reached a new instance before that load answered was refused
 * 401 as if the token were invalid, and a load that failed was never tried
 * again. API keys had the same fault (see api-key-cold-instance.test.ts).
 * Since then an instance reads a session's row when a request first carries
 * its token (session-token-other-instance.test.ts), and what holds here is:
 *   - a request that carries a well-formed session token waits for that read,
 *     3 seconds at most; one without does not wait;
 *   - where a route refuses the caller and the token could not be checked
 *     (the read failed or has not answered), the answer is 503 with
 *     Retry-After, never 401; the sign-in route's session checks answer the
 *     same way;
 *   - a failed read is reported and tried again once Retry-After has passed;
 *   - sign-out on a new instance deletes the stored session, and a session
 *     signed out here stays signed out when a load that read it finishes.
 *
 * Only the database is faked. The session store, the auth helpers and the
 * routes are the real ones, loaded fresh for each test the way a new instance
 * loads them. "The sessions load" below is the read of the token's row. All
 * tokens, ids and emails here are made up.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const { dbQuery, captureError } = vi.hoisted(() => ({ dbQuery: vi.fn(), captureError: vi.fn() }));

vi.mock("@/lib/monitoring", () => ({ captureError: (...args: unknown[]) => captureError(...args) }));

vi.mock("@/lib/db/connection", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db/connection")>();
  // Not an InMemoryConnection, so the session store treats this as a
  // configured database and loads from it.
  return { ...real, db: { query: (...args: unknown[]) => dbQuery(...args) } };
});

const BIZ = "biz_test_session_cold";
const OWNER = "usr_test_session_cold_owner";
/** A session whose row is in the database but not yet in this instance's memory. */
const TOKEN = "5e".repeat(32);
/** Well-formed, and no row has it. */
const UNKNOWN_TOKEN = "0d".repeat(32);

interface SessionRow {
  token: string;
  user_id: string;
  user_role: string;
  email: string;
  business_id: string | null;
  created_at: string;
  expires_at: string;
}

function rowFor(token: string): SessionRow {
  return {
    token,
    user_id: OWNER,
    user_role: "business",
    email: "owner@example.test",
    business_id: BIZ,
    created_at: new Date(Date.now() - 60_000).toISOString(),
    expires_at: new Date(Date.now() + 6 * 24 * 3_600_000).toISOString(),
  };
}

/** Answer the session load with `sessionRows()`; every other query finds nothing. */
function database(sessionRows: () => Promise<SessionRow[]>): void {
  dbQuery.mockImplementation(async (sql: string) => {
    if (/^\s*select[\s\S]*\bfrom auth_sessions\b/i.test(sql)) {
      const rows = await sessionRows();
      return { rows, rowCount: rows.length, duration: 0 };
    }
    return { rows: [], rowCount: 0, duration: 0 };
  });
}

const fails = async (): Promise<SessionRow[]> => {
  throw new Error("connection terminated");
};

/** How many times the session store has read auth_sessions. */
const sessionLoads = () =>
  dbQuery.mock.calls.filter(([sql]) => /^\s*select[\s\S]*\bfrom auth_sessions\b/i.test(String(sql))).length;

/** The session deletes sent to the database. */
const sessionDeletes = () =>
  dbQuery.mock.calls.filter(([sql]) => /^\s*delete from auth_sessions\b/i.test(String(sql))).map(([, params]) => params);

function gate(): { opened: Promise<void>; open: () => void } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

/** Long enough for a request to get as far as it can while the sessions load. */
const pause = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

let ip = 0;
function request(path: string, headers: Record<string, string>, method = "GET", body?: unknown): NextRequest {
  ip += 1;
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers: {
      "x-nf-client-connection-ip": `10.11.0.${ip}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

type Call = (headers: Record<string, string>) => Promise<Response>;

/** Every way a route takes its caller: through withTiming, and the handlers that are not wrapped in it. */
const ENTRY_POINTS: Array<{ name: string; letIn: number; load: () => Promise<Call> }> = [
  {
    name: "GET /webhooks (withTiming, requireAuth)",
    letIn: 200,
    load: async () => {
      const { GET } = await import("../webhooks/route");
      return (h) => GET(request("/api/v1/webhooks", h));
    },
  },
  {
    name: "GET /businesses/redemptions (withTenant)",
    letIn: 200,
    load: async () => {
      const { GET } = await import("../businesses/redemptions/route");
      return (h) => GET(request(`/api/v1/businesses/redemptions?businessId=${BIZ}`, h));
    },
  },
  {
    name: "HEAD /events (authenticate)",
    letIn: 200,
    load: async () => {
      const { HEAD } = await import("../events/route");
      return (h) => HEAD(request("/api/v1/events", h, "HEAD"));
    },
  },
  {
    name: "HEAD /events?token= (a session token in the query)",
    letIn: 200,
    load: async () => {
      const { HEAD } = await import("../events/route");
      // The token travels in the query, as an EventSource sends it; the headers carry nothing.
      return () => HEAD(request(`/api/v1/events?token=${TOKEN}`, {}, "HEAD"));
    },
  },
  {
    name: "GET /influencers/me/earnings (requireAuth)",
    letIn: 200,
    load: async () => {
      const { GET } = await import("../influencers/me/earnings/route");
      return (h) => GET(request("/api/v1/influencers/me/earnings", h));
    },
  },
];

/** Handlers that write once past the check, which this fake database cannot answer: checked for the 503 only. */
const REFERRAL_ENTRY_POINTS: typeof ENTRY_POINTS = [
  {
    name: "GET /referrals/me (requireAuth)",
    letIn: 200,
    load: async () => {
      const { GET } = await import("../referrals/me/route");
      return (h) => GET(request("/api/v1/referrals/me", h));
    },
  },
  {
    name: "GET /referrals/code (requireAuth)",
    letIn: 200,
    load: async () => {
      const { GET } = await import("../referrals/code/route");
      return (h) => GET(request("/api/v1/referrals/code", h));
    },
  },
];

const webhooks = ENTRY_POINTS[0];

beforeEach(() => {
  // A new instance: every module, the session store included, loads again.
  vi.resetModules();
  dbQuery.mockReset();
  captureError.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a session-token request on a cold instance", () => {
  it.each(ENTRY_POINTS)("$name waits for the sessions to load, then lets the token in", async ({ load, letIn }) => {
    const sessions = gate();
    database(async () => {
      await sessions.opened;
      return [rowFor(TOKEN)];
    });
    const call = await load();

    const pending = call(bearer(TOKEN));
    await pause();
    sessions.open();

    expect((await pending).status).toBe(letIn);
  });

  it("is still refused 401 for a token that has no row, once the sessions have loaded", async () => {
    database(async () => [rowFor(TOKEN)]);
    const call = await webhooks.load();

    expect((await call(bearer(UNKNOWN_TOKEN))).status).toBe(401);
  });

  it("does not hold up a request that carries no session token", async () => {
    database(() => new Promise<SessionRow[]>(() => {})); // the session load never answers
    const call = await webhooks.load();
    const { signJWT } = await import("@/lib/auth");
    const jwt = signJWT({ sub: OWNER, role: "business", email: "owner@example.test", businessId: BIZ, type: "access" });

    const res = await Promise.race([call(bearer(jwt)), pause(2_000).then(() => null)]);

    expect(res?.status).toBe(200);
  });
});

describe("a session-token request when the sessions cannot be loaded", () => {
  it.each([...ENTRY_POINTS, ...REFERRAL_ENTRY_POINTS])("$name answers 503 with Retry-After, never 401", async ({ load }) => {
    database(fails);
    const call = await load();

    const res = await call(bearer(TOKEN));

    expect(res.status).toBe(503);
    // A HEAD answer has no body to read; every other answer says why.
    const text = await res.text();
    if (text) expect(JSON.parse(text).error.code).toBe("SERVICE_UNAVAILABLE");
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("reports the failed load to monitoring", async () => {
    database(fails);
    const call = await webhooks.load();

    await call(bearer(TOKEN));

    const reports = captureError.mock.calls.filter(([, context]) => (context as { source?: string })?.source === "sessions.lookup");
    expect(reports.length).toBeGreaterThan(0);
  });

  it("still lets in a session this instance made itself", async () => {
    database(fails);
    const call = await webhooks.load();
    const { sessionStore } = await import("@/lib/auth");
    const made = sessionStore.create(OWNER, "business", "owner@example.test", BIZ);

    expect((await call(bearer(made.token))).status).toBe(200);
  });

  it("refuses 401, not 503, a session this instance signed out itself", async () => {
    database(fails);
    const call = await webhooks.load();
    const { sessionStore } = await import("@/lib/auth");
    const made = sessionStore.create(OWNER, "business", "owner@example.test", BIZ);
    sessionStore.destroy(made.token);

    expect((await call(bearer(made.token))).status).toBe(401);
  });

  it("is tried again once Retry-After has passed, and then lets the token in", async () => {
    let databaseUp = false;
    database(async () => {
      if (!databaseUp) throw new Error("connection terminated");
      return [rowFor(TOKEN)];
    });
    const call = await webhooks.load();
    vi.useFakeTimers({ toFake: ["Date"] });
    expect((await call(bearer(TOKEN))).status).toBe(503); // its read failed
    expect(sessionLoads()).toBe(1);
    databaseUp = true;

    expect((await call(bearer(TOKEN))).status).toBe(503);
    expect(sessionLoads()).toBe(1);

    vi.setSystemTime(Date.now() + 5_000);
    expect((await call(bearer(TOKEN))).status).toBe(200);
    expect(sessionLoads()).toBe(2);
  });
});

describe("the sign-in route's session checks on a cold instance", () => {
  it("GET /auth answers 503, not 401, for a session token it could not check", async () => {
    database(fails);
    const { GET } = await import("../auth/route");

    const res = await GET(request("/api/v1/auth", bearer(TOKEN)));

    expect(res.status).toBe(503);
  });

  it("POST /auth {action: session} answers 503, not 401, for a session token it could not check", async () => {
    database(fails);
    const { POST } = await import("../auth/route");

    const res = await POST(request("/api/v1/auth", {}, "POST", { action: "session", token: TOKEN }));

    expect(res.status).toBe(503);
  });

  it("POST /auth {action: session} waits for the sessions and finds the token", async () => {
    const sessions = gate();
    database(async () => {
      await sessions.opened;
      return [rowFor(TOKEN)];
    });
    const { POST } = await import("../auth/route");

    const pending = POST(request("/api/v1/auth", {}, "POST", { action: "session", token: TOKEN }));
    await pause();
    sessions.open();
    const res = await pending;

    expect(res.status).toBe(200);
    expect((await res.json()).data.user.id).toBe(OWNER);
  });
});

describe("a session load that does not answer", () => {
  it("is given up after 10 seconds, so a request once Retry-After has passed starts a new load", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let databaseAnswers = false;
    database(() => (databaseAnswers ? Promise.resolve([rowFor(TOKEN)]) : new Promise<SessionRow[]>(() => {})));
    const call = await webhooks.load();
    const first = call(bearer(TOKEN)); // its read starts, and hangs
    await vi.advanceTimersByTimeAsync(3_000);
    expect((await first).status).toBe(503); // a request waits 3 seconds at most
    await vi.advanceTimersByTimeAsync(7_000);
    databaseAnswers = true;
    await vi.advanceTimersByTimeAsync(5_000);

    const pending = call(bearer(TOKEN));
    await vi.advanceTimersByTimeAsync(0);
    const res = await Promise.race([pending, new Promise<null>((resolve) => setImmediate(() => resolve(null)))]);

    expect(res?.status).toBe(200);
    expect(sessionLoads()).toBe(2);
  });
});

describe("an expired session on a cold instance", () => {
  it("gets 401, not 503, while the sessions cannot be loaded", async () => {
    database(fails);
    const call = await webhooks.load();
    const { sessionStore } = await import("@/lib/auth");
    const made = sessionStore.create(OWNER, "business", "owner@example.test", BIZ);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 8 * 24 * 3_600_000); // past its 7 days

    expect((await call(bearer(made.token))).status).toBe(401);
  });
});

describe("signing out on a cold instance", () => {
  it("sends no DELETE, and keeps nothing, for a token that is not a session token", async () => {
    database(fails);
    const { POST } = await import("../auth/route");
    const { sessionStore, signJWT } = await import("@/lib/auth");
    const jwt = signJWT({ sub: OWNER, role: "business", email: "owner@example.test", businessId: BIZ, type: "access" });

    // A browser's sign-out sends its access cookie, a JWT; anyone may send junk.
    await POST(request("/api/v1/auth", {}, "POST", { action: "logout", token: jwt }));
    await POST(request("/api/v1/auth", {}, "POST", { action: "logout", token: "x".repeat(5_000) }));
    await pause();

    expect(sessionDeletes()).toEqual([]);
    expect(sessionStore.knows(jwt)).toBe(false);
    expect(sessionStore.knows("x".repeat(5_000))).toBe(false);
  });

  it("deletes a signed-out session's row once, however often it is signed out", async () => {
    database(fails);
    const { POST } = await import("../auth/route");

    for (let i = 0; i < 3; i++) await POST(request("/api/v1/auth", {}, "POST", { action: "logout", token: TOKEN }));
    await pause();

    expect(sessionDeletes()).toEqual([[TOKEN]]);
  });

  it("remembers at most MAX_ENDED_SESSIONS signed-out tokens, dropping the oldest", async () => {
    database(fails);
    await webhooks.load();
    const { sessionStore, MAX_ENDED_SESSIONS } = await import("@/lib/auth");
    // Sessions this instance made: a token it never held takes a turn from the
    // lookup cap, so made-up ones could not fill the list quickly.
    const tokens = Array.from({ length: MAX_ENDED_SESSIONS + 1 }, () =>
      sessionStore.create(OWNER, "business", "owner@example.test", BIZ).token,
    );

    for (const token of tokens) void sessionStore.destroy(token);

    expect(sessionStore.knows(tokens[0])).toBe(false);
    expect(sessionStore.knows(tokens[1])).toBe(true);
    expect(sessionStore.knows(tokens[MAX_ENDED_SESSIONS])).toBe(true);
  });

  it("deletes the stored session, though this instance has not loaded it", async () => {
    database(() => new Promise<SessionRow[]>(() => {})); // the session load never answers
    const { POST } = await import("../auth/route");

    await POST(request("/api/v1/auth", {}, "POST", { action: "logout", token: TOKEN }));
    await pause();

    expect(sessionDeletes()).toContainEqual([TOKEN]);
  });

  it("keeps a session signed out here when a load that read it first finishes", async () => {
    const sessions = gate();
    database(async () => {
      await sessions.opened;
      return [rowFor(TOKEN)]; // read before the sign-out
    });
    const call = await webhooks.load();
    const { sessionStore } = await import("@/lib/auth");
    const first = call(bearer(TOKEN)); // its read starts, and waits
    await pause();
    sessionStore.destroy(TOKEN);

    sessions.open();
    await first; // the read finishes and writes what it read

    expect((await call(bearer(TOKEN))).status).toBe(401);
  });
});

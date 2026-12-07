/**
 * Sign-up, sign-in and password reset on two instances of the app that share
 * one Postgres, as Netlify runs them.
 *
 * Each instance keeps its own copy of the accounts, loaded from auth_users
 * once. Sign-up, sign-in and the reset path read that copy, and reset links
 * lived only in the memory of the instance that made them. So an account made
 * on one instance after another had loaded was missing there, a reset link
 * worked only on the instance that sent it, and a reset rewrote the whole
 * account from the copy. Here every request names the instance it goes to.
 *
 * The route sends the reset email after it answers (next/server's after()).
 * after() is replaced by a queue each test runs, so a test can look at what
 * had happened when the answer was given.
 *
 * Runs only when TEST_DATABASE_URL names a Postgres server where it may create,
 * and then drop, a database of its own; CI's test job sets one. Skipped
 * otherwise. All names, addresses and passwords here are made up.
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import postgres from "postgres";
import { createHash } from "node:crypto";

const { send, captureError, deferred } = vi.hoisted(() => ({
  send: vi.fn(async (_message: { to: string; subject: string; html: string; text: string }) => ({
    success: true,
    messageId: "msg_madeup",
  }) as { success: boolean; messageId: string; error?: string }),
  captureError: vi.fn(),
  deferred: [] as Array<() => unknown>,
}));

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: (() => unknown) | Promise<unknown>) => {
    deferred.push(typeof task === "function" ? task : () => task);
  },
}));
vi.mock("@/lib/email", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/email")>();
  return { ...real, emailProvider: { send: (m: Parameters<typeof send>[0]) => send(m) } };
});
vi.mock("@/lib/monitoring", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/monitoring")>()),
  captureError: (...args: unknown[]) => captureError(...args),
}));

import { NextRequest } from "next/server";

const SERVER = process.env.TEST_DATABASE_URL;
const DATABASE = `sp_accounts_instances_test_${process.pid}`;
const RESET_ANSWER = "If an account with that email exists, a password reset link has been sent.";
const RESET_SUBJECT = "Reset your Social Perks password";

interface Instance {
  route: typeof import("@/app/api/v1/auth/route");
  adminUsers: typeof import("@/app/api/v1/admin/users/route");
  impersonate: typeof import("@/app/api/v1/admin/impersonate/route");
  campaignBusiness: typeof import("@/lib/campaign-business");
  store: typeof import("@/lib/auth/user-store");
  auth: typeof import("@/lib/auth");
  close: () => Promise<void>;
}

let admin: postgres.Sql;
let direct: postgres.Sql;
let a: Instance;
let b: Instance;
let verifyPassword: (password: string, hash: string) => Promise<boolean>;
const previousUrl = process.env.DATABASE_URL;
let ip = 0;
let n = 0;

/** One instance of the app: its own modules, so its own copy of the accounts. */
async function instance(): Promise<Instance> {
  vi.resetModules();
  const connection = await import("@/lib/db/connection");
  return {
    route: await import("@/app/api/v1/auth/route"),
    adminUsers: await import("@/app/api/v1/admin/users/route"),
    impersonate: await import("@/app/api/v1/admin/impersonate/route"),
    campaignBusiness: await import("@/lib/campaign-business"),
    store: await import("@/lib/auth/user-store"),
    auth: await import("@/lib/auth"),
    close: () => connection.db.close(),
  };
}

/** A request from the (made-up) founder, signed in as admin. */
function asFounder(on: Instance, url: string, method: string, body?: Record<string, unknown>): NextRequest {
  ip += 1;
  const token = on.auth.signJWT({
    sub: "usr_madeup_founder",
    role: "admin",
    email: "founder.madeup@example.test",
    businessId: null,
    type: "access",
  });
  return new NextRequest(url, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-nf-client-connection-ip": `10.9.7.${ip % 250}`,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

/** A refresh, with the refresh cookie of a token pair for this account. */
async function refresh(on: Instance, account: { id: string; role: string; email: string; businessId: string | null }) {
  ip += 1;
  const { refreshToken } = on.auth.createTokenPair(
    account.id,
    account.role as "business",
    account.email,
    account.businessId,
  );
  const res = await on.route.POST(
    new NextRequest("http://localhost/api/v1/auth", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `sp-refresh-token=${refreshToken}`,
        "x-nf-client-connection-ip": `10.9.8.${ip % 250}`,
      },
      body: JSON.stringify({ action: "refresh" }),
    }),
  );
  return { status: res.status, json: await res.json() };
}

async function call(on: Instance, body: Record<string, unknown>): Promise<{ status: number; json: any }> {
  ip += 1;
  const res = await on.route.POST(
    new NextRequest("http://localhost/api/v1/auth", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-nf-client-connection-ip": `10.9.6.${ip % 250}`,
        "x-test-request": String(ip),
      },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, json: await res.json() };
}

function newEmail(): string {
  n += 1;
  return `account.${process.pid}.${n}@example.test`;
}

const signup = (on: Instance, email: string, password: string, extra: Record<string, unknown> = {}) =>
  call(on, { action: "signup", email, password, name: "Made-up Owner", role: "business", ...extra });
const login = (on: Instance, email: string, password: string) => call(on, { action: "login", email, password });
const askReset = (on: Instance, email: string) => call(on, { action: "reset-password", email });
const confirm = (on: Instance, token: string, newPassword: string) =>
  call(on, { action: "confirm-reset", token, newPassword });

/** Runs what the routes left to run after their answers. */
async function runDeferred(): Promise<void> {
  while (deferred.length > 0) await deferred.shift()!();
}

/** The reset emails sent so far (sign-up also sends a welcome email). */
function resetEmails(): Array<{ to: string; text: string }> {
  return send.mock.calls.map(([m]) => m).filter((m) => m.subject === RESET_SUBJECT);
}

/** The token in the reset link of each reset email sent to this address, the latest first. */
function tokensSentTo(email: string): string[] {
  return resetEmails()
    .filter((m) => m.to === email)
    .map((m) => /reset-password\?token=([a-f0-9]+)/.exec(m.text)?.[1] ?? "")
    .reverse();
}

async function storedAccount(email: string) {
  const [row] = await direct`
    select id, name, role, business_id, password_hash, suspended_at, suspension_reason
      from auth_users where email = ${email}`;
  return row;
}

// In CI these tests must run: skipped there, the per-instance copies would pass again.
it.runIf(process.env.CI)("runs in CI, where TEST_DATABASE_URL is set, so the tests below are not skipped", () => {
  expect(SERVER, "TEST_DATABASE_URL is not set in CI").toBeTruthy();
});

describe.skipIf(!SERVER)("accounts on two instances that share one Postgres", () => {
  beforeAll(async () => {
    admin = postgres(SERVER!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin.unsafe(`CREATE DATABASE ${DATABASE}`);
    const url = new URL(SERVER!);
    url.pathname = `/${DATABASE}`;
    process.env.DATABASE_URL = url.toString();
    direct = postgres(url.toString(), { max: 1, onnotice: () => {} });

    vi.resetModules();
    const { generateSQL } = await import("@/lib/db/migrate");
    await direct.unsafe(generateSQL());
    ({ verifyPassword } = await import("@/lib/auth"));

    a = await instance();
    b = await instance();
    // Both load their copy of the accounts now, before any account below exists.
    expect((await login(a, "nobody.madeup@example.test", "made-up-password")).status).toBe(401);
    expect((await login(b, "nobody.madeup@example.test", "made-up-password")).status).toBe(401);
  }, 60_000);

  beforeEach(() => {
    send.mockClear();
    captureError.mockClear();
    deferred.length = 0;
  });

  afterAll(async () => {
    await a?.close().catch(() => {});
    await b?.close().catch(() => {});
    await direct?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
  });

  describe("sign-up", () => {
    it("refuses an email that has an account made on another instance, and leaves that account as it was", async () => {
      const email = newEmail();
      expect((await signup(a, email, "first-made-up-password")).status).toBe(201);
      const before = await storedAccount(email);

      const second = await signup(b, email, "second-made-up-password", { name: "Someone Else", role: "influencer" });

      expect(second.status).toBe(409);
      expect(second.json.error.code).toBe("SIGNUP_FAILED");
      const after = await storedAccount(email);
      expect(after).toEqual(before);
      expect(await verifyPassword("first-made-up-password", after.password_hash)).toBe(true);
    });

    it("a sign-up whose write fails is answered 503, never as an account made", async () => {
      await direct.unsafe(`ALTER TABLE auth_users RENAME TO auth_users_away`);
      try {
        const res = await signup(a, newEmail(), "made-up-password-1");

        expect(res.status).toBe(503);
        expect(captureError).toHaveBeenCalledWith(
          expect.objectContaining({ code: "42P01" }),
          { source: "auth.signup.save" },
        );
      } finally {
        await direct.unsafe(`ALTER TABLE auth_users_away RENAME TO auth_users`);
      }
    });
  });

  describe("sign-in", () => {
    it("finds an account made on another instance", async () => {
      const email = newEmail();
      expect((await signup(a, email, "made-up-password-1")).status).toBe(201);

      expect((await login(b, email, "made-up-password-1")).status).toBe(200);
    });

    it("a lookup that fails is answered 503, never as a wrong password", async () => {
      const email = newEmail();
      expect((await signup(a, email, "made-up-password-1")).status).toBe(201);
      await direct.unsafe(`ALTER TABLE auth_users RENAME TO auth_users_away`);
      try {
        const res = await login(a, email, "made-up-password-1");

        expect(res.status).toBe(503);
        expect(captureError).toHaveBeenCalledWith(
          expect.objectContaining({ code: "42P01" }),
          { source: "auth.login.lookup" },
        );
      } finally {
        await direct.unsafe(`ALTER TABLE auth_users_away RENAME TO auth_users`);
      }
    });
  });

  describe("password reset", () => {
    it("a reset asked for on an instance that never saw the account is sent, completed on another, and the new password signs in on both", async () => {
      const email = newEmail();
      expect((await signup(a, email, "old-made-up-password")).status).toBe(201);

      expect((await askReset(b, email)).status).toBe(200);
      await runDeferred();
      expect(resetEmails()).toHaveLength(1);
      const [token] = tokensSentTo(email);
      expect(token).toMatch(/^[a-f0-9]{64}$/);

      expect((await confirm(a, token, "new-made-up-password")).status).toBe(200);

      expect((await login(b, email, "new-made-up-password")).status).toBe(200);
      expect((await login(a, email, "new-made-up-password")).status).toBe(200);
      expect((await login(a, email, "old-made-up-password")).status).toBe(401);
      expect((await login(b, email, "old-made-up-password")).status).toBe(401);
    });

    it("answers the same, before looking anything up, whether or not the email has an account", async () => {
      const email = newEmail();
      expect((await signup(a, email, "made-up-password-1")).status).toBe(201);

      const known = await askReset(a, email);
      // Nothing is looked up or sent before the answer: the work waits.
      expect(resetEmails()).toHaveLength(0);
      expect(deferred).toHaveLength(1);
      const unknown = await askReset(a, "nobody.madeup@example.test");
      expect(deferred).toHaveLength(2);

      expect(known).toEqual({ status: 200, json: { success: true, data: { message: RESET_ANSWER } } });
      expect(unknown).toEqual(known);

      await runDeferred();
      expect(resetEmails()).toEqual([expect.objectContaining({ to: email })]);
      expect(captureError).not.toHaveBeenCalled();
    });

    it("a link works once, and a newer link replaces an older one", async () => {
      const email = newEmail();
      expect((await signup(a, email, "made-up-password-1")).status).toBe(201);
      await askReset(a, email);
      await askReset(b, email);
      await runDeferred();
      const [newer, older] = tokensSentTo(email);

      expect((await confirm(b, older, "made-up-password-2")).json.error.code).toBe("INVALID_TOKEN");
      expect((await confirm(b, newer, "made-up-password-2")).status).toBe(200);
      const again = await confirm(a, newer, "made-up-password-3");

      expect(again.status).toBe(401);
      expect(again.json.error.code).toBe("INVALID_TOKEN");
      expect((await login(a, email, "made-up-password-2")).status).toBe(200);
    });

    it("an expired link is refused, and the password stays", async () => {
      const email = newEmail();
      expect((await signup(a, email, "made-up-password-1")).status).toBe(201);
      await askReset(a, email);
      await runDeferred();
      const [token] = tokensSentTo(email);
      await direct`update password_reset_tokens set expires_at = now() - interval '1 second' where email = ${email}`;

      const res = await confirm(b, token, "made-up-password-2");

      expect(res.status).toBe(401);
      expect(res.json.error.code).toBe("INVALID_TOKEN");
      expect((await login(b, email, "made-up-password-1")).status).toBe(200);
    });

    it("keeps a link's token only as its hash, for at most an hour", async () => {
      const email = newEmail();
      expect((await signup(a, email, "made-up-password-1")).status).toBe(201);
      await askReset(a, email);
      await runDeferred();
      const [token] = tokensSentTo(email);

      const rows = await direct`
        select token_hash, extract(epoch from (expires_at - now())) as left_s
          from password_reset_tokens where email = ${email}`;

      expect(rows).toHaveLength(1);
      expect(rows[0].token_hash).toBe(createHash("sha256").update(token).digest("hex"));
      expect(Number(rows[0].left_s)).toBeGreaterThan(3500);
      expect(Number(rows[0].left_s)).toBeLessThanOrEqual(3600);
    });

    it("completing a reset changes only the password, on an instance holding an older copy of the account", async () => {
      const email = newEmail();
      // Made on b, so b holds a copy of the account; the account then changes elsewhere.
      expect((await signup(b, email, "made-up-password-1")).status).toBe(201);
      await direct`
        update auth_users set suspended_at = now(), suspension_reason = 'made-up reason', name = 'Renamed Madeup'
         where email = ${email}`;
      await askReset(b, email);
      await runDeferred();
      const [token] = tokensSentTo(email);

      expect((await confirm(b, token, "made-up-password-2")).status).toBe(200);

      const row = await storedAccount(email);
      expect(row.suspended_at).not.toBeNull();
      expect(row.suspension_reason).toBe("made-up reason");
      expect(row.name).toBe("Renamed Madeup");
      expect(await verifyPassword("made-up-password-2", row.password_hash)).toBe(true);
      expect((await login(b, email, "made-up-password-2")).json.error.code).toBe("ACCOUNT_SUSPENDED");
    });

    it("a reset email the provider refuses is reported, by account id and never by address", async () => {
      const email = newEmail();
      const made = await signup(a, email, "made-up-password-1");
      send.mockResolvedValueOnce({ success: false, messageId: "", error: "Resend API error: HTTP 422" });

      expect((await askReset(a, email)).status).toBe(200);
      await runDeferred();

      expect(captureError).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining("HTTP 422") }),
        { source: "auth.reset_password", userId: made.json.data.user.id },
      );
    });

    it("a lookup that fails is reported, and the answer is the same", async () => {
      await direct.unsafe(`ALTER TABLE auth_users RENAME TO auth_users_away`);
      try {
        const res = await askReset(a, newEmail());
        await runDeferred();

        expect(res).toEqual({ status: 200, json: { success: true, data: { message: RESET_ANSWER } } });
        expect(resetEmails()).toHaveLength(0);
        expect(captureError).toHaveBeenCalledWith(
          expect.objectContaining({ code: "42P01" }),
          { source: "auth.reset_password", userId: null },
        );
      } finally {
        await direct.unsafe(`ALTER TABLE auth_users_away RENAME TO auth_users`);
      }
    });
  });

  describe("renewing a session", () => {
    it("renews on an instance that never saw the account", async () => {
      const email = newEmail();
      const made = await signup(a, email, "made-up-password-1");

      const res = await refresh(b, made.json.data.user);

      expect(res.status).toBe(200);
    });

    it("refuses an account suspended since this instance loaded it", async () => {
      const email = newEmail();
      // Made on b, so b holds a copy of the account.
      const made = await signup(b, email, "made-up-password-1");
      expect((await refresh(b, made.json.data.user)).status).toBe(200);
      await direct`update auth_users set suspended_at = now(), suspension_reason = 'made-up reason' where email = ${email}`;

      const res = await refresh(b, made.json.data.user);

      expect(res.status).toBe(401);
      expect(res.json.error.code).toBe("ACCOUNT_SUSPENDED");
    });
  });

  describe("the founder's account tools", () => {
    it("suspends an account, writing only the suspension, on an instance holding an older copy of it", async () => {
      const email = newEmail();
      // Made on b, so b holds a copy of the account; its name then changes elsewhere.
      expect((await signup(b, email, "made-up-password-1")).status).toBe(201);
      await direct`update auth_users set name = 'Renamed Madeup' where email = ${email}`;

      const res = await b.adminUsers.PATCH(
        asFounder(b, "http://localhost/api/v1/admin/users", "PATCH", { email, action: "suspend", reason: "made-up reason" }),
      );

      expect(res.status).toBe(200);
      const row = await storedAccount(email);
      expect(row.suspended_at).not.toBeNull();
      expect(row.suspension_reason).toBe("made-up reason");
      expect(row.name).toBe("Renamed Madeup");
      expect((await login(a, email, "made-up-password-1")).json.error.code).toBe("ACCOUNT_SUSPENDED");
    });

    it("finds an account made on another instance, for a change and in the list", async () => {
      const email = newEmail();
      expect((await signup(a, email, "made-up-password-1")).status).toBe(201);

      const changed = await b.adminUsers.PATCH(
        asFounder(b, "http://localhost/api/v1/admin/users", "PATCH", { email, action: "change-role", role: "influencer" }),
      );
      expect(changed.status).toBe(200);
      expect((await storedAccount(email)).role).toBe("influencer");

      const listed = await a.adminUsers.GET(
        asFounder(a, `http://localhost/api/v1/admin/users?search=${encodeURIComponent(email)}`, "GET"),
      );
      const body = await listed.json();
      expect(listed.status).toBe(200);
      expect(body.data.users).toEqual([expect.objectContaining({ email, role: "influencer" })]);
    });

    it("a change that cannot be written is answered 503, and not as made", async () => {
      const email = newEmail();
      expect((await signup(b, email, "made-up-password-1")).status).toBe(201);
      await direct.unsafe(`
        CREATE FUNCTION refuse_madeup_update() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'made-up refusal'; END $$;
        CREATE TRIGGER refuse_madeup_update BEFORE UPDATE ON auth_users
          FOR EACH ROW EXECUTE FUNCTION refuse_madeup_update();`);
      try {
        const res = await b.adminUsers.PATCH(
          asFounder(b, "http://localhost/api/v1/admin/users", "PATCH", { email, action: "suspend" }),
        );

        expect(res.status).toBe(503);
        expect(captureError).toHaveBeenCalledWith(
          expect.objectContaining({ message: expect.stringContaining("made-up refusal") }),
          expect.objectContaining({ source: "admin.users.update", action: "suspend" }),
        );
      } finally {
        await direct.unsafe(`DROP TRIGGER refuse_madeup_update ON auth_users; DROP FUNCTION refuse_madeup_update();`);
      }
      expect((await storedAccount(email)).suspended_at).toBeNull();
    });

    it("impersonates an account made on another instance", async () => {
      const email = newEmail();
      expect((await signup(a, email, "made-up-password-1")).status).toBe(201);

      const res = await b.impersonate.POST(asFounder(b, "http://localhost/api/v1/admin/impersonate", "POST", { email }));

      expect(res.status).toBe(200);
    });

    it("refuses to impersonate an account suspended since this instance loaded it", async () => {
      const email = newEmail();
      // Made on b, so b holds a copy of the account.
      expect((await signup(b, email, "made-up-password-1")).status).toBe(201);
      await direct`update auth_users set suspended_at = now() where email = ${email}`;

      const res = await b.impersonate.POST(asFounder(b, "http://localhost/api/v1/admin/impersonate", "POST", { email }));

      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe("ACCOUNT_SUSPENDED");
    });
  });

  describe("a business's name on its public pages", () => {
    it("is found for businesses that signed up on another instance", async () => {
      const first = await signup(a, newEmail(), "made-up-password-1", { name: "Madeup Bakery" });
      const second = await signup(a, newEmail(), "made-up-password-1", { name: "Madeup Florist" });
      const firstId = first.json.data.user.businessId as string;
      const secondId = second.json.data.user.businessId as string;

      const names = await b.campaignBusiness.getCampaignBusinesses([firstId, secondId, "biz_madeup_nobody"]);

      expect(names.get(firstId)?.name).toBe("Madeup Bakery");
      expect(names.get(secondId)?.name).toBe("Madeup Florist");
      expect(names.get("biz_madeup_nobody")).toBeNull();
      expect((await b.store.findUserByBusinessIdSuffix(firstId.slice(-6)))?.name).toBe("Madeup Bakery");
    });
  });
});

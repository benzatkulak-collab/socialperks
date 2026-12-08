/**
 * The three emails that go to a business's own address, against a real
 * Postgres: the welcome email when a checkout completes, the abandoned-checkout
 * email when a checkout expires, and the first-customer-post email; and the
 * campaign page's referral code, which reads the same account.
 *
 * Each looked the business up with businessRepo.findById, in the `businesses`
 * table. That table's id is a uuid, and the app never fills it: a real
 * business's id is biz_<user id> and its account is a row of auth_users.
 * Postgres refused the id ("invalid input syntax for type uuid"), each caller
 * caught the error, and the email was not sent. A fake database takes any
 * value, so no test saw it. Here the real statements run.
 *
 * Runs only when TEST_DATABASE_URL names a Postgres server where it may create,
 * and then drop, a database of its own; CI's test job sets one. Skipped
 * otherwise. All ids, names and addresses here are made up.
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import postgres from "postgres";
import { NextRequest } from "next/server";

const { send, captureError } = vi.hoisted(() => ({
  send: vi.fn(async () => ({ success: true, messageId: "email_madeup" })),
  captureError: vi.fn(),
}));
vi.mock("@/lib/email", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/email")>();
  return { ...real, emailProvider: { ...real.emailProvider, send } };
});
vi.mock("@/lib/monitoring", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/monitoring")>()),
  captureError: (...args: unknown[]) => captureError(...args),
}));

const SERVER = process.env.TEST_DATABASE_URL;
const DATABASE = `sp_business_account_emails_test_${process.pid}`;
const OWNER = "usr_5e6f7a8b9c0d1e2f";
const BIZ = `biz_${OWNER}`;
const OWNER_EMAIL = "owner.madeup@example.test";
const OWNER_NAME = "Made-up Bakery";
const CUSTOMER = "usr_7a8b9c0d1e2f3a4b";

/** auth_users as the user store makes it (src/lib/auth/user-store.ts). */
const AUTH_USERS = `
  CREATE TABLE IF NOT EXISTS auth_users (
    id                varchar(64) NOT NULL,
    email             varchar(255) NOT NULL UNIQUE,
    name              varchar(255) NOT NULL,
    password_hash     text NOT NULL,
    role              varchar(50) NOT NULL DEFAULT 'business',
    business_id       varchar(64),
    suspended_at      timestamptz,
    suspension_reason text,
    created_at        timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (id)
  );
`;

let admin: postgres.Sql;
let direct: postgres.Sql;
let closeDb: (() => Promise<void>) | undefined;
const previousUrl = process.env.DATABASE_URL;
let ip = 0;

type App = {
  webhook: typeof import("@/app/api/v1/billing/webhook/route");
  submissions: typeof import("@/app/api/v1/submissions/route");
  campaigns: typeof import("@/lib/campaign-state-machine");
  auth: typeof import("@/lib/auth");
  csrf: typeof import("@/lib/security/csrf");
  ownerCode: typeof import("@/lib/referrals/owner-code");
};
let app: App;

/** A Stripe event as the webhook takes it without a signing secret (as in webhook-provisioning.test.ts). */
function webhookReq(event: unknown): NextRequest {
  const t = Math.floor(Date.now() / 1000);
  return new NextRequest("http://localhost/api/v1/billing/webhook", {
    method: "POST",
    headers: { "stripe-signature": `t=${t},v1=test`, "content-type": "application/json" },
    body: JSON.stringify(event),
  });
}

function checkoutCompleted(eventId: string, subscriptionId: string, businessId: string) {
  return {
    id: eventId,
    type: "checkout.session.completed",
    data: {
      object: {
        customer: "cus_madeup_0004",
        subscription: subscriptionId,
        metadata: { businessId, plan: "professional", billingPeriod: "monthly" },
      },
    },
  };
}

function checkoutExpired(eventId: string, businessId: string, customerEmail: string | null) {
  return {
    id: eventId,
    type: "checkout.session.expired",
    data: {
      object: {
        customer_email: customerEmail,
        metadata: { businessId, plan: "starter", billingPeriod: "monthly" },
      },
    },
  };
}

/** A signed-in customer posting proof for a campaign, as the portal does. */
function proofFor(campaignId: string): NextRequest {
  ip += 1;
  return new NextRequest("http://localhost/api/v1/submissions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-nf-client-connection-ip": `10.9.8.${ip}`,
      authorization: `Bearer ${app.auth.signJWT({
        sub: CUSTOMER,
        role: "influencer",
        email: "customer.madeup@example.test",
        businessId: null,
        type: "access",
      })}`,
      "x-csrf-token": app.csrf.generateCsrfToken(CUSTOMER),
    },
    body: JSON.stringify({
      campaignId,
      actionId: "ig_st",
      proofUrl: "https://example.test/proof.png",
      proofType: "screenshot",
    }),
  });
}

function launch(campaignId: string, businessId: string): void {
  app.campaigns.campaignManager.launch(campaignId, businessId, {
    name: "Made-up campaign",
    budgetAllocated: 10,
    budgetType: "pct",
    maxCompletions: 20,
    expiresInDays: 30,
    actions: ["ig_st"],
  });
}

// In CI these tests must run: skipped there, the uuid lookup would pass again.
it.runIf(process.env.CI)("runs in CI, where TEST_DATABASE_URL is set, so the tests below are not skipped", () => {
  expect(SERVER, "TEST_DATABASE_URL is not set in CI").toBeTruthy();
});

describe.skipIf(!SERVER)("a business's own emails find its account on a real Postgres", () => {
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
    await direct.unsafe(AUTH_USERS);
    // The business's account, as signup writes it, and a later account of the
    // same business, which is not the one the emails go to.
    await direct`
      insert into auth_users (id, email, name, password_hash, role, business_id, created_at)
      values (${OWNER}, ${OWNER_EMAIL}, ${OWNER_NAME}, 'not-a-real-hash', 'business', ${BIZ}, '2026-11-01T00:00:00Z'),
             ('usr_9c0d1e2f3a4b5c6d', 'second.madeup@example.test', 'Second login', 'not-a-real-hash', 'business', ${BIZ}, '2026-11-20T00:00:00Z')`;

    app = {
      webhook: await import("@/app/api/v1/billing/webhook/route"),
      submissions: await import("@/app/api/v1/submissions/route"),
      campaigns: await import("@/lib/campaign-state-machine"),
      auth: await import("@/lib/auth"),
      csrf: await import("@/lib/security/csrf"),
      ownerCode: await import("@/lib/referrals/owner-code"),
    };
  });

  beforeEach(() => {
    send.mockClear();
    captureError.mockClear();
  });

  afterAll(async () => {
    await closeDb?.().catch(() => {});
    await direct?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
  });

  it("a completed checkout sends the welcome email to the business's account", async () => {
    const res = await app.webhook.POST(
      webhookReq(checkoutCompleted("evt_madeup_welcome_0001", "sub_madeup_welcome_0001", BIZ)),
    );

    expect(res.status).toBe(200);
    expect(captureError).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: OWNER_EMAIL, html: expect.stringContaining(OWNER_NAME) }));
  });

  it("an expired checkout with no customer email sends the recovery email to the business's account, by name", async () => {
    const res = await app.webhook.POST(webhookReq(checkoutExpired("evt_madeup_expired_0001", BIZ, null)));

    expect(res.status).toBe(200);
    expect(captureError).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: OWNER_EMAIL, html: expect.stringContaining(OWNER_NAME) }));
  });

  it("an expired checkout with the customer's email sends to that address, still by the business's name", async () => {
    const res = await app.webhook.POST(
      webhookReq(checkoutExpired("evt_madeup_expired_0002", BIZ, "checkout.madeup@example.test")),
    );

    expect(res.status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ to: "checkout.madeup@example.test", html: expect.stringContaining(OWNER_NAME) }),
    );
  });

  it("a campaign's first customer post emails the business's account before the route answers", async () => {
    launch("camp_madeup_first_post_0001", BIZ);

    const res = await app.submissions.POST(proofFor("camp_madeup_first_post_0001"));

    // Sent by the time the answer is: on Netlify, work left running after the
    // answer can be cut off when the function is frozen.
    expect(res.status).toBe(201);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ to: OWNER_EMAIL, subject: expect.stringContaining("first customer post") }),
    );
  });

  it("an email the provider refuses is reported, and the post and the checkout are still answered", async () => {
    send.mockResolvedValueOnce({ success: false, messageId: "", error: "Resend API error: HTTP 422" } as never);
    launch("camp_madeup_first_post_0003", BIZ);
    const posted = await app.submissions.POST(proofFor("camp_madeup_first_post_0003"));

    expect(posted.status).toBe(201);
    expect(captureError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("HTTP 422") }),
      expect.objectContaining({ source: "submissions.first_post_email", businessId: BIZ }),
    );

    captureError.mockClear();
    send.mockResolvedValueOnce({ success: false, messageId: "", error: "Resend API error: HTTP 422" } as never);
    const res = await app.webhook.POST(
      webhookReq(checkoutCompleted("evt_madeup_welcome_0002", "sub_madeup_welcome_0002", BIZ)),
    );

    expect(res.status).toBe(200);
    expect(captureError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("HTTP 422") }),
      expect.objectContaining({ source: "billing.webhook.welcome_email", businessId: BIZ }),
    );

    captureError.mockClear();
    send.mockResolvedValueOnce({ success: false, messageId: "", error: "Resend API error: HTTP 422" } as never);
    const expired = await app.webhook.POST(webhookReq(checkoutExpired("evt_madeup_expired_0005", BIZ, null)));

    expect(expired.status).toBe(200);
    expect(captureError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("HTTP 422") }),
      expect.objectContaining({ source: "billing.webhook.abandoned_checkout_email", businessId: BIZ }),
    );
  });

  it("a business with no account sends nothing, and nothing fails", async () => {
    const res = await app.webhook.POST(
      webhookReq(checkoutExpired("evt_madeup_expired_0003", "biz_usr_0000000000000000", null)),
    );
    launch("camp_madeup_first_post_0002", "biz_usr_0000000000000000");
    const posted = await app.submissions.POST(proofFor("camp_madeup_first_post_0002"));

    expect(res.status).toBe(200);
    expect(posted.status).toBe(201);
    expect(send).not.toHaveBeenCalled();
    expect(captureError).not.toHaveBeenCalled();
  });

  it("a database that cannot be read is reported, never taken for a business with no account (emails and the campaign page's code)", async () => {
    await direct.unsafe(`ALTER TABLE auth_users RENAME TO auth_users_away`);
    try {
      const res = await app.webhook.POST(webhookReq(checkoutExpired("evt_madeup_expired_0004", BIZ, null)));

      expect(res.status).toBe(200);
      expect(send).not.toHaveBeenCalled();
      expect(captureError).toHaveBeenCalledWith(
        expect.objectContaining({ code: "42P01" }),
        expect.objectContaining({ source: "billing.webhook.abandoned_checkout_email", eventId: "evt_madeup_expired_0004" }),
      );

      // The campaign page's referral code reads the same account: the page
      // links without a code, and the failure is reported, not swallowed.
      captureError.mockClear();
      expect(await app.ownerCode.ownerReferralCode(BIZ)).toBeNull();
      expect(captureError).toHaveBeenCalledWith(
        expect.objectContaining({ code: "42P01" }),
        expect.objectContaining({ source: "referrals.owner_code", businessId: BIZ }),
      );
    } finally {
      await direct.unsafe(`ALTER TABLE auth_users_away RENAME TO auth_users`);
    }
  });
});

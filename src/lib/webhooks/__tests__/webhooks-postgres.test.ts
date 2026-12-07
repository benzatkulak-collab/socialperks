/**
 * Webhooks against a real Postgres, so their SQL is checked too.
 *
 * The two-instance test (src/app/api/v1/__tests__/webhooks-other-instance.test.ts)
 * fakes the database, so it cannot show that the statements do what they
 * say: that an event finds the right endpoints, that a payload is stored as
 * JSON, that two instances sending the same delivery's last attempt send it
 * once, or that the failure counters move as the code expects. Here the real
 * statements run, and each instance has its own connection, as two
 * serverless instances would.
 *
 * Runs only when TEST_DATABASE_URL names a Postgres server where it may
 * create, and then drop, a database of its own; CI's test job sets one.
 * Skipped otherwise. All ids, names and URLs here are made up.
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import postgres from "postgres";

const SERVER = process.env.TEST_DATABASE_URL;
const DATABASE = `sp_webhooks_test_${process.pid}`;
const BIZ = "biz_usr_0f1e2d3c4b5a6978";
const OTHER_BIZ = "biz_usr_9a8b7c6d5e4f3021";
const RECEIVER = "https://receiver.example.test/hooks";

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
    webhooks: await import("@/lib/webhooks"),
    publish: await import("@/lib/webhooks/publish"),
    migrate: await import("@/lib/db/migrate"),
  };
}

type Instance = Awaited<ReturnType<typeof instance>>;

/** What the receiver was sent, and what it answers. */
let sent: Array<{ url: string; body: string; headers: Record<string, string> }> = [];
let receiverAnswers: () => Promise<Response> = async () => new Response("ok", { status: 200 });

async function deliveryRows(webhookId: string) {
  return direct`select * from webhook_deliveries where webhook_id = ${webhookId} order by created_at`;
}

async function endpointRow(webhookId: string) {
  const [row] = await direct`select * from webhook_endpoints where id = ${webhookId}`;
  return row;
}

// In CI these tests must run: skipped there, a broken statement would pass.
it.runIf(process.env.CI)("runs in CI, where TEST_DATABASE_URL is set, so the tests below are not skipped", () => {
  expect(SERVER, "TEST_DATABASE_URL is not set in CI").toBeTruthy();
});

describe.skipIf(!SERVER)("webhooks on a real Postgres", () => {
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

  beforeEach(async () => {
    await direct`delete from webhook_deliveries`;
    await direct`delete from webhook_endpoints`;
    sent = [];
    receiverAnswers = async () => new Response("ok", { status: 200 });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        sent.push({ url, body: init.body as string, headers: init.headers as Record<string, string> });
        return receiverAnswers();
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("a webhook registered on one instance is read, changed and removed through another", async () => {
    const made = await a.webhooks.webhookStore.registerWebhook(BIZ, RECEIVER, ["campaign.created", "campaign.ended"]);

    expect(await b.webhooks.webhookStore.getWebhooks(BIZ)).toEqual([made]);
    expect(await b.webhooks.webhookStore.getWebhooks(OTHER_BIZ)).toEqual([]);
    expect(await b.webhooks.webhookStore.getWebhook(made.id)).toEqual(made);

    const changed = await b.webhooks.webhookStore.updateWebhook(made.id, { events: ["*"], url: `${RECEIVER}/v2` });
    expect(changed).toMatchObject({ events: ["*"], url: `${RECEIVER}/v2`, status: "active" });
    expect(await b.webhooks.webhookStore.updateWebhook("whk_none", { status: "inactive" })).toBeNull();

    expect(await b.webhooks.webhookStore.removeWebhook(made.id)).toBe(true);
    expect(await b.webhooks.webhookStore.removeWebhook("whk_none")).toBe(false);
    expect((await a.webhooks.webhookStore.getWebhook(made.id))?.status).toBe("inactive");
  });

  it("an event published on another instance is sent, signed, and recorded with its payload as JSON", async () => {
    const made = await a.webhooks.webhookStore.registerWebhook(BIZ, RECEIVER, ["campaign.created"]);

    b.publish.publishEvent("campaign.created", { campaignId: "cmp_made_up_1", tags: ["a", "b"] }, BIZ);
    await b.publish._webhookWorkSettled();

    expect(sent).toHaveLength(1);
    expect(a.webhooks.verifySignature(sent[0].body, made.secret, sent[0].headers["X-SocialPerks-Signature"])).toBe(true);
    const [row] = await deliveryRows(made.id);
    expect(row).toMatchObject({ business_id: BIZ, event_type: "campaign.created", status: "delivered", attempts: 1, status_code: 200, response: "ok" });
    expect(row.payload).toEqual({ campaignId: "cmp_made_up_1", tags: ["a", "b"] });
    const [{ kind }] = await direct`select jsonb_typeof(payload) as kind from webhook_deliveries where id = ${row.id}`;
    expect(kind).toBe("object");
    const endpoint = await endpointRow(made.id);
    expect(endpoint.last_triggered_at).not.toBeNull();
    expect(endpoint.last_success_at).not.toBeNull();

    const listed = await a.webhooks.webhookStore.getDeliveries(made.id);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: row.id, status: "delivered", payload: { campaignId: "cmp_made_up_1", tags: ["a", "b"] } });
  });

  it("a payload that is an array, a string or a number is stored as itself", async () => {
    const made = await a.webhooks.webhookStore.registerWebhook(BIZ, RECEIVER, ["*"]);

    for (const payload of [["a", 1, { b: true }], "just text", 42]) {
      const [id] = await b.webhooks.webhookStore.deliverEvent("campaign.created", payload, BIZ);
      expect((await a.webhooks.webhookStore.getDelivery(id))?.payload).toEqual(payload);
    }
    const kinds = await direct`select jsonb_typeof(payload) as kind from webhook_deliveries where webhook_id = ${made.id} order by created_at, id`;
    expect(kinds.map((r) => r.kind).sort()).toEqual(["array", "number", "string"]);
  });

  it("an event goes only to its business's active endpoints that take it, or take everything", async () => {
    const takesIt = await a.webhooks.webhookStore.registerWebhook(BIZ, `${RECEIVER}/1`, ["campaign.ended"]);
    const takesAll = await a.webhooks.webhookStore.registerWebhook(BIZ, `${RECEIVER}/2`, ["*"]);
    const takesOther = await a.webhooks.webhookStore.registerWebhook(BIZ, `${RECEIVER}/3`, ["campaign.created"]);
    const removed = await a.webhooks.webhookStore.registerWebhook(BIZ, `${RECEIVER}/4`, ["*"]);
    await a.webhooks.webhookStore.removeWebhook(removed.id);
    const failing = await a.webhooks.webhookStore.registerWebhook(BIZ, `${RECEIVER}/5`, ["*"]);
    await direct`update webhook_endpoints set status = 'failing' where id = ${failing.id}`;
    const otherBusiness = await a.webhooks.webhookStore.registerWebhook(OTHER_BIZ, `${RECEIVER}/6`, ["*"]);

    const ids = await b.webhooks.webhookStore.deliverEvent("campaign.ended", { campaignId: "cmp_made_up_2" }, BIZ);

    expect(ids).toHaveLength(3);
    const queued = await direct`select webhook_id from webhook_deliveries where id = any(${ids})`;
    expect(queued.map((r) => r.webhook_id).sort()).toEqual([takesIt.id, takesAll.id, failing.id].sort());
    for (const none of [takesOther, removed, otherBusiness]) expect(await deliveryRows(none.id)).toHaveLength(0);
  });

  it("an event with no business is sent to no webhook", async () => {
    await a.webhooks.webhookStore.registerWebhook(BIZ, RECEIVER, ["*"]);

    b.publish.publishEvent("user.created", { userId: "usr_made_up" });
    await b.publish._webhookWorkSettled();
    expect(await b.webhooks.webhookStore.deliverEvent("user.created", {})).toEqual([]);

    expect(sent).toHaveLength(0);
    expect(await direct`select 1 from webhook_deliveries`).toHaveLength(0);
  });

  it("two instances sending a delivery's last attempt at the same moment send it once", async () => {
    receiverAnswers = async () => new Response("down", { status: 500, statusText: "Internal Server Error" });
    const made = await a.webhooks.webhookStore.registerWebhook(BIZ, RECEIVER, ["*"]);

    for (let round = 0; round < 5; round++) {
      const [id] = await a.webhooks.webhookStore.deliverEvent("campaign.created", { round }, BIZ);
      await direct`update webhook_deliveries set attempts = max_attempts - 1, status = 'failed' where id = ${id}`;
      const before = sent.length;

      const both = await Promise.all([
        a.webhooks.webhookStore.attemptDelivery(id),
        b.webhooks.webhookStore.attemptDelivery(id),
      ]);

      expect(sent.length - before).toBe(1);
      expect(both.map((d) => d?.attempts)).toEqual([6, 6]);
      const [row] = await direct`select status, attempts from webhook_deliveries where id = ${id}`;
      expect(row).toEqual({ status: "dead", attempts: 6 });
    }
    expect(made.id).toMatch(/^whk_[0-9a-f]{32}$/);
  });

  it("automatic sends stop at the last attempt; a person's retry sends a dead delivery once more", async () => {
    receiverAnswers = async () => {
      throw new Error("ECONNREFUSED");
    };
    const made = await a.webhooks.webhookStore.registerWebhook(BIZ, RECEIVER, ["*"]);
    const [id] = await a.webhooks.webhookStore.deliverEvent("campaign.created", {}, BIZ);

    const seen: Array<{ status: string; nextRetry: string | null }> = [];
    for (let i = 0; i < 7; i++) {
      const d = await (i % 2 === 0 ? a : b).webhooks.webhookStore.attemptDelivery(id);
      seen.push({ status: d!.status, nextRetry: d!.nextRetry });
    }

    expect(sent).toHaveLength(6);
    expect(seen.slice(0, 5).every((s) => s.status === "failed" && s.nextRetry !== null)).toBe(true);
    expect(seen.slice(5)).toEqual([{ status: "dead", nextRetry: null }, { status: "dead", nextRetry: null }]);

    receiverAnswers = async () => new Response("back", { status: 200 });
    expect(await b.webhooks.webhookStore.attemptDelivery(id, { manual: true })).toMatchObject({ status: "delivered", attempts: 7 });
    expect(sent).toHaveLength(7);
    expect((await endpointRow(made.id)).failure_count).toBe(0);
  });

  it("failures turn an endpoint failing, then inactive; a success makes a failing one active again", async () => {
    receiverAnswers = async () => new Response("down", { status: 502, statusText: "Bad Gateway" });
    const made = await a.webhooks.webhookStore.registerWebhook(BIZ, RECEIVER, ["*"]);
    const fail = async (n: number) => {
      for (let i = 0; i < n; i++) {
        const [id] = await a.webhooks.webhookStore.deliverEvent("campaign.created", { i }, BIZ);
        await b.webhooks.webhookStore.attemptDelivery(id);
      }
    };

    await fail(2);
    expect(await endpointRow(made.id)).toMatchObject({ status: "active", failure_count: 2 });
    await fail(1);
    expect(await endpointRow(made.id)).toMatchObject({ status: "failing", failure_count: 3 });

    receiverAnswers = async () => new Response("ok", { status: 200 });
    await fail(1);
    expect(await endpointRow(made.id)).toMatchObject({ status: "active", failure_count: 0 });

    receiverAnswers = async () => new Response("down", { status: 502, statusText: "Bad Gateway" });
    await fail(10);
    expect(await endpointRow(made.id)).toMatchObject({ status: "inactive", failure_count: 10 });
    // An inactive endpoint is sent no new event.
    expect(await a.webhooks.webhookStore.deliverEvent("campaign.created", {}, BIZ)).toEqual([]);

    // Reactivating it resets the count.
    expect(await b.webhooks.webhookStore.updateWebhook(made.id, { status: "active" })).toMatchObject({ status: "active", failureCount: 0 });
  });

  it("a result for an attempt that a later one has overtaken is not recorded", async () => {
    const made = await a.webhooks.webhookStore.registerWebhook(BIZ, RECEIVER, ["*"]);
    const [id] = await a.webhooks.webhookStore.deliverEvent("campaign.created", {}, BIZ);
    const storage = (await import("@/lib/webhooks/storage")).postgresWebhookStorage((await import("@/lib/db/connection")).db);

    const first = await storage.claimAttempt(id, false);
    const second = await storage.claimAttempt(id, false);
    expect(first && first.claimed && first.delivery.attempts).toBe(1);
    expect(second && second.claimed && second.delivery.attempts).toBe(2);

    expect(await storage.recordSuccess({ deliveryId: id, attempt: 1, statusCode: 200, response: "late" })).toBeNull();
    expect((await deliveryRows(made.id))[0]).toMatchObject({ status: "pending", attempts: 2 });
    expect(await storage.recordSuccess({ deliveryId: id, attempt: 2, statusCode: 200, response: "on time" })).toMatchObject({
      status: "delivered",
      response: "on time",
    });
  });

  it("lists deliveries newest first, by status, up to the limit, and finds the failed ones due for a retry", async () => {
    receiverAnswers = async () => new Response("down", { status: 500, statusText: "Internal Server Error" });
    const made = await a.webhooks.webhookStore.registerWebhook(BIZ, RECEIVER, ["*"]);
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const [id] = await a.webhooks.webhookStore.deliverEvent("campaign.created", { i }, BIZ);
      await direct`update webhook_deliveries set created_at = now() - make_interval(mins => ${10 - i}) where id = ${id}`;
      ids.push(id);
    }
    await a.webhooks.webhookStore.attemptDelivery(ids[0]);
    await a.webhooks.webhookStore.attemptDelivery(ids[2]);

    expect((await b.webhooks.webhookStore.getDeliveries(made.id)).map((d) => d.id)).toEqual([...ids].reverse());
    expect((await b.webhooks.webhookStore.getDeliveries(made.id, { limit: 2 })).map((d) => d.id)).toEqual([ids[3], ids[2]]);
    expect((await b.webhooks.webhookStore.getDeliveries(made.id, { status: "failed" })).map((d) => d.id)).toEqual([ids[2], ids[0]]);

    await direct`update webhook_deliveries set next_retry_at = now() - interval '1 second' where id = ${ids[0]}`;
    receiverAnswers = async () => new Response("ok", { status: 200 });
    const retried = await b.webhooks.webhookStore.retryFailedDeliveries();
    expect(retried.map((d) => [d.id, d.status])).toEqual([[ids[0], "delivered"]]);
  });

  it("deliveries more than 30 days old are deleted when a new event is queued for their endpoint", async () => {
    const made = await a.webhooks.webhookStore.registerWebhook(BIZ, RECEIVER, ["*"]);
    const [old] = await a.webhooks.webhookStore.deliverEvent("campaign.created", { old: true }, BIZ);
    await direct`update webhook_deliveries set created_at = now() - interval '31 days' where id = ${old}`;
    const [recent] = await a.webhooks.webhookStore.deliverEvent("campaign.created", { recent: true }, BIZ);
    await direct`update webhook_deliveries set created_at = now() - interval '29 days' where id = ${recent}`;

    await b.webhooks.webhookStore.deliverEvent("campaign.created", { now: true }, BIZ);

    const left = await deliveryRows(made.id);
    expect(left.map((r) => r.id)).not.toContain(old);
    expect(left.map((r) => r.id)).toContain(recent);
    expect(left).toHaveLength(2);
  });

  it("stores no secret but the endpoint's own, and never in a delivery", async () => {
    const made = await a.webhooks.webhookStore.registerWebhook(BIZ, RECEIVER, ["*"]);
    await b.webhooks.webhookStore.dispatchEvent("campaign.created", { campaignId: "cmp_made_up_3" }, BIZ);

    expect(JSON.stringify(await deliveryRows(made.id))).not.toContain(made.secret);
  });
});

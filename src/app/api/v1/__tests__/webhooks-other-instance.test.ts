/**
 * Webhooks across instances.
 *
 * Production runs as serverless functions, and an instance runs one request
 * at a time: the request that registers a webhook, the one that lists it, and
 * the one that publishes an event for it usually land on different
 * instances. Webhooks used to live only in the memory of the instance that
 * registered them, so every other instance had none to list or send to.
 *
 * What holds:
 *   - a webhook registered on one instance is listed, changed and removed
 *     through any other;
 *   - an event published on another instance is sent to it, signed with its
 *     secret, and the delivery is listed and retried from a third;
 *   - an event with no business is sent to no webhook;
 *   - a receiver that fails never fails the publish, and is recorded;
 *   - when the database fails, the routes answer 503 to retry: never an empty
 *     list, never "not found", and a registration that was not saved shows no
 *     secret.
 *
 * Two or three instances share one fake database, which answers the
 * statements src/lib/webhooks/storage.ts names. Everything else is the real
 * code, loaded once per instance the way a new instance loads it. All ids,
 * emails and URLs here are made up.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { answer } from "@/__tests__/helpers/fake-api-keys-sql";
import * as storage from "@/lib/webhooks/storage";

const { dbQuery } = vi.hoisted(() => ({ dbQuery: vi.fn() }));

vi.mock("@/lib/monitoring", () => ({ captureError: () => {} }));

vi.mock("@/lib/db/connection", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db/connection")>();
  // Not an InMemoryConnection, so every store treats this as a configured
  // database: every instance in a test talks to the same one.
  return {
    ...real,
    db: {
      query: (...args: unknown[]) => dbQuery(...args),
      transaction: () => Promise.reject(new Error("no transactions here")),
    },
  };
});

/** Shaped like real business ids (biz_<user id>). */
const BIZ = "biz_usr_0f1e2d3c4b5a6978";
const OTHER_BIZ = "biz_usr_9a8b7c6d5e4f3021";
const OWNER = "usr_0f1e2d3c4b5a6978";
const OTHER_OWNER = "usr_9a8b7c6d5e4f3021";
const RECEIVER = "https://receiver.example.test/hooks";

type Row = Record<string, unknown>;

/** The tables every instance in a test reads and writes. */
let endpoints: Row[] = [];
let deliveries: Row[] = [];
/** While true, every webhook statement fails as a dropped connection does. */
let webhooksFail = false;
/** While true, only the statements that record a send's attempt or result fail. */
let attemptWritesFail = false;

/** The statements storage.ts sends (none before webhooks were kept in the database). */
const SQL = (storage as Partial<typeof storage>).WEBHOOK_SQL;

const now = () => new Date().toISOString();

function endpointRow(r: Row): Row {
  return { ...r, events: [...(r.events as string[])] };
}

/** Answer a statement as Postgres would, from the tables above; anything else finds nothing. */
async function database(sql: string, params: unknown[] = []) {
  if (!SQL || !Object.values(SQL).includes(sql as never)) {
    if (/\bwebhook_(endpoints|deliveries)\b/i.test(sql)) throw new Error(`fake webhooks: cannot read this statement: ${sql}`);
    return answer([]);
  }
  if (webhooksFail) throw new Error("connection terminated");
  if (attemptWritesFail && [SQL.claimAttempt, SQL.recordSuccess, SQL.recordFailure].includes(sql as never)) {
    throw new Error("connection terminated");
  }

  switch (sql) {
    case SQL.insertEndpoint: {
      const [id, businessId, url, events, secret, status, createdAt] = params as [
        string, string, string, string[], string, string, string,
      ];
      endpoints.push({
        id, business_id: businessId, url, events: [...events], secret, status, failure_count: 0,
        last_triggered_at: null, last_success_at: null, last_failure_at: null, created_at: createdAt,
      });
      return answer([]);
    }
    case SQL.listEndpoints:
      return answer(endpoints.filter((e) => e.business_id === params[0]).map(endpointRow));
    case SQL.getEndpoint:
      return answer(endpoints.filter((e) => e.id === params[0]).map(endpointRow));
    case SQL.updateEndpoint: {
      const [id, url, events, status] = params as [string, string | null, string[] | null, string | null];
      const e = endpoints.find((r) => r.id === id);
      if (!e) return answer([]);
      if (url !== null) e.url = url;
      if (events !== null) e.events = [...events];
      if (status !== null) e.status = status;
      if (status === "active") e.failure_count = 0;
      return answer([endpointRow(e)]);
    }
    case SQL.deactivateEndpoint: {
      const e = endpoints.find((r) => r.id === params[0]);
      if (!e) return answer([]);
      e.status = "inactive";
      return answer([{ id: e.id }]);
    }
    case SQL.queueDeliveries: {
      const [businessId, eventType, json, maxAttempts] = params as [string, string, string | null, number];
      const matched = endpoints.filter(
        (e) =>
          e.business_id === businessId &&
          e.status !== "inactive" &&
          ((e.events as string[]).includes(eventType) || (e.events as string[]).includes("*")),
      );
      const ids: Row[] = [];
      for (const e of matched) {
        e.last_triggered_at = now();
        const id = `dlv_${crypto.randomUUID().replace(/-/g, "")}`;
        deliveries.push({
          id, webhook_id: e.id, business_id: businessId, event_type: eventType,
          payload: json === null ? null : JSON.parse(json), status: "pending", status_code: null,
          attempts: 0, max_attempts: maxAttempts, next_retry_at: now(), response: null, error: null,
          created_at: now(), delivered_at: null,
        });
        ids.push({ id });
      }
      return answer(ids);
    }
    case SQL.claimAttempt: {
      const [id, pastLastAttempt] = params as [string, boolean];
      const d = deliveries.find((r) => r.id === id);
      const e = d && endpoints.find((r) => r.id === d.webhook_id);
      if (!d || !e || ((d.attempts as number) >= (d.max_attempts as number) && !pastLastAttempt)) return answer([]);
      d.attempts = (d.attempts as number) + 1;
      return answer([{ ...d, endpoint_url: e.url, endpoint_secret: e.secret }]);
    }
    case SQL.recordSuccess: {
      const [id, attempt, statusCode, response] = params as [string, number, number, string | null];
      const d = deliveries.find((r) => r.id === id && r.attempts === attempt);
      if (!d) return answer([]);
      Object.assign(d, { status: "delivered", status_code: statusCode, response, error: null, next_retry_at: null, delivered_at: now() });
      const e = endpoints.find((r) => r.id === d.webhook_id)!;
      Object.assign(e, { failure_count: 0, last_success_at: now(), status: e.status === "failing" ? "active" : e.status });
      return answer([{ ...d }]);
    }
    case SQL.recordFailure: {
      const [id, attempt, statusCode, error, nextRetryAt, failingAfter, inactiveAfter] = params as [
        string, number, number | null, string, string, number, number,
      ];
      const d = deliveries.find((r) => r.id === id && r.attempts === attempt);
      if (!d) return answer([]);
      const last = (d.attempts as number) >= (d.max_attempts as number);
      Object.assign(d, { status: last ? "dead" : "failed", next_retry_at: last ? null : nextRetryAt, status_code: statusCode, error });
      const e = endpoints.find((r) => r.id === d.webhook_id)!;
      const failures = (e.failure_count as number) + 1;
      Object.assign(e, {
        failure_count: failures,
        last_failure_at: now(),
        status:
          e.status === "inactive" || failures >= inactiveAfter ? "inactive" : failures >= failingAfter ? "failing" : e.status,
      });
      return answer([{ ...d }]);
    }
    case SQL.listDeliveries: {
      const [webhookId, status, limit] = params as [string, string | null, number];
      return answer(
        deliveries
          .filter((d) => d.webhook_id === webhookId && (status === null || d.status === status))
          .reverse()
          .slice(0, limit)
          .map((d) => ({ ...d })),
      );
    }
    case SQL.getDelivery:
      return answer(deliveries.filter((d) => d.id === params[0]).map((d) => ({ ...d })));
    case SQL.dueDeliveryIds:
      return answer(
        deliveries
          .filter((d) => d.status === "failed" && d.next_retry_at !== null && (d.next_retry_at as string) <= now())
          .slice(0, params[0] as number)
          .map((d) => ({ id: d.id })),
      );
  }
  throw new Error(`fake webhooks: unhandled statement: ${sql}`);
}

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

/** A new instance: every module loads again. */
async function startInstance() {
  vi.resetModules();
  const webhooksRoute = await import("../webhooks/route");
  const deliveriesRoute = await import("../webhooks/deliveries/route");
  const { publishEvent, _webhookWorkSettled } = await import("@/lib/webhooks/publish");
  const { eventPublisher } = await import("@/lib/realtime/publisher");
  const { signJWT } = await import("@/lib/auth");

  const as = (user: string, businessId: string) => ({
    authorization: `Bearer ${signJWT({ sub: user, role: "business", email: `${user}@example.test`, businessId, type: "access" })}`,
  });
  const owner = as(OWNER, BIZ);

  return {
    register: (events: string[] = ["campaign.created"], headers = owner) =>
      webhooksRoute.POST(request("/api/v1/webhooks", headers, "POST", { url: RECEIVER, events })),
    list: (headers = owner) => webhooksRoute.GET(request("/api/v1/webhooks", headers)),
    update: (body: Record<string, unknown>, headers = owner) =>
      webhooksRoute.PUT(request("/api/v1/webhooks", headers, "PUT", body)),
    remove: (webhookId: string, headers = owner) =>
      webhooksRoute.DELETE(request(`/api/v1/webhooks?webhookId=${webhookId}`, headers, "DELETE")),
    deliveries: (webhookId: string, headers = owner) =>
      deliveriesRoute.GET(request(`/api/v1/webhooks/deliveries?webhookId=${webhookId}`, headers)),
    retry: (deliveryId: string, headers = owner) =>
      deliveriesRoute.POST(request("/api/v1/webhooks/deliveries", headers, "POST", { deliveryId })),
    /** Publish as a route does, then wait for the webhook work it started. */
    publish: async (type: string, data: unknown, businessId?: string) => {
      publishEvent(type, data, businessId);
      await _webhookWorkSettled();
    },
    eventPublisher,
    otherOwner: as(OTHER_OWNER, OTHER_BIZ),
  };
}

type Instance = Awaited<ReturnType<typeof startInstance>>;

/** Register on `instance` and return the webhook, secret included. */
async function registerOn(instance: Instance, events?: string[]) {
  const res = await instance.register(events);
  expect(res.status).toBe(201);
  const { webhook } = (await res.json()).data;
  expect(webhook.secret).toMatch(/^whsec_/);
  return webhook as { id: string; secret: string; url: string; events: string[] };
}

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: string;
}
let sent: Sent[] = [];
/** What the receiver answers. */
let receiverAnswers: () => Promise<Response> = async () => new Response("thanks", { status: 200 });

beforeEach(() => {
  endpoints = [];
  deliveries = [];
  webhooksFail = false;
  attemptWritesFail = false;
  sent = [];
  receiverAnswers = async () => new Response("thanks", { status: 200 });
  dbQuery.mockReset();
  dbQuery.mockImplementation(database);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      sent.push({ url, headers: init.headers as Record<string, string>, body: init.body as string });
      return receiverAnswers();
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a webhook registered on one instance", () => {
  it("is listed on another, with its secret masked", async () => {
    const a = await startInstance();
    const webhook = await registerOn(a);
    const b = await startInstance();

    const res = await b.list();

    expect(res.status).toBe(200);
    const { webhooks, total } = (await res.json()).data;
    expect(total).toBe(1);
    expect(webhooks[0]).toMatchObject({ id: webhook.id, url: RECEIVER, events: ["campaign.created"], status: "active" });
    expect(webhooks[0].secret).toBe(webhook.secret.slice(0, 10) + "...");
  });

  it("is changed and removed through another", async () => {
    const a = await startInstance();
    const webhook = await registerOn(a);
    const b = await startInstance();

    const changed = await b.update({ webhookId: webhook.id, events: ["campaign.created", "campaign.ended"] });
    expect(changed.status).toBe(200);
    expect((await changed.json()).data.webhook.events).toEqual(["campaign.created", "campaign.ended"]);

    const removed = await b.remove(webhook.id);
    expect(removed.status).toBe(200);

    const listed = (await (await a.list()).json()).data.webhooks;
    expect(listed[0]).toMatchObject({ events: ["campaign.created", "campaign.ended"], status: "inactive" });
  });

  it("is not another business's to list, change or remove", async () => {
    const a = await startInstance();
    const webhook = await registerOn(a);
    const b = await startInstance();

    expect((await (await b.list(b.otherOwner)).json()).data.total).toBe(0);
    expect((await b.update({ webhookId: webhook.id, status: "inactive" }, b.otherOwner)).status).toBe(404);
    expect((await b.remove(webhook.id, b.otherOwner)).status).toBe(404);
    expect((await b.deliveries(webhook.id, b.otherOwner)).status).toBe(404);
    expect(endpoints[0].status).toBe("active");
  });

  it("is sent an event published on another instance, signed with its secret", async () => {
    const a = await startInstance();
    const webhook = await registerOn(a);
    const b = await startInstance();

    await b.publish("campaign.created", { campaignId: "cmp_made_up_1" }, BIZ);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe(RECEIVER);
    expect(sent[0].headers["X-SocialPerks-Event"]).toBe("campaign.created");
    const { verifySignature } = await import("@/lib/webhooks");
    expect(verifySignature(sent[0].body, webhook.secret, sent[0].headers["X-SocialPerks-Signature"])).toBe(true);
    expect(JSON.parse(sent[0].body)).toMatchObject({
      event: "campaign.created",
      payload: { campaignId: "cmp_made_up_1" },
      webhookId: webhook.id,
    });
  });

  it("its delivery is listed on a third instance, and retried there", async () => {
    const a = await startInstance();
    const webhook = await registerOn(a);
    const b = await startInstance();
    receiverAnswers = async () => new Response("down", { status: 503, statusText: "Service Unavailable" });
    await b.publish("campaign.created", { campaignId: "cmp_made_up_2" }, BIZ);
    const c = await startInstance();

    const listed = await c.deliveries(webhook.id);
    expect(listed.status).toBe(200);
    const [delivery] = (await listed.json()).data.deliveries;
    expect(delivery).toMatchObject({ status: "failed", attempts: 1, statusCode: 503, eventType: "campaign.created" });

    receiverAnswers = async () => new Response("ok", { status: 200 });
    const retried = await c.retry(delivery.id);
    expect(retried.status).toBe(200);
    expect((await retried.json()).data.delivery).toMatchObject({ status: "delivered", attempts: 2 });
    expect(sent).toHaveLength(2);
    expect(JSON.parse(sent[1].body).deliveryId).toBe(delivery.id);
  });

  it("is not sent another business's events, or events it did not ask for", async () => {
    const a = await startInstance();
    await registerOn(a, ["campaign.created"]);
    const b = await startInstance();

    await b.publish("campaign.created", { campaignId: "cmp_made_up_3" }, OTHER_BIZ);
    await b.publish("campaign.ended", { campaignId: "cmp_made_up_3" }, BIZ);

    expect(sent).toHaveLength(0);
    expect(deliveries).toHaveLength(0);
  });

  it("is sent no event that has no business", async () => {
    const a = await startInstance();
    await registerOn(a, ["*"]);
    const b = await startInstance();

    await b.publish("user.created", { userId: "usr_made_up" });

    expect(sent).toHaveLength(0);
    expect(deliveries).toHaveLength(0);
  });
});

describe("publishing, when a webhook fails", () => {
  it("a receiver that fails never makes the publish throw; the live stream still hears it, and the failure is recorded", async () => {
    const a = await startInstance();
    await registerOn(a);
    const b = await startInstance();
    receiverAnswers = async () => {
      throw new Error("ECONNREFUSED");
    };
    const heard: unknown[] = [];
    const unsubscribe = b.eventPublisher.subscribe((e) => heard.push(e));

    await expect(b.publish("campaign.created", { campaignId: "cmp_made_up_4" }, BIZ)).resolves.toBeUndefined();

    unsubscribe();
    expect(heard).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({ status: "failed", attempts: 1, error: "ECONNREFUSED" });
    expect(endpoints[0]).toMatchObject({ failure_count: 1, status: "active" });
  });

  it("a database that fails never makes the publish throw, and the live stream still hears it", async () => {
    const a = await startInstance();
    await registerOn(a);
    const b = await startInstance();
    webhooksFail = true;
    const heard: unknown[] = [];
    const unsubscribe = b.eventPublisher.subscribe((e) => heard.push(e));

    await expect(b.publish("campaign.created", { campaignId: "cmp_made_up_5" }, BIZ)).resolves.toBeUndefined();

    unsubscribe();
    expect(heard).toHaveLength(1);
    expect(sent).toHaveLength(0);
  });
});

describe("when the database fails", () => {
  it("the list answers 503 to retry, not an empty list", async () => {
    const a = await startInstance();
    await registerOn(a);
    webhooksFail = true;

    const res = await a.list();

    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBeTruthy();
  });

  it("a registration that was not saved answers 503, with no secret", async () => {
    const a = await startInstance();
    webhooksFail = true;

    const res = await a.register();

    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).not.toMatch(/whsec_/);
    expect(endpoints).toHaveLength(0);
  });

  it("a change, a removal, a delivery list and a retry answer 503, never 'not found'", async () => {
    const a = await startInstance();
    const webhook = await registerOn(a);
    receiverAnswers = async () => new Response("down", { status: 500, statusText: "Internal Server Error" });
    await a.publish("campaign.created", { campaignId: "cmp_made_up_6" }, BIZ);
    const deliveryId = deliveries[0].id as string;
    webhooksFail = true;
    const b = await startInstance();

    expect((await b.update({ webhookId: webhook.id, status: "inactive" })).status).toBe(503);
    expect((await b.remove(webhook.id)).status).toBe(503);
    expect((await b.deliveries(webhook.id)).status).toBe(503);
    expect((await b.retry(deliveryId)).status).toBe(503);
  });

  it("a retry whose attempt cannot be recorded answers 503, and sends nothing", async () => {
    const a = await startInstance();
    await registerOn(a);
    receiverAnswers = async () => new Response("down", { status: 500, statusText: "Internal Server Error" });
    await a.publish("campaign.created", { campaignId: "cmp_made_up_7" }, BIZ);
    const deliveryId = deliveries[0].id as string;
    attemptWritesFail = true;
    const b = await startInstance();

    const res = await b.retry(deliveryId);

    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBeTruthy();
    expect(sent).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({ status: "failed", attempts: 1 });
  });
});

/**
 * Where webhook endpoints and deliveries are kept: the database's
 * webhook_endpoints and webhook_deliveries tables, so every serverless
 * instance lists, changes and delivers the same ones; or, without a database
 * (dev, tests), this instance's memory. The store in ./index.ts decides what
 * to send and when; this file only reads and writes.
 *
 * Every change that two instances could make at once is made by the database
 * in one statement (a counter is raised there, not read, raised and written
 * back), and a result is recorded only by the attempt that claimed it.
 */

import { randomUUID } from "node:crypto";
import type { DatabaseConnection } from "@/lib/db/connection";
import { withinTimeout } from "@/lib/db/within-timeout";
import type { WebhookDelivery, WebhookEndpoint } from "./index";

export type EndpointStatus = WebhookEndpoint["status"];
export type DeliveryStatus = WebhookDelivery["status"];

/** What a failed attempt changes. */
export interface FailedAttempt {
  deliveryId: string;
  /** The attempt this result is for, as claimAttempt counted it. */
  attempt: number;
  statusCode: number | null;
  error: string;
  /** When to try again, unless that was the last attempt allowed. */
  nextRetryAt: string;
  /** Consecutive failures that make an endpoint "failing", then "inactive". */
  failingAfter: number;
  inactiveAfter: number;
}

export interface SucceededAttempt {
  deliveryId: string;
  attempt: number;
  statusCode: number;
  response: string | null;
}

/** A delivery claimed for a send, with where to send it. */
export interface ClaimedDelivery {
  delivery: WebhookDelivery;
  url: string;
  secret: string;
}

export interface WebhookStorage {
  insertEndpoint(endpoint: WebhookEndpoint): Promise<void>;
  listEndpoints(businessId: string): Promise<WebhookEndpoint[]>;
  getEndpoint(id: string): Promise<WebhookEndpoint | null>;
  /** Null if there is no such endpoint. Reactivating resets its failure count. */
  updateEndpoint(
    id: string,
    changes: { url?: string; events?: string[]; status?: EndpointStatus },
  ): Promise<WebhookEndpoint | null>;
  /** False if there is no such endpoint. */
  deactivateEndpoint(id: string): Promise<boolean>;
  /**
   * A pending delivery for each of the business's endpoints that is not
   * inactive and takes this event (or "*"); their ids. Also deletes those
   * endpoints' deliveries older than DELIVERY_KEEP_DAYS.
   */
  queueDeliveries(args: {
    businessId: string;
    eventType: string;
    payload: unknown;
    maxAttempts: number;
  }): Promise<string[]>;
  /**
   * Count one more attempt, unless the delivery has had all it is allowed
   * and this is not `pastLastAttempt` (a person's retry of a dead delivery).
   * Null if there is no such delivery; `claimed: false` with the delivery as
   * it is if no attempt is left.
   */
  claimAttempt(deliveryId: string, pastLastAttempt: boolean): Promise<(ClaimedDelivery & { claimed: true }) | { claimed: false; delivery: WebhookDelivery } | null>;
  /** The delivery as recorded; null if a later attempt has been claimed since. */
  recordSuccess(result: SucceededAttempt): Promise<WebhookDelivery | null>;
  recordFailure(result: FailedAttempt): Promise<WebhookDelivery | null>;
  listDeliveries(webhookId: string, options: { status?: DeliveryStatus; limit: number }): Promise<WebhookDelivery[]>;
  getDelivery(id: string): Promise<WebhookDelivery | null>;
  /** Failed deliveries whose next try is due. */
  dueDeliveryIds(limit: number): Promise<string[]>;
  /** Test-only: forget everything (memory only). */
  reset(): void;
}

/** A delivery's row is deleted this long after it was made. */
export const DELIVERY_KEEP_DAYS = 30;

const newDeliveryId = () => `dlv_${randomUUID().replace(/-/g, "")}`;

// ─── This instance's memory ─────────────────────────────────────────────────

export function memoryWebhookStorage(): WebhookStorage {
  const endpoints = new Map<string, WebhookEndpoint>();
  const deliveries = new Map<string, WebhookDelivery>();
  const copy = <T>(v: T): T => ({ ...v });
  const recorded = (d: WebhookDelivery | undefined, attempt: number) => (d && d.attempts === attempt ? d : null);

  return {
    async insertEndpoint(endpoint) {
      endpoints.set(endpoint.id, { ...endpoint, events: [...endpoint.events] });
    },
    async listEndpoints(businessId) {
      return [...endpoints.values()]
        .filter((e) => e.businessId === businessId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map(copy);
    },
    async getEndpoint(id) {
      const e = endpoints.get(id);
      return e ? copy(e) : null;
    },
    async updateEndpoint(id, changes) {
      const e = endpoints.get(id);
      if (!e) return null;
      if (changes.url !== undefined) e.url = changes.url;
      if (changes.events !== undefined) e.events = [...changes.events];
      if (changes.status !== undefined) {
        e.status = changes.status;
        if (changes.status === "active") e.failureCount = 0;
      }
      return copy(e);
    },
    async deactivateEndpoint(id) {
      const e = endpoints.get(id);
      if (!e) return false;
      e.status = "inactive";
      return true;
    },
    async queueDeliveries({ businessId, eventType, payload, maxAttempts }) {
      const now = new Date().toISOString();
      const keepFrom = Date.now() - DELIVERY_KEEP_DAYS * 86_400_000;
      const ids: string[] = [];
      for (const e of endpoints.values()) {
        if (e.businessId !== businessId || e.status === "inactive") continue;
        if (!e.events.includes(eventType) && !e.events.includes("*")) continue;
        for (const [id, d] of deliveries) {
          if (d.webhookId === e.id && Date.parse(d.createdAt) < keepFrom) deliveries.delete(id);
        }
        const delivery: WebhookDelivery = {
          id: newDeliveryId(),
          webhookId: e.id,
          eventType,
          payload,
          status: "pending",
          statusCode: null,
          attempts: 0,
          maxAttempts,
          nextRetry: now,
          response: null,
          error: null,
          createdAt: now,
          deliveredAt: null,
        };
        deliveries.set(delivery.id, delivery);
        e.lastTriggered = now;
        ids.push(delivery.id);
      }
      return ids;
    },
    async claimAttempt(deliveryId, pastLastAttempt) {
      const d = deliveries.get(deliveryId);
      if (!d) return null;
      const e = endpoints.get(d.webhookId);
      if (!e || (d.attempts >= d.maxAttempts && !pastLastAttempt)) return { claimed: false, delivery: copy(d) };
      d.attempts += 1;
      return { claimed: true, delivery: copy(d), url: e.url, secret: e.secret };
    },
    async recordSuccess({ deliveryId, attempt, statusCode, response }) {
      const d = recorded(deliveries.get(deliveryId), attempt);
      if (!d) return null;
      const now = new Date().toISOString();
      Object.assign(d, { status: "delivered", statusCode, response, error: null, nextRetry: null, deliveredAt: now });
      const e = endpoints.get(d.webhookId);
      if (e) {
        e.failureCount = 0;
        e.lastSuccess = now;
        if (e.status === "failing") e.status = "active";
      }
      return copy(d);
    },
    async recordFailure({ deliveryId, attempt, statusCode, error, nextRetryAt, failingAfter, inactiveAfter }) {
      const d = recorded(deliveries.get(deliveryId), attempt);
      if (!d) return null;
      const last = d.attempts >= d.maxAttempts;
      Object.assign(d, {
        status: last ? "dead" : "failed",
        nextRetry: last ? null : nextRetryAt,
        statusCode,
        error,
      });
      const e = endpoints.get(d.webhookId);
      if (e) {
        e.failureCount += 1;
        e.lastFailure = new Date().toISOString();
        if (e.status !== "inactive") {
          if (e.failureCount >= inactiveAfter) e.status = "inactive";
          else if (e.failureCount >= failingAfter) e.status = "failing";
        }
      }
      return copy(d);
    },
    async listDeliveries(webhookId, { status, limit }) {
      return [...deliveries.values()]
        .filter((d) => d.webhookId === webhookId && (!status || d.status === status))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, limit)
        .map(copy);
    },
    async getDelivery(id) {
      const d = deliveries.get(id);
      return d ? copy(d) : null;
    },
    async dueDeliveryIds(limit) {
      const now = new Date().toISOString();
      return [...deliveries.values()]
        .filter((d) => d.status === "failed" && d.nextRetry !== null && d.nextRetry <= now)
        .slice(0, limit)
        .map((d) => d.id);
    },
    reset() {
      endpoints.clear();
      deliveries.clear();
    },
  };
}

// ─── The database ───────────────────────────────────────────────────────────

/**
 * A query that has not answered by then counts as failed, so a route a person
 * waits on answers 503 inside the platform's time limit, and a send in the
 * background is not held up for ever.
 */
export const WEBHOOK_QUERY_TIMEOUT_MS = 5_000;

const ENDPOINT_COLUMNS =
  "id, business_id, url, events, secret, status, failure_count, last_triggered_at, last_success_at, last_failure_at, created_at";

const DELIVERY_COLUMNS =
  "id, webhook_id, event_type, payload, status, status_code, attempts, max_attempts, next_retry_at, response, error, created_at, delivered_at";

/** DELIVERY_COLUMNS, qualified with the table's alias `d`. */
const D_DELIVERY_COLUMNS = DELIVERY_COLUMNS.split(", ").map((c) => `d.${c}`).join(", ");

/**
 * The statements sent about webhook_endpoints and webhook_deliveries.
 * Exported so tests that fake the database can tell them apart.
 */
export const WEBHOOK_SQL = {
  insertEndpoint: `INSERT INTO webhook_endpoints (id, business_id, url, events, secret, status, failure_count, created_at, updated_at)
VALUES ($1, $2, $3, $4::text[], $5, $6, 0, $7::timestamptz, now())`,
  listEndpoints: `SELECT ${ENDPOINT_COLUMNS} FROM webhook_endpoints WHERE business_id = $1 ORDER BY created_at, id`,
  getEndpoint: `SELECT ${ENDPOINT_COLUMNS} FROM webhook_endpoints WHERE id = $1`,
  updateEndpoint: `UPDATE webhook_endpoints
   SET url = COALESCE($2::text, url),
       events = COALESCE($3::text[], events),
       status = COALESCE($4::varchar, status),
       failure_count = CASE WHEN $4::varchar = 'active' THEN 0 ELSE failure_count END,
       updated_at = now()
 WHERE id = $1
RETURNING ${ENDPOINT_COLUMNS}`,
  deactivateEndpoint: `UPDATE webhook_endpoints SET status = 'inactive', updated_at = now() WHERE id = $1 RETURNING id`,
  queueDeliveries: `WITH matched AS (
  SELECT id FROM webhook_endpoints
   WHERE business_id = $1 AND status <> 'inactive' AND ($2::text = ANY (events) OR '*' = ANY (events))
), touched AS (
  UPDATE webhook_endpoints SET last_triggered_at = now() WHERE id IN (SELECT id FROM matched)
), pruned AS (
  DELETE FROM webhook_deliveries
   WHERE webhook_id IN (SELECT id FROM matched) AND created_at < now() - interval '${DELIVERY_KEEP_DAYS} days'
)
INSERT INTO webhook_deliveries (id, webhook_id, business_id, event_type, payload, status, attempts, max_attempts, next_retry_at, created_at)
SELECT 'dlv_' || replace(gen_random_uuid()::text, '-', ''), m.id, $1, $2, $3::text::jsonb, 'pending', 0, $4::int, now(), now()
  FROM matched m
RETURNING id`,
  claimAttempt: `UPDATE webhook_deliveries d SET attempts = d.attempts + 1
  FROM webhook_endpoints e
 WHERE d.id = $1 AND e.id = d.webhook_id AND (d.attempts < d.max_attempts OR $2::boolean)
RETURNING ${D_DELIVERY_COLUMNS}, e.url AS endpoint_url, e.secret AS endpoint_secret`,
  recordSuccess: `WITH delivery AS (
  UPDATE webhook_deliveries
     SET status = 'delivered', status_code = $3::int, response = $4, error = NULL, next_retry_at = NULL, delivered_at = now()
   WHERE id = $1 AND attempts = $2::int
  RETURNING ${DELIVERY_COLUMNS}
), endpoint AS (
  UPDATE webhook_endpoints
     SET failure_count = 0, last_success_at = now(),
         status = CASE WHEN status = 'failing' THEN 'active' ELSE status END
   WHERE id = (SELECT webhook_id FROM delivery)
)
SELECT ${DELIVERY_COLUMNS} FROM delivery`,
  recordFailure: `WITH delivery AS (
  UPDATE webhook_deliveries
     SET status = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'failed' END,
         next_retry_at = CASE WHEN attempts >= max_attempts THEN NULL ELSE $5::timestamptz END,
         status_code = $3::int, error = $4
   WHERE id = $1 AND attempts = $2::int
  RETURNING ${DELIVERY_COLUMNS}
), endpoint AS (
  UPDATE webhook_endpoints
     SET failure_count = failure_count + 1, last_failure_at = now(),
         status = CASE
           WHEN status = 'inactive' OR failure_count + 1 >= $7::int THEN 'inactive'
           WHEN failure_count + 1 >= $6::int THEN 'failing'
           ELSE status
         END
   WHERE id = (SELECT webhook_id FROM delivery)
)
SELECT ${DELIVERY_COLUMNS} FROM delivery`,
  listDeliveries: `SELECT ${DELIVERY_COLUMNS} FROM webhook_deliveries
 WHERE webhook_id = $1 AND ($2::varchar IS NULL OR status = $2::varchar)
 ORDER BY created_at DESC, id DESC
 LIMIT $3::int`,
  getDelivery: `SELECT ${DELIVERY_COLUMNS} FROM webhook_deliveries WHERE id = $1`,
  dueDeliveryIds: `SELECT id FROM webhook_deliveries
 WHERE status = 'failed' AND next_retry_at <= now()
 ORDER BY next_retry_at
 LIMIT $1::int`,
} as const;

type Row = Record<string, unknown>;

const iso = (v: unknown): string | null => (v === null || v === undefined ? null : new Date(v as string | Date).toISOString());

function endpointFrom(r: Row): WebhookEndpoint {
  return {
    id: String(r.id),
    businessId: String(r.business_id),
    url: String(r.url),
    events: [...((r.events as string[] | null) ?? [])],
    secret: String(r.secret),
    status: r.status as EndpointStatus,
    failureCount: Number(r.failure_count ?? 0),
    lastTriggered: iso(r.last_triggered_at),
    lastSuccess: iso(r.last_success_at),
    lastFailure: iso(r.last_failure_at),
    createdAt: iso(r.created_at) ?? new Date(0).toISOString(),
  };
}

function deliveryFrom(r: Row): WebhookDelivery {
  return {
    id: String(r.id),
    webhookId: String(r.webhook_id),
    eventType: String(r.event_type),
    payload: r.payload ?? null,
    status: r.status as DeliveryStatus,
    statusCode: r.status_code === null || r.status_code === undefined ? null : Number(r.status_code),
    attempts: Number(r.attempts ?? 0),
    maxAttempts: Number(r.max_attempts),
    nextRetry: iso(r.next_retry_at),
    response: (r.response as string | null) ?? null,
    error: (r.error as string | null) ?? null,
    createdAt: iso(r.created_at) ?? new Date(0).toISOString(),
    deliveredAt: iso(r.delivered_at),
  };
}

export function postgresWebhookStorage(conn: Pick<DatabaseConnection, "query">): WebhookStorage {
  const run = async (sql: string, params: unknown[]): Promise<Row[]> =>
    (await withinTimeout(conn.query<Row>(sql, params), WEBHOOK_QUERY_TIMEOUT_MS, "webhooks query")).rows;

  return {
    async insertEndpoint(e) {
      await run(WEBHOOK_SQL.insertEndpoint, [e.id, e.businessId, e.url, e.events, e.secret, e.status, e.createdAt]);
    },
    async listEndpoints(businessId) {
      return (await run(WEBHOOK_SQL.listEndpoints, [businessId])).map(endpointFrom);
    },
    async getEndpoint(id) {
      const [row] = await run(WEBHOOK_SQL.getEndpoint, [id]);
      return row ? endpointFrom(row) : null;
    },
    async updateEndpoint(id, changes) {
      const [row] = await run(WEBHOOK_SQL.updateEndpoint, [
        id,
        changes.url ?? null,
        changes.events ?? null,
        changes.status ?? null,
      ]);
      return row ? endpointFrom(row) : null;
    },
    async deactivateEndpoint(id) {
      return (await run(WEBHOOK_SQL.deactivateEndpoint, [id])).length > 0;
    },
    async queueDeliveries({ businessId, eventType, payload, maxAttempts }) {
      // Sent as text for Postgres to parse ($3::text::jsonb). Sent to a jsonb
      // parameter, postgres.js JSON-encodes a string again, so the row would
      // hold a JSON string, not the object; and it sends an array as a
      // Postgres array.
      const json = payload === undefined ? null : JSON.stringify(payload);
      return (await run(WEBHOOK_SQL.queueDeliveries, [businessId, eventType, json, maxAttempts])).map((r) => String(r.id));
    },
    async claimAttempt(deliveryId, pastLastAttempt) {
      const [row] = await run(WEBHOOK_SQL.claimAttempt, [deliveryId, pastLastAttempt]);
      if (row) {
        return { claimed: true, delivery: deliveryFrom(row), url: String(row.endpoint_url), secret: String(row.endpoint_secret) };
      }
      const [current] = await run(WEBHOOK_SQL.getDelivery, [deliveryId]);
      return current ? { claimed: false, delivery: deliveryFrom(current) } : null;
    },
    async recordSuccess({ deliveryId, attempt, statusCode, response }) {
      const [row] = await run(WEBHOOK_SQL.recordSuccess, [deliveryId, attempt, statusCode, response]);
      return row ? deliveryFrom(row) : null;
    },
    async recordFailure({ deliveryId, attempt, statusCode, error, nextRetryAt, failingAfter, inactiveAfter }) {
      const [row] = await run(WEBHOOK_SQL.recordFailure, [
        deliveryId,
        attempt,
        statusCode,
        error,
        nextRetryAt,
        failingAfter,
        inactiveAfter,
      ]);
      return row ? deliveryFrom(row) : null;
    },
    async listDeliveries(webhookId, { status, limit }) {
      return (await run(WEBHOOK_SQL.listDeliveries, [webhookId, status ?? null, limit])).map(deliveryFrom);
    },
    async getDelivery(id) {
      const [row] = await run(WEBHOOK_SQL.getDelivery, [id]);
      return row ? deliveryFrom(row) : null;
    },
    async dueDeliveryIds(limit) {
      return (await run(WEBHOOK_SQL.dueDeliveryIds, [limit])).map((r) => String(r.id));
    },
    reset() {},
  };
}

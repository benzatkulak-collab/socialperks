/**
 * Social Perks — Webhook Delivery System
 *
 * Outbound webhook delivery with HMAC signing, exponential backoff retry
 * times, failure tracking, and dead-lettering.
 *
 * Endpoints and deliveries are kept in the database (./storage.ts), so a
 * webhook registered on one serverless instance is listed, changed and sent
 * to from every other; without a database (dev, tests), in this instance's
 * memory. Routes that publish an event reach the webhooks through
 * publishEvent (./publish.ts), which sends after the response.
 */

import { createHmac, randomUUID } from "crypto";
import { db, InMemoryConnection } from "@/lib/db/connection";
import { captureError } from "@/lib/monitoring";
import { memoryWebhookStorage, postgresWebhookStorage, type WebhookStorage } from "./storage";

// ─── Types ──────────────────────────────────────────────────────────────────

export interface WebhookEndpoint {
  id: string;
  businessId: string;
  url: string;
  events: string[];
  secret: string;
  status: "active" | "inactive" | "failing";
  failureCount: number;
  lastTriggered: string | null;
  lastSuccess: string | null;
  lastFailure: string | null;
  createdAt: string;
}

export interface WebhookDelivery {
  id: string;
  webhookId: string;
  eventType: string;
  payload: unknown;
  status: "pending" | "delivered" | "failed" | "dead";
  statusCode: number | null;
  attempts: number;
  maxAttempts: number;
  nextRetry: string | null;
  response: string | null;
  error: string | null;
  createdAt: string;
  deliveredAt: string | null;
}

// ─── Known Event Types ──────────────────────────────────────────────────────

export const KNOWN_EVENT_TYPES = [
  "campaign.created",
  "campaign.launched",
  "campaign.paused",
  "campaign.resumed",
  "campaign.ended",
  "campaign.expired",
  "submission.created",
  "submission.approved",
  "submission.rejected",
  "submission.expired",
  "perk.awarded",
  "perk.redeemed",
  "perk.expired",
  "user.signup",
  "user.login",
  "user.logout",
  "influencer.applied",
  "influencer.accepted",
  "influencer.rejected",
  "agent.query",
  "agent.campaign_execute",
] as const;

export type KnownEventType = (typeof KNOWN_EVENT_TYPES)[number];

// ─── Retry Backoff Schedule ─────────────────────────────────────────────────

/** Delays between retry attempts in milliseconds: 1m, 5m, 30m, 2h, 12h, 72h */
const RETRY_DELAYS_MS = [
  1 * 60_000,       // 1 minute
  5 * 60_000,       // 5 minutes
  30 * 60_000,      // 30 minutes
  2 * 3_600_000,    // 2 hours
  12 * 3_600_000,   // 12 hours
  72 * 3_600_000,   // 72 hours
];

const MAX_ATTEMPTS = 6;

/** Threshold for marking a webhook as "failing" */
const FAILING_THRESHOLD = 3;

/** Threshold for auto-deactivating a webhook */
const INACTIVE_THRESHOLD = 10;

/**
 * A send that has not answered by then has failed. It runs after the response
 * (publishEvent) or while a person waits (a manual retry), and either way
 * inside the platform's own time limit: Netlify's default is 10 seconds.
 */
const WEBHOOK_SEND_TIMEOUT_MS = 5_000;

/** The most of a receiver's answer kept on its delivery. */
const RESPONSE_KEPT_CHARS = 1024;

// ─── ID Generation ──────────────────────────────────────────────────────────

/** Unique across instances: nothing here counts per instance. */
function generateWebhookId(): string {
  return `whk_${randomUUID().replace(/-/g, "")}`;
}

function generateSecret(): string {
  return `whsec_${randomUUID().replace(/-/g, "")}`;
}

// ─── HMAC Signing ───────────────────────────────────────────────────────────

/**
 * Generate HMAC-SHA256 signature for a JSON payload.
 * The signature is hex-encoded, prefixed with "sha256=".
 */
export function signPayload(payload: string, secret: string): string {
  const hmac = createHmac("sha256", secret);
  hmac.update(payload);
  return `sha256=${hmac.digest("hex")}`;
}

/**
 * Verify an HMAC signature against the expected value.
 * Uses timing-safe comparison to prevent timing attacks.
 */
export function verifySignature(
  payload: string,
  secret: string,
  signature: string
): boolean {
  const expected = signPayload(payload, secret);
  if (expected.length !== signature.length) return false;

  // Timing-safe comparison
  let mismatch = 0;
  for (let i = 0; i < expected.length; i++) {
    mismatch |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  }
  return mismatch === 0;
}

// ─── Webhook Store ──────────────────────────────────────────────────────────

/**
 * Every method that reads or writes rejects if the database failed or did not
 * answer in time: a route answers 503 then, never an empty list or "not
 * found". dispatchEvent alone never rejects.
 */
class WebhookStore {
  constructor(private readonly storage: WebhookStorage) {}

  // ── Registration ──────────────────────────────────────────────────────

  /**
   * Register a new webhook endpoint for a business.
   * Generates a unique signing secret for the endpoint.
   */
  async registerWebhook(businessId: string, url: string, events: string[]): Promise<WebhookEndpoint> {
    const webhook: WebhookEndpoint = {
      id: generateWebhookId(),
      businessId,
      url,
      events: [...events],
      secret: generateSecret(),
      status: "active",
      failureCount: 0,
      lastTriggered: null,
      lastSuccess: null,
      lastFailure: null,
      createdAt: new Date().toISOString(),
    };
    await this.storage.insertEndpoint(webhook);
    return webhook;
  }

  /**
   * Remove (deactivate) a webhook endpoint. Does not delete history.
   */
  removeWebhook(webhookId: string): Promise<boolean> {
    return this.storage.deactivateEndpoint(webhookId);
  }

  /**
   * Update webhook properties. Reactivating resets the failure count.
   */
  updateWebhook(
    webhookId: string,
    updates: Partial<Pick<WebhookEndpoint, "url" | "events" | "status">>
  ): Promise<WebhookEndpoint | null> {
    return this.storage.updateEndpoint(webhookId, updates);
  }

  /**
   * List all webhooks for a business.
   */
  getWebhooks(businessId: string): Promise<WebhookEndpoint[]> {
    return this.storage.listEndpoints(businessId);
  }

  /**
   * Get a single webhook by ID.
   */
  getWebhook(webhookId: string): Promise<WebhookEndpoint | null> {
    return this.storage.getEndpoint(webhookId);
  }

  // ── Delivery ──────────────────────────────────────────────────────────

  /**
   * Create a pending delivery for each of the business's webhooks that takes
   * this event type. Returns the created delivery IDs. An event with no
   * business is delivered to no webhook.
   */
  async deliverEvent(eventType: string, payload: unknown, businessId?: string): Promise<string[]> {
    if (!businessId) return [];
    return this.storage.queueDeliveries({ businessId, eventType, payload, maxAttempts: MAX_ATTEMPTS });
  }

  /**
   * Queue an event for the business's webhooks and send each delivery once.
   * Never rejects: a failure is recorded on the delivery, or reported.
   */
  async dispatchEvent(eventType: string, payload: unknown, businessId?: string): Promise<void> {
    let ids: string[];
    try {
      ids = await this.deliverEvent(eventType, payload, businessId);
    } catch (e) {
      captureError(e, { source: "webhooks.queue" });
      return;
    }
    await Promise.all(
      ids.map((id) =>
        this.attemptDelivery(id).catch((e: unknown) => {
          captureError(e, { source: "webhooks.send" });
        }),
      ),
    );
  }

  /**
   * Attempt to deliver a webhook payload via HTTP, and record the result:
   * delivered, failed with a retry time, or dead after the last attempt.
   * Automatic sends stop at the last attempt: a delivery with none left is
   * returned as it is, unsent. A person's retry (`manual`, the deliveries
   * route) may send a dead delivery once more.
   */
  async attemptDelivery(deliveryId: string, options?: { manual?: boolean }): Promise<WebhookDelivery | null> {
    const claim = await this.storage.claimAttempt(deliveryId, options?.manual === true);
    if (!claim) return null;
    if (!claim.claimed) return claim.delivery;
    const { delivery, url, secret } = claim;

    const body = JSON.stringify({
      event: delivery.eventType,
      payload: delivery.payload,
      deliveryId: delivery.id,
      webhookId: delivery.webhookId,
      timestamp: new Date().toISOString(),
    });

    let failure: { error: string; statusCode: number | null };
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-SocialPerks-Signature": signPayload(body, secret),
          "X-SocialPerks-Event": delivery.eventType,
          "X-SocialPerks-Delivery": delivery.id,
          "User-Agent": "SocialPerks-Webhooks/1.0",
        },
        body,
        signal: AbortSignal.timeout(WEBHOOK_SEND_TIMEOUT_MS),
      });

      if (response.ok) {
        let text: string | null;
        try {
          text = await response.text();
          if (text.length > RESPONSE_KEPT_CHARS) text = text.slice(0, RESPONSE_KEPT_CHARS) + "...[truncated]";
        } catch {
          text = null;
        }
        const recorded = await this.storage.recordSuccess({
          deliveryId,
          attempt: delivery.attempts,
          statusCode: response.status,
          response: text,
        });
        return recorded ?? this.storage.getDelivery(deliveryId);
      }
      failure = { error: `HTTP ${response.status}: ${response.statusText}`, statusCode: response.status };
    } catch (error: unknown) {
      // Network error / timeout
      failure = { error: error instanceof Error ? error.message : "Unknown fetch error", statusCode: null };
    }

    const delayMs = RETRY_DELAYS_MS[delivery.attempts - 1] ?? RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1];
    const recorded = await this.storage.recordFailure({
      deliveryId,
      attempt: delivery.attempts,
      statusCode: failure.statusCode,
      error: failure.error,
      nextRetryAt: new Date(Date.now() + delayMs).toISOString(),
      failingAfter: FAILING_THRESHOLD,
      inactiveAfter: INACTIVE_THRESHOLD,
    });
    return recorded ?? this.storage.getDelivery(deliveryId);
  }

  /**
   * Find the failed deliveries due for retry and attempt each.
   * Returns the results of all retry attempts.
   */
  async retryFailedDeliveries(): Promise<WebhookDelivery[]> {
    const results: WebhookDelivery[] = [];
    for (const id of await this.storage.dueDeliveryIds(100)) {
      const result = await this.attemptDelivery(id);
      if (result) results.push(result);
    }
    return results;
  }

  // ── Delivery Queries ──────────────────────────────────────────────────

  /**
   * List deliveries for a specific webhook, newest first, optionally
   * filtered by status.
   */
  getDeliveries(
    webhookId: string,
    options?: { status?: WebhookDelivery["status"]; limit?: number }
  ): Promise<WebhookDelivery[]> {
    return this.storage.listDeliveries(webhookId, { status: options?.status, limit: options?.limit ?? 50 });
  }

  /**
   * Get a single delivery by ID.
   */
  getDelivery(deliveryId: string): Promise<WebhookDelivery | null> {
    return this.storage.getDelivery(deliveryId);
  }

  // ── Testing ───────────────────────────────────────────────────────────

  /** Clear all data held in memory. For testing only. */
  _reset(): void {
    this.storage.reset();
  }
}

// ─── Singleton ──────────────────────────────────────────────────────────────

export const webhookStore = new WebhookStore(
  db instanceof InMemoryConnection ? memoryWebhookStorage() : postgresWebhookStorage(db),
);

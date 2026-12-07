/**
 * GET    /api/v1/webhooks — List webhooks for authenticated business
 * POST   /api/v1/webhooks — Register a new webhook endpoint
 * PUT    /api/v1/webhooks — Update an existing webhook
 * DELETE /api/v1/webhooks — Remove (deactivate) a webhook
 *
 * Webhooks are kept in the database, so every instance lists, changes and
 * sends to the same ones. When the database fails or does not answer, each
 * method answers 503 with Retry-After: never an empty list, and never "not
 * found" for a webhook that could not be read.
 */

import type { NextRequest } from "next/server";
import {
  ok,
  err,
  requireAuth,
  rateLimit,
  parseBody,
  getQuery,
  withTiming,
  serviceUnavailable,
  type AuthUser,
} from "../_shared";
import { NextResponse } from "next/server";
import {
  webhookStore,
  KNOWN_EVENT_TYPES,
} from "@/lib/webhooks";
import { validateId, validateString } from "@/lib/security/validate";
import { isSafeUrl } from "@/lib/security/url";

// ─── Helpers ────────────────────────────────────────────────────────────────

const UNREADABLE = "Webhooks cannot be read right now. Retry shortly.";
const UNSAVED = "The webhook could not be saved. Retry shortly.";

/** The store's answer; `failed` if the database failed or did not answer. */
async function fromStore<T>(work: () => Promise<T>): Promise<{ failed: false; value: T } | { failed: true }> {
  try {
    return { failed: false, value: await work() };
  } catch {
    return { failed: true };
  }
}

/** The caller's own webhook; null if there is none; `failed` if unreadable. */
async function ownWebhook(webhookId: string, businessId: string) {
  const read = await fromStore(() => webhookStore.getWebhook(webhookId));
  if (read.failed) return read;
  return { failed: false as const, value: read.value && read.value.businessId === businessId ? read.value : null };
}

/**
 * SECURITY: Validates that a webhook URL is HTTPS AND not pointing at a
 * private/internal IP. Was previously HTTPS-only — let attackers
 * register webhooks at internal services (RFC1918, AWS metadata
 * 169.254.169.254, loopback) and exfiltrate response bodies via the
 * webhook delivery log.
 *
 * Note: this is the synchronous shallow check (literal IPs only). The
 * webhook delivery layer should re-validate against DNS at delivery
 * time to defeat DNS rebinding.
 */
function isHttpsUrl(url: string): boolean {
  return isSafeUrl(url) === null;
}

function validateEvents(events: unknown): string[] | null {
  if (!Array.isArray(events) || events.length === 0) return null;
  for (const e of events) {
    if (typeof e !== "string") return null;
    if (e !== "*" && !KNOWN_EVENT_TYPES.includes(e as (typeof KNOWN_EVENT_TYPES)[number])) {
      return null;
    }
  }
  return events as string[];
}

// ─── GET ────────────────────────────────────────────────────────────────────

export const GET = withTiming(async (req: NextRequest) => {
  const limited = rateLimit(req, "standard");
  if (limited) return limited;

  const auth = requireAuth(req);
  if (auth instanceof NextResponse) return auth;
  const user = auth as AuthUser;

  if (!user.businessId) {
    return err("NO_BUSINESS", "Business account required to manage webhooks", 403);
  }

  const businessId = user.businessId;
  const read = await fromStore(async () => {
    const webhooks = await webhookStore.getWebhooks(businessId);
    // Attach recent deliveries per webhook
    return Promise.all(
      webhooks.map(async (wh) => ({
        ...wh,
        // Mask the secret — only show prefix
        secret: wh.secret.slice(0, 10) + "...",
        recentDeliveries: await webhookStore.getDeliveries(wh.id, { limit: 5 }),
      })),
    );
  });
  if (read.failed) return serviceUnavailable(UNREADABLE);

  return ok({ webhooks: read.value, total: read.value.length });
});

// ─── POST ───────────────────────────────────────────────────────────────────

export const POST = withTiming(async (req: NextRequest) => {
  const limited = rateLimit(req, "standard");
  if (limited) return limited;

  const auth = requireAuth(req);
  if (auth instanceof NextResponse) return auth;
  const user = auth as AuthUser;

  if (!user.businessId) {
    return err("NO_BUSINESS", "Business account required to register webhooks", 403);
  }

  const body = await parseBody<{ url?: string; events?: unknown }>(req);
  if (body instanceof NextResponse) return body;

  // Validate URL
  const urlVal = validateString(body.url, "url", { min: 10, max: 2048 });
  if (!urlVal.success) return err("INVALID_URL", urlVal.error, 400);
  if (!isHttpsUrl(urlVal.data)) {
    return err("INVALID_URL", "Webhook URL must use HTTPS", 400);
  }

  // Validate events
  const events = validateEvents(body.events);
  if (!events) {
    return err(
      "INVALID_EVENTS",
      `events must be a non-empty array of known event types: ${KNOWN_EVENT_TYPES.join(", ")}, or "*" for all`,
      400
    );
  }

  const businessId = user.businessId;
  const saved = await fromStore(() => webhookStore.registerWebhook(businessId, urlVal.data, events));
  // Not saved, so no secret is shown: one for a webhook that does not exist would be no use.
  if (saved.failed) return serviceUnavailable("The webhook could not be registered. Retry shortly.");
  const webhook = saved.value;

  return ok(
    {
      webhook: {
        ...webhook,
        // Show full secret only on creation
      },
      message: "Webhook registered. Save the secret — it will not be shown again.",
    },
    201
  );
});

// ─── PUT ────────────────────────────────────────────────────────────────────

export const PUT = withTiming(async (req: NextRequest) => {
  const limited = rateLimit(req, "standard");
  if (limited) return limited;

  const auth = requireAuth(req);
  if (auth instanceof NextResponse) return auth;
  const user = auth as AuthUser;

  if (!user.businessId) {
    return err("NO_BUSINESS", "Business account required", 403);
  }

  const body = await parseBody<{
    webhookId?: string;
    url?: string;
    events?: unknown;
    status?: string;
  }>(req);
  if (body instanceof NextResponse) return body;

  // Validate webhook ID
  const idVal = validateId(body.webhookId);
  if (!idVal.success) return err("INVALID_WEBHOOK_ID", idVal.error, 400);

  // Verify ownership
  const existing = await ownWebhook(idVal.data, user.businessId);
  if (existing.failed) return serviceUnavailable(UNREADABLE);
  if (!existing.value) {
    return err("NOT_FOUND", "Webhook not found", 404);
  }

  // Build update object
  const updates: Parameters<typeof webhookStore.updateWebhook>[1] = {};

  if (body.url !== undefined) {
    const urlVal = validateString(body.url, "url", { min: 10, max: 2048 });
    if (!urlVal.success) return err("INVALID_URL", urlVal.error, 400);
    if (!isHttpsUrl(urlVal.data)) {
      return err("INVALID_URL", "Webhook URL must use HTTPS", 400);
    }
    updates.url = urlVal.data;
  }

  if (body.events !== undefined) {
    const events = validateEvents(body.events);
    if (!events) {
      return err("INVALID_EVENTS", "events must be a non-empty array of known event types", 400);
    }
    updates.events = events;
  }

  if (body.status !== undefined) {
    if (!["active", "inactive", "failing"].includes(body.status)) {
      return err("INVALID_STATUS", "status must be active, inactive, or failing", 400);
    }
    updates.status = body.status as "active" | "inactive" | "failing";
  }

  const saved = await fromStore(() => webhookStore.updateWebhook(idVal.data, updates));
  if (saved.failed) return serviceUnavailable(UNSAVED);
  const updated = saved.value;
  if (!updated) {
    return err("UPDATE_FAILED", "Failed to update webhook", 500);
  }

  return ok({
    webhook: { ...updated, secret: updated.secret.slice(0, 10) + "..." },
  });
});

// ─── DELETE ─────────────────────────────────────────────────────────────────

export const DELETE = withTiming(async (req: NextRequest) => {
  const limited = rateLimit(req, "standard");
  if (limited) return limited;

  const auth = requireAuth(req);
  if (auth instanceof NextResponse) return auth;
  const user = auth as AuthUser;

  if (!user.businessId) {
    return err("NO_BUSINESS", "Business account required", 403);
  }

  const params = getQuery(req);
  const webhookId = params.get("webhookId");

  const idVal = validateId(webhookId);
  if (!idVal.success) return err("INVALID_WEBHOOK_ID", idVal.error, 400);

  // Verify ownership
  const existing = await ownWebhook(idVal.data, user.businessId);
  if (existing.failed) return serviceUnavailable(UNREADABLE);
  if (!existing.value) {
    return err("NOT_FOUND", "Webhook not found", 404);
  }

  const removed = await fromStore(() => webhookStore.removeWebhook(idVal.data));
  if (removed.failed) return serviceUnavailable("The webhook could not be removed. Retry shortly.");

  return ok({ message: "Webhook deactivated", webhookId: idVal.data });
});

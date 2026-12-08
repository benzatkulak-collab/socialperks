/**
 * POST /api/v1/billing/webhook
 *
 * Stripe webhook handler. No auth (uses Stripe-Signature header).
 * Handles: checkout.session.completed, customer.subscription.updated,
 * customer.subscription.deleted, invoice.payment_failed.
 * Includes 5-minute replay protection.
 */

import type { NextRequest } from "next/server";
import { ok, err, withTiming } from "../../_shared";
import {
  subscriptions,
  TRIAL_PERIOD_DAYS,
  generateStripeId,
  persistSubscription,
  updateSubscriptionStatus,
  planFromPriceId,
  type Subscription,
} from "@/lib/billing/store";
import { stripe, isStripeConfigured } from "@/lib/stripe";
import { captureError } from "@/lib/monitoring";
import { findBusinessAccount } from "@/lib/auth/user-store";
import {
  emailProvider,
  assertSent,
  subscriptionStartedEmail,
  checkoutAbandonedEmail,
} from "@/lib/email";
import { creditReferral, findReferralByReferee, hydrateReferrals, persistReferral } from "@/lib/referrals";
import { markEventProcessed, unmarkEventProcessed } from "@/lib/webhook-dedup";
import { audit } from "@/lib/audit-log";

// ─── Replay Protection ──────────────────────────────────────────────────────

const processedEvents = new Map<string, number>();
const REPLAY_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
let pruneCounter = 0;

function pruneProcessedEvents(): void {
  const cutoff = Date.now() - REPLAY_WINDOW_MS;
  for (const [id, timestamp] of processedEvents) {
    if (timestamp < cutoff) processedEvents.delete(id);
  }
}

// ─── POST ───────────────────────────────────────────────────────────────────

export const POST = withTiming(async (req: NextRequest) => {
  // No auth — Stripe signs the webhook payload
  const signature = req.headers.get("stripe-signature");
  if (!signature) {
    return err("MISSING_SIGNATURE", "Stripe-Signature header is required", 401);
  }

  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  // SECURITY: In production, refuse to fall through to mock-mode if the
  // Stripe webhook secret is missing. Previously, the absence of the
  // secret silently bypassed signature verification — any attacker could
  // forge a Stripe event payload and mint subscriptions, cancel
  // subscriptions, or trigger referral credits.
  if (process.env.NODE_ENV === "production" && (!stripe || !isStripeConfigured() || !webhookSecret)) {
    return err(
      "BILLING_NOT_CONFIGURED",
      "Stripe webhook verification is not configured. Refusing to process webhooks without signature verification in production.",
      503
    );
  }

  let body: Record<string, unknown>;
  let eventId: string;
  let eventType: string;

  // Real Stripe signature verification when configured
  if (stripe && isStripeConfigured() && webhookSecret) {
    try {
      const rawBody = await req.text();
      const event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
      body = event as unknown as Record<string, unknown>;
      eventId = event.id;
      eventType = event.type;
    } catch (e) {
      const message = e instanceof Error ? e.message : "Webhook signature verification failed";
      // Audit failed signature attempts — these are security signals
      // (someone is trying to forge Stripe events).
      await audit({
        action: "billing.webhook_signature_failed",
        actor: "stripe-webhook",
        ok: false,
        ip: req.headers.get("x-real-ip") ?? req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? undefined,
        meta: { reason: message.slice(0, 200) },
      });
      return err("INVALID_SIGNATURE", message, 400);
    }
  } else {
    // Mock mode: parse timestamp for replay protection
    let eventTimestamp: number | null = null;
    for (const part of signature.split(",")) {
      const [key, value] = part.split("=");
      if (key === "t" && value) {
        eventTimestamp = parseInt(value, 10);
        break;
      }
    }

    if (eventTimestamp) {
      const eventAge = Date.now() - eventTimestamp * 1000;
      if (eventAge > REPLAY_WINDOW_MS) {
        return err("REPLAY_DETECTED", "Event timestamp is too old (>5 minutes)", 400);
      }
    }

    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return err("INVALID_BODY", "Request body is not valid JSON", 400);
    }

    eventId = (body.id as string) ?? crypto.randomUUID();
    eventType = body.type as string;
  }

  if (!eventType) {
    return err("MISSING_EVENT_TYPE", "Event type is required", 400);
  }

  // Check for duplicate event — atomic, cross-instance via Postgres.
  // Was per-instance Map; a replay hitting a different cold-start
  // instance would have succeeded.
  const isFirst = await markEventProcessed(eventId, "stripe");
  if (!isFirst) {
    return ok({ received: true, duplicate: true });
  }
  // Keep the in-memory map for the legacy prune logic — the DB is
  // authoritative now but this stays to avoid regressing in dev mode.
  if (++pruneCounter % 50 === 0) pruneProcessedEvents();
  processedEvents.set(eventId, Date.now());

  const eventData = (body.data as Record<string, unknown>)?.object as Record<string, unknown> | undefined;

  // ── Handle event types ──────────────────────────────────────────────────

  switch (eventType) {
    case "checkout.session.completed": {
      console.warn(`[Billing Webhook] checkout.session.completed — event=${eventId}`);

      if (eventData) {
        const customerId = eventData.customer as string;
        const subscriptionId = eventData.subscription as string;
        const metadata = eventData.metadata as Record<string, string> | undefined;
        const businessId = metadata?.businessId;
        const plan = metadata?.plan ?? "starter";
        const billingPeriod = (metadata?.billingPeriod ?? "monthly") as "monthly" | "annual";

        if (!businessId || !subscriptionId) {
          console.error(`[Billing Webhook] Missing required metadata — businessId=${businessId}, subscriptionId=${subscriptionId}, event=${eventId}`);
          break;
        }

        // Idempotency: skip if subscription already exists
        if (subscriptions.has(subscriptionId)) {
          console.warn(`[Billing Webhook] Subscription ${subscriptionId} already exists — skipping`);
          break;
        }

        try {
          const now = new Date();
          // Checkout creates the subscription with a card-required trial
          // (see TRIAL_PERIOD_DAYS), so it starts in "trialing", not
          // "active", and its first period ends when the trial does.
          // Hardcoding "active" here would misreport the state until the
          // first customer.subscription.updated arrived, and would put a
          // wrong renewal date in front of the customer. Entitlements are
          // unaffected either way — enforcement counts "trialing".
          const trialing = TRIAL_PERIOD_DAYS > 0;
          const periodEnd = new Date(now);
          if (trialing) {
            periodEnd.setDate(periodEnd.getDate() + TRIAL_PERIOD_DAYS);
          } else {
            periodEnd.setMonth(periodEnd.getMonth() + (billingPeriod === "annual" ? 12 : 1));
          }

          const sub: Subscription = {
            id: subscriptionId,
            businessId,
            customerId: customerId ?? generateStripeId("cus"),
            plan,
            billingPeriod,
            status: trialing ? "trialing" : "active",
            currentPeriodStart: now.toISOString(),
            currentPeriodEnd: periodEnd.toISOString(),
            cancelAtPeriodEnd: false,
            createdAt: now.toISOString(),
          };
          await persistSubscription(sub);
          console.warn(`[Billing Webhook] Created subscription ${subscriptionId} for business ${businessId}`);
        } catch (e) {
          // Provisioning failed durably — un-mark the event (in-memory + the DB
          // dedup row) so Stripe's retry actually reprocesses instead of being
          // silently de-duplicated by markEventProcessed, and surface to Sentry.
          processedEvents.delete(eventId);
          await unmarkEventProcessed(eventId, "stripe");
          captureError(e, { source: "billing.webhook.checkout_completed", eventId, businessId });
          return err("PROCESSING_FAILED", "Failed to process checkout event", 500);
        }

        // ── Welcome email (Stripe sends its own receipt; this is the
        // product-side onboarding email with next steps).
        // Failures here must NOT fail the webhook — Stripe will retry
        // and we'd end up double-creating the subscription. Best-effort.
        try {
          const business = await findBusinessAccount(businessId);
          if (business?.email && business?.name) {
            // Direct send — the job queue worker (startAllQueues) is never
            // started in serverless, so an enqueued email silently never
            // sends. This block is best-effort try/caught (above), so a
            // failed email never fails the webhook.
            assertSent(
              await emailProvider.send({
                to: business.email,
                ...subscriptionStartedEmail(business.name, plan, billingPeriod),
              }),
              "The welcome email",
            );
          }
        } catch (e) {
          captureError(e, { source: "billing.webhook.welcome_email", eventId, businessId });
        }

        // ── Referral credit. If this customer was referred, the referrer
        // earns the credit at the moment of paid conversion. Best-effort
        // for the same reason as above.
        try {
          await hydrateReferrals();
          const referral = findReferralByReferee(businessId);
          if (referral && referral.status !== "credited") {
            const credited = creditReferral(referral.id);
            await persistReferral(credited);
            console.warn(
              `[Billing Webhook] Credited referral ${referral.id} (referrer ${referral.referrerId}) for paid conversion of ${businessId}`
            );
          }
        } catch (e) {
          captureError(e, { source: "billing.webhook.referral_credit", eventId, businessId });
        }
      }
      break;
    }

    case "customer.subscription.updated": {
      console.warn(`[Billing Webhook] customer.subscription.updated — event=${eventId}`);

      if (eventData) {
        const subscriptionId = eventData.id as string;
        const status = eventData.status as Subscription["status"] | undefined;
        const cancelAtPeriodEnd = eventData.cancel_at_period_end as boolean | undefined;
        // Plan/period change via the Stripe Billing Portal: map the new price
        // back to a plan slug so an upgrade/downgrade actually changes limits.
        const items = (eventData.items as { data?: Array<{ price?: { id?: string } }> } | undefined)?.data;
        const mapped = planFromPriceId(items?.[0]?.price?.id);
        try {
          // DB-authoritative: updates Postgres directly by stripe_subscription_id,
          // so it works on a cold instance with an empty Map.
          const found = await updateSubscriptionStatus(subscriptionId, {
            ...(status && { status }),
            ...(typeof cancelAtPeriodEnd === "boolean" && { cancelAtPeriodEnd }),
            ...(mapped && { plan: mapped.plan, billingPeriod: mapped.billingPeriod }),
          });
          console.warn(`[Billing Webhook] ${found ? "Updated" : "Update for unknown"} subscription ${subscriptionId}`);
        } catch (e) {
          processedEvents.delete(eventId);
          await unmarkEventProcessed(eventId, "stripe");
          captureError(e, { source: "billing.webhook.subscription_updated", eventId });
          return err("PROCESSING_FAILED", "Failed to process subscription update", 500);
        }
      }
      break;
    }

    case "customer.subscription.deleted": {
      console.warn(`[Billing Webhook] customer.subscription.deleted — event=${eventId}`);

      if (eventData) {
        const subscriptionId = eventData.id as string;
        try {
          // DB-authoritative so a cancellation revokes entitlement even on a
          // cold webhook instance (the old Map-only path left canceled
          // customers on the paid plan forever).
          const found = await updateSubscriptionStatus(subscriptionId, { status: "canceled" });
          console.warn(`[Billing Webhook] ${found ? "Canceled" : "Cancel for unknown"} subscription ${subscriptionId}`);
        } catch (e) {
          processedEvents.delete(eventId);
          await unmarkEventProcessed(eventId, "stripe");
          captureError(e, { source: "billing.webhook.subscription_deleted", eventId });
          return err("PROCESSING_FAILED", "Failed to process subscription cancellation", 500);
        }
      }
      break;
    }

    case "invoice.payment_failed": {
      console.warn(`[Billing Webhook] invoice.payment_failed — event=${eventId}`);

      if (eventData) {
        const subscriptionId = eventData.subscription as string;
        try {
          const found = await updateSubscriptionStatus(subscriptionId, { status: "past_due" });
          console.warn(`[Billing Webhook] ${found ? "Marked past_due" : "Past_due for unknown"} subscription ${subscriptionId}`);
        } catch (e) {
          processedEvents.delete(eventId);
          await unmarkEventProcessed(eventId, "stripe");
          captureError(e, { source: "billing.webhook.payment_failed", eventId });
          return err("PROCESSING_FAILED", "Failed to process payment failure", 500);
        }
      }
      break;
    }

    case "checkout.session.expired": {
      // Stripe Checkout sessions expire 24h after creation when the
      // user doesn't complete payment. This is the "abandoned cart"
      // signal — fire a single recovery email with a fresh checkout
      // URL so the user can pick up where they left off.
      //
      // Idempotency: emailQueue is at-most-once per (event, attempt)
      // semantics; markEventProcessed above already guards against
      // the webhook firing twice for the same eventId.
      console.warn(`[Billing Webhook] checkout.session.expired — event=${eventId}`);

      if (eventData) {
        const metadata = eventData.metadata as Record<string, string> | undefined;
        const businessId = metadata?.businessId;
        const plan = metadata?.plan ?? "starter";
        const billingPeriod = (metadata?.billingPeriod ?? "monthly") as "monthly" | "annual";
        // Stripe puts the customer email on the expired session object
        // even when there's no Customer record yet (no payment method
        // captured). Fall back to looking up the business if missing.
        const customerEmail = (eventData.customer_email as string | null | undefined) ?? null;
        const recoveryUrl = (eventData.recovery_url as string | undefined) ?? null;

        // Without a businessId we have no way to identify which user
        // this was, so we can't reliably address the email or build a
        // resume link. Bail silently — Stripe will retry but the
        // markEventProcessed above means we won't double-fire.
        if (!businessId) {
          console.warn(
            `[Billing Webhook] expired session has no businessId metadata — event=${eventId}`
          );
          break;
        }

        try {
          const business = await findBusinessAccount(businessId);
          const email = customerEmail ?? business?.email;
          const name = business?.name ?? "there";
          if (!email) {
            console.warn(
              `[Billing Webhook] expired session has no recoverable email — event=${eventId}, businessId=${businessId}`
            );
            break;
          }

          // Resume URL preference order:
          //   1. Stripe-provided recovery_url (one-click resume, ideal)
          //   2. /pricing#<plan> (lands them on the right card)
          // We never reuse the expired Session URL — it returns 404.
          const resumeUrl =
            recoveryUrl ??
            `https://socialperks.app/pricing?utm_source=abandoned_checkout#${plan}`;

          // Direct send — the job queue worker is never started in
          // serverless, so an enqueued email silently never sends.
          assertSent(
            await emailProvider.send({
              to: email,
              ...checkoutAbandonedEmail(name, plan, billingPeriod, resumeUrl),
            }),
            "The abandoned-checkout email",
          );

          console.warn(
            `[Billing Webhook] Sent abandoned-checkout email for businessId=${businessId} plan=${plan}`
          );
        } catch (e) {
          // Best-effort, as the welcome email is: the webhook still answers
          // 200. Reported, so a lookup or send that fails is not silent.
          captureError(e, { source: "billing.webhook.abandoned_checkout_email", eventId, businessId });
        }
      }
      break;
    }

    default:
      console.warn(`[Billing Webhook] Unhandled event type: ${eventType} — event=${eventId}`);
  }

  return ok({ received: true });
});

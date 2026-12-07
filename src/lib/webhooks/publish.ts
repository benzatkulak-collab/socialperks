/**
 * Publish an event: to this instance's live stream, and to the business's
 * webhooks.
 *
 * Every route that publishes an event calls publishEvent, never
 * eventPublisher.publish directly: a direct publish reaches the live stream
 * but no webhook. The live stream is in memory and per instance, as before;
 * the webhooks are in the database, so the instance that publishes sends to
 * every webhook the business registered, on whichever instance it did.
 *
 * The webhooks are sent after the response, so a slow or broken receiver
 * never slows or fails the route that published. That work is best effort:
 * it runs inside the platform's time limit for the request, and a delivery
 * that fails there is recorded with its next retry time.
 */

import { after } from "next/server";
import { eventPublisher } from "@/lib/realtime/publisher";
import { captureError } from "@/lib/monitoring";
import { webhookStore } from "./index";

/** Work started outside a request (tests, scripts), so it can be awaited. */
const inFlight = new Set<Promise<void>>();

/**
 * Run `work` once the response has been sent. Inside a request that is
 * Next's after(); outside one, after() throws, and the work starts now
 * without being awaited. Never throws, and `work` never rejects to anyone.
 */
export function runAfterResponse(work: () => Promise<void>): void {
  const safely = async () => {
    try {
      await work();
    } catch (e) {
      captureError(e, { source: "webhooks.after-response" });
    }
  };
  try {
    after(safely);
    return;
  } catch {
    // Not inside a request: run it now.
  }
  const running = safely();
  inFlight.add(running);
  void running.finally(() => inFlight.delete(running));
}

/**
 * Publish an event to the live stream at once, and queue and send it to the
 * business's webhooks after the response. An event with no business goes to
 * no webhook.
 */
export function publishEvent(type: string, data: unknown, businessId?: string): void {
  eventPublisher.publish(type, data, businessId);
  if (!businessId) return;
  runAfterResponse(() => webhookStore.dispatchEvent(type, data, businessId));
}

/** Wait for webhook work started outside a request. For tests only. */
export async function _webhookWorkSettled(): Promise<void> {
  while (inFlight.size > 0) {
    await Promise.allSettled([...inFlight]);
  }
}

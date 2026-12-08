/**
 * POST /api/v1/feedback
 *
 * Catch-all signal channel: NPS scores (Phase 55), in-app feedback
 * button (Phase 135), feature votes (Phase 137).
 *
 * Auth optional — anonymous feedback allowed but tagged. Rate-limited
 * strictly to prevent flooding.
 *
 * Persistence: in-memory by default; one `analytics_events` row per
 * feedback when DATABASE_URL is set (type `feedback.<type>`, the feedback
 * its own entity). A write that fails answers 503, never "recorded".
 */

import type { NextRequest } from "next/server";
import { ok, err, rateLimit, parseBody, getClientIp } from "../_shared";
import { db, InMemoryConnection } from "@/lib/db/connection";
import { logger } from "@/lib/logging";
import { captureError } from "@/lib/monitoring";

const usingDb = !(db instanceof InMemoryConnection);

interface FeedbackBody {
  type?: "nps" | "feature_request" | "bug" | "other";
  score?: number;
  message?: string;
  context?: Record<string, unknown>;
}

const memory: Array<{ type: string; score: number | null; message: string; at: string; ip: string }> = [];

export async function POST(req: NextRequest) {
  const limited = rateLimit(req, "strict");
  if (limited) return limited;

  const body = await parseBody<FeedbackBody>(req);
  if (body instanceof Response) return body;

  const type = body.type ?? "other";
  if (!["nps", "feature_request", "bug", "other"].includes(type)) {
    return err("INVALID_TYPE", "type must be one of: nps, feature_request, bug, other", 400);
  }

  let score: number | null = null;
  if (typeof body.score === "number") {
    if (body.score < 0 || body.score > 10) {
      return err("INVALID_SCORE", "score must be 0-10", 400);
    }
    score = Math.round(body.score);
  }

  const message = typeof body.message === "string" ? body.message.slice(0, 4000) : "";
  const ip = getClientIp(req).slice(0, 50);

  if (usingDb) {
    // The columns analytics_events has (schema.ts). The route used to write
    // event_type, properties and occurred_at, which it never had: every write
    // failed and was answered "recorded".
    const id = crypto.randomUUID();
    try {
      // data goes in as JSON text cast to jsonb, or it is stored as a JSON
      // string (see src/lib/db/jsonb.ts). ip_address holds at most 50.
      await db.query(
        `INSERT INTO analytics_events (id, type, entity_id, entity_type, data, source, ip_address, user_agent)
         VALUES ($1, $2, $1, 'feedback', $3::text::jsonb, 'feedback', $4, $5)`,
        [
          id,
          `feedback.${type}`,
          JSON.stringify({ score, message, context: body.context ?? null }),
          ip,
          req.headers.get("user-agent"),
        ],
      );
    } catch (e) {
      captureError(e, { source: "feedback.save", type });
      return err("FEEDBACK_NOT_SAVED", "Your feedback could not be saved. Please try again.", 503);
    }
  }

  memory.push({ type, score, message, at: new Date().toISOString(), ip });
  if (memory.length > 1000) memory.shift();

  // If it's a low NPS or a bug, fire admin notification email so we
  // catch it fast.
  if ((type === "nps" && score !== null && score <= 6) || type === "bug") {
    const adminTo = process.env.WAITLIST_NOTIFY_EMAIL;
    if (adminTo) {
      logger.warn("[feedback] needs review", { type, score, message: message.slice(0, 200) });
    }
  }

  return ok({ recorded: true });
}

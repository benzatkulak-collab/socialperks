/**
 * A customer without an account, named by email.
 *
 * Their submissions and perks are filed under `userId`, a hash of the
 * lowercased address: the same address always maps to the same customer, and
 * the raw email is not the key. The public /c form and an API key filing for
 * a customer both go through here, so a customer's submissions and perks are
 * one set whichever way they arrived, and the duplicate rule (one pending or
 * approved submission per customer, campaign and action) spans both.
 */

import { createHash } from "crypto";
import { validateString } from "@/lib/security/validate";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type CustomerByEmail =
  | { ok: true; email: string; userId: string }
  | { ok: false; message: string };

/** Validate an email and derive the customer it names. `field` names it in errors. */
export function customerByEmail(raw: unknown, field = "email"): CustomerByEmail {
  const v = validateString(raw, field, { min: 3, max: 320 });
  if (!v.success) return { ok: false, message: v.error };
  if (!EMAIL_PATTERN.test(v.data)) return { ok: false, message: "Email is not a valid address" };
  const email = v.data.toLowerCase();
  const userId = `cust_${createHash("sha256").update(email).digest("hex").slice(0, 24)}`;
  return { ok: true, email, userId };
}

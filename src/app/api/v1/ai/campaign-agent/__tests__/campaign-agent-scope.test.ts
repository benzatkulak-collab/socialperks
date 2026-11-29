/**
 * POST /api/v1/ai/campaign-agent generates a marketing plan for the business
 * named in the body, and only its own business may ask. The check used to be
 * `if (user.businessId && body.businessId !== user.businessId)`, which let an
 * account with no business (an influencer, a customer, the founder) ask for
 * any business. The plan is built from the body alone, so that read no
 * business's data, but it ran on the caller's AI allowance for a business
 * that was not theirs. Nothing in the app calls this route without a
 * business, so the check now fails closed.
 *
 * All ids and emails here are made up.
 */

import { describe, it, expect } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "../route";
import { signJWT } from "@/lib/auth";
import { createApiKey } from "@/lib/auth/api-keys";
import { generateCsrfToken } from "@/lib/security/csrf";

let ip = 0;

function asUser(sub: string, role: string, businessId: string | null): Record<string, string> {
  const token = signJWT({ sub, role, email: `${sub}@example.test`, businessId, type: "access" });
  return { authorization: `Bearer ${token}`, "x-csrf-token": generateCsrfToken(sub) };
}

async function plan(headers: Record<string, string>, businessId: string) {
  ip += 1;
  const res = await POST(
    new NextRequest("http://localhost/api/v1/ai/campaign-agent", {
      method: "POST",
      headers: { "content-type": "application/json", "x-nf-client-connection-ip": `10.8.0.${ip}`, ...headers },
      body: JSON.stringify({ businessId, name: "Sample Bakery", type: "bakery" }),
    }),
  );
  return { status: res.status, json: await res.json() };
}

describe("POST /api/v1/ai/campaign-agent — an account with no business", () => {
  it("is refused (403) for a business it names", async () => {
    const { status, json } = await plan(asUser("usr_test_creator", "influencer", null), "biz_test_plan_target");
    expect(status).toBe(403);
    expect(json.error.code).toBe("FORBIDDEN");
  });

  it("is refused for the founder too, an admin with no business", async () => {
    const { status } = await plan(asUser("usr_test_founder", "admin", null), "biz_test_plan_target");
    expect(status).toBe(403);
  });
});

describe("POST /api/v1/ai/campaign-agent — a business", () => {
  it("gets a plan for its own business", async () => {
    const { status, json } = await plan(asUser("usr_test_owner_own", "business", "biz_test_plan_own"), "biz_test_plan_own");
    expect(status).toBe(200);
    expect(json.data.plan.businessId).toBe("biz_test_plan_own");
  });

  it("is refused a plan for another business", async () => {
    const { status } = await plan(asUser("usr_test_owner_other", "business", "biz_test_plan_mine"), "biz_test_plan_theirs");
    expect(status).toBe(403);
  });

  it("gets a plan for its own business with its API key", async () => {
    const key = createApiKey({ businessId: "biz_test_plan_key", agentName: "test agent", permissions: ["read", "write"] });
    const { status } = await plan({ "x-api-key": key.plaintext }, "biz_test_plan_key");
    expect(status).toBe(200);
  });
});

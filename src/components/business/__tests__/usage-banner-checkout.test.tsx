/**
 * UsageBanner's upgrade button when checkout cannot start.
 *
 * A free business clicks "Upgrade" and the banner starts a Stripe checkout.
 * If the server answers 503 (it could not read the subscriptions just then,
 * so it does not know the business's Stripe customer), the click is worth
 * repeating in a few seconds. The banner keeps the business on the page and
 * says so. It does not send them to /pricing, which routes a signed-in
 * business into sign-up. Only the API is faked; the business id is made up.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api/csrf-fetch", () => ({ apiFetch: (...a: unknown[]) => apiFetch(...a) }));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));

import { UsageBanner } from "../usage-banner";

const BIZ = "biz_test_banner_checkout";

/** A free business at its campaign limit, as get_usage answers. */
const atLimit = {
  plan: "free",
  usage: {
    month: "2026-11",
    campaigns: { used: 1, limit: 1 },
    completions: { used: 3, limit: 50 },
    aiGenerations: { used: 0, limit: 3 },
  },
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let checkoutAnswer: () => Response;
let location: { href: string; origin: string };
const realLocation = window.location;

beforeEach(() => {
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (_url: string, init: { body: string }) => {
    const { action } = JSON.parse(init.body) as { action: string };
    if (action === "get_usage") return json(200, { success: true, data: atLimit });
    return checkoutAnswer();
  });
  location = { href: "http://localhost/dashboard", origin: "http://localhost" };
  Object.defineProperty(window, "location", { value: location, configurable: true, writable: true });
});

afterEach(() => {
  Object.defineProperty(window, "location", { value: realLocation, configurable: true, writable: true });
});

async function clickUpgrade(): Promise<void> {
  render(<UsageBanner businessId={BIZ} />);
  fireEvent.click(await screen.findByRole("button", { name: /upgrade to starter/i }));
}

describe("UsageBanner upgrade button", () => {
  it("stays on the page and asks to try again when checkout answers 503", async () => {
    checkoutAnswer = () =>
      json(503, { success: false, error: { code: "SERVICE_UNAVAILABLE", message: "Subscriptions cannot be read right now. Retry shortly." } });
    await clickUpgrade();

    expect(await screen.findByRole("status")).toHaveTextContent(/try again in a few seconds/i);
    expect(location.href).toBe("http://localhost/dashboard");
    await waitFor(() => expect(screen.getByRole("button", { name: /upgrade to starter/i })).toBeEnabled());
  });

  it("still opens Stripe checkout when it starts", async () => {
    checkoutAnswer = () => json(200, { success: true, data: { url: "https://checkout.stripe.com/c/pay/cs_test_banner" } });
    await clickUpgrade();
    await waitFor(() => expect(location.href).toBe("https://checkout.stripe.com/c/pay/cs_test_banner"));
  });

  it("still falls back to /pricing when checkout is not available at all", async () => {
    checkoutAnswer = () =>
      json(503, { success: false, error: { code: "BILLING_NOT_CONFIGURED", message: "The starter (monthly) plan isn't available for purchase yet." } });
    await clickUpgrade();
    await waitFor(() => expect(location.href).toBe("/pricing"));
  });
});

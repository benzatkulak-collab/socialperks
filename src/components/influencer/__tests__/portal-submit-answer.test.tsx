/**
 * What the influencer portal says after "Submit Proof".
 *
 * The server can refuse a proof: the campaign does not exist, is not active,
 * or does not offer the action (Ben, 2026-11-29). The portal used to say
 * "Submitted!", and list the proof as pending, whatever the server answered,
 * even when the request never got an answer. Now it says "Submitted!" only
 * when the server filed the proof. On a refusal it shows the server's reason,
 * and when the request failed it says the proof may not have been sent.
 *
 * Test data only: no real people or businesses.
 */
import { render, screen, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { csrfToken, errorWith, fakeApi, listOf, okWith, times, type Answer } from "@/__tests__/helpers/fake-api";
import { createSeedData } from "@/lib/seed";

vi.mock("@/components/shared/notification-center", () => ({ NotificationCenter: () => null }));

import { InfluencerPortal } from "../portal";

const seed = createSeedData();
const influencer = seed.influencers[0];

/**
 * A live campaign, as GET /api/v1/campaigns lists it. Today's portal reads
 * /api/v1/discover and, when that gives nothing, shows its sample campaigns,
 * so these tests submit to the first sample. This answer is for the portal
 * once its Discover tab reads the campaign list.
 */
const LIVE_CAMPAIGN = {
  id: "camp_test_portal_answer",
  state: "active",
  businessId: "biz_test_portal_answer",
  businessName: "Test Answer Cafe",
  name: "Tag us in your story",
  actions: ["ig_st"],
  budget: { allocated: 15, type: "pct" },
  completions: { current: 0, max: null },
  expiry: { launchedAt: "2026-11-20T15:00:00.000Z", expiresAt: "2099-12-20T15:00:00.000Z" },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

async function submitProof(answer: Answer) {
  const api = fakeApi({
    "GET /api/v1/submissions": times(10, listOf("submissions", [])),
    "GET /api/v1/campaigns": [okWith({ campaigns: [LIVE_CAMPAIGN], total: 1, page: 1, perPage: 100, totalPages: 1 })],
    "GET /api/v1/csrf": [csrfToken("csrf-test-token")],
    "POST /api/v1/submissions": [answer],
  });
  render(<InfluencerPortal influencer={influencer} data={seed} save={vi.fn()} onLogout={vi.fn()} />);
  fireEvent.click(screen.getByRole("tab", { name: /Discover/ }));
  fireEvent.click((await screen.findAllByRole("button", { name: "Apply" }))[0]);
  fireEvent.change(screen.getByLabelText("Proof URL"), { target: { value: "https://example.test/proof/story-7" } });
  fireEvent.click(screen.getByRole("button", { name: "Submit Proof" }));
  await vi.waitFor(() => expect(api.sent("POST /api/v1/submissions")).toHaveLength(1));
  return api;
}

describe("the portal after Submit Proof", () => {
  it("shows the server's refusal, and does not say the proof was submitted", async () => {
    await submitProof(errorWith(409, "CAMPAIGN_NOT_ACTIVE", 'Campaign is "paused". Only active campaigns accept submissions.'));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent('Campaign is "paused". Only active campaigns accept submissions.');
    expect(screen.queryByText(/Submitted!/)).not.toBeInTheDocument();
  });

  it("says a proof whose request failed may not have been sent", async () => {
    await submitProof(() => {
      throw new TypeError("Failed to fetch");
    });

    expect(await screen.findByRole("alert")).toHaveTextContent(/could not be sent/i);
    expect(screen.queryByText(/Submitted!/)).not.toBeInTheDocument();
  });

  it("still says submitted when the server files the proof", async () => {
    await submitProof(okWith({ submission: { id: "sub_test_portal_answer" } }));

    expect(await screen.findByText(/Submitted! Awaiting review/)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

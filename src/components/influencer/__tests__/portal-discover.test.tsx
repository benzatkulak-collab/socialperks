/**
 * The influencer portal's Discover tab lists the campaigns businesses have
 * launched, as GET /api/v1/campaigns returns them: their real ids, the
 * actions each allows and its reward. It lists nothing made up, says plainly
 * when no business has a live campaign, and does not say so when the list
 * could not be read. A proof submitted from it names the real campaign.
 *
 * The portal is rendered with the demo seed data, which is what made up
 * campaigns before (one or two per seeded business, with ids no campaign has).
 * Test data only: no real people or businesses.
 */
import { render, screen, within, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  csrfToken,
  errorWith,
  fakeApi,
  listOf,
  okWith,
  times,
} from "@/__tests__/helpers/fake-api";
import { createSeedData } from "@/lib/seed";

vi.mock("@/components/shared/notification-center", () => ({ NotificationCenter: () => null }));

import { InfluencerPortal } from "../portal";

/** Two campaigns as GET /api/v1/campaigns lists them for an influencer. */
const STORY_CAMPAIGN = {
  id: "camp_test_story_tag",
  state: "active",
  businessId: "biz_test_corner_cafe",
  businessName: "Test Corner Cafe",
  name: "Tag us in your story",
  actions: ["ig_st", "tt_vd"],
  budget: { allocated: 15, type: "pct" },
  completions: { current: 3, max: 20 },
  expiry: { launchedAt: "2026-11-20T15:00:00.000Z", expiresAt: "2099-12-20T15:00:00.000Z" },
};
const PHOTO_CAMPAIGN = {
  id: "camp_test_photos",
  state: "active",
  businessId: "biz_test_no_name",
  businessName: null,
  name: "Photos of the new patio",
  actions: ["go_ph"],
  budget: { allocated: 5, type: "dol" },
  completions: { current: 0, max: null },
  expiry: { launchedAt: "2026-11-19T15:00:00.000Z", expiresAt: "2099-12-19T15:00:00.000Z" },
};

const seed = createSeedData();
const influencer = seed.influencers[0];

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderPortal() {
  render(<InfluencerPortal influencer={influencer} data={seed} save={vi.fn()} onLogout={vi.fn()} />);
  fireEvent.click(screen.getByRole("tab", { name: /Discover/ }));
}

function campaignsAnswer(campaigns: unknown[]) {
  return okWith({ campaigns, total: campaigns.length, page: 1, perPage: 100, totalPages: 1 });
}

const noSubmissions = times(5, listOf("submissions", []));

describe("the Discover tab", () => {
  it("lists the launched campaigns and nothing made up", async () => {
    fakeApi({
      "GET /api/v1/submissions": noSubmissions,
      "GET /api/v1/campaigns": [campaignsAnswer([STORY_CAMPAIGN, PHOTO_CAMPAIGN])],
    });

    renderPortal();

    expect(await screen.findByText("Tag us in your story")).toBeInTheDocument();
    expect(screen.getByText("Photos of the new patio")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Apply" })).toHaveLength(2);
    // The seeded businesses have launched nothing, so none of them is named.
    for (const biz of seed.businesses) {
      expect(screen.queryByText(new RegExp(biz.name))).not.toBeInTheDocument();
    }
  });

  it("shows each campaign's own actions, reward and business", async () => {
    fakeApi({
      "GET /api/v1/submissions": noSubmissions,
      "GET /api/v1/campaigns": [campaignsAnswer([STORY_CAMPAIGN, PHOTO_CAMPAIGN])],
    });

    renderPortal();

    const story = (await screen.findByText("Tag us in your story")).closest("[data-campaign-id]") as HTMLElement;
    expect(story).toHaveAttribute("data-campaign-id", "camp_test_story_tag");
    expect(within(story).getByText(/Test Corner Cafe/)).toBeInTheDocument();
    expect(within(story).getByText("Instagram Story Tag")).toBeInTheDocument();
    expect(within(story).getByText("TikTok Video")).toBeInTheDocument();
    expect(within(story).getByText("15% off")).toBeInTheDocument();

    const photos = screen.getByText("Photos of the new patio").closest("[data-campaign-id]") as HTMLElement;
    expect(within(photos).getByText("Google Photos")).toBeInTheDocument();
    expect(within(photos).getByText("$5 off")).toBeInTheDocument();
  });

  it("files a proof against the real campaign, for the action the influencer picks", async () => {
    const api = fakeApi({
      "GET /api/v1/submissions": noSubmissions,
      "GET /api/v1/campaigns": [campaignsAnswer([STORY_CAMPAIGN])],
      "GET /api/v1/csrf": [csrfToken("csrf-test-token")],
      "POST /api/v1/submissions": [okWith({ submission: { id: "sub_test_new" } })],
    });

    renderPortal();
    fireEvent.click(await screen.findByRole("button", { name: "Apply" }));
    fireEvent.change(screen.getByLabelText("Action you completed"), { target: { value: "tt_vd" } });
    fireEvent.change(screen.getByLabelText("Proof URL"), { target: { value: "https://example.test/video/1" } });
    fireEvent.click(screen.getByRole("button", { name: "Submit Proof" }));

    await vi.waitFor(() => expect(api.sent("POST /api/v1/submissions")).toHaveLength(1));
    const [sent] = api.sent("POST /api/v1/submissions");
    expect(sent.body).toMatchObject({ campaignId: "camp_test_story_tag", actionId: "tt_vd" });
  });

  it("says plainly when no business has a live campaign", async () => {
    fakeApi({
      "GET /api/v1/submissions": noSubmissions,
      "GET /api/v1/campaigns": [campaignsAnswer([])],
    });

    renderPortal();

    expect(await screen.findByText("No business has a live campaign right now.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Apply" })).not.toBeInTheDocument();
  });

  it("says the list could not be loaded, not that there are none, and can try again", async () => {
    const api = fakeApi({
      "GET /api/v1/submissions": noSubmissions,
      "GET /api/v1/campaigns": [
        errorWith(503, "SERVICE_UNAVAILABLE", "Campaigns cannot be read right now. Retry shortly."),
        campaignsAnswer([PHOTO_CAMPAIGN]),
      ],
    });

    renderPortal();

    expect(await screen.findByText("Campaigns could not be loaded.")).toBeInTheDocument();
    expect(screen.queryByText("No business has a live campaign right now.")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Apply" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByText("Photos of the new patio")).toBeInTheDocument();
    expect(api.sent("GET /api/v1/campaigns")).toHaveLength(2);
  });

  it("shows a campaign whose only action is the catalogue's hardest", async () => {
    fakeApi({
      "GET /api/v1/submissions": noSubmissions,
      "GET /api/v1/campaigns": [campaignsAnswer([{ ...PHOTO_CAMPAIGN, id: "camp_test_full_review", name: "A full review video", actions: ["yt_rv"] }])],
    });

    renderPortal();

    const card = (await screen.findByText("A full review video")).closest("[data-campaign-id]") as HTMLElement;
    expect(within(card).getByText("YouTube Full Review")).toBeInTheDocument();
    expect(screen.queryByText(/could not be shown|Something went wrong/i)).not.toBeInTheDocument();
  });

  it("shows no campaign count on the tab until the list has been read", async () => {
    fakeApi({
      "GET /api/v1/submissions": noSubmissions,
      "GET /api/v1/campaigns": [errorWith(503, "SERVICE_UNAVAILABLE", "Campaigns cannot be read right now. Retry shortly.")],
    });

    renderPortal();
    await screen.findByText("Campaigns could not be loaded.");

    expect(screen.getByRole("tab", { name: /Discover/ }).textContent).toBe("Discover");
  });

  it("does not say no business has a live campaign when it listed some the portal cannot offer", async () => {
    fakeApi({
      "GET /api/v1/submissions": noSubmissions,
      "GET /api/v1/campaigns": [campaignsAnswer([{ ...PHOTO_CAMPAIGN, actions: ["not_a_catalogue_action"] }])],
    });

    renderPortal();

    expect(await screen.findByText("None of the live campaigns can be done from the portal yet.")).toBeInTheDocument();
    expect(screen.queryByText("No business has a live campaign right now.")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Apply" })).not.toBeInTheDocument();
  });

  it("asks for active campaigns only", async () => {
    const api = fakeApi({
      "GET /api/v1/submissions": noSubmissions,
      "GET /api/v1/campaigns": [campaignsAnswer([STORY_CAMPAIGN])],
    });

    renderPortal();
    await screen.findByText("Tag us in your story");

    const [sent] = api.sent("GET /api/v1/campaigns");
    expect(new URL(sent.url, "http://localhost").searchParams.get("state")).toBe("active");
  });
});

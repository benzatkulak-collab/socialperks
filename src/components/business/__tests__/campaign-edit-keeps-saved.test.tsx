/**
 * Editing a campaign in the business portal keeps what the edit did not touch.
 *
 * The portal lists its campaigns from GET /api/v1/campaigns and opens the
 * edit modal on that list's entry. The entry carried no completion limit
 * (the route sends it as `completions.max`), and no route sends a campaign's
 * description or guidelines. So the modal opened with all three empty and
 * saved them that way: PUT /api/v1/campaigns took `maxCompletions: null` as
 * "no limit", and stored the empty description and guidelines over the saved
 * ones. Every edit of a campaign with a limit removed the limit, so it went
 * on awarding perks past it.
 *
 * Each test answers the portal's requests with the real routes, signed in as
 * the business's owner (CSRF token included), and then checks what the
 * server holds. All ids, names and emails here are made up.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BusinessPortal } from "../portal";
import { createSeedData, type SeedBusiness } from "@/lib/seed";
import { GET as listCampaigns, PUT as updateCampaign } from "@/app/api/v1/campaigns/route";
import { GET as getCsrfToken } from "@/app/api/v1/csrf/route";
import { campaignManager } from "@/lib/campaign-state-machine";
import { clearCampaignStore } from "@/lib/campaign-state-machine/persist";
import { getInMemoryStore } from "@/lib/db/connection";
import { signJWT } from "@/lib/auth";
import {
  errorWith,
  fakeApi,
  listOf,
  okWith,
  times,
  type Answer,
  type SentRequest,
} from "@/__tests__/helpers/fake-api";

vi.mock("@/lib/hooks/use-business-dashboard", () => ({
  useBusinessDashboard: () => ({
    stats: { activeCampaigns: 1, completions: 0, reviews: 0, marketingValue: 0 },
    loading: false,
    refresh: vi.fn(),
  }),
}));

vi.mock("@/lib/hooks/use-realtime", () => ({
  useRealtime: () => ({ connected: false, lastEvent: null, subscribe: () => () => {} }),
}));

/** The business, and its owner as the routes see them. */
const SHOP: SeedBusiness = {
  id: "biz_test_shop",
  name: "Test Corner Cafe",
  type: "Coffee Shop",
  email: "owner@example.test",
  pin: "0000",
  avatar: "☕",
  size: "small",
  location: "Testville",
  industry: "Coffee Shop",
};
const OWNER = { sub: "usr_test_owner", role: "business", email: "owner@example.test", businessId: SHOP.id };

const CAMPAIGN = "camp_test_capped";
const SAVED_DESCRIPTION = "Tag us in a story about your morning coffee";
const SAVED_GUIDELINES = "Show the cup, and disclose the perk with #ad";

let requestCount = 0;

/** A request as the real route receives it, from the signed-in owner. */
function asOwnerRequest(sent: Pick<SentRequest, "url" | "method" | "body" | "headers">): NextRequest {
  requestCount += 1;
  const headers: Record<string, string> = {
    authorization: `Bearer ${signJWT({ ...OWNER, type: "access" })}`,
    "content-type": "application/json",
    "x-nf-client-connection-ip": `10.50.0.${requestCount}`,
  };
  const csrf = sent.headers.get("X-CSRF-Token");
  if (csrf) headers["x-csrf-token"] = csrf;
  return new NextRequest(new URL(sent.url, "http://localhost"), {
    method: sent.method,
    headers,
    body: sent.method === "GET" ? undefined : JSON.stringify(sent.body),
  });
}

/** Answers what the portal sends with the real route, as the owner. */
function realRoute(route: (req: NextRequest) => Promise<Response>): Answer {
  return (sent) => route(asOwnerRequest(sent));
}

/** The campaign's stored row, as a cold start would read it back. */
function storedRow(): Record<string, unknown> | null {
  return getInMemoryStore().selectById("launched_campaign_state", CAMPAIGN) as Record<string, unknown> | null;
}

beforeEach(async () => {
  campaignManager._reset();
  clearCampaignStore();
  // A live campaign of the shop's, limited to 50 completions...
  campaignManager.launch(CAMPAIGN, SHOP.id, {
    name: "Morning Story Tag",
    budgetAllocated: 10,
    budgetType: "pct",
    maxCompletions: 50,
    expiresInDays: 30,
    actions: ["ig_st"],
  });
  // ...whose description and guidelines the owner saved in an earlier edit.
  const csrf = (await (await getCsrfToken(asOwnerRequest({ url: "/api/v1/csrf", method: "GET", body: undefined, headers: new Headers() }))).json()).data.csrfToken;
  const earlierEdit = await updateCampaign(
    asOwnerRequest({
      url: "/api/v1/campaigns",
      method: "PUT",
      body: { campaignId: CAMPAIGN, description: SAVED_DESCRIPTION, guidelines: SAVED_GUIDELINES },
      headers: new Headers({ "X-CSRF-Token": csrf }),
    })
  );
  expect(earlierEdit.status).toBe(200);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/**
 * How GET /api/v1/campaigns answers: the real route, or, once a test switches
 * it, a refusal (the reload after a save fails), or the server as it was when
 * asked, delivered only when the test releases it (a slow reload).
 */
let campaignList: "real" | "refused" | "held" = "real";
let releaseHeld: Array<() => void> = [];
const listAnswer: Answer = (sent) => {
  if (campaignList === "refused") return errorWith(503, "UNAVAILABLE", "Try again in a moment")();
  if (campaignList === "held") {
    const asked = realRoute(listCampaigns)(sent);
    return new Promise<Response>((resolve) => releaseHeld.push(() => resolve(asked)));
  }
  return realRoute(listCampaigns)(sent);
};

/** Lets the answers just released reach the page. */
function settle(): Promise<void> {
  return act(() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
}

afterEach(() => {
  campaignList = "real";
  releaseHeld.forEach((release) => release());
  releaseHeld = [];
});

/**
 * Opens the portal on the shop's home, with the campaign list, the CSRF token
 * and every save answered by the real routes, then opens the edit modal of
 * the campaign the portal lists as `listedAs`.
 */
async function openEditModal(
  listedAs = "Morning Story Tag",
  saveAnswer: Answer = realRoute(updateCampaign)
): Promise<void> {
  fakeApi({
    "GET /api/v1/campaigns": times(10, listAnswer),
    "GET /api/v1/csrf": times(3, realRoute(getCsrfToken)),
    "PUT /api/v1/campaigns": times(3, saveAnswer),
    "GET /api/v1/submissions": [listOf("submissions", [])],
    "GET /api/v1/referrals/me": [okWith({})],
  });
  render(<BusinessPortal biz={SHOP} data={createSeedData()} save={vi.fn()} onLogout={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: `Edit ${listedAs}` }));
}

/**
 * Clicks Save Changes, waits for the server's answer to reach the modal, and
 * then for the modal to close (600 ms later), so its timer and the reload it
 * starts stay inside the test.
 */
async function save(): Promise<void> {
  fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
  await screen.findByText("Campaign updated successfully!");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 3000 });
}

/**
 * After a save, waits until the portal's list shows the campaign as the server
 * now holds it (the card shows its reward), then opens the edit modal again.
 */
async function editAgainOnceListed(reward: string): Promise<void> {
  await screen.findByText(new RegExp(`Reward: ${reward}`), undefined, { timeout: 3000 });
  fireEvent.click(screen.getByRole("button", { name: "Edit Morning Story Tag" }));
}

describe("editing a campaign in the business portal", () => {
  it("keeps the campaign's completion limit when the edit leaves it alone", async () => {
    await openEditModal();
    fireEvent.change(screen.getByLabelText(/^Discount Value/), { target: { value: "15" } });
    await save();

    expect(campaignManager.getState(CAMPAIGN)?.completions.max).toBe(50);
    expect(storedRow()?.max_completions).toBe(50);
    // The edit itself was saved.
    expect(campaignManager.getState(CAMPAIGN)?.budget.allocated).toBe(15);
  });

  it("keeps the saved description and guidelines when the edit leaves them alone", async () => {
    await openEditModal();
    fireEvent.change(screen.getByLabelText(/^Discount Value/), { target: { value: "15" } });
    await save();

    expect(storedRow()).toMatchObject({ description: SAVED_DESCRIPTION, guidelines: SAVED_GUIDELINES });
  });

  it("keeps a limit the owner lowered when they edit again in the same visit", async () => {
    await openEditModal();
    fireEvent.change(screen.getByLabelText("Max Completions"), { target: { value: "20" } });
    fireEvent.change(screen.getByLabelText(/^Discount Value/), { target: { value: "15" } });
    await save();
    await editAgainOnceListed("15% off");
    fireEvent.change(screen.getByLabelText(/^Discount Value/), { target: { value: "12" } });
    await save();

    expect(campaignManager.getState(CAMPAIGN)?.completions.max).toBe(20);
    expect(campaignManager.getState(CAMPAIGN)?.budget.allocated).toBe(12);
  });

  it("keeps a limit the owner removed when they edit again in the same visit", async () => {
    await openEditModal();
    fireEvent.change(screen.getByLabelText("Max Completions"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText(/^Discount Value/), { target: { value: "15" } });
    await save();
    await editAgainOnceListed("15% off");
    fireEvent.change(screen.getByLabelText(/^Discount Value/), { target: { value: "12" } });
    await save();

    expect(campaignManager.getState(CAMPAIGN)?.completions.max).toBeNull();
  });

  it("keeps a limit the owner lowered when the list cannot be reloaded after the save", async () => {
    await openEditModal();
    campaignList = "refused";
    fireEvent.change(screen.getByLabelText("Max Completions"), { target: { value: "20" } });
    await save();
    fireEvent.click(screen.getByRole("button", { name: "Edit Morning Story Tag" }));
    fireEvent.change(screen.getByLabelText(/^Discount Value/), { target: { value: "12" } });
    await save();

    expect(campaignManager.getState(CAMPAIGN)?.completions.max).toBe(20);
  });

  it("keeps a limit the owner lowered when they edit again before the list has reloaded", async () => {
    await openEditModal();
    campaignList = "held";
    fireEvent.change(screen.getByLabelText("Max Completions"), { target: { value: "20" } });
    await save();
    fireEvent.click(screen.getByRole("button", { name: "Edit Morning Story Tag" }));
    fireEvent.change(screen.getByLabelText(/^Discount Value/), { target: { value: "12" } });
    await save();

    expect(campaignManager.getState(CAMPAIGN)?.completions.max).toBe(20);
  });

  it("keeps a limit the owner lowered when the save's answer does not carry the campaign", async () => {
    // The real route saves the edit; its answer reaches the page without the
    // campaign, so only the reload after the save can refresh the list.
    const saveWithoutCampaign: Answer = async (sent) => {
      await realRoute(updateCampaign)(sent);
      return okWith({})();
    };
    await openEditModal("Morning Story Tag", saveWithoutCampaign);
    fireEvent.change(screen.getByLabelText("Max Completions"), { target: { value: "20" } });
    fireEvent.change(screen.getByLabelText(/^Discount Value/), { target: { value: "15" } });
    await save();
    await editAgainOnceListed("15% off");
    fireEvent.change(screen.getByLabelText(/^Discount Value/), { target: { value: "12" } });
    await save();

    expect(campaignManager.getState(CAMPAIGN)?.completions.max).toBe(20);
  });

  it("keeps a newer limit when an older reload answers after it", async () => {
    await openEditModal();
    campaignList = "held";
    // First save: the limit goes to 20, and its reload reads the server then.
    fireEvent.change(screen.getByLabelText("Max Completions"), { target: { value: "20" } });
    await save();
    // Second save: 30, with its own reload.
    fireEvent.click(screen.getByRole("button", { name: "Edit Morning Story Tag" }));
    fireEvent.change(screen.getByLabelText("Max Completions"), { target: { value: "30" } });
    await save();
    await waitFor(() => expect(releaseHeld).toHaveLength(2));
    // The newer reload answers first, the older one (still at 20) last.
    releaseHeld[1]();
    await settle();
    releaseHeld[0]();
    await settle();
    // An edit that leaves the limit alone.
    fireEvent.click(screen.getByRole("button", { name: "Edit Morning Story Tag" }));
    fireEvent.change(screen.getByLabelText(/^Discount Value/), { target: { value: "12" } });
    await save();

    expect(campaignManager.getState(CAMPAIGN)?.completions.max).toBe(30);
  });

  it("does not put a save's answer that is not a whole campaign on the card", async () => {
    // The route saves the edit, but its answer names the campaign without the
    // rest of it, and the reload is refused: the card has nothing to update
    // from, so it must keep what it had rather than fill in defaults.
    const thinAnswer: Answer = async (sent) => {
      await realRoute(updateCampaign)(sent);
      return okWith({ campaign: { id: CAMPAIGN, state: "active" } })();
    };
    await openEditModal("Morning Story Tag", thinAnswer);
    campaignList = "refused";
    fireEvent.change(screen.getByLabelText(/^Discount Value/), { target: { value: "15" } });
    await save();
    // The campaign's only Edit button, whatever name its card shows now.
    fireEvent.click(screen.getByRole("button", { name: /^Edit / }));

    expect(screen.getByLabelText("Max Completions")).toHaveValue(50);
    expect(screen.getByLabelText(/^Discount Value/)).toHaveValue(10);
  });

  it("does not save the placeholder the portal shows for a campaign with no name", async () => {
    // A campaign rebuilt from its events carries no name. The portal lists it
    // as "Campaign <last 8 characters of its id>".
    campaignManager.getState(CAMPAIGN)!.name = undefined;
    await openEditModal(`Campaign ${CAMPAIGN.slice(-8)}`);
    fireEvent.change(screen.getByLabelText(/^Discount Value/), { target: { value: "15" } });
    await save();

    expect(campaignManager.getState(CAMPAIGN)?.name).toBeUndefined();
    expect(storedRow()?.name).toBe("Morning Story Tag");
  });

  it("saves a new limit the owner types in", async () => {
    await openEditModal();
    fireEvent.change(screen.getByLabelText("Max Completions"), { target: { value: "80" } });
    await save();

    expect(campaignManager.getState(CAMPAIGN)?.completions.max).toBe(80);
  });

  it("removes the limit when the owner clears the field", async () => {
    await openEditModal();
    fireEvent.change(screen.getByLabelText("Max Completions"), { target: { value: "" } });
    await save();

    expect(campaignManager.getState(CAMPAIGN)?.completions.max).toBeNull();
  });

  it("saves a description the owner types in", async () => {
    await openEditModal();
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "Show us your favourite pastry" } });
    await save();

    expect(storedRow()).toMatchObject({ description: "Show us your favourite pastry", guidelines: SAVED_GUIDELINES });
  });
});

/**
 * The influencer portal's proof dialog stays open until the server files the
 * proof. When the server refuses it, or no answer comes, the dialog shows why
 * and keeps what the creator typed, so a second try needs no retyping. It
 * closes only once the server has filed the proof.
 *
 * An answer that arrives after the creator closed the dialog (or opened
 * another, even for the same campaign) is shown on the page. It never
 * closes or fills a dialog it was not sent from.
 *
 * Test data only: no real people or businesses.
 */
import { render, screen, within, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type Answer,
  csrfToken,
  errorWith,
  fakeApi,
  heldAnswer,
  jsonResponse,
  listOf,
  noAnswer,
  okWith,
  times,
} from "@/__tests__/helpers/fake-api";
import { createSeedData } from "@/lib/seed";

vi.mock("@/components/shared/notification-center", () => ({ NotificationCenter: () => null }));

import { InfluencerPortal } from "../portal";

const seed = createSeedData();
const influencer = seed.influencers[0];

/** Two live campaigns, as GET /api/v1/campaigns lists them for an influencer. */
const STORY_CAMPAIGN = {
  id: "camp_test_dialog_story",
  state: "active",
  businessId: "biz_test_dialog_cafe",
  businessName: "Test Dialog Cafe",
  name: "Tag us in your story",
  actions: ["ig_st", "tt_vd"],
  budget: { allocated: 15, type: "pct" },
  completions: { current: 0, max: null },
  expiry: { launchedAt: "2026-11-20T15:00:00.000Z", expiresAt: "2099-12-20T15:00:00.000Z" },
};
const PHOTO_CAMPAIGN = {
  id: "camp_test_dialog_photos",
  state: "active",
  businessId: "biz_test_dialog_patio",
  businessName: "Test Dialog Patio",
  name: "Photos of the new patio",
  actions: ["go_ph"],
  budget: { allocated: 5, type: "dol" },
  completions: { current: 0, max: null },
  expiry: { launchedAt: "2026-11-19T15:00:00.000Z", expiresAt: "2099-12-19T15:00:00.000Z" },
};

const PROOF_URL = "https://example.test/proof/video-12";
const NOTES = "Posted at noon, still up.";
const PAUSED = 'Campaign is "paused". Only active campaigns accept submissions.';
const refusedPaused = errorWith(409, "CAMPAIGN_NOT_ACTIVE", PAUSED);
const filed = okWith({ submission: { id: "sub_test_dialog" } });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function renderPortal(postAnswers: Answer[], campaigns: unknown[] = [STORY_CAMPAIGN]) {
  const api = fakeApi({
    "GET /api/v1/submissions": times(10, listOf("submissions", [])),
    "GET /api/v1/campaigns": [okWith({ campaigns, total: campaigns.length, page: 1, perPage: 100, totalPages: 1 })],
    "GET /api/v1/csrf": [csrfToken("csrf-test-token")],
    "POST /api/v1/submissions": postAnswers,
  });
  render(<InfluencerPortal influencer={influencer} data={seed} save={vi.fn()} onLogout={vi.fn()} />);
  fireEvent.click(screen.getByRole("tab", { name: /Discover/ }));
  return api;
}

async function openDialog(campaignName: string): Promise<HTMLElement> {
  const card = (await screen.findByText(campaignName)).closest("[data-campaign-id]") as HTMLElement;
  fireEvent.click(within(card).getByRole("button", { name: "Apply" }));
  return screen.getByRole("dialog", { name: "Submit proof" });
}

/** Fill in every field of the story campaign's dialog, as a creator would. */
function fillStoryProof(dialog: HTMLElement) {
  fireEvent.change(within(dialog).getByLabelText("Action you completed"), { target: { value: "tt_vd" } });
  fireEvent.change(within(dialog).getByLabelText("Proof URL"), { target: { value: PROOF_URL } });
  fireEvent.change(within(dialog).getByLabelText("Proof Type"), { target: { value: "screenshot" } });
  fireEvent.change(within(dialog).getByLabelText("Notes (optional)"), { target: { value: NOTES } });
}

function expectTypedProofKept(dialog: HTMLElement) {
  expect(within(dialog).getByLabelText("Action you completed")).toHaveValue("tt_vd");
  expect(within(dialog).getByLabelText("Proof URL")).toHaveValue(PROOF_URL);
  expect(within(dialog).getByLabelText("Proof Type")).toHaveValue("screenshot");
  expect(within(dialog).getByLabelText("Notes (optional)")).toHaveValue(NOTES);
}

async function submit(api: ReturnType<typeof fakeApi>, dialog: HTMLElement, posts: number) {
  fireEvent.click(within(dialog).getByRole("button", { name: "Submit Proof" }));
  await vi.waitFor(() => expect(api.sent("POST /api/v1/submissions")).toHaveLength(posts));
}

describe("the proof dialog", () => {
  it("stays open on a refusal, shows the server's reason in it, and keeps what was typed", async () => {
    const api = renderPortal([refusedPaused]);
    const dialog = await openDialog("Tag us in your story");
    fillStoryProof(dialog);
    await submit(api, dialog, 1);

    expect(await within(dialog).findByRole("alert")).toHaveTextContent(`Not submitted. ${PAUSED}`);
    expect(screen.getByRole("dialog", { name: "Submit proof" })).toBe(dialog);
    expectTypedProofKept(dialog);
    // Shown once, in the dialog, not again on the page behind it.
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.queryByText(/Submitted!/)).not.toBeInTheDocument();
  });

  it("stays open, with what was typed, when the proof could not be sent", async () => {
    const api = renderPortal([
      () => {
        throw new TypeError("Failed to fetch");
      },
    ]);
    const dialog = await openDialog("Tag us in your story");
    fillStoryProof(dialog);
    await submit(api, dialog, 1);

    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/could not be sent\. Check your connection/i);
    expectTypedProofKept(dialog);
    expect(screen.queryByText(/Submitted!/)).not.toBeInTheDocument();
  });

  it("stays open, with what was typed, when no answer comes in time", async () => {
    const api = renderPortal([noAnswer]);
    const dialog = await openDialog("Tag us in your story");
    fillStoryProof(dialog);
    // The portal gives up on the request after 10 seconds.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    await submit(api, dialog, 1);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/could not be sent in time/i);
    expectTypedProofKept(dialog);
    expect(screen.queryByText(/Submitted!/)).not.toBeInTheDocument();
  });

  it("sends what was kept on the next try, and closes once the server files it", async () => {
    const api = renderPortal([refusedPaused, filed]);
    const dialog = await openDialog("Tag us in your story");
    fillStoryProof(dialog);
    await submit(api, dialog, 1);
    await within(dialog).findByRole("alert");

    await submit(api, dialog, 2);

    expect(api.sent("POST /api/v1/submissions")[1].body).toMatchObject({
      campaignId: STORY_CAMPAIGN.id,
      actionId: "tt_vd",
      proofUrl: PROOF_URL,
      proofType: "screenshot",
      metadata: { notes: NOTES },
    });
    expect(await screen.findByText(/Submitted! Awaiting review/)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("closing it after a refusal clears the refusal", async () => {
    const api = renderPortal([refusedPaused]);
    const dialog = await openDialog("Tag us in your story");
    fillStoryProof(dialog);
    await submit(api, dialog, 1);
    await within(dialog).findByRole("alert");

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    const reopened = await openDialog("Tag us in your story");
    expect(within(reopened).queryByRole("alert")).not.toBeInTheDocument();
  });
});

/** The server's 409 for a paused campaign, as a held answer releases it. */
function pausedResponse(): Response {
  return jsonResponse(409, { success: false, error: { code: "CAMPAIGN_NOT_ACTIVE", message: PAUSED } });
}

const STORY_NOT_SUBMITTED = `Your proof for "Tag us in your story" was not submitted. ${PAUSED}`;

describe("an answer that comes after its dialog has closed", () => {
  it("shows a refusal on the page, naming the campaign", async () => {
    const held = heldAnswer();
    const api = renderPortal([held.answer]);
    const dialog = await openDialog("Tag us in your story");
    fillStoryProof(dialog);
    await submit(api, dialog, 1);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    held.release(pausedResponse());

    expect(await screen.findByRole("alert")).toHaveTextContent(STORY_NOT_SUBMITTED);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("shows on the page, not in another campaign's dialog, and is still there once that dialog closes", async () => {
    const held = heldAnswer();
    const api = renderPortal([held.answer], [STORY_CAMPAIGN, PHOTO_CAMPAIGN]);
    const story = await openDialog("Tag us in your story");
    fillStoryProof(story);
    await submit(api, story, 1);
    fireEvent.click(within(story).getByRole("button", { name: "Cancel" }));
    const photos = await openDialog("Photos of the new patio");

    held.release(pausedResponse());

    expect(await screen.findByRole("alert")).toHaveTextContent(STORY_NOT_SUBMITTED);
    expect(within(photos).queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Submit proof" })).toBe(photos);

    fireEvent.click(within(photos).getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(STORY_NOT_SUBMITTED);
  });

  it("does not replace the refusal the open dialog is showing", async () => {
    const held = heldAnswer();
    const notOffered = "This campaign does not offer that action.";
    const api = renderPortal(
      [held.answer, errorWith(422, "ACTION_NOT_OFFERED", notOffered)],
      [STORY_CAMPAIGN, PHOTO_CAMPAIGN],
    );
    const story = await openDialog("Tag us in your story");
    fillStoryProof(story);
    await submit(api, story, 1);
    fireEvent.click(within(story).getByRole("button", { name: "Cancel" }));
    const photos = await openDialog("Photos of the new patio");
    fireEvent.change(within(photos).getByLabelText("Proof URL"), { target: { value: "https://example.test/proof/patio-3" } });
    await submit(api, photos, 2);
    expect(await within(photos).findByRole("alert")).toHaveTextContent(`Not submitted. ${notOffered}`);

    held.release(pausedResponse());

    expect(await screen.findByText(STORY_NOT_SUBMITTED)).toBeInTheDocument();
    expect(within(photos).getByRole("alert")).toHaveTextContent(`Not submitted. ${notOffered}`);
  });

  it("goes to the page, not into a dialog opened again for the same campaign", async () => {
    const held = heldAnswer();
    const api = renderPortal([held.answer]);
    const first = await openDialog("Tag us in your story");
    fillStoryProof(first);
    await submit(api, first, 1);
    fireEvent.click(within(first).getByRole("button", { name: "Cancel" }));
    const again = await openDialog("Tag us in your story");

    held.release(pausedResponse());

    expect(await screen.findByRole("alert")).toHaveTextContent(STORY_NOT_SUBMITTED);
    expect(within(again).queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Submit proof" })).toBe(again);
  });

  it("is cleared by the next try for that campaign", async () => {
    const held = heldAnswer();
    const api = renderPortal([held.answer, filed]);
    const first = await openDialog("Tag us in your story");
    fillStoryProof(first);
    await submit(api, first, 1);
    fireEvent.click(within(first).getByRole("button", { name: "Cancel" }));
    held.release(pausedResponse());
    await screen.findByText(STORY_NOT_SUBMITTED);

    const again = await openDialog("Tag us in your story");
    fillStoryProof(again);
    await submit(api, again, 2);

    expect(await screen.findByText(/Submitted! Awaiting review/)).toBeInTheDocument();
    expect(screen.queryByText(STORY_NOT_SUBMITTED)).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("is not cleared by a try for another campaign", async () => {
    const held = heldAnswer();
    const api = renderPortal([held.answer, filed], [STORY_CAMPAIGN, PHOTO_CAMPAIGN]);
    const story = await openDialog("Tag us in your story");
    fillStoryProof(story);
    await submit(api, story, 1);
    fireEvent.click(within(story).getByRole("button", { name: "Cancel" }));
    held.release(pausedResponse());
    await screen.findByText(STORY_NOT_SUBMITTED);

    const photos = await openDialog("Photos of the new patio");
    fireEvent.change(within(photos).getByLabelText("Proof URL"), { target: { value: "https://example.test/proof/patio-3" } });
    await submit(api, photos, 2);

    expect(await screen.findByText(/Submitted! Awaiting review for "Photos of the new patio"/)).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(STORY_NOT_SUBMITTED);
  });

  it("does not close another campaign's dialog when the earlier proof is filed", async () => {
    const held = heldAnswer();
    const api = renderPortal([held.answer], [STORY_CAMPAIGN, PHOTO_CAMPAIGN]);
    const story = await openDialog("Tag us in your story");
    fillStoryProof(story);
    await submit(api, story, 1);
    fireEvent.click(within(story).getByRole("button", { name: "Cancel" }));
    const photos = await openDialog("Photos of the new patio");
    fireEvent.change(within(photos).getByLabelText("Proof URL"), { target: { value: "https://example.test/proof/patio-3" } });

    held.release(jsonResponse(200, { success: true, data: { submission: { id: "sub_test_dialog_story" } } }));

    expect(await screen.findByText(/Submitted! Awaiting review for "Tag us in your story"/)).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Submit proof" })).toBe(photos);
    expect(within(photos).getByLabelText("Proof URL")).toHaveValue("https://example.test/proof/patio-3");
  });
});

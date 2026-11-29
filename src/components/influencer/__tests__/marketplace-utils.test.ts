/**
 * The portal's card for a listed campaign holds only what its business
 * launched. A field it lacks is left out or shown as the /c page shows it,
 * never filled in. Test data only.
 */
import { describe, expect, it } from "vitest";
import { perkLabel, toMarketplaceCampaign, withChosenAction, type ListedCampaign } from "../marketplace-utils";

const listed = (over: Partial<ListedCampaign> = {}): ListedCampaign => ({
  id: "camp_test_abc123",
  businessId: "biz_test_one",
  businessName: "Test Shop",
  name: "Show us the new menu",
  actions: ["ig_st", "go_ph"],
  budget: { allocated: 10, type: "pct" },
  completions: { current: 4, max: 10 },
  expiry: { expiresAt: "2099-01-01T00:00:00.000Z" },
  ...over,
});

describe("toMarketplaceCampaign", () => {
  it("keeps the campaign's id, actions in its order, reward and spots left", () => {
    const card = toMarketplaceCampaign(listed())!;

    expect(card.id).toBe("camp_test_abc123");
    expect(card.actions.map((a) => a.id)).toEqual(["ig_st", "go_ph"]);
    expect(card.actions.map((a) => a.label)).toEqual(["Instagram Story Tag", "Google Photos"]);
    expect(card.actionId).toBe("ig_st");
    expect(card.platform).toBe("ig");
    expect(card.platforms).toEqual(["Instagram", "Google"]);
    expect(card.effortLevel).toBe(1);
    expect(perkLabel(card)).toBe("10% off");
    expect(card.spotsLeft).toBe(6);
  });

  it("offers no campaign whose actions it cannot name, rather than invent some", () => {
    expect(toMarketplaceCampaign(listed({ actions: [] }))).toBeNull();
    expect(toMarketplaceCampaign(listed({ actions: null }))).toBeNull();
    expect(toMarketplaceCampaign(listed({ actions: ["not_an_action"] }))).toBeNull();
  });

  it("drops an action the catalogue does not know and keeps the rest", () => {
    const card = toMarketplaceCampaign(listed({ actions: ["not_an_action", "go_ph"] }))!;
    expect(card.actions.map((a) => a.id)).toEqual(["go_ph"]);
  });

  it("keeps the catalogue's effort as it is, up to its hardest action", () => {
    expect(toMarketplaceCampaign(listed({ actions: ["yt_rv"] }))!.effortLevel).toBe(5);
  });

  it("offers no campaign whose reward it cannot word", () => {
    expect(toMarketplaceCampaign(listed({ budget: { allocated: 10, type: "points" } }))).toBeNull();
  });

  it("names a campaign with no name by the code its /c page shows", () => {
    expect(toMarketplaceCampaign(listed({ name: null }))!.campaignName).toBe("Campaign CAMP-ABC123");
    expect(toMarketplaceCampaign(listed({ name: "  " }))!.campaignName).toBe("Campaign CAMP-ABC123");
  });

  it("gives no business name when none is known, and no limit when there is none", () => {
    const card = toMarketplaceCampaign(listed({ businessName: null, completions: { current: 2, max: null } }))!;
    expect(card.businessName).toBeNull();
    expect(card.spotsLeft).toBeNull();
  });

  it("words a dollar reward as the /c page does", () => {
    expect(perkLabel(toMarketplaceCampaign(listed({ budget: { allocated: 5, type: "dol" } }))!)).toBe("$5 off");
  });
});

describe("withChosenAction", () => {
  it("files the proof for the action picked, on that action's platform", () => {
    const card = withChosenAction(toMarketplaceCampaign(listed())!, "go_ph");
    expect(card.actionId).toBe("go_ph");
    expect(card.platform).toBe("go");
  });

  it("ignores an action the campaign does not allow", () => {
    const card = withChosenAction(toMarketplaceCampaign(listed())!, "tt_vd");
    expect(card.actionId).toBe("ig_st");
  });
});

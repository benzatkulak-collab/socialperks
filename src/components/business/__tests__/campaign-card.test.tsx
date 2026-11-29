import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { CampaignCard } from "../campaign-card";

/**
 * Every customer in a campaign gets the same perk (no campaign can turn on a
 * follower-tier bonus), so the card must not show a bigger perk per follower
 * tier. Made-up campaign.
 */
describe("CampaignCard", () => {
  it("shows the one perk a campaign gives, with no follower-tier bonuses", () => {
    render(
      <CampaignCard
        campaign={{
          id: "camp_test_card",
          name: "Test story campaign",
          description: "A made-up campaign",
          actions: ["ig_st"],
          discountValue: 10,
          discountType: "pct",
          category: "social",
          tier: "essential",
        }}
        expanded
        onToggle={() => {}}
        onLaunch={() => {}}
      />,
    );

    expect(screen.getByText("Test story campaign")).toBeTruthy();
    expect(screen.queryByText(/follower bonus/i)).toBeNull();
    for (const tierLabel of ["500+", "2K+", "10K+", "50K+"]) {
      expect(screen.queryByText(tierLabel)).toBeNull();
    }
  });
});

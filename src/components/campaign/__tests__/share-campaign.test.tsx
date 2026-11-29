import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { ShareCampaign } from "../share-campaign";

/**
 * The public campaign page (/c/[campaignId]) asks customers to share the
 * campaign. Approval always pays the campaign's base perk: nothing reads a
 * share count, an unlock code or an unlock token. So the panel may ask for a
 * share but must not promise a bigger perk for one. Made-up campaign id.
 */
describe("the campaign page's share panel", () => {
  it("asks for a share and promises no bigger perk for it", () => {
    render(<ShareCampaign campaignId="camp_test_share" />);

    expect(screen.getByRole("button", { name: /copy link/i })).toBeTruthy();
    const text = document.body.textContent ?? "";
    expect(text).not.toMatch(/unlock/i);
    expect(text).not.toMatch(/(bigger|better|upgraded) perk/i);
    expect(text).not.toMatch(/SHARE3/);
    expect(text).not.toMatch(/jumps to/i);
  });
});

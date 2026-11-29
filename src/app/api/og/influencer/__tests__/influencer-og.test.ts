/**
 * The share card for a public creator profile (/i/[slug]). The profile passes
 * `estimateEarnings`, a follower-count heuristic that the profile page labels
 * "Earning potential … illustrative estimate" and says must never be shown as
 * money the creator has made. The card must say the same. Made-up creator.
 */

import { describe, it, expect, vi } from "vitest";
import { NextRequest } from "next/server";

const { ogCard } = vi.hoisted(() => ({
  ogCard: vi.fn((_args: Record<string, unknown>) => new Response("png")),
}));
vi.mock("@/lib/og-card", () => ({ ogCard }));

import { GET } from "../route";

describe("GET /api/og/influencer", () => {
  it("shows the profile's estimate as earning potential, not as money made", async () => {
    await GET(
      new NextRequest(
        "http://localhost/api/og/influencer?name=Test%20Creator&followers=8%2C500&earnings=480&tier=Micro",
      ),
    );

    const { subtitle } = ogCard.mock.calls[0][0] as { subtitle: string };
    expect(subtitle).toContain("$480");
    expect(subtitle).toMatch(/potential/i);
    expect(subtitle).toMatch(/estimate/i);
    expect(subtitle).not.toMatch(/\bmade\b/i);
    expect(subtitle).not.toMatch(/last 90 days/i);
  });
});

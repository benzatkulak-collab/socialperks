/**
 * The public campaign page (/c/[campaignId]) and business profile page
 * (/b/[slug]) when the campaign read fails.
 *
 * On a new instance these pages read campaigns from Postgres. A read that
 * failed is not an answer. The page shows the app's error page, which offers
 * a retry, not "not found" (which customers and search engines take as
 * final), and not a profile that lists no campaigns.
 *
 * Only the database (and monitoring) is faked. All ids here are made up; the
 * business is one from the seed data, which the profile page knows without a
 * database.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const { dbQuery } = vi.hoisted(() => ({ dbQuery: vi.fn() }));

vi.mock("@/lib/db/connection", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db/connection")>();
  // A configured database, with no in-memory stand-in: every read goes to it.
  return { ...real, db: { query: (...args: unknown[]) => dbQuery(...args) }, getInMemoryStore: () => null };
});
vi.mock("@/lib/monitoring", () => ({ captureError: vi.fn() }));

import CampaignPage, { generateMetadata as campaignMetadata } from "@/app/c/[campaignId]/page";
import BusinessProfilePage from "@/app/b/[slug]/page";
import { campaignManager } from "@/lib/campaign-state-machine";
import { __resetCampaignHydrationForTests } from "@/lib/campaign-state-machine/persist";
import { createSeedData } from "@/lib/seed";
import { buildBusinessSlug } from "@/lib/slugs";

const CAMPAIGN = "camp_test_page_reads";

let campaignReadFails = false;

async function fakeQuery(sql: string) {
  if (campaignReadFails && /^\s*select[\s\S]*from launched_campaign_state/i.test(sql)) {
    throw new Error("connection terminated");
  }
  return { rows: [], rowCount: 0, duration: 0 };
}

const campaignParams = () => ({ params: Promise.resolve({ campaignId: CAMPAIGN }) });

function seedBusinessParams() {
  const biz = createSeedData().businesses[0];
  return { params: Promise.resolve({ slug: buildBusinessSlug(biz) }) };
}

/** What Next's notFound() throws. */
const NOT_FOUND = { digest: expect.stringContaining("404") };

beforeEach(() => {
  campaignReadFails = false;
  dbQuery.mockReset();
  dbQuery.mockImplementation(fakeQuery);
  campaignManager._reset();
  __resetCampaignHydrationForTests();
});

describe("/c/[campaignId] when the campaign cannot be read", () => {
  it("shows the error page, not 'not found'", async () => {
    campaignReadFails = true;
    const page = CampaignPage(campaignParams());
    await expect(page).rejects.toThrow(/cannot be read/i);
    await expect(page).rejects.not.toMatchObject(NOT_FOUND);
  });

  it("does not describe the page as a missing campaign", async () => {
    campaignReadFails = true;
    await expect(campaignMetadata(campaignParams())).rejects.toThrow(/cannot be read/i);
  });

  it("still answers 'not found' when the read works and finds no such campaign", async () => {
    await expect(CampaignPage(campaignParams())).rejects.toMatchObject(NOT_FOUND);
    expect((await campaignMetadata(campaignParams())).title).toBe("Campaign Not Found - Social Perks");
  });
});

describe("/b/[slug] when the business's campaigns cannot be read", () => {
  it("shows the error page, not a profile without its campaigns", async () => {
    campaignReadFails = true;
    await expect(BusinessProfilePage(seedBusinessParams())).rejects.toThrow(/cannot be read/i);
  });

  it("still renders the profile when the read works", async () => {
    await expect(BusinessProfilePage(seedBusinessParams())).resolves.toBeTruthy();
  });
});

import { test, expect, Page, APIRequestContext } from "@playwright/test";

/**
 * The Discover tab lists the campaigns businesses have launched, so these
 * tests launch one first: a demo business no other spec uses (Bloom Florist,
 * one active campaign on the free plan) launches it through the API, as its
 * dashboard would.
 */
const BLOOM = { email: "bloom@demo.com", name: "Bloom Florist" };
const PORTAL_CAMPAIGN = "E2E portal campaign: tag our bouquets";

/** Bloom Florist's live E2E campaign: found if it is there, launched if not. Returns its id. */
async function ensureLiveCampaign(request: APIRequestContext): Promise<string> {
  const login = await request.post("/api/v1/auth", {
    data: { action: "login", email: BLOOM.email, pin: "1234" },
  });
  const loginBody = await login.json();
  const token: string = loginBody.data.accessToken;
  const auth = { Authorization: `Bearer ${token}` };

  const own = await (await request.get("/api/v1/campaigns?perPage=100", { headers: auth })).json();
  const live = (own.data?.campaigns ?? []).find(
    (c: { id: string; name?: string; state: string }) => c.name === PORTAL_CAMPAIGN && c.state === "active"
  );
  if (live) return live.id;

  const csrf = (await (await request.get("/api/v1/csrf", { headers: auth })).json()).data.csrfToken;
  const created = await request.post("/api/v1/campaigns", {
    headers: { ...auth, "X-CSRF-Token": csrf },
    data: {
      businessId: loginBody.data.user.businessId ?? loginBody.data.user.id,
      name: PORTAL_CAMPAIGN,
      description: "Created by the influencer portal E2E test",
      actions: ["ig_st", "tt_vd"],
      discountValue: 15,
      discountType: "pct",
      expiresInDays: 30,
    },
  });
  expect(created.status()).toBe(201);
  return (await created.json()).data.campaign.id;
}

/**
 * Sign in as the demo creator and open Discover with Bloom Florist's campaign
 * on it. Retried as a whole: the dev server empties its in-memory campaigns
 * when it compiles a route for the first time (another spec can trigger that
 * at any moment), and the next try launches the campaign again.
 */
async function openDiscoverWithLiveCampaign(page: Page, request: APIRequestContext): Promise<string> {
  let campaignId = "";
  await expect(async () => {
    campaignId = await ensureLiveCampaign(request);
    await page.context().clearCookies();
    await loginAsInfluencer(page);
    await page.getByRole("tab", { name: /Discover/ }).click();
    await expect(page.locator(`[data-campaign-id="${campaignId}"]`)).toBeVisible({ timeout: 10000 });
  }).toPass({ timeout: 100_000 });
  return campaignId;
}

/**
 * Helper: login as a demo influencer user and wait for the portal to load.
 */
async function loginAsInfluencer(page: Page) {
  await page.goto("/dashboard#login");
  await expect(
    page.getByRole("heading", { name: /Welcome back/i })
  ).toBeVisible({ timeout: 15000 });

  await page.getByPlaceholder(/you@yourbusiness\.com/i).fill("priya@demo.com");
  await page.getByPlaceholder(/at least 8 characters/i).fill("1234");
  await page.getByRole("button", { name: /Log In/i }).click();

  // Wait for influencer portal to load
  await expect(
    page.getByRole("button", { name: /Log Out/i })
  ).toBeVisible({ timeout: 15000 });
}

test.describe("Influencer Portal Flow", () => {
  test.describe("Dashboard", () => {
    test("influencer portal shows creator dashboard", async ({ page }) => {
      await loginAsInfluencer(page);

      // Should see the influencer greeting
      await expect(
        page.getByText(/Hey,/i).first()
      ).toBeVisible();

      // Dashboard tab content
      await expect(
        page.getByText(/creator dashboard/i).first()
      ).toBeVisible();
    });

    test("dashboard shows stats cards", async ({ page }) => {
      await loginAsInfluencer(page);

      // Stats should be visible
      await expect(page.getByText(/Total Earned/i)).toBeVisible({ timeout: 10000 });
      await expect(page.getByText(/Pending Review/i)).toBeVisible();
      await expect(page.getByText(/Total Followers/i)).toBeVisible();
      await expect(page.getByText(/Engagement Rate/i)).toBeVisible();
    });

    test("dashboard shows platforms section", async ({ page }) => {
      await loginAsInfluencer(page);

      await expect(
        page.getByText(/Your Platforms/i)
      ).toBeVisible({ timeout: 10000 });
    });

    test("dashboard shows get started card with discover link", async ({ page }) => {
      await loginAsInfluencer(page);

      await expect(
        page.getByText(/Get Started/i).first()
      ).toBeVisible({ timeout: 10000 });

      await expect(
        page.getByRole("button", { name: /Discover Campaigns/i })
      ).toBeVisible();
    });
  });

  test.describe("Navigation Tabs", () => {
    test("portal has Dashboard, Discover, Earnings, and Profile tabs", async ({ page }) => {
      await loginAsInfluencer(page);

      // Tab labels should be visible in the sub-nav
      await expect(page.getByText("Dashboard").first()).toBeVisible();
      await expect(page.getByText("Discover").first()).toBeVisible();
      await expect(page.getByText("Earnings").first()).toBeVisible();
      await expect(page.getByText("Profile").first()).toBeVisible();
    });

    test("clicking Discover tab shows the live campaigns", async ({ page, request }) => {
      test.setTimeout(120_000);
      await openDiscoverWithLiveCampaign(page, request);

      await expect(
        page.getByRole("heading", { name: /Discover Campaigns/i })
      ).toBeVisible();
      await expect(page.getByText(/\d+ live campaigns?|newest \d+ of \d+ live campaigns/i)).toBeVisible();
    });

    test("clicking Discover via Get Started button works", async ({ page }) => {
      await loginAsInfluencer(page);

      // Use the "Discover Campaigns" button from the Get Started card
      await page.getByRole("button", { name: /Discover Campaigns/i }).click();

      await expect(
        page.getByRole("heading", { name: /Discover Campaigns/i })
      ).toBeVisible({ timeout: 10000 });
    });
  });

  test.describe("Discover & Campaign Interaction", () => {
    test.describe.configure({ timeout: 120_000 });

    test("discover page shows a launched campaign as its business published it", async ({ page, request }) => {
      const campaignId = await openDiscoverWithLiveCampaign(page, request);
      const card = page.locator(`[data-campaign-id="${campaignId}"]`);

      await expect(card.getByText(PORTAL_CAMPAIGN)).toBeVisible();
      await expect(card.getByText(BLOOM.name)).toBeVisible();
      await expect(card.getByText("Instagram Story Tag")).toBeVisible();
      await expect(card.getByText("TikTok Video")).toBeVisible();
      await expect(card.getByText("15% off")).toBeVisible();
    });

    test("discover page has search and filter controls", async ({ page, request }) => {
      await openDiscoverWithLiveCampaign(page, request);

      await expect(
        page.getByPlaceholder(/Search campaigns or businesses/i)
      ).toBeVisible();
      await expect(
        page.locator("select").first()
      ).toBeVisible();
    });

    test("search filters campaigns in discover", async ({ page, request }) => {
      const campaignId = await openDiscoverWithLiveCampaign(page, request);
      const searchInput = page.getByPlaceholder(/Search campaigns or businesses/i);

      await searchInput.fill("nonexistent-search-term-xyz");
      await expect(page.getByText(/No campaigns match your filters/i)).toBeVisible({ timeout: 5000 });

      await searchInput.fill(BLOOM.name);
      await expect(page.locator(`[data-campaign-id="${campaignId}"]`)).toBeVisible({ timeout: 5000 });
    });

    test("applying to a campaign opens the submission modal with its actions", async ({ page, request }) => {
      const campaignId = await openDiscoverWithLiveCampaign(page, request);

      await page.locator(`[data-campaign-id="${campaignId}"]`).getByRole("button", { name: "Apply" }).click();

      const modal = page.getByRole("dialog", { name: /Submit proof/i });
      await expect(modal).toBeVisible({ timeout: 5000 });
      await expect(modal.getByLabel(/Proof URL/i)).toBeVisible();
      await expect(modal.getByLabel(/Action you completed/i)).toBeVisible();

      await page.getByRole("button", { name: /Close modal/i }).click();
      await expect(modal).not.toBeVisible();
    });

    test("submission modal validates proof URL is required", async ({ page, request }) => {
      const campaignId = await openDiscoverWithLiveCampaign(page, request);

      await page.locator(`[data-campaign-id="${campaignId}"]`).getByRole("button", { name: "Apply" }).click();
      await page.getByRole("dialog", { name: /Submit proof/i }).getByRole("button", { name: "Submit Proof" }).click();

      await expect(
        page.getByText(/Please provide a proof URL/i)
      ).toBeVisible();
    });
  });

  test.describe("Profile", () => {
    test("profile tab shows influencer details", async ({ page }) => {
      await loginAsInfluencer(page);
      await page.getByText("Profile").first().click();

      // Should show profile content
      await expect(
        page.getByText(/Profile|Bio|Location/i).first()
      ).toBeVisible({ timeout: 10000 });
    });
  });

  test.describe("Logout", () => {
    test("log out from influencer portal returns to landing", async ({ page }) => {
      await loginAsInfluencer(page);

      await page.getByRole("button", { name: /Log Out/i }).click();

      await expect(
        page.getByText("Your customers love you").first()
      ).toBeVisible({ timeout: 15000 });
    });
  });
});

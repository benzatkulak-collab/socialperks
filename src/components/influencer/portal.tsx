"use client";

import React, { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Stat } from "@/components/ui/stat";
import { Tabs } from "@/components/ui/tabs";
import { Logo } from "@/components/ui/logo";
import { AnimateOnScroll } from "@/components/shared/animate-on-scroll";
import { formatNumber } from "@/lib/shared/formatters";
import { PLATFORMS } from "@/lib/platforms";
import { useSubmissions } from "@/lib/hooks/use-submissions";
import type { SeedData, SeedInfluencer } from "@/lib/seed";
import {
  type ListedCampaign,
  type MarketplaceCampaign,
  MAX_ACTION_EFFORT,
  TIER_COLORS,
  perkLabel,
  toMarketplaceCampaign,
  withChosenAction,
} from "@/components/influencer/marketplace-utils";
import { SubmissionModal } from "@/components/influencer/submission-modal";
import { SectionErrorBoundary } from "@/components/ui/section-error-boundary";
import { DashboardSkeleton, EarningsSkeleton } from "@/components/ui/portal-skeletons";
import { PerkWallet } from "@/components/influencer/perk-wallet";
import { NotificationCenter } from "@/components/shared/notification-center";
import { apiFetch } from "@/lib/api/csrf-fetch";

interface SubmissionEntry {
  id: string;
  campaignId: string;
  campaignName: string;
  businessName: string;
  proofUrl: string;
  proofType: string;
  notes: string;
  status: "pending" | "approved" | "rejected";
  submittedAt: string;
  perkValue?: number;
}

/** The server's reason for not filing a proof, from its error answer. */
async function refusalOf(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: { message?: unknown } };
    if (typeof body.error?.message === "string" && body.error.message) return body.error.message;
  } catch {
    // Not JSON: fall through to the status.
  }
  return `The server did not accept it (HTTP ${res.status}).`;
}

// ═══════════════ Influencer Portal ═══════════════

/** One page of GET /api/v1/campaigns: the most the route returns at once. */
const CAMPAIGNS_PER_LOAD = 100;

/** The effort filter's band for a catalogue effort (0 to MAX_ACTION_EFFORT). */
function effortBand(effort: number): "low" | "medium" | "high" {
  return effort <= 1 ? "low" : effort === 2 ? "medium" : "high";
}

/** Whole days from now until `iso`, never below 0. */
function daysUntil(iso: string): number {
  return Math.max(0, Math.ceil((new Date(iso).getTime() - Date.now()) / 86_400_000));
}

export interface InfluencerPortalProps {
  influencer: SeedInfluencer;
  data: SeedData;
  save: (d: SeedData) => void;
  onLogout: () => void;
}

export function InfluencerPortal({
  influencer,
  data,
  save,
  onLogout,
}: InfluencerPortalProps) {
  const [page, setPage] = useState<string>("dashboard");
  const [appliedCampaigns, setAppliedCampaigns] = useState<Set<string>>(new Set());
  const { submissions: serverSubmissions, loading: submissionsLoading, addOptimistic, refresh: refreshSubmissions } = useSubmissions(influencer.id);
  const submissions: SubmissionEntry[] = useMemo(() => serverSubmissions.map(s => ({
    id: s.id,
    campaignId: s.campaignId,
    campaignName: s.campaignName ?? "Campaign",
    businessName: s.businessName ?? "Business",
    proofUrl: s.proofUrl,
    proofType: s.proofType,
    notes: s.notes ?? "",
    status: s.status,
    submittedAt: s.submittedAt?.slice(0, 10) ?? new Date().toISOString().slice(0, 10),
    perkValue: s.perkValue,
  })), [serverSubmissions]);

  const [showSubmitModal, setShowSubmitModal] = useState<MarketplaceCampaign | null>(null);
  const [submitSuccess, setSubmitSuccess] = useState<string | null>(null);
  // Which opening of the proof dialog is on screen (null when none is). A
  // proof's answer goes to the dialog it was sent from only while that same
  // opening is still on screen, never to one opened since.
  const openDialogRef = useRef<number | null>(null);
  const dialogOpenings = useRef(0);
  // Why the open dialog's last try was not submitted (a refusal, or no
  // answer), until its next try. The dialog stays open, with what was typed.
  const [dialogError, setDialogError] = useState<string | null>(null);
  // The same, for a proof whose dialog had closed (or been replaced) before
  // its answer came. It stays on the page until dismissed.
  const [submitError, setSubmitError] = useState<{ campaignId: string; campaignName: string; message: string } | null>(null);

  // Dispute flow state
  const [disputeId, setDisputeId] = useState<string | null>(null);
  const [disputeReason, setDisputeReason] = useState("");
  const [disputeSubmitted, setDisputeSubmitted] = useState<Set<string>>(new Set());

  // Profile editing state
  const [editingProfile, setEditingProfile] = useState(false);
  const [editBio, setEditBio] = useState(influencer.bio || "");
  const [editLocation, setEditLocation] = useState(influencer.location || "");
  const [profileSaved, setProfileSaved] = useState(false);

  // Timer refs for cleanup
  const submitSuccessTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const profileSavedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (submitSuccessTimer.current) clearTimeout(submitSuccessTimer.current);
      if (profileSavedTimer.current) clearTimeout(profileSavedTimer.current);
    };
  }, []);

  // Marketplace state
  const [platformFilter, setPlatformFilter] = useState("all");
  const [effortFilter, setEffortFilter] = useState("all");
  const [searchQuery, setSearchQuery] = useState("");

  // The campaigns businesses have launched and left active, as
  // GET /api/v1/campaigns lists them for an account with no business: their
  // real ids, actions and rewards, and nothing made up. A list that could not
  // be read is "failed", which the tab never shows as "no campaigns".
  const [marketplaceCampaigns, setMarketplaceCampaigns] = useState<MarketplaceCampaign[]>([]);
  const [campaignsTotal, setCampaignsTotal] = useState(0);
  // How many the server listed in this read; the tab may offer fewer.
  const [campaignsListed, setCampaignsListed] = useState(0);
  const [campaignsStatus, setCampaignsStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [campaignsAttempt, setCampaignsAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setCampaignsStatus("loading");
    async function fetchCampaigns() {
      try {
        const res = await apiFetch(`/api/v1/campaigns?state=active&perPage=${CAMPAIGNS_PER_LOAD}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        const listed: unknown = json.data?.campaigns;
        if (!Array.isArray(listed)) throw new Error("No campaign list in the answer");
        if (cancelled) return;
        setMarketplaceCampaigns((listed as ListedCampaign[]).flatMap((c) => toMarketplaceCampaign(c) ?? []));
        setCampaignsListed(listed.length);
        setCampaignsTotal(typeof json.data?.total === "number" ? json.data.total : listed.length);
        setCampaignsStatus("ready");
      } catch {
        if (!cancelled) setCampaignsStatus("failed");
      }
    }
    fetchCampaigns();
    return () => { cancelled = true; };
  }, [campaignsAttempt]);

  const handleRetryCampaigns = useCallback(() => setCampaignsAttempt((n) => n + 1), []);

  const filteredCampaigns = useMemo(() => {
    return marketplaceCampaigns.filter((c) => {
      if (platformFilter !== "all" && !c.platforms.includes(platformFilter)) return false;
      if (effortFilter !== "all" && effortBand(c.effortLevel) !== effortFilter) return false;
      if (searchQuery) {
        const q = searchQuery.toLowerCase();
        const name = c.campaignName.toLowerCase();
        const business = c.businessName?.toLowerCase() ?? "";
        if (!name.includes(q) && !business.includes(q)) return false;
      }
      return true;
    });
  }, [marketplaceCampaigns, platformFilter, effortFilter, searchQuery]);

  const platforms = useMemo(() => {
    const set = new Set(marketplaceCampaigns.flatMap((c) => c.platforms));
    return Array.from(set).sort();
  }, [marketplaceCampaigns]);

  const walletAvailableBalance = useMemo(
    () => submissions.filter(s => s.status === "approved").reduce((sum, s) => sum + (s.perkValue || 0), 0),
    [submissions]
  );

  const portalTabs = useMemo(() => [
    { id: "dashboard", label: "Dashboard" },
    // No count until the list has been read: a failed read is not "0".
    { id: "discover", label: "Discover", count: campaignsStatus === "ready" ? marketplaceCampaigns.length : undefined },
    { id: "earnings", label: "Earnings", count: submissions.length || undefined },
    { id: "wallet", label: "Wallet", count: walletAvailableBalance > 0 ? walletAvailableBalance : undefined },
    { id: "profile", label: "Profile" },
  ], [campaignsStatus, marketplaceCampaigns.length, submissions.length, walletAvailableBalance]);

  // Memoized computed stats
  const totalEarned = useMemo(
    () => "$" + submissions.filter(s => s.status === "approved").reduce((sum, s) => sum + (s.perkValue || 0), 0),
    [submissions]
  );
  const pendingCount = useMemo(
    () => String(submissions.filter(s => s.status === "pending").length),
    [submissions]
  );
  const pendingEarnings = useMemo(
    () => "$" + submissions.filter(s => s.status === "pending").reduce((sum, s) => sum + (s.perkValue || 0), 0),
    [submissions]
  );
  const submissionCount = useMemo(
    () => String(submissions.length),
    [submissions]
  );

  // Memoized by-campaign breakdown
  const campaignBreakdown = useMemo(() => {
    if (submissions.length === 0) return null;
    const byCampaign = submissions.reduce<Record<string, { name: string; business: string; earned: number; pending: number; count: number }>>((acc, s) => {
      const key = s.campaignId;
      if (!acc[key]) acc[key] = { name: s.campaignName, business: s.businessName, earned: 0, pending: 0, count: 0 };
      acc[key].count++;
      if (s.status === "approved") acc[key].earned += s.perkValue || 0;
      if (s.status === "pending") acc[key].pending += s.perkValue || 0;
      return acc;
    }, {});
    return Object.entries(byCampaign);
  }, [submissions]);

  const handleApply = useCallback((campaign: MarketplaceCampaign) => {
    dialogOpenings.current += 1;
    openDialogRef.current = dialogOpenings.current;
    setDialogError(null);
    setShowSubmitModal(campaign);
  }, []);

  const handleSubmitProof = useCallback(async (campaign: MarketplaceCampaign, proofUrl: string, proofType: string, notes: string) => {
    const entry: SubmissionEntry = {
      id: "sub-" + crypto.randomUUID().replace(/-/g, "").slice(0, 9),
      campaignId: campaign.id,
      campaignName: campaign.campaignName,
      businessName: campaign.businessName ?? "",
      proofUrl,
      proofType,
      notes,
      status: "pending",
      submittedAt: new Date().toISOString().slice(0, 10),
      perkValue: campaign.perkValue,
    };

    // POST to backend. "Submitted!" only when the server filed the proof: it
    // refuses one for a campaign that does not exist, is not active, or does
    // not offer the action, and then the influencer sees why.
    const sentFrom = openDialogRef.current;
    setDialogError(null);
    // A new try for this campaign replaces what the page said about its last one.
    setSubmitError((e) => (e?.campaignId === campaign.id ? null : e));
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    let notSubmitted: string | null = null;
    try {
      const res = await apiFetch("/api/v1/submissions", {
        method: "POST",
        signal: controller.signal,
        body: JSON.stringify({
          campaignId: campaign.id,
          userId: influencer.id,
          actionId: campaign.actionId,
          proofUrl,
          proofType: proofType === "screenshot" ? "screenshot" : "url",
          metadata: { notes, businessId: campaign.businessId, platformId: campaign.platform.toLowerCase() },
        }),
      });
      if (!res.ok) notSubmitted = await refusalOf(res);
    } catch {
      notSubmitted = controller.signal.aborted
        ? "Your proof could not be sent in time. Check My Submissions before you try again."
        : "Your proof could not be sent. Check your connection and try again.";
    } finally {
      clearTimeout(timeout);
    }
    // Is the dialog this proof was sent from still on screen?
    const stillOpen = sentFrom !== null && openDialogRef.current === sentFrom;
    if (notSubmitted) {
      setSubmitSuccess(null);
      if (stillOpen) {
        // The dialog stays open, with what was typed, for the next try.
        setDialogError(notSubmitted);
      } else {
        setSubmitError({ campaignId: campaign.id, campaignName: campaign.campaignName, message: notSubmitted });
      }
      return;
    }
    // Filed: close its dialog, but never one opened since.
    if (stillOpen) {
      openDialogRef.current = null;
      setShowSubmitModal(null);
    }
    // Show it at once, then sync with the server.
    addOptimistic({
      id: entry.id,
      campaignId: entry.campaignId,
      campaignName: entry.campaignName,
      businessName: entry.businessName,
      proofUrl: entry.proofUrl,
      proofType: entry.proofType,
      notes: entry.notes,
      status: entry.status,
      submittedAt: entry.submittedAt,
      perkValue: entry.perkValue,
    });
    refreshSubmissions();
    setAppliedCampaigns((prev) => new Set(prev).add(campaign.id));
    setSubmitSuccess(campaign.campaignName);
    if (submitSuccessTimer.current) clearTimeout(submitSuccessTimer.current);
    submitSuccessTimer.current = setTimeout(() => setSubmitSuccess(null), 3000);
  }, [influencer.id, addOptimistic, refreshSubmissions]);

  // A refusal the dialog showed goes with it. An answer that comes after it
  // closed shows on the page.
  const handleCloseSubmitModal = useCallback(() => {
    openDialogRef.current = null;
    setDialogError(null);
    setShowSubmitModal(null);
  }, []);

  const handleGoToDiscover = useCallback(() => setPage("discover"), []);

  const handleSearchChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    setSearchQuery(e.target.value);
  }, []);

  const handlePlatformFilterChange = useCallback((e: React.ChangeEvent<HTMLSelectElement>) => {
    setPlatformFilter(e.target.value);
  }, []);

  const handleEffortFilterChange = useCallback((e: React.ChangeEvent<HTMLSelectElement>) => {
    setEffortFilter(e.target.value);
  }, []);

  const handleStartEditProfile = useCallback(() => {
    setEditingProfile(true);
    setEditBio(influencer.bio || "");
    setEditLocation(influencer.location || "");
    setProfileSaved(false);
  }, [influencer.bio, influencer.location]);

  const handleSaveProfile = useCallback(async () => {
    // Persist to the server so the change survives reload + cross-
    // device. Previously the save was localStorage-only — influencers
    // would refresh and see their old bio/location.
    try {
      await apiFetch("/api/v1/influencers", {
        method: "PUT",
        body: JSON.stringify({ bio: editBio, location: editLocation }),
      });
    } catch {
      // Best-effort — keep the local update so the user isn't blocked
      // if the server is temporarily unreachable. They can edit again.
    }
    const updatedInfluencer = { ...influencer, bio: editBio, location: editLocation };
    const updatedInfluencers = (data.influencers ?? []).map((inf) =>
      inf.id === influencer.id ? updatedInfluencer : inf
    );
    save({ ...data, influencers: updatedInfluencers });
    influencer.bio = editBio;
    influencer.location = editLocation;
    setEditingProfile(false);
    setProfileSaved(true);
    if (profileSavedTimer.current) clearTimeout(profileSavedTimer.current);
    profileSavedTimer.current = setTimeout(() => setProfileSaved(false), 3000);
  }, [influencer, editBio, editLocation, data, save]);

  const handleCancelEditProfile = useCallback(() => setEditingProfile(false), []);

  const handleSubmitDispute = useCallback((subId: string) => {
    setDisputeSubmitted((prev) => new Set(prev).add(subId));
    setDisputeId(null);
    setDisputeReason("");
  }, []);

  const handleCancelDispute = useCallback(() => {
    setDisputeId(null);
    setDisputeReason("");
  }, []);

  const handleDisputeReasonChange = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setDisputeReason(e.target.value);
  }, []);

  return (
    <div className="min-h-screen bg-brand-bg">
      {/* Top Bar — sticky with backdrop blur */}
      <div className="sticky top-0 z-40 bg-brand-surface/90 backdrop-blur-xl border-b border-brand-border/50">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8 py-3 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <Logo size="sm" />
            <Badge color={TIER_COLORS[influencer.tier]}>{influencer.tier} creator</Badge>
          </div>
          <div className="flex items-center gap-3">
            <span className="text-xs text-brand-dim hidden sm:block">{influencer.avatar} {influencer.displayName}</span>
            <NotificationCenter />
            <Button variant="ghost" size="sm" onClick={onLogout}>Log Out</Button>
          </div>
        </div>
      </div>

      {/* Sub-nav */}
      <nav className="bg-brand-elevated/80 backdrop-blur-lg border-b border-brand-border/50 sticky top-[52px] z-30" aria-label="Creator portal navigation">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8 py-2">
          <Tabs tabs={portalTabs} activeTab={page} onChange={setPage} />
        </div>
      </nav>

      {/* Not submitted, after its dialog had closed: the server's reason, or no answer */}
      {submitError && (
        <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 pt-4">
          <div className="flex items-start justify-between gap-3 bg-brand-red/10 border border-brand-red/30 rounded-xl px-4 py-3 text-sm text-brand-red font-medium" role="alert">
            <span>Your proof for &quot;{submitError.campaignName}&quot; was not submitted. {submitError.message}</span>
            <button type="button" onClick={() => setSubmitError(null)} className="shrink-0 underline" aria-label="Dismiss">
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Success toast */}
      {submitSuccess && (
        <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 pt-4">
          <div className="bg-brand-green/10 border border-brand-green/30 rounded-xl px-4 py-3 text-sm text-brand-green font-medium animate-fade-up" role="status">
            Submitted! Awaiting review for &quot;{submitSuccess}&quot;
          </div>
        </div>
      )}

      <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8">
        {page === "dashboard" && (
          <SectionErrorBoundary section="Dashboard">
          {submissionsLoading ? <DashboardSkeleton /> : (
          <div className="animate-fade-up">
            <h1 className="font-heading text-2xl italic mb-1 sm:text-3xl">
              Hey, <span className="text-brand-pink">{influencer.displayName}</span>
            </h1>
            <p className="text-sm text-brand-dim mb-6 sm:mb-8">Here&apos;s your creator dashboard</p>

            <AnimateOnScroll animation="fade-up" stagger staggerDelay={80} className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-6">
              <Card><Stat value={totalEarned} label="Total Earned" color="#34D399" /></Card>
              <Card><Stat value={pendingCount} label="Pending Review" color="#22D3EE" /></Card>
              <Card><Stat value={formatNumber(influencer.followerCount)} label="Total Followers" color="#F472B6" /></Card>
              <Card><Stat value={influencer.engagementRate + "%"} label="Engagement Rate" color="#FBBF24" /></Card>
            </AnimateOnScroll>

            <AnimateOnScroll animation="fade-up" delay={150}>
            <Card className="mb-4">
              <div className="text-xs font-bold text-brand-dim mb-2">Your Platforms</div>
              <div className="flex gap-2 flex-wrap">
                {influencer.platforms.map((p) => {
                  const platform = PLATFORMS.find((pl) => pl.id === p.platformId);
                  return platform ? (
                    <div key={p.platformId} className="flex items-center gap-2 px-3 py-1.5 rounded-md border border-brand-border">
                      <span className="text-sm">{platform.icon}</span>
                      <span className="text-xs text-brand-dim">{p.handle}</span>
                      <span className="text-3xs font-mono text-brand-muted">{formatNumber(p.followers)}</span>
                    </div>
                  ) : null;
                })}
              </div>
            </Card>
            </AnimateOnScroll>

            <AnimateOnScroll animation="fade-up" delay={250}>
            <Card borderColor="pink">
              <div className="text-xs font-bold text-brand-pink mb-2">Get Started</div>
              <p className="text-xs text-brand-dim mb-3">
                Browse available campaigns from local businesses. Complete actions, earn perks. The more you do, the higher you rank.
              </p>
              <Button size="sm" onClick={handleGoToDiscover}>Discover Campaigns &rarr;</Button>
            </Card>
            </AnimateOnScroll>
          </div>
          )}
          </SectionErrorBoundary>
        )}

        {page === "discover" && (
          <SectionErrorBoundary section="Discover">
          <div className="animate-fade-up">
            <h1 className="font-heading text-2xl italic mb-1 sm:text-3xl">Discover Campaigns</h1>
            <p className="text-sm text-brand-dim mb-4 sm:mb-6">
              {campaignsStatus === "ready"
                ? campaignsTotal > campaignsListed
                  ? `From the ${campaignsListed} newest of ${campaignsTotal} live campaigns`
                  : `${marketplaceCampaigns.length} live ${marketplaceCampaigns.length === 1 ? "campaign" : "campaigns"}`
                : "Campaigns businesses have launched"}
            </p>
            <div aria-live="polite" className="sr-only">
              {campaignsStatus === "ready" && `${filteredCampaigns.length} campaigns found`}
            </div>

            {campaignsStatus === "loading" && (
              <Card className="text-center py-10">
                <div className="text-sm text-brand-muted" role="status">Loading campaigns...</div>
              </Card>
            )}

            {campaignsStatus === "failed" && (
              <Card className="text-center py-10">
                <div className="text-sm font-bold mb-1" role="alert">Campaigns could not be loaded.</div>
                <div className="text-xs text-brand-dim mb-3">This is not the same as there being none. Try again in a moment.</div>
                <Button size="sm" onClick={handleRetryCampaigns}>Try again</Button>
              </Card>
            )}

            {campaignsStatus === "ready" && campaignsListed === 0 && (
              <Card className="text-center py-10">
                <div className="text-sm font-bold mb-1">No business has a live campaign right now.</div>
                <div className="text-xs text-brand-dim">When a business launches one, it shows here.</div>
              </Card>
            )}

            {campaignsStatus === "ready" && campaignsListed > 0 && marketplaceCampaigns.length === 0 && (
              <Card className="text-center py-10">
                <div className="text-sm font-bold mb-1">None of the live campaigns can be done from the portal yet.</div>
                <div className="text-xs text-brand-dim">Their actions are not ones the portal can take proof for.</div>
              </Card>
            )}

            {campaignsStatus === "ready" && marketplaceCampaigns.length > 0 && (
            <>
            {/* Filters */}
            <Card className="mb-4">
              <div className="flex flex-col sm:flex-row gap-3">
                <div className="flex-1">
                  <input
                    type="text"
                    placeholder="Search campaigns or businesses..."
                    value={searchQuery}
                    onChange={handleSearchChange}
                    className="w-full px-3 py-2 rounded-md border border-brand-border bg-brand-bg text-brand-text text-sm font-body outline-none focus:border-brand-cyan transition-colors"
                  />
                </div>
                <select
                  value={platformFilter}
                  onChange={handlePlatformFilterChange}
                  className="px-3 py-2 rounded-md border border-brand-border bg-brand-bg text-brand-text text-sm font-body outline-none focus:border-brand-cyan cursor-pointer appearance-none"
                >
                  <option value="all">All Platforms</option>
                  {platforms.map((p) => (
                    <option key={p} value={p}>{p}</option>
                  ))}
                </select>
                <select
                  value={effortFilter}
                  onChange={handleEffortFilterChange}
                  className="px-3 py-2 rounded-md border border-brand-border bg-brand-bg text-brand-text text-sm font-body outline-none focus:border-brand-cyan cursor-pointer appearance-none"
                >
                  <option value="all">Any Effort</option>
                  <option value="low">Low</option>
                  <option value="medium">Medium</option>
                  <option value="high">High</option>
                </select>
              </div>
            </Card>

            {/* Campaign Cards */}
            <div className="space-y-3">
              {filteredCampaigns.map((campaign) => {
                const applied = appliedCampaigns.has(campaign.id);
                const daysLeft = daysUntil(campaign.expiresAt);
                return (
                  <Card key={campaign.id}>
                    <div data-campaign-id={campaign.id} className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
                      <div className="flex-1">
                        <div className="flex items-center gap-2 mb-1">
                          <span className="text-lg">{campaign.platforms.length === 1 ? campaign.actions[0].platformIcon : "\uD83D\uDCF1"}</span>
                          <span className="text-sm font-bold text-brand-text">{campaign.campaignName}</span>
                        </div>
                        {campaign.businessName && (
                          <div className="text-xs text-brand-muted mb-2">{campaign.businessName}</div>
                        )}
                        <div className="text-xs text-brand-dim mb-2">
                          {campaign.actions.length > 1 ? "Complete one of these actions:" : "Complete this action:"}
                        </div>
                        <div className="flex gap-2 flex-wrap">
                          {campaign.actions.map((a) => (
                            <span key={a.id} className="px-2 py-0.5 rounded-md bg-brand-elevated text-3xs text-brand-text">{a.label}</span>
                          ))}
                          <span className="px-2 py-0.5 rounded-md bg-brand-elevated text-3xs text-brand-muted">
                            Effort: {"\u25CF".repeat(campaign.effortLevel)}{"\u25CB".repeat(MAX_ACTION_EFFORT - campaign.effortLevel)}
                          </span>
                        </div>
                        <div className="text-3xs text-brand-muted mt-2">
                          {daysLeft} {daysLeft === 1 ? "day" : "days"} left
                          {campaign.spotsLeft !== null && <> &middot; {campaign.spotsLeft} {campaign.spotsLeft === 1 ? "spot" : "spots"} left</>}
                        </div>
                      </div>
                      <div className="flex flex-col items-end gap-2 min-w-[100px]">
                        <div className="font-mono text-lg font-semibold text-brand-green">
                          {perkLabel(campaign)}
                        </div>
                        <div className="text-3xs text-brand-muted">your perk</div>
                        {applied ? (
                          <span className="px-3 py-1.5 rounded-md bg-brand-green/10 text-brand-green text-xs font-semibold">
                            Applied
                          </span>
                        ) : (
                          <Button size="sm" onClick={() => handleApply(campaign)}>
                            Apply
                          </Button>
                        )}
                      </div>
                    </div>
                  </Card>
                );
              })}
              {filteredCampaigns.length === 0 && (
                <Card className="text-center py-10">
                  <div className="text-sm text-brand-muted">No campaigns match your filters.</div>
                </Card>
              )}
            </div>
            </>
            )}
          </div>
          </SectionErrorBoundary>
        )}

        {page === "earnings" && (
          <SectionErrorBoundary section="Earnings">
          {submissionsLoading ? <EarningsSkeleton /> : (
          <div className="animate-fade-up">
            <h1 className="font-heading text-2xl italic mb-1 sm:text-3xl">Earnings &amp; Submissions</h1>
            <p className="text-sm text-brand-dim mb-6 sm:mb-8">Track your submissions and income</p>
            <div className="grid grid-cols-3 gap-3 mb-6">
              <Card><Stat value={totalEarned} label="Earned" color="#34D399" /></Card>
              <Card><Stat value={pendingEarnings} label="Pending" color="#FBBF24" /></Card>
              <Card><Stat value={submissionCount} label="Submissions" color="#22D3EE" /></Card>
            </div>

            {/* By-campaign breakdown */}
            {campaignBreakdown && campaignBreakdown.length > 0 && (
              <div className="mb-6">
                <h2 className="text-sm font-semibold text-brand-dim mb-3">Earnings by Campaign</h2>
                <div className="space-y-2">
                  {campaignBreakdown.map(([id, c]) => (
                    <Card key={id}>
                      <div className="flex items-center justify-between">
                        <div>
                          <div className="text-sm font-bold text-brand-text">{c.name}</div>
                          <div className="text-xs text-brand-muted">{c.business} &middot; {c.count} submission{c.count !== 1 ? "s" : ""}</div>
                        </div>
                        <div className="text-right">
                          <div className="font-mono text-sm font-semibold text-brand-green">${c.earned}</div>
                          {c.pending > 0 && <div className="font-mono text-xs text-brand-amber">${c.pending} pending</div>}
                        </div>
                      </div>
                    </Card>
                  ))}
                </div>
              </div>
            )}

            {submissions.length === 0 ? (
              <Card className="text-center py-12">
                <div className="text-3xl mb-3">&#x1F4B0;</div>
                <div className="text-sm font-bold mb-1">No submissions yet</div>
                <div className="text-xs text-brand-dim mb-3">Apply to campaigns and submit proof to start earning</div>
                <Button size="sm" onClick={handleGoToDiscover}>Discover Campaigns &rarr;</Button>
              </Card>
            ) : (
              <div className="space-y-3">
                {submissions.map((sub) => (
                  <Card key={sub.id}>
                    <div className="flex items-center justify-between">
                      <div>
                        <div className="text-sm font-bold text-brand-text">{sub.campaignName}</div>
                        <div className="text-xs text-brand-muted">{sub.businessName} &middot; {sub.submittedAt}</div>
                        <a href={sub.proofUrl} target="_blank" rel="noopener noreferrer" className="text-xs text-brand-cyan hover:underline mt-1 block">
                          View Proof &rarr;
                        </a>
                      </div>
                      <div className="text-right">
                        <div className="font-mono text-sm font-semibold text-brand-green">${sub.perkValue || 0}</div>
                        <Badge color={sub.status === "approved" ? "#34D399" : sub.status === "rejected" ? "#EF4444" : "#FBBF24"}>
                          {sub.status}
                        </Badge>
                        {sub.status === "rejected" && !disputeSubmitted.has(sub.id) && disputeId !== sub.id && (
                          <button
                            type="button"
                            aria-expanded={false}
                            onClick={() => { setDisputeId(sub.id); setDisputeReason(""); }}
                            className="mt-1 text-xs text-brand-amber hover:text-brand-amber/80 transition-colors block ml-auto"
                          >
                            Dispute
                          </button>
                        )}
                        {disputeSubmitted.has(sub.id) && (
                          <span className="mt-1 text-xs text-brand-dim block">Dispute sent</span>
                        )}
                      </div>
                    </div>
                    {/* Inline dispute form */}
                    {disputeId === sub.id && (
                      <div className="mt-3 pt-3 border-t border-brand-border animate-fade-up">
                        <label htmlFor="dispute-reason" className="block text-xs font-semibold text-brand-dim mb-1">Reason for dispute</label>
                        <textarea
                          id="dispute-reason"
                          value={disputeReason}
                          onChange={handleDisputeReasonChange}
                          rows={2}
                          required
                          placeholder="Explain why you think this rejection was incorrect..."
                          className="w-full px-3 py-2 rounded-md border border-brand-border bg-brand-bg text-brand-text text-xs outline-none focus:border-brand-cyan transition-colors resize-none"
                        />
                        <div className="flex gap-2 mt-2">
                          <Button size="sm" disabled={!disputeReason.trim()} onClick={() => handleSubmitDispute(sub.id)}>
                            Submit Dispute
                          </Button>
                          <Button variant="ghost" size="sm" onClick={handleCancelDispute}>
                            Cancel
                          </Button>
                        </div>
                      </div>
                    )}
                  </Card>
                ))}
              </div>
            )}
          </div>
          )}
          </SectionErrorBoundary>
        )}

        {page === "wallet" && (
          <SectionErrorBoundary section="Wallet">
            <PerkWallet influencerId={influencer.id} influencerName={influencer.displayName} />
          </SectionErrorBoundary>
        )}

        {page === "profile" && (
          <SectionErrorBoundary section="Profile">
          <div className="animate-fade-up">
            <div className="flex items-center justify-between mb-6">
              <div>
                <h1 className="font-heading text-2xl italic mb-1 sm:text-3xl">Your Profile</h1>
                <p className="text-sm text-brand-dim">Manage your creator profile and rate card</p>
              </div>
              <Button size="sm" variant="ghost" onClick={editingProfile ? handleCancelEditProfile : handleStartEditProfile} aria-expanded={editingProfile}>
                {editingProfile ? "Cancel Editing" : "Edit Profile"}
              </Button>
            </div>

            {profileSaved && (
              <div className="bg-brand-green/10 border border-brand-green/30 rounded-lg px-4 py-2.5 text-sm text-brand-green font-medium mb-4" role="status" aria-live="polite">
                Profile updated successfully.
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <Card>
                <div className="text-xs font-bold mb-3">Profile Info</div>
                <div className="text-3xl mb-3">{influencer.avatar}</div>
                <div className="text-sm font-bold">{influencer.displayName}</div>

                {editingProfile ? (
                  <div className="mt-3 space-y-3">
                    <div>
                      <label htmlFor="edit-bio" className="block text-xs font-semibold text-brand-dim mb-1">Bio</label>
                      <textarea
                        id="edit-bio"
                        value={editBio}
                        onChange={(e) => setEditBio(e.target.value)}
                        rows={3}
                        placeholder="Tell businesses about yourself..."
                        className="w-full px-3 py-2 rounded-md border border-brand-border bg-brand-bg text-brand-text text-xs outline-none focus:border-brand-cyan transition-colors resize-none"
                      />
                    </div>
                    <div>
                      <label htmlFor="edit-location" className="block text-xs font-semibold text-brand-dim mb-1">Location</label>
                      <input
                        id="edit-location"
                        type="text"
                        value={editLocation}
                        onChange={(e) => setEditLocation(e.target.value)}
                        placeholder="City, State"
                        className="w-full px-3 py-2 rounded-md border border-brand-border bg-brand-bg text-brand-text text-xs outline-none focus:border-brand-cyan transition-colors"
                      />
                    </div>
                    <div className="flex gap-2">
                      <Button size="sm" onClick={handleSaveProfile}>
                        Save Changes
                      </Button>
                      <Button variant="ghost" size="sm" onClick={handleCancelEditProfile}>
                        Cancel
                      </Button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="text-xs text-brand-dim mt-1">{influencer.bio || "No bio yet"}</div>
                    <div className="mt-3">
                      <Badge color={TIER_COLORS[influencer.tier]}>{influencer.tier} tier</Badge>
                    </div>
                    <div className="flex gap-1 flex-wrap mt-3">
                      {influencer.niches.map((n) => (
                        <Badge key={n} color="muted">{n}</Badge>
                      ))}
                    </div>
                  </>
                )}
              </Card>
              <Card>
                <div className="text-xs font-bold mb-3">Stats</div>
                <div className="space-y-3">
                  <div className="flex justify-between text-xs">
                    <span className="text-brand-dim">Followers</span>
                    <span className="font-mono text-brand-text">{formatNumber(influencer.followerCount)}</span>
                  </div>
                  <div className="flex justify-between text-xs">
                    <span className="text-brand-dim">Engagement Rate</span>
                    <span className="font-mono text-brand-text">{influencer.engagementRate}%</span>
                  </div>
                  <div className="flex justify-between text-xs">
                    <span className="text-brand-dim">Location</span>
                    <span className="font-mono text-brand-text">{influencer.location || "Not set"}</span>
                  </div>
                  <div className="flex justify-between text-xs">
                    <span className="text-brand-dim">Platforms</span>
                    <span className="font-mono text-brand-text">{influencer.platforms.length}</span>
                  </div>
                </div>
              </Card>
            </div>
          </div>
          </SectionErrorBoundary>
        )}
      </div>

      {/* Submission Modal */}
      {showSubmitModal && (
        <SubmissionModal
          campaign={showSubmitModal}
          onSubmit={(proofUrl, proofType, notes, actionId) =>
            handleSubmitProof(withChosenAction(showSubmitModal, actionId), proofUrl, proofType, notes)
          }
          onClose={handleCloseSubmitModal}
          submitError={dialogError}
        />
      )}
    </div>
  );
}

"use client";

import React, { useState, useCallback } from "react";
import { Button } from "@/components/ui/button";
import { type MarketplaceCampaign, perkLabel } from "@/components/influencer/marketplace-utils";

export function SubmissionModal({
  campaign,
  onSubmit,
  onClose,
  submitError = null,
}: {
  campaign: MarketplaceCampaign;
  /** `actionId` is the campaign action the influencer says the proof is for. */
  onSubmit: (proofUrl: string, proofType: string, notes: string, actionId: string) => void;
  onClose: () => void;
  /**
   * Why the last try was not submitted: the server's reason, or that no
   * answer came. The dialog stays open with what was typed, so the next try
   * needs no retyping.
   */
  submitError?: string | null;
}) {
  const [actionId, setActionId] = useState(campaign.actionId);
  const [proofUrl, setProofUrl] = useState("");
  const [proofType, setProofType] = useState("url");
  const [notes, setNotes] = useState("");
  const [error, setError] = useState("");

  const handleSubmit = useCallback(() => {
    if (!proofUrl.trim()) {
      setError("Please provide a proof URL.");
      return;
    }
    onSubmit(proofUrl, proofType, notes, actionId);
  }, [proofUrl, proofType, notes, actionId, onSubmit]);

  const handleActionChange = useCallback((e: React.ChangeEvent<HTMLSelectElement>) => {
    setActionId(e.target.value);
  }, []);

  const chosen = campaign.actions.find((a) => a.id === actionId) ?? campaign.actions[0];

  const handleProofUrlChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    setProofUrl(e.target.value);
    setError("");
  }, []);

  const handleProofTypeChange = useCallback((e: React.ChangeEvent<HTMLSelectElement>) => {
    setProofType(e.target.value);
  }, []);

  const handleNotesChange = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setNotes(e.target.value);
  }, []);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="Submit proof">
      <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={onClose} />
      <div className="relative w-full max-w-lg bg-brand-surface border border-brand-border rounded-xl p-6 animate-fade-up">
        <button
          onClick={onClose}
          className="absolute top-4 right-4 w-8 h-8 flex items-center justify-center rounded-md text-brand-muted hover:text-brand-text hover:bg-brand-elevated transition-colors text-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-cyan/40"
          aria-label="Close modal"
        >
          &times;
        </button>
        <h2 className="text-lg font-bold text-brand-text mb-1">Submit Proof</h2>
        <p className="text-xs text-brand-dim mb-4">
          {chosen.platformIcon} {campaign.campaignName}
          {campaign.businessName && <> &middot; {campaign.businessName}</>}
        </p>

        <div className="bg-brand-elevated/50 rounded-lg p-3 mb-4">
          <div className="text-xs text-brand-muted mb-1">
            {campaign.actions.length > 1 ? "Complete one of these actions" : "Complete this action"}
          </div>
          <div className="flex gap-2 flex-wrap">
            {campaign.actions.map((a) => (
              <span key={a.id} className="px-2 py-0.5 rounded bg-brand-cyan/10 text-brand-cyan text-3xs font-semibold">{a.label}</span>
            ))}
          </div>
          <div className="text-xs text-brand-green mt-2 font-semibold">
            Perk: {perkLabel(campaign)}
          </div>
        </div>

        <div className="space-y-3 mb-4">
          <div>
            <label htmlFor="proof-action" className="block text-xs font-semibold text-brand-dim mb-1">Action you completed</label>
            <select
              id="proof-action"
              value={actionId}
              onChange={handleActionChange}
              className="w-full px-3 py-2 rounded-md border border-brand-border bg-brand-bg text-brand-text text-sm font-body outline-none focus:border-brand-cyan/50 focus:ring-2 focus:ring-brand-cyan/40 cursor-pointer appearance-none"
            >
              {campaign.actions.map((a) => (
                <option key={a.id} value={a.id}>{a.label}</option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="proof-url" className="block text-xs font-semibold text-brand-dim mb-1">Proof URL</label>
            <input
              id="proof-url"
              type="url"
              placeholder="https://instagram.com/p/..."
              value={proofUrl}
              onChange={handleProofUrlChange}
              required
              className="w-full px-3 py-2 rounded-md border border-brand-border bg-brand-bg text-brand-text text-sm font-body outline-none focus:border-brand-cyan/50 focus:ring-2 focus:ring-brand-cyan/40 transition-all"
            />
          </div>
          <div>
            <label htmlFor="proof-type" className="block text-xs font-semibold text-brand-dim mb-1">Proof Type</label>
            <select
              id="proof-type"
              value={proofType}
              onChange={handleProofTypeChange}
              className="w-full px-3 py-2 rounded-md border border-brand-border bg-brand-bg text-brand-text text-sm font-body outline-none focus:border-brand-cyan/50 focus:ring-2 focus:ring-brand-cyan/40 cursor-pointer appearance-none"
            >
              <option value="url">URL</option>
              <option value="screenshot">Screenshot</option>
            </select>
          </div>
          <div>
            <label htmlFor="proof-notes" className="block text-xs font-semibold text-brand-dim mb-1">Notes (optional)</label>
            <textarea
              id="proof-notes"
              placeholder="Any additional context about your submission..."
              value={notes}
              onChange={handleNotesChange}
              rows={3}
              className="w-full px-3 py-2 rounded-md border border-brand-border bg-brand-bg text-brand-text text-sm font-body outline-none focus:border-brand-cyan/50 focus:ring-2 focus:ring-brand-cyan/40 transition-all resize-none"
            />
          </div>
        </div>

        {(error || submitError) && (
          <div className="text-xs text-brand-red mb-3" role="alert" aria-live="polite">
            {error || `Not submitted. ${submitError}`}
          </div>
        )}

        <div className="flex gap-3">
          <Button fullWidth onClick={handleSubmit}>
            Submit Proof
          </Button>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
        </div>
      </div>
    </div>
  );
}

"use client";

import { useState, useEffect } from "react";

interface ShareCampaignProps {
  campaignId: string;
}

/**
 * Asks a customer to share the campaign (copy link, text, email, X).
 *
 * It promises nothing for sharing. Approval pays the campaign's base perk,
 * and nothing counts shares, so an earlier "share with 3 friends to unlock a
 * bigger perk" version told customers about an upgrade that never came.
 */
export function ShareCampaign({ campaignId }: ShareCampaignProps) {
  const [shareUrl, setShareUrl] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    setShareUrl(`${window.location.origin}/c/${campaignId}`);
  }, [campaignId]);

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard API blocked: nothing to confirm.
    }
  }

  function shareViaSms() {
    const body = encodeURIComponent(
      `Hey — there's a perk you can claim here: ${shareUrl}`,
    );
    window.location.href = `sms:?body=${body}`;
  }

  function shareViaEmail() {
    const subject = encodeURIComponent("A perk worth claiming");
    const body = encodeURIComponent(
      `I'm using Social Perks to claim this: ${shareUrl}`,
    );
    window.location.href = `mailto:?subject=${subject}&body=${body}`;
  }

  function shareViaTwitter() {
    const text = encodeURIComponent(
      `Claiming a perk on @socialperks — ${shareUrl}`,
    );
    window.open(`https://twitter.com/intent/tweet?text=${text}`, "_blank");
  }

  return (
    <section
      aria-labelledby="share-campaign-heading"
      className="mt-8 rounded-2xl border border-brand-cyan/30 bg-brand-cyan/5 p-5 sm:p-6"
    >
      <p
        id="share-campaign-heading"
        className="font-mono text-[11px] uppercase tracking-[0.15em] text-brand-cyan"
      >
        Share this perk
      </p>

      <h3 className="mt-3 font-heading text-xl italic text-brand-white sm:text-2xl">
        Know someone who&apos;d want this?
      </h3>
      <p className="mt-2 text-sm text-brand-dim">
        Send them the link so they can claim it too.
      </p>

      {/* Share buttons */}
      <div className="mt-5 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={copyLink}
          className="rounded-xl border border-brand-border bg-brand-surface px-4 py-2 text-sm font-medium text-brand-text transition-colors hover:bg-brand-elevated"
        >
          {copied ? "✓ Link copied" : "📋 Copy link"}
        </button>
        <button
          type="button"
          onClick={shareViaSms}
          className="rounded-xl border border-brand-border bg-brand-surface px-4 py-2 text-sm font-medium text-brand-text transition-colors hover:bg-brand-elevated"
        >
          💬 Text
        </button>
        <button
          type="button"
          onClick={shareViaEmail}
          className="rounded-xl border border-brand-border bg-brand-surface px-4 py-2 text-sm font-medium text-brand-text transition-colors hover:bg-brand-elevated"
        >
          ✉️ Email
        </button>
        <button
          type="button"
          onClick={shareViaTwitter}
          className="rounded-xl border border-brand-border bg-brand-surface px-4 py-2 text-sm font-medium text-brand-text transition-colors hover:bg-brand-elevated"
        >
          𝕏 Tweet
        </button>
      </div>
    </section>
  );
}

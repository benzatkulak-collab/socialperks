/**
 * ResendEmailProvider gives up on a send that takes too long, and assertSent
 * turns a refused send into an error a caller's catch reports.
 *
 * Routes now await their emails before they answer (on Netlify, work left
 * running after the answer can be cut off when the function is frozen). A
 * fetch with no time limit could then hold a route until the function's own
 * 10 s limit. All values here are made up.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ResendEmailProvider, SEND_TIMEOUT_MS, assertSent } from "@/lib/email";

const MESSAGE = {
  to: "owner.madeup@example.test",
  subject: "Made-up subject",
  html: "<p>Made-up</p>",
  text: "Made-up",
};

/** A fetch that answers only when its request is aborted, as a hung connection does. */
function hangingFetch() {
  return vi.fn(
    (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")));
      }),
  );
}

describe("ResendEmailProvider's time limit", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("is 5 seconds, half a Netlify function's 10", () => {
    expect(SEND_TIMEOUT_MS).toBe(5000);
  });

  it("gives up on a send that has not answered in time, and answers it as not sent", async () => {
    const fetch = hangingFetch();
    vi.stubGlobal("fetch", fetch);
    let settled = false;
    const sending = new ResendEmailProvider("re_madeup_key").send(MESSAGE).finally(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS - 1);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(sending).resolves.toEqual({
      success: false,
      messageId: "",
      error: `Resend timed out after ${SEND_TIMEOUT_MS} ms`,
    });
    expect(fetch).toHaveBeenCalledWith(
      "https://api.resend.com/emails",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("a send that answers in time leaves no timer behind", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ id: "email_madeup" }), { status: 200 })),
    );

    await expect(new ResendEmailProvider("re_madeup_key").send(MESSAGE)).resolves.toEqual({
      success: true,
      messageId: "email_madeup",
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a send the provider refuses leaves no timer behind either", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ message: "Made-up refusal" }), { status: 422 })),
    );

    await expect(new ResendEmailProvider("re_madeup_key").send(MESSAGE)).resolves.toEqual({
      success: false,
      messageId: "",
      error: "Resend API error: HTTP 422: Made-up refusal",
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("assertSent", () => {
  it("throws a refused send's error, so the caller's catch reports it", () => {
    expect(() =>
      assertSent({ success: false, messageId: "", error: "Resend API error: HTTP 422" }, "The welcome email"),
    ).toThrow("The welcome email was not sent: Resend API error: HTTP 422");
  });

  it("names the refusal when the provider gave no reason", () => {
    expect(() => assertSent({ success: false, messageId: "" }, "The welcome email")).toThrow(
      "The welcome email was not sent: the email provider refused it",
    );
  });

  it("lets a send that went through pass", () => {
    expect(() => assertSent({ success: true, messageId: "email_madeup" }, "The welcome email")).not.toThrow();
  });
});

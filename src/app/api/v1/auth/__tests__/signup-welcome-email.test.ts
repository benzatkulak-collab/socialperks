/**
 * Sign-up's welcome email: a send the provider refuses is reported, and the
 * sign-up still succeeds.
 *
 * The send was awaited, but only a thrown error was logged. A provider answers
 * a refusal (an HTTP error, a timeout, no API key) with success: false and
 * never throws, so every refused welcome email went unnoticed. No database:
 * sign-up keeps the account in memory. All values here are made up.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/monitoring", () => ({ captureError: vi.fn() }));

import { POST } from "../route";
import { emailProvider } from "@/lib/email";
import { captureError } from "@/lib/monitoring";

let n = 0;

function signup(): { req: NextRequest; email: string } {
  n += 1;
  const email = `newcomer.${process.pid}.${n}@example.test`;
  const req = new NextRequest("http://localhost/api/v1/auth", {
    method: "POST",
    headers: { "content-type": "application/json", "x-nf-client-connection-ip": `10.9.4.${n}` },
    body: JSON.stringify({ action: "signup", email, password: "made-up-password-1", name: "Made-up Newcomer" }),
  });
  return { req, email };
}

beforeEach(() => {
  vi.mocked(captureError).mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("sign-up's welcome email", () => {
  it("is sent to the new account, and nothing is reported", async () => {
    const send = vi.spyOn(emailProvider, "send").mockResolvedValue({ success: true, messageId: "msg_madeup" });
    const { req, email } = signup();

    const res = await POST(req);

    expect(res.status).toBe(201);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: email }));
    expect(captureError).not.toHaveBeenCalled();
  });

  it("a send the provider refuses is reported, and the sign-up still succeeds", async () => {
    vi.spyOn(emailProvider, "send").mockResolvedValue({
      success: false,
      messageId: "",
      error: "Resend API error: HTTP 422",
    });
    const { req } = signup();

    const res = await POST(req);

    expect(res.status).toBe(201);
    const { data } = await res.json();
    expect(captureError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("HTTP 422") }),
      { source: "auth.signup.welcome_email", userId: data.user.id },
    );
  });
});

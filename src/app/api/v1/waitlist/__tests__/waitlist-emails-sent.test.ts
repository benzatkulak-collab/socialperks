/**
 * POST /api/v1/waitlist sends its two emails (the visitor's confirmation and
 * the admin notice) before it answers, and reports one that is not sent.
 *
 * The route started both sends and answered without waiting. On Netlify,
 * work left running after the answer can be cut off when the function is
 * frozen, and a send the provider refused (it answers success: false, never
 * throws) was not even logged. No database: the list is kept in memory. All
 * addresses here are made up.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const { send, captureError } = vi.hoisted(() => ({
  send: vi.fn(async (_message: { to: string; subject: string }) => ({ success: true, messageId: "msg_madeup" }) as {
    success: boolean;
    messageId: string;
    error?: string;
  }),
  captureError: vi.fn(),
}));

vi.mock("@/lib/email", async (importOriginal) => {
  class FakeProvider {
    send(message: { to: string; subject: string }) {
      return send(message);
    }
  }
  return {
    ...(await importOriginal<typeof import("@/lib/email")>()),
    ConsoleEmailProvider: FakeProvider,
    ResendEmailProvider: FakeProvider,
  };
});
vi.mock("@/lib/monitoring", () => ({ captureError }));

const ADMIN = "admin.madeup@example.test";
let n = 0;

function signupReq(): { req: NextRequest; email: string } {
  n += 1;
  const email = `visitor.${n}@example.test`;
  const req = new NextRequest("http://localhost/api/v1/waitlist", {
    method: "POST",
    headers: { "content-type": "application/json", "x-nf-client-connection-ip": `10.9.5.${n}` },
    body: JSON.stringify({ email, city: "Made-up City" }),
  });
  return { req, email };
}

const pause = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  send.mockClear();
  captureError.mockClear();
  vi.resetModules();
  vi.stubEnv("WAITLIST_NOTIFY_EMAIL", ADMIN);
});

afterEach(() => {
  vi.unstubAllEnvs();
  send.mockReset();
  send.mockImplementation(async () => ({ success: true, messageId: "msg_madeup" }));
});

describe("POST /api/v1/waitlist sends its emails before it answers", () => {
  it("answers only after both emails are sent", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    send.mockImplementation(async () => {
      await held;
      return { success: true, messageId: "msg_madeup" };
    });
    const { POST } = await import("../route");
    const { req, email } = signupReq();

    let answered = false;
    const pending = POST(req).then((res) => {
      answered = true;
      return res;
    });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    // Both sends have started and are held. Give the route time to answer anyway.
    await pause();
    const answeredBeforeSent = answered;
    release();
    const res = await pending;

    expect(answeredBeforeSent).toBe(false);
    expect(res.status).toBe(201);
    expect(send.mock.calls.map(([m]) => m.to).sort()).toEqual([ADMIN, email].sort());
    expect(captureError).not.toHaveBeenCalled();
  });

  it("an email the provider refuses is reported, and the signup still answers", async () => {
    send.mockImplementation(async (message) =>
      message.to === ADMIN
        ? { success: false, messageId: "", error: "Resend API error: HTTP 422" }
        : { success: false, messageId: "", error: "Resend timed out after 5000 ms" },
    );
    const { POST } = await import("../route");

    const res = await POST(signupReq().req);

    expect(res.status).toBe(201);
    expect(captureError).toHaveBeenCalledTimes(2);
    expect(captureError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("HTTP 422") }),
      { source: "waitlist.admin_notice" },
    );
    expect(captureError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("timed out") }),
      { source: "waitlist.confirm_email" },
    );
  });

  it("a send that throws is reported, and the signup still answers", async () => {
    send.mockImplementation(async (message) => {
      if (message.to === ADMIN) throw new Error("made-up failure");
      return { success: true, messageId: "msg_madeup" };
    });
    const { POST } = await import("../route");

    const res = await POST(signupReq().req);

    expect(res.status).toBe(201);
    expect(captureError).toHaveBeenCalledTimes(1);
    expect(captureError).toHaveBeenCalledWith(expect.objectContaining({ message: "made-up failure" }), {
      source: "waitlist.admin_notice",
    });
  });
});

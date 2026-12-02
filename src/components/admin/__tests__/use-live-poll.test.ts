// @vitest-environment happy-dom
/**
 * Admin pages poll through useLivePoll. Each poll runs a server function,
 * which spends credits on Netlify Free, so a hidden tab must not poll.
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useLivePoll } from "../use-live-poll";

let hidden = false;

beforeEach(() => {
  vi.useFakeTimers();
  hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("polls once per interval while the tab is in view", async () => {
  const fetcher = vi.fn();
  renderHook(() => useLivePoll(fetcher, 60_000));

  await act(async () => {
    vi.advanceTimersByTime(59_999);
  });
  expect(fetcher).not.toHaveBeenCalled();

  await act(async () => {
    vi.advanceTimersByTime(1);
  });
  expect(fetcher).toHaveBeenCalledTimes(1);

  await act(async () => {
    vi.advanceTimersByTime(120_000);
  });
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it("does not poll while the tab is hidden, and picks up again when it is shown", async () => {
  const fetcher = vi.fn();
  renderHook(() => useLivePoll(fetcher, 60_000));

  hidden = true;
  await act(async () => {
    vi.advanceTimersByTime(10 * 60_000);
  });
  expect(fetcher).not.toHaveBeenCalled();

  hidden = false;
  await act(async () => {
    vi.advanceTimersByTime(60_000);
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("stops polling when the page closes", async () => {
  const fetcher = vi.fn();
  const { unmount } = renderHook(() => useLivePoll(fetcher, 60_000));
  unmount();

  await act(async () => {
    vi.advanceTimersByTime(5 * 60_000);
  });
  expect(fetcher).not.toHaveBeenCalled();
});

import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HIDDEN_POLL_INTERVAL_MS, POLL_INTERVAL_MS, usePolling } from "./usePolling.js";

let hidden = false;

function setHidden(value: boolean): void {
  hidden = value;
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  vi.useFakeTimers();
  hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
});

afterEach(() => {
  vi.useRealTimers();
});

/** Lets the pending promise callbacks run without moving the clock. */
const flush = async (): Promise<void> => {
  await act(() => vi.advanceTimersByTimeAsync(0));
};

describe("usePolling", () => {
  it("polls every 2 to 3 seconds, as the demo plan asks", () => {
    expect(POLL_INTERVAL_MS).toBeGreaterThanOrEqual(2_000);
    expect(POLL_INTERVAL_MS).toBeLessThanOrEqual(3_000);
    expect(HIDDEN_POLL_INTERVAL_MS).toBeGreaterThan(POLL_INTERVAL_MS);
  });

  it("shows a new answer within one interval, without anything else happening", async () => {
    let answer = ["p1"];
    const load = vi.fn(() => Promise.resolve(answer));
    const { result } = renderHook(() => usePolling(load));
    await flush();
    expect(result.current.data).toEqual(["p1"]);
    expect(load).toHaveBeenCalledTimes(1);

    answer = ["p2", "p1"];
    await act(() => vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS - 1));
    expect(load).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(load).toHaveBeenCalledTimes(2);
    expect(result.current.data).toEqual(["p2", "p1"]);
    expect(result.current.updatedAt).toBeInstanceOf(Date);
  });

  it("never runs two loads at once: the next one waits for the answer, then a full interval", async () => {
    let finish: (value: string) => void = () => undefined;
    const load = vi.fn(() => new Promise<string>((resolve) => (finish = resolve)));
    renderHook(() => usePolling(load));

    await act(() => vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 5));
    expect(load).toHaveBeenCalledTimes(1);

    await act(async () => {
      finish("done");
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(() => vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS - 1));
    expect(load).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("backs off while the page is hidden and polls at once when it is shown again", async () => {
    const load = vi.fn(() => Promise.resolve("x"));
    renderHook(() => usePolling(load));
    await flush();
    expect(load).toHaveBeenCalledTimes(1);

    await act(async () => {
      setHidden(true);
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(() => vi.advanceTimersByTimeAsync(HIDDEN_POLL_INTERVAL_MS - 1));
    expect(load).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(load).toHaveBeenCalledTimes(2);

    await act(async () => {
      setHidden(false);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(load).toHaveBeenCalledTimes(3);
    await act(() => vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS));
    expect(load).toHaveBeenCalledTimes(4);
  });

  it("keeps the last answer when a poll fails, reports the error, and clears it on the next success", async () => {
    const failure = new Error("down");
    const load = vi.fn<() => Promise<string>>().mockResolvedValueOnce("first").mockRejectedValueOnce(failure).mockResolvedValueOnce("third");
    const { result } = renderHook(() => usePolling(load));
    await flush();
    expect(result.current).toMatchObject({ data: "first", error: null });

    await act(() => vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS));
    expect(result.current).toMatchObject({ data: "first", error: failure });

    await act(() => vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS));
    expect(result.current).toMatchObject({ data: "third", error: null });
  });

  it("does not start a second load when the page is shown again while one is still running", async () => {
    let finish: (value: string) => void = () => undefined;
    const load = vi.fn(() => new Promise<string>((resolve) => (finish = resolve)));
    renderHook(() => usePolling(load));
    expect(load).toHaveBeenCalledTimes(1);

    await act(async () => {
      setHidden(true);
      setHidden(false);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(load).toHaveBeenCalledTimes(1);

    await act(async () => {
      finish("done");
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(() => vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS));
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("does not load again after unmount when the next poll was already scheduled", async () => {
    const load = vi.fn(() => Promise.resolve("x"));
    const { unmount } = renderHook(() => usePolling(load));
    await flush();
    expect(load).toHaveBeenCalledTimes(1);

    unmount();
    await act(() => vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3));
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("stops polling and drops a late answer after unmount", async () => {
    let finish: (value: string) => void = () => undefined;
    const load = vi.fn(() => new Promise<string>((resolve) => (finish = resolve)));
    const { result, unmount } = renderHook(() => usePolling(load));
    unmount();

    await act(async () => {
      finish("late");
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3);
    });
    expect(load).toHaveBeenCalledTimes(1);
    expect(result.current.data).toBeNull();
    setHidden(false);
    expect(load).toHaveBeenCalledTimes(1);
  });
});

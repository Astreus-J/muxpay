import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { FeedStatus } from "./FeedStatus.js";
import { POLL_INTERVAL_MS } from "./usePolling.js";

describe("FeedStatus", () => {
  it("says it is loading until the first answer", () => {
    render(<FeedStatus updatedAt={null} error={null} />);

    expect(screen.getByRole("status").textContent).toBe("Loading…");
  });

  it("says how often it refreshes, in seconds, once an answer is there", () => {
    render(<FeedStatus updatedAt={new Date("2026-12-24T12:00:00.000Z")} error={null} />);

    expect(screen.getByRole("status").textContent).toContain(`refreshes every ${POLL_INTERVAL_MS / 1000} s`);
  });

  it("says the last poll failed, that the last answer is kept and that it retries", () => {
    render(<FeedStatus updatedAt={new Date()} error={new Error("The API is down.")} />);

    const text = screen.getByRole("status").textContent ?? "";
    expect(text).toContain("Could not refresh");
    expect(text).toContain("Showing the last answer; retrying.");
    expect(text).not.toContain("refreshes every");
  });
});

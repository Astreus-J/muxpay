import { useEffect, useRef, useState } from "react";

/** The demo plan asks for 2 to 3 seconds; 3 keeps two keyed requests a poll well under the per-key limit. */
export const POLL_INTERVAL_MS = 3_000;
/** While the tab is hidden nobody is watching: back off instead of spending the key's rate limit. */
export const HIDDEN_POLL_INTERVAL_MS = 30_000;

export interface PollState<T> {
  /** The last successful answer; kept when a later poll fails, so the feed does not blank out. */
  readonly data: T | null;
  /** The error of the last poll, or null when it succeeded. */
  readonly error: unknown;
  readonly updatedAt: Date | null;
}

interface PollOptions {
  readonly intervalMs?: number;
  readonly hiddenIntervalMs?: number;
}

/**
 * Calls `load` now and then again after each answer: never two at once, every `intervalMs` while the
 * page is visible and every `hiddenIntervalMs` while it is hidden, and at once when it becomes visible
 * again. Stops on unmount; an answer that arrives after that is dropped.
 */
export function usePolling<T>(load: () => Promise<T>, options: PollOptions = {}): PollState<T> {
  const intervalMs = options.intervalMs ?? POLL_INTERVAL_MS;
  const hiddenIntervalMs = options.hiddenIntervalMs ?? HIDDEN_POLL_INTERVAL_MS;
  const [state, setState] = useState<PollState<T>>({ data: null, error: null, updatedAt: null });
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    let active = true;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedule = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => void poll(), document.hidden ? hiddenIntervalMs : intervalMs);
    };

    const poll = async (): Promise<void> => {
      if (inFlight) return;
      inFlight = true;
      clearTimeout(timer);
      try {
        const data = await loadRef.current();
        if (active) setState({ data, error: null, updatedAt: new Date() });
      } catch (error) {
        if (active) setState((previous) => ({ ...previous, error }));
      } finally {
        inFlight = false;
        if (active) schedule();
      }
    };

    const onVisibilityChange = (): void => {
      if (document.hidden) schedule();
      else void poll();
    };

    void poll();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      active = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [intervalMs, hiddenIntervalMs]);

  return state;
}

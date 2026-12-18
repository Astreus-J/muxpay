/**
 * An error the loop cannot get past by retrying. The loop ends, the process exits non-zero, and whatever supervises it
 * (compose, systemd) starts it again: a fresh start takes the lock and reads the cursor anew, which is the one safe
 * way to continue after one of these.
 */
export class IndexerFatalError extends Error {
  override readonly name: string = "IndexerFatalError";
}

/** The connection that held the stream lock is gone, so another instance may be writing the stream. */
export class StreamLockLostError extends IndexerFatalError {
  override readonly name = "StreamLockLostError";

  constructor(readonly streamKey: string) {
    super("The connection holding the stream lock was lost; another instance may be processing this stream.");
  }
}

/**
 * The stored cursor is not the one this page was read from: someone else moved it. With the lock held that cannot
 * happen, so it is the second line of defence against a lock that was lost without this process noticing.
 */
export class CursorConflictError extends IndexerFatalError {
  override readonly name = "CursorConflictError";

  constructor(
    readonly streamKey: string,
    readonly expected: string | null,
  ) {
    super("The stored cursor is not the one this page was read from; another writer moved it.");
  }
}

/** Waiting for the stream lock ended because the loop was asked to stop. Not a failure. */
export class StreamLockAbortedError extends Error {
  override readonly name = "StreamLockAbortedError";

  constructor() {
    super("Stopped while waiting for the stream lock.");
  }
}

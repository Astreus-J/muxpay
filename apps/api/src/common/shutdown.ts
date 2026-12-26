import { Injectable } from "@nestjs/common";

export interface ShutdownRequest {
  reason: string;
  /** What the process should exit with once the application is closed. */
  exitCode: number;
}

/**
 * How a long-running part of a process (the indexer loop, later the worker) asks the whole process to stop. The
 * entry point waits for a signal or for this, closes the application so connections close in order, and then exits
 * with the requested code.
 */
@Injectable()
export class ShutdownController {
  private resolveRequested: (request: ShutdownRequest) => void = () => undefined;
  /** Resolves, once, with the first request. */
  readonly requested = new Promise<ShutdownRequest>((resolve) => {
    this.resolveRequested = resolve;
  });

  request(reason: string, exitCode = 0): void {
    this.resolveRequested({ reason, exitCode });
  }
}

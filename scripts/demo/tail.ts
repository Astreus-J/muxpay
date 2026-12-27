import type { MuxPay } from "@muxpay/sdk";
import { AuthenticationError, PermissionError } from "@muxpay/sdk";
import { EXPLORER, formatAmount } from "./scenario.ts";
import type { Log } from "./scenario.ts";

/** The fields of a payment that the feed prints (the API's payment object, docs/api/README.md). */
export interface FeedPayment {
  readonly id: string;
  readonly status: string;
  readonly customerId: string | null;
  readonly assetId: string;
  readonly amount: string;
  readonly txHash: string;
  readonly ledger: number;
  readonly occurredAt: string;
}

export interface TailDeps {
  readonly mux: MuxPay;
  readonly out: Log;
  readonly err: Log;
  readonly sleep: (ms: number) => Promise<void>;
  /** The clock of the printout, in milliseconds. */
  readonly now: () => number;
}

export interface TailOptions {
  readonly intervalMs: number;
  /** How many of the payments that already exist are shown before the feed starts waiting for new ones. */
  readonly history: number;
  /** Print what is there and stop, instead of waiting for more. */
  readonly once: boolean;
  /** Stops the feed (Ctrl-C). */
  readonly signal?: AbortSignal;
  /** For tests: stop after this many polls. */
  readonly maxPolls?: number;
}

export interface TailResult {
  /** Lines printed for a payment that appeared, and for a payment that changed status. */
  readonly appeared: number;
  readonly changed: number;
}

/** Hours, minutes and seconds in UTC: the same clock as the `occurredAt` the API returns. */
export function clock(ms: number): string {
  return new Date(ms).toISOString().slice(11, 19);
}

function shortHash(hash: string): string {
  return `${hash.slice(0, 8)}…${hash.slice(-4)}`;
}

export interface Lookups {
  customer(id: string): string;
  asset(id: string): string;
}

/** The two lines of a payment: what happened, then where to check it on chain. */
export function renderPayment(payment: FeedPayment, kind: "new" | "update", at: number, lookups: Lookups): string[] {
  const who = payment.customerId === null ? "(no customer)" : lookups.customer(payment.customerId);
  const code = lookups.asset(payment.assetId);
  const mark = kind === "new" ? "NEW   " : "UPDATE";
  return [
    `${clock(at)}  ${mark} ${payment.status.padEnd(12)} ${formatAmount(payment.amount).padStart(8)} ${code}  ${who.padEnd(14)} ledger ${payment.ledger}  tx ${shortHash(payment.txHash)}`,
    `          ${EXPLORER}/tx/${payment.txHash}`,
  ];
}

/** Names of customers and codes of assets, read once and refreshed when one that is not known turns up. */
class NameCache implements Lookups {
  private readonly customers = new Map<string, string>();
  private readonly assets = new Map<string, string>();

  private readonly mux: MuxPay;

  constructor(mux: MuxPay) {
    this.mux = mux;
  }

  customer(id: string): string {
    return this.customers.get(id) ?? `${id.slice(0, 8)}…`;
  }

  asset(id: string): string {
    return this.assets.get(id) ?? `${id.slice(0, 8)}…`;
  }

  /** Looks up what the given payments mention and the cache lacks. Never throws: a name is a nicety. */
  async learn(payments: readonly FeedPayment[]): Promise<void> {
    for (const payment of payments) {
      if (payment.customerId !== null && !this.customers.has(payment.customerId)) {
        try {
          const customer = await this.mux.customers.get(payment.customerId);
          this.customers.set(payment.customerId, customer.name ?? customer.externalId ?? payment.customerId.slice(0, 8));
        } catch {
          /* printed by id */
        }
      }
      if (!this.assets.has(payment.assetId)) {
        try {
          for await (const asset of this.mux.assets.list({ limit: 100 })) this.assets.set(asset.id, asset.code);
        } catch {
          /* printed by id */
        }
      }
    }
  }
}

/** A problem that retrying will not fix: the key is wrong or lacks the `read` scope. */
function isFatal(error: unknown): boolean {
  return error instanceof AuthenticationError || error instanceof PermissionError;
}

/**
 * Prints the tenant's payments as they arrive, by polling `GET /v1/payments` through the SDK (issue DM-05).
 *
 * The API lists oldest first with a cursor and has no "since" filter, so the feed keeps the cursor of the last page
 * it read, reads from there on every poll, and tells a payment it has seen from a new one by id. A payment that
 * changes status (an unattributed one that is assigned or reversed) is printed again as an update when it is on the
 * pages read; one far behind the last page is not looked at again.
 */
export async function tailPayments(deps: TailDeps, options: TailOptions): Promise<TailResult> {
  const names = new NameCache(deps.mux);
  const seen = new Map<string, string>();
  let cursor: string | undefined;
  let first = true;
  let appeared = 0;
  let changed = 0;
  let polls = 0;
  let failing = false;

  while (options.signal?.aborted !== true) {
    try {
      const batch: FeedPayment[] = [];
      let request = cursor;
      for (;;) {
        const page = await deps.mux.payments.list({ limit: 100 }).page(request === undefined ? {} : { cursor: request });
        batch.push(...page.data);
        if (page.nextCursor === null) break;
        request = page.nextCursor;
      }
      cursor = request;
      if (failing) deps.out(`${clock(deps.now())}  the API answers again`);
      failing = false;

      const fresh = batch.filter((payment) => !seen.has(payment.id));
      const updates = batch.filter((payment) => seen.has(payment.id) && seen.get(payment.id) !== payment.status);
      const shown = first ? fresh.slice(Math.max(0, fresh.length - options.history)) : fresh;
      await names.learn([...shown, ...updates]);
      if (first && fresh.length > shown.length) deps.out(`${fresh.length - shown.length} earlier payments are not shown (--history ${options.history}).`);
      for (const payment of shown) {
        for (const line of renderPayment(payment, "new", deps.now(), names)) deps.out(line);
        appeared += 1;
      }
      for (const payment of updates) {
        for (const line of renderPayment(payment, "update", deps.now(), names)) deps.out(line);
        changed += 1;
      }
      for (const payment of batch) seen.set(payment.id, payment.status);
      if (first) deps.out(`Waiting for new payments (every ${options.intervalMs / 1000} s). Ctrl-C stops.`);
      first = false;
    } catch (error) {
      if (isFatal(error)) throw error;
      if (!failing) deps.err(`${clock(deps.now())}  the API did not answer (${error instanceof Error ? error.message : String(error)}); trying again`);
      failing = true;
    }

    polls += 1;
    if (options.once && failing) throw new Error("The API did not answer, so there is nothing to show.");
    if (options.once || (options.maxPolls !== undefined && polls >= options.maxPolls)) break;
    await deps.sleep(options.intervalMs);
  }
  return { appeared, changed };
}

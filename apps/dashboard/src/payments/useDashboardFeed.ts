import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DashboardApi } from "../api/client.js";
import type { Asset, Network, Payment, ReadyHealth } from "../api/types.js";
import { usePolling, type PollState } from "./usePolling.js";

/** Page size of each read; the first poll walks every page. */
export const FEED_PAGE_LIMIT = 100;

export interface FeedSnapshot {
  /** Every payment seen since the page opened, newest first. */
  readonly payments: readonly Payment[];
  readonly unattributedCount: number;
  /** Null when the health probe could not be read: the lag card says so instead of failing the feed. */
  readonly health: ReadyHealth | null;
}

export interface Lookups {
  readonly assets: ReadonlyMap<string, Asset>;
  readonly networks: ReadonlyMap<string, Network>;
}

const NO_LOOKUPS: Lookups = { assets: new Map(), networks: new Map() };

const time = (iso: string): number => Date.parse(iso);

/**
 * The payments seen so far. The API lists payments oldest first, so the first poll walks every page and each later
 * one asks only from the newest `occurredAt` seen (inclusive), skipping the ids it holds. A payment whose status
 * changes after it was read keeps the status it was read with until the page is opened again.
 */
export class PaymentHistory {
  readonly #api: DashboardApi;
  readonly #byId = new Map<string, Payment>();
  #newest: string | undefined;

  constructor(api: DashboardApi) {
    this.#api = api;
  }

  /** Reads what is new and returns every payment held, newest first. */
  async poll(): Promise<Payment[]> {
    let cursor: string | undefined;
    const added: Payment[] = [];
    do {
      const page = await this.#api.listPayments({
        limit: FEED_PAGE_LIMIT,
        ...(this.#newest === undefined ? {} : { from: this.#newest }),
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const payment of page.data) if (!this.#byId.has(payment.id)) added.push(payment);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    for (const payment of added) {
      this.#byId.set(payment.id, payment);
      if (this.#newest === undefined || time(payment.occurredAt) > time(this.#newest)) this.#newest = payment.occurredAt;
    }
    return [...this.#byId.values()].sort((a, b) => time(b.occurredAt) - time(a.occurredAt) || (a.id < b.id ? 1 : -1));
  }
}

/** Payments and the indexer health, read together on every poll. */
export function useDashboardFeed(api: DashboardApi): PollState<FeedSnapshot> {
  const history = useMemo(() => new PaymentHistory(api), [api]);
  const load = useCallback(async (): Promise<FeedSnapshot> => {
    const [payments, health] = await Promise.all([history.poll(), api.readHealth().catch(() => null)]);
    return { payments, unattributedCount: payments.filter((payment) => payment.status === "unattributed").length, health };
  }, [api, history]);
  return usePolling(load);
}

/**
 * Assets and vaults change rarely, so they are read once per page: they give each amount its code and
 * decimals and each payment the network of its explorer link. Until they arrive, or if they fail,
 * amounts show in base units and links are left out rather than guessed.
 */
export function useLookups(api: DashboardApi): Lookups {
  const [lookups, setLookups] = useState<Lookups>(NO_LOOKUPS);
  useEffect(() => {
    let active = true;
    void Promise.all([api.listAssets(), api.listVaults()])
      .then(([assets, vaults]) => {
        if (!active) return;
        setLookups({
          assets: new Map(assets.data.map((asset) => [asset.id, asset])),
          networks: new Map(vaults.data.map((vault) => [vault.id, vault.network])),
        });
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [api]);
  return lookups;
}

/**
 * Ids that were not in the previous answer: what arrived since the last poll. Empty on the first
 * answer, so the page does not open with every row marked new.
 */
export function useNewIds(payments: readonly Payment[] | undefined): ReadonlySet<string> {
  const seen = useRef<ReadonlySet<string> | null>(null);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (payments === undefined) return;
    const ids = new Set(payments.map((payment) => payment.id));
    const previous = seen.current;
    seen.current = ids;
    setFresh(previous === null ? new Set() : new Set([...ids].filter((id) => !previous.has(id))));
  }, [payments]);
  return fresh;
}

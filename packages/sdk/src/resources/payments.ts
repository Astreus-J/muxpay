import type { Page, Payment, PaymentFilters, PaymentPostings } from "@muxpay/shared";
import type { HttpClient, Query } from "../http.js";
import { paginated, type PageRequest, type Paginated } from "./pagination.js";

/** Filters and initial page options accepted by `payments.list()`. */
export type ListPaymentsParams = PaymentFilters & PageRequest;

function queryOf(params: ListPaymentsParams, request: PageRequest): Query {
  return {
    customerId: params.customerId,
    status: params.status,
    assetId: params.assetId,
    vaultId: params.vaultId,
    from: params.from,
    to: params.to,
    limit: request.limit,
    cursor: request.cursor,
  };
}

export class PaymentsResource {
  constructor(private readonly http: HttpClient) {}

  /**
   * Lists the caller's payments, oldest first, as a lazy async iterable. Filters travel on every
   * page request. Call `.page()` for one page instead.
   */
  list(params: ListPaymentsParams = {}): Paginated<Payment> {
    const initial: PageRequest = {
      ...(params.limit === undefined ? {} : { limit: params.limit }),
      ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
    };
    return paginated(
      (request) =>
        this.http.request<Page<Payment>>({
          method: "GET",
          path: "/payments",
          query: queryOf(params, request),
        }),
      initial,
    );
  }

  /** Reads one payment of the caller's tenant, with its chain evidence. */
  get(id: string): Promise<Payment> {
    return this.http.request<Payment>({ method: "GET", path: `/payments/${encodeURIComponent(id)}` });
  }

  /**
   * Reads the ledger postings that book a payment: its own journal, then the journals of a reversal or an adjustment.
   * Amounts are signed decimal strings (positive debits the account, negative credits it); each journal adds up to zero.
   */
  postings(id: string): Promise<PaymentPostings> {
    return this.http.request<PaymentPostings>({ method: "GET", path: `/payments/${encodeURIComponent(id)}/postings` });
  }
}

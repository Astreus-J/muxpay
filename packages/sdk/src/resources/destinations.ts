import type { CreateDestinationInput, Destination, DestinationFilters, Page } from "@muxpay/shared";
import type { HttpClient, Query } from "../http.js";
import { mutationOptions, type MutationOptions } from "./options.js";
import { paginated, type PageRequest, type Paginated } from "./pagination.js";

/** Filters and initial page options accepted by `destinations.list()`. */
export type ListDestinationsParams = DestinationFilters & PageRequest;

function queryOf(params: ListDestinationsParams, request: PageRequest): Query {
  return {
    customerId: params.customerId,
    vaultId: params.vaultId,
    limit: request.limit,
    cursor: request.cursor,
  };
}

export class DestinationsResource {
  constructor(private readonly http: HttpClient) {}

  /** Allocates a destination for a customer on a vault. The response carries the `W...` address. */
  create(input: CreateDestinationInput, options?: MutationOptions): Promise<Destination> {
    return this.http.request<Destination>({
      method: "POST",
      path: "/destinations",
      body: input,
      ...mutationOptions(options),
    });
  }

  list(params: ListDestinationsParams = {}): Paginated<Destination> {
    const initial: PageRequest = {
      ...(params.limit === undefined ? {} : { limit: params.limit }),
      ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
    };
    return paginated(
      (request) =>
        this.http.request<Page<Destination>>({
          method: "GET",
          path: "/destinations",
          query: queryOf(params, request),
        }),
      initial,
    );
  }

  get(id: string): Promise<Destination> {
    return this.http.request<Destination>({ method: "GET", path: `/destinations/${encodeURIComponent(id)}` });
  }
}

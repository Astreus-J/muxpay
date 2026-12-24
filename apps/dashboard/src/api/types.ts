/**
 * Response shapes of the read endpoints the dashboard calls, kept in step with the published
 * contract (`docs/api/openapi.json`). They mirror the SDK/shared DTOs; when the SDK resource
 * helpers expose them directly, these aliases can point at the SDK types instead.
 */
export interface Page<T> {
  readonly data: readonly T[];
  readonly nextCursor: string | null;
}

export interface Customer {
  readonly id: string;
  readonly externalId: string | null;
  readonly name: string | null;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
}

export type PaymentStatus = "confirmed" | "unattributed" | "reversed";

export interface Payment {
  readonly id: string;
  readonly status: PaymentStatus;
  readonly customerId: string | null;
  readonly destinationId: string | null;
  readonly vaultId: string;
  readonly assetId: string;
  readonly amount: string;
  readonly from: string | null;
  readonly txHash: string;
  readonly ledger: number;
  readonly eventId: string;
  readonly occurredAt: string;
}

export type CustomerPage = Page<Customer>;
export type PaymentPage = Page<Payment>;

export interface ListCustomersQuery {
  readonly limit?: number;
  readonly cursor?: string;
}

export interface ListPaymentsQuery {
  readonly limit?: number;
  readonly cursor?: string;
  readonly customerId?: string;
  readonly status?: PaymentStatus;
  readonly assetId?: string;
  readonly vaultId?: string;
  readonly from?: string;
  readonly to?: string;
}

export type ApiKeyScope = "read" | "write" | "admin";

/** `GET /v1/api-keys/current`: the key that made the request. */
export interface CurrentApiKey {
  readonly id: string;
  readonly scopes: readonly ApiKeyScope[];
}

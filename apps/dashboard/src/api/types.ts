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

export interface Destination {
  readonly id: string;
  readonly customerId: string;
  readonly vaultId: string;
  readonly muxId: string;
  readonly wAddress: string;
  readonly label: string | null;
  readonly createdAt: string;
}

/** `GET /v1/customers/{id}/balances`: from the ledger postings, one entry per asset. */
export interface CustomerBalances {
  readonly customerId: string;
  readonly balances: readonly { readonly assetId: string; readonly amount: string }[];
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

export type AccountType = "vault_holdings" | "customer" | "unattributed" | "vault_outflows" | "reversal_payable";

/** `GET /v1/payments/{id}/postings`: the ledger journals that book one payment. Amounts are signed: positive debits, negative credits. */
export interface PaymentPostings {
  readonly paymentId: string;
  readonly journals: readonly {
    readonly id: string;
    readonly kind: "payment" | "reversal" | "adjustment";
    readonly createdAt: string;
    readonly postings: readonly {
      readonly id: string;
      readonly account: {
        readonly id: string;
        readonly type: AccountType;
        readonly vaultId: string | null;
        readonly customerId: string | null;
      };
      readonly assetId: string;
      readonly amount: string;
    }[];
  }[];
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

export type Network = "testnet" | "mainnet";

export interface Asset {
  readonly id: string;
  readonly network: Network;
  readonly sacContractId: string;
  readonly code: string;
  readonly issuer: string | null;
  readonly decimals: number;
}

export interface Vault {
  readonly id: string;
  readonly network: Network;
  readonly contractId: string;
}

export type AssetPage = Page<Asset>;
export type VaultPage = Page<Vault>;

/** The `indexer` part of `GET /health/ready`: informational, it never makes the API unready. */
export interface IndexerHealth {
  readonly health: "ok" | "degraded" | "down" | "unknown";
  readonly lagLedgers: number | null;
  readonly lastLedger: number | null;
  readonly latestLedger: number | null;
  readonly reasons: readonly string[];
}

export interface ReadyHealth {
  readonly status: "ok" | "unavailable";
  readonly indexer: IndexerHealth;
}

import { createHash, randomBytes } from "node:crypto";
import type { Pool } from "pg";

let lastMs = 0;
let sequence = 0;
/** A UUIDv7 that is greater than every one this helper made before, like the ids Prisma generates, so lists ordered by id are in creation order. */
function uuidv7(): string {
  const now = Date.now();
  if (now > lastMs) {
    lastMs = now;
    sequence = 0;
  } else {
    sequence++;
  }
  const bytes = randomBytes(16);
  bytes.writeUIntBE(lastMs, 0, 6);
  bytes[6] = 0x70 | ((sequence >> 8) & 0x0f);
  bytes[7] = sequence & 0xff;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export interface PaymentRowSpec {
  tenantId: string;
  vaultId: string;
  assetId: string;
  /** Only has to be valid: tests that book a payment in the ledger pass the amount they are testing to the ledger itself. */
  amount?: string;
  customerId?: string | null;
  destinationId?: string | null;
  /** Use this event id (its raw event is created if missing) instead of a made-up one. */
  eventId?: string;
  /** When the payment occurred; now by default. */
  occurredAt?: Date;
  fromAddress?: string | null;
  status?: "confirmed" | "unattributed" | "reversed";
}

/**
 * Inserts a payment and the raw event it needs, directly, for tests of what sits next to payments (the ledger) that do
 * not want the indexer in the way. The vault is made to hold the asset first, since a payment can only be of an asset
 * its vault holds. Returns the payment id.
 */
export async function insertPaymentRow(pool: Pool, spec: PaymentRowSpec): Promise<string> {
  const id = uuidv7();
  // Unique per payment, and shaped like a real event id: `<19 digits>-<10 digits>`.
  const digits = BigInt(`0x${createHash("sha256").update(id).digest("hex").slice(0, 12)}`);
  const eventId = spec.eventId ?? `${digits.toString().padStart(19, "0")}-0000000000`;
  const status = spec.status ?? (spec.customerId == null ? "unattributed" : "confirmed");
  await pool.query(`INSERT INTO vault_assets (vault_id, asset_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [spec.vaultId, spec.assetId]);
  await pool.query(
    `INSERT INTO raw_events (network, event_id, ledger, closed_at, tx_hash, contract_id, topics, value)
     SELECT v.network, $2, 1, now(), $3, a.sac_contract_id, '[]', 'AAAA'
     FROM vaults v, assets a WHERE v.id = $1 AND a.id = $4
     ON CONFLICT DO NOTHING`,
    [spec.vaultId, eventId, "ab".repeat(32), spec.assetId],
  );
  await pool.query(
    `INSERT INTO payments (id, tenant_id, network, event_id, vault_id, destination_id, customer_id, asset_id, amount, tx_hash, ledger, occurred_at, status, from_address)
     SELECT $1, $2, v.network, $3, v.id, $4, $5, $6, $7, $8, 1, $11, $9::payment_status, $12 FROM vaults v WHERE v.id = $10`,
    [
      id,
      spec.tenantId,
      eventId,
      spec.destinationId ?? null,
      spec.customerId ?? null,
      spec.assetId,
      spec.amount ?? "1",
      "ab".repeat(32),
      status,
      spec.vaultId,
      spec.occurredAt ?? new Date(),
      spec.fromAddress ?? null,
    ],
  );
  return id;
}

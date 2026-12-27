-- CreateEnum
CREATE TYPE "vault_movement_kind" AS ENUM ('outflow', 'burn', 'clawback');


-- AlterTable
ALTER TABLE "journals" ADD COLUMN     "movement_id" UUID;

-- CreateTable
CREATE TABLE "vault_movements" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "network" "network" NOT NULL,
    "event_id" TEXT NOT NULL,
    "vault_id" UUID NOT NULL,
    "asset_id" UUID NOT NULL,
    "kind" "vault_movement_kind" NOT NULL,
    "amount" DECIMAL(39,0) NOT NULL,
    "counterparty" TEXT,
    "tx_hash" TEXT NOT NULL,
    "ledger" INTEGER NOT NULL,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vault_movements_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "vault_movements_vault_id_asset_id_kind_idx" ON "vault_movements"("vault_id", "asset_id", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "vault_movements_network_event_id_key" ON "vault_movements"("network", "event_id");

-- CreateIndex
CREATE UNIQUE INDEX "vault_movements_tenant_id_id_key" ON "vault_movements"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "journals_kind_movement_id_key" ON "journals"("kind", "movement_id");

-- AddForeignKey
ALTER TABLE "journals" ADD CONSTRAINT "journals_tenant_id_movement_id_fkey" FOREIGN KEY ("tenant_id", "movement_id") REFERENCES "vault_movements"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "vault_movements" ADD CONSTRAINT "vault_movements_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "vault_movements" ADD CONSTRAINT "vault_movements_tenant_id_vault_id_fkey" FOREIGN KEY ("tenant_id", "vault_id") REFERENCES "vaults"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "vault_movements" ADD CONSTRAINT "vault_movements_vault_id_network_fkey" FOREIGN KEY ("vault_id", "network") REFERENCES "vaults"("id", "network") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "vault_movements" ADD CONSTRAINT "vault_movements_vault_id_asset_id_fkey" FOREIGN KEY ("vault_id", "asset_id") REFERENCES "vault_assets"("vault_id", "asset_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "vault_movements" ADD CONSTRAINT "vault_movements_network_event_id_fkey" FOREIGN KEY ("network", "event_id") REFERENCES "raw_events"("network", "event_id") ON DELETE RESTRICT ON UPDATE RESTRICT;


-- =====================================================================
-- Hand-written part. Prisma cannot express the rules below, so they are
-- tested directly (src/database/vault-movements.integration.test.ts).
-- =====================================================================

-- A vault movement is money that left a vault: the other side of its journal is an account of its own, so that the
-- vault's holdings go down without any customer's balance going down with them (a clawback or a sweep is not a
-- customer's withdrawal). Like the vault's other accounts it belongs to a vault.
ALTER TABLE "accounts" DROP CONSTRAINT "accounts_type_columns";
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_type_columns" CHECK (
  ("type" = 'customer' AND "customer_id" IS NOT NULL AND "vault_id" IS NULL)
  OR ("type" IN ('vault_holdings', 'unattributed', 'vault_outflows') AND "vault_id" IS NOT NULL AND "customer_id" IS NULL)
);

-- What a movement says about itself. The amount is a positive i128 like a payment's; an outflow names where it went
-- (an account or a contract) and a burn or a clawback has no destination.
ALTER TABLE "vault_movements" ADD CONSTRAINT "vault_movements_amount_range" CHECK ("amount" > 0 AND "amount" <= 170141183460469231731687303715884105727);
ALTER TABLE "vault_movements" ADD CONSTRAINT "vault_movements_tx_hash_format" CHECK ("tx_hash" ~ '^[0-9a-f]{64}$');
ALTER TABLE "vault_movements" ADD CONSTRAINT "vault_movements_ledger_range" CHECK ("ledger" > 0);
ALTER TABLE "vault_movements" ADD CONSTRAINT "vault_movements_counterparty_follows_kind" CHECK (
  ("kind" = 'outflow' AND "counterparty" IS NOT NULL AND "counterparty" ~ '^[GC][A-Z2-7]{55}$')
  OR ("kind" <> 'outflow' AND "counterparty" IS NULL)
);

-- A journal books a payment, a vault movement, or (later) a correction of either: a movement journal names its
-- movement and no payment, and nothing else names a movement.
ALTER TABLE "journals" ADD CONSTRAINT "journals_movement_link" CHECK (
  ("kind" = 'movement' AND "movement_id" IS NOT NULL AND "payment_id" IS NULL)
  OR ("kind" <> 'movement' AND "movement_id" IS NULL)
);

-- History is never edited (T-08): a movement is what the chain said, and it is not deleted. The statement trigger
-- closes the TRUNCATE path, as for the other ledger tables: Postgres already refuses a plain TRUNCATE of a table the
-- journals refer to, and the trigger stops TRUNCATE ... CASCADE, which would reach them.
CREATE TRIGGER "vault_movements_append_only" BEFORE UPDATE OR DELETE ON "vault_movements"
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
CREATE TRIGGER "vault_movements_no_truncate" BEFORE TRUNCATE ON "vault_movements"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_mutation();

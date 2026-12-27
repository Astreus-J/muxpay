-- CreateEnum
CREATE TYPE "payment_status" AS ENUM ('confirmed', 'unattributed', 'reversed');

-- CreateTable
CREATE TABLE "payments" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "network" "network" NOT NULL,
    "event_id" TEXT NOT NULL,
    "vault_id" UUID NOT NULL,
    "destination_id" UUID,
    "customer_id" UUID,
    "asset_id" UUID NOT NULL,
    "amount" DECIMAL(39,0) NOT NULL,
    "from_address" TEXT,
    "tx_hash" TEXT NOT NULL,
    "ledger" INTEGER NOT NULL,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL,
    "status" "payment_status" NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "payments_vault_id_status_idx" ON "payments"("vault_id", "status");

-- CreateIndex
CREATE INDEX "payments_tenant_id_customer_id_idx" ON "payments"("tenant_id", "customer_id");

-- CreateIndex
CREATE UNIQUE INDEX "payments_network_event_id_key" ON "payments"("network", "event_id");

-- CreateIndex
CREATE UNIQUE INDEX "payments_tenant_id_id_key" ON "payments"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "destinations_id_tenant_id_vault_id_customer_id_key" ON "destinations"("id", "tenant_id", "vault_id", "customer_id");

-- CreateIndex
CREATE UNIQUE INDEX "vaults_id_network_key" ON "vaults"("id", "network");

-- AddForeignKey
ALTER TABLE "journals" ADD CONSTRAINT "journals_tenant_id_payment_id_fkey" FOREIGN KEY ("tenant_id", "payment_id") REFERENCES "payments"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_tenant_id_vault_id_fkey" FOREIGN KEY ("tenant_id", "vault_id") REFERENCES "vaults"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_vault_id_network_fkey" FOREIGN KEY ("vault_id", "network") REFERENCES "vaults"("id", "network") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_vault_id_asset_id_fkey" FOREIGN KEY ("vault_id", "asset_id") REFERENCES "vault_assets"("vault_id", "asset_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_tenant_id_customer_id_fkey" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "customers"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_destination_id_tenant_id_vault_id_customer_id_fkey" FOREIGN KEY ("destination_id", "tenant_id", "vault_id", "customer_id") REFERENCES "destinations"("id", "tenant_id", "vault_id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_network_event_id_fkey" FOREIGN KEY ("network", "event_id") REFERENCES "raw_events"("network", "event_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Hand-written from here: what Prisma cannot express.

-- What a payment can be. 170141183460469231731687303715884105727 is i128::MAX: no SAC event carries more, and
-- a zero amount is a transfer that moved nothing, which is not a payment.
ALTER TABLE "payments" ADD CONSTRAINT "payments_amount_range" CHECK ("amount" > 0 AND "amount" <= 170141183460469231731687303715884105727);
ALTER TABLE "payments" ADD CONSTRAINT "payments_tx_hash_format" CHECK ("tx_hash" ~ '^[0-9a-f]{64}$');
ALTER TABLE "payments" ADD CONSTRAINT "payments_ledger_range" CHECK ("ledger" > 0);
ALTER TABLE "payments" ADD CONSTRAINT "payments_from_address_format" CHECK ("from_address" IS NULL OR "from_address" ~ '^[GC][A-Z2-7]{55}$');

-- Customer presence follows the status (database-design.md). A confirmed payment has an owner and an unattributed one
-- has none: money is never attributed by accident, and never left without an owner by accident. A reversed payment
-- keeps whatever it had. A destination implies its customer, which also makes the composite foreign key to
-- destinations apply (it is skipped when one of its columns is NULL).
ALTER TABLE "payments" ADD CONSTRAINT "payments_confirmed_has_customer" CHECK ("status" <> 'confirmed' OR "customer_id" IS NOT NULL);
ALTER TABLE "payments" ADD CONSTRAINT "payments_unattributed_has_no_customer" CHECK ("status" <> 'unattributed' OR "customer_id" IS NULL);
ALTER TABLE "payments" ADD CONSTRAINT "payments_destination_has_customer" CHECK ("destination_id" IS NULL OR "customer_id" IS NOT NULL);

-- A payment is a record of money that moved. Its identity (what the chain said) never changes and it is never
-- deleted. Status, destination and customer stay editable for the transitions of P-03. No TRUNCATE trigger: journals
-- reference payments, so Postgres refuses TRUNCATE, and TRUNCATE ... CASCADE reaches the append-only journals.
CREATE FUNCTION reject_payment_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'payments cannot be deleted: % is not allowed', TG_OP USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (OLD."id", OLD."tenant_id", OLD."network", OLD."event_id", OLD."vault_id", OLD."asset_id", OLD."amount", OLD."from_address", OLD."tx_hash", OLD."ledger", OLD."occurred_at", OLD."created_at")
     IS DISTINCT FROM
     (NEW."id", NEW."tenant_id", NEW."network", NEW."event_id", NEW."vault_id", NEW."asset_id", NEW."amount", NEW."from_address", NEW."tx_hash", NEW."ledger", NEW."occurred_at", NEW."created_at") THEN
    RAISE EXCEPTION 'payments: what the chain reported cannot be changed' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "payments_identity_is_fixed" BEFORE UPDATE OR DELETE ON "payments"
  FOR EACH ROW EXECUTE FUNCTION reject_payment_mutation();

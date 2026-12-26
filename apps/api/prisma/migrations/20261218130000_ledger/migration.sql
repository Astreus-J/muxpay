
-- CreateEnum
CREATE TYPE "account_type" AS ENUM ('vault_holdings', 'customer', 'unattributed');

-- CreateEnum
CREATE TYPE "journal_kind" AS ENUM ('payment', 'reversal', 'adjustment');

-- CreateTable
CREATE TABLE "accounts" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "type" "account_type" NOT NULL,
    "vault_id" UUID,
    "customer_id" UUID,
    "asset_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "journals" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "kind" "journal_kind" NOT NULL,
    "payment_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "journals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "postings" (
    "id" BIGSERIAL NOT NULL,
    "tenant_id" UUID NOT NULL,
    "journal_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "asset_id" UUID NOT NULL,
    "amount" DECIMAL(39,0) NOT NULL,

    CONSTRAINT "postings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "accounts_type_vault_id_customer_id_asset_id_key" ON "accounts"("type", "vault_id", "customer_id", "asset_id") NULLS NOT DISTINCT;

-- CreateIndex
CREATE UNIQUE INDEX "accounts_tenant_id_id_asset_id_key" ON "accounts"("tenant_id", "id", "asset_id");

-- CreateIndex
CREATE UNIQUE INDEX "journals_kind_payment_id_key" ON "journals"("kind", "payment_id");

-- CreateIndex
CREATE UNIQUE INDEX "journals_tenant_id_id_key" ON "journals"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "postings_journal_id_idx" ON "postings"("journal_id");

-- CreateIndex
CREATE INDEX "postings_account_id_idx" ON "postings"("account_id");

-- AddForeignKey
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_tenant_id_vault_id_fkey" FOREIGN KEY ("tenant_id", "vault_id") REFERENCES "vaults"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_tenant_id_customer_id_fkey" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "customers"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "assets"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "journals" ADD CONSTRAINT "journals_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "postings" ADD CONSTRAINT "postings_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "postings" ADD CONSTRAINT "postings_tenant_id_journal_id_fkey" FOREIGN KEY ("tenant_id", "journal_id") REFERENCES "journals"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "postings" ADD CONSTRAINT "postings_tenant_id_account_id_asset_id_fkey" FOREIGN KEY ("tenant_id", "account_id", "asset_id") REFERENCES "accounts"("tenant_id", "id", "asset_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "postings" ADD CONSTRAINT "postings_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "assets"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- =====================================================================
-- Hand-written part. Prisma cannot express the rules below, so they are
-- tested directly (src/database/ledger.integration.test.ts).
-- =====================================================================

-- The account index above is NULLS NOT DISTINCT: vault_holdings and unattributed accounts have a
-- NULL customer_id and customer accounts a NULL vault_id, and NULLs must still collide.

-- Which columns an account sets depends on its type (ADR-0015): vault accounts belong to a vault,
-- customer accounts to a customer. Anything else would create accounts no posting rule can address.
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_type_columns" CHECK (
  ("type" = 'customer' AND "customer_id" IS NOT NULL AND "vault_id" IS NULL)
  OR ("type" IN ('vault_holdings', 'unattributed') AND "vault_id" IS NOT NULL AND "customer_id" IS NULL)
);

-- A zero posting carries no information and hides a bug in the caller.
ALTER TABLE "postings" ADD CONSTRAINT "postings_amount_not_zero" CHECK ("amount" <> 0);

-- Append-only (T-08): history is corrected by new journals, never edited. Accounts have no mutable
-- column, so they are frozen as well. The statement-level triggers close the TRUNCATE path.
CREATE FUNCTION reject_ledger_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP USING ERRCODE = 'integrity_constraint_violation';
END $$;

CREATE TRIGGER "accounts_append_only" BEFORE UPDATE OR DELETE ON "accounts"
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
CREATE TRIGGER "journals_append_only" BEFORE UPDATE OR DELETE ON "journals"
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
CREATE TRIGGER "postings_append_only" BEFORE UPDATE OR DELETE ON "postings"
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
CREATE TRIGGER "accounts_no_truncate" BEFORE TRUNCATE ON "accounts"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_mutation();
CREATE TRIGGER "journals_no_truncate" BEFORE TRUNCATE ON "journals"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_mutation();
CREATE TRIGGER "postings_no_truncate" BEFORE TRUNCATE ON "postings"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_mutation();

-- Double entry: within a journal the postings of each asset sum to zero, and a journal has at least
-- one posting. The triggers are deferred, so they run at COMMIT, after the caller has inserted the
-- journal and all its postings. Checking on INSERT is enough because postings cannot change afterwards.
CREATE FUNCTION assert_journal_balanced(target uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "postings" WHERE "journal_id" = target) THEN
    RAISE EXCEPTION 'journal % has no postings', target USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM "postings" WHERE "journal_id" = target GROUP BY "asset_id" HAVING SUM("amount") <> 0) THEN
    RAISE EXCEPTION 'journal % is not balanced', target USING ERRCODE = 'check_violation';
  END IF;
END $$;

CREATE FUNCTION journals_check_balance() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM assert_journal_balanced(NEW."id");
  RETURN NULL;
END $$;

CREATE FUNCTION postings_check_balance() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM assert_journal_balanced(NEW."journal_id");
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER "journals_balanced" AFTER INSERT ON "journals"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION journals_check_balance();
CREATE CONSTRAINT TRIGGER "postings_balanced" AFTER INSERT ON "postings"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION postings_check_balance();

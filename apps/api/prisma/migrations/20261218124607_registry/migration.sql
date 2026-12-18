-- CreateEnum
CREATE TYPE "network" AS ENUM ('testnet', 'mainnet');

-- CreateEnum
CREATE TYPE "tenant_status" AS ENUM ('active', 'suspended');

-- CreateEnum
CREATE TYPE "vault_status" AS ENUM ('pending', 'verified', 'disabled');

-- CreateTable
CREATE TABLE "tenants" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "status" "tenant_status" NOT NULL DEFAULT 'active',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tenants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "api_keys" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "prefix" TEXT NOT NULL,
    "key_hash" BYTEA NOT NULL,
    "scopes" TEXT[],
    "last_used_at" TIMESTAMPTZ(3),
    "expires_at" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "api_keys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customers" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "external_id" TEXT,
    "name" TEXT,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assets" (
    "id" UUID NOT NULL,
    "network" "network" NOT NULL,
    "sac_contract_id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "issuer" TEXT,
    "decimals" INTEGER NOT NULL,

    CONSTRAINT "assets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vaults" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "network" "network" NOT NULL,
    "contract_id" TEXT NOT NULL,
    "wasm_hash" TEXT NOT NULL,
    "status" "vault_status" NOT NULL DEFAULT 'pending',
    "registered_from_ledger" BIGINT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vaults_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vault_assets" (
    "vault_id" UUID NOT NULL,
    "asset_id" UUID NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "vault_assets_pkey" PRIMARY KEY ("vault_id","asset_id")
);

-- CreateTable
CREATE TABLE "vault_mux_counters" (
    "vault_id" UUID NOT NULL,
    "next_id" DECIMAL(20,0) NOT NULL DEFAULT 1,

    CONSTRAINT "vault_mux_counters_pkey" PRIMARY KEY ("vault_id")
);

-- CreateTable
CREATE TABLE "destinations" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "vault_id" UUID NOT NULL,
    "mux_id" DECIMAL(20,0) NOT NULL,
    "w_address" TEXT NOT NULL,
    "label" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "destinations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "api_keys_prefix_key" ON "api_keys"("prefix");

-- CreateIndex
CREATE INDEX "api_keys_tenant_id_idx" ON "api_keys"("tenant_id");

-- CreateIndex
CREATE UNIQUE INDEX "customers_tenant_id_external_id_key" ON "customers"("tenant_id", "external_id");

-- CreateIndex
CREATE UNIQUE INDEX "customers_tenant_id_id_key" ON "customers"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "assets_network_sac_contract_id_key" ON "assets"("network", "sac_contract_id");

-- CreateIndex
CREATE INDEX "vaults_tenant_id_idx" ON "vaults"("tenant_id");

-- CreateIndex
CREATE UNIQUE INDEX "vaults_network_contract_id_key" ON "vaults"("network", "contract_id");

-- CreateIndex
CREATE UNIQUE INDEX "vaults_tenant_id_id_key" ON "vaults"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "destinations_w_address_key" ON "destinations"("w_address");

-- CreateIndex
CREATE INDEX "destinations_tenant_id_customer_id_idx" ON "destinations"("tenant_id", "customer_id");

-- CreateIndex
CREATE UNIQUE INDEX "destinations_vault_id_mux_id_key" ON "destinations"("vault_id", "mux_id");

-- AddForeignKey
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "customers" ADD CONSTRAINT "customers_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "vaults" ADD CONSTRAINT "vaults_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "vault_assets" ADD CONSTRAINT "vault_assets_vault_id_fkey" FOREIGN KEY ("vault_id") REFERENCES "vaults"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "vault_assets" ADD CONSTRAINT "vault_assets_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "assets"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "vault_mux_counters" ADD CONSTRAINT "vault_mux_counters_vault_id_fkey" FOREIGN KEY ("vault_id") REFERENCES "vaults"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "destinations" ADD CONSTRAINT "destinations_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "destinations" ADD CONSTRAINT "destinations_tenant_id_customer_id_fkey" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "customers"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "destinations" ADD CONSTRAINT "destinations_tenant_id_vault_id_fkey" FOREIGN KEY ("tenant_id", "vault_id") REFERENCES "vaults"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- =====================================================================
-- Hand-written part. Prisma cannot express the rules below, so they are
-- tested directly (src/database/registry.integration.test.ts).
-- =====================================================================

-- Format checks: reject malformed chain identifiers before they reach the matcher.
ALTER TABLE "vaults" ADD CONSTRAINT "vaults_contract_id_format" CHECK ("contract_id" ~ '^C[A-Z2-7]{55}$');
ALTER TABLE "vaults" ADD CONSTRAINT "vaults_wasm_hash_format" CHECK ("wasm_hash" ~ '^[0-9a-f]{64}$');
ALTER TABLE "assets" ADD CONSTRAINT "assets_sac_contract_id_format" CHECK ("sac_contract_id" ~ '^C[A-Z2-7]{55}$');
ALTER TABLE "assets" ADD CONSTRAINT "assets_decimals_range" CHECK ("decimals" BETWEEN 0 AND 38);
ALTER TABLE "destinations" ADD CONSTRAINT "destinations_w_address_format" CHECK ("w_address" ~ '^W[A-Z2-7]{68}$');
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_key_hash_length" CHECK (octet_length("key_hash") = 32);

-- u64 range. Mux id 0 is never allocated (ADR-0008: counter starts at 1). The counter may
-- reach 2^64 (the value after the last valid id); allocating past that fails the CHECK.
ALTER TABLE "destinations" ADD CONSTRAINT "destinations_mux_id_u64" CHECK ("mux_id" >= 1 AND "mux_id" <= 18446744073709551615);
ALTER TABLE "vault_mux_counters" ADD CONSTRAINT "vault_mux_counters_next_id_range" CHECK ("next_id" >= 1 AND "next_id" <= 18446744073709551616);

-- Every vault gets its counter row, so allocation never depends on application code.
CREATE FUNCTION create_vault_mux_counter() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "vault_mux_counters" ("vault_id") VALUES (NEW."id");
  RETURN NEW;
END $$;

CREATE TRIGGER "vaults_create_mux_counter" AFTER INSERT ON "vaults"
  FOR EACH ROW EXECUTE FUNCTION create_vault_mux_counter();

-- Atomic allocation: the UPDATE takes the row lock, so concurrent callers for one vault
-- queue behind each other and get distinct, consecutive ids. Call it inside the same
-- transaction that inserts the destination; a rollback gives the id back, which is safe
-- because an id is only visible after commit.
CREATE FUNCTION allocate_mux_id(p_vault_id uuid) RETURNS numeric LANGUAGE plpgsql AS $$
DECLARE
  allocated numeric;
BEGIN
  UPDATE "vault_mux_counters" SET "next_id" = "next_id" + 1
   WHERE "vault_id" = p_vault_id
  RETURNING "next_id" - 1 INTO allocated;
  IF allocated IS NULL THEN
    RAISE EXCEPTION 'vault % has no mux counter', p_vault_id USING ERRCODE = 'no_data_found';
  END IF;
  RETURN allocated;
END $$;

-- A counter that moves backwards would reissue ids.
CREATE FUNCTION vault_mux_counter_monotonic() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."next_id" < OLD."next_id" THEN
    RAISE EXCEPTION 'vault_mux_counters.next_id cannot decrease' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "vault_mux_counters_monotonic" BEFORE UPDATE ON "vault_mux_counters"
  FOR EACH ROW EXECUTE FUNCTION vault_mux_counter_monotonic();

-- A destination's identity is what payments are attributed to, so it cannot be edited
-- afterwards (only `label` can). Changing customer_id would silently re-attribute history.
CREATE FUNCTION destinations_identity_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."tenant_id" IS DISTINCT FROM OLD."tenant_id"
     OR NEW."customer_id" IS DISTINCT FROM OLD."customer_id"
     OR NEW."vault_id" IS DISTINCT FROM OLD."vault_id"
     OR NEW."mux_id" IS DISTINCT FROM OLD."mux_id"
     OR NEW."w_address" IS DISTINCT FROM OLD."w_address" THEN
    RAISE EXCEPTION 'destination identity columns are immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "destinations_identity_immutable" BEFORE UPDATE ON "destinations"
  FOR EACH ROW EXECUTE FUNCTION destinations_identity_immutable();

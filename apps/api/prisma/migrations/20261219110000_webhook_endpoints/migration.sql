-- CreateEnum
CREATE TYPE "webhook_endpoint_status" AS ENUM ('active', 'disabled');

-- CreateTable
CREATE TABLE "webhook_endpoints" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "url" TEXT NOT NULL,
    "events" TEXT[],
    "status" "webhook_endpoint_status" NOT NULL DEFAULT 'active',
    "secret_ciphertext" BYTEA NOT NULL,
    "secret_key_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "disabled_at" TIMESTAMPTZ(3),

    CONSTRAINT "webhook_endpoints_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "webhook_endpoints_tenant_id_created_at_idx" ON "webhook_endpoints"("tenant_id", "created_at");

-- AddForeignKey
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;


-- =====================================================================
-- Hand-written part. Prisma cannot express the rules below, so they are
-- tested directly (src/webhooks/webhook-endpoints.integration.test.ts).
-- =====================================================================

-- The application validates URLs fully (src/webhooks/webhook-url.ts); this is the backstop.
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_url_check"
  CHECK ("url" ~ '^https?://' AND char_length("url") <= 2048);

-- An endpoint subscribes to at least one event type.
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_events_check"
  CHECK ("events" IS NOT NULL AND cardinality("events") >= 1);

-- AES-256-GCM output: 12-byte nonce, at least one byte of ciphertext, 16-byte tag.
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_secret_ciphertext_check"
  CHECK (octet_length("secret_ciphertext") >= 29);

ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_secret_key_id_check"
  CHECK ("secret_key_id" ~ '^k_[0-9a-f]{16}$');

-- disabled_at is set exactly when the endpoint is disabled.
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_disabled_at_check"
  CHECK (("status" = 'disabled') = ("disabled_at" IS NOT NULL));

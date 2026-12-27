-- Webhook secret rotation (W-08): the secret being replaced is kept encrypted until the overlap ends, so deliveries
-- can carry a v1 signature for both the new and the old secret while receivers switch over.
ALTER TABLE "webhook_endpoints"
  ADD COLUMN "previous_secret_ciphertext" BYTEA,
  ADD COLUMN "previous_secret_key_id" TEXT,
  ADD COLUMN "previous_secret_expires_at" TIMESTAMPTZ(3);

-- The previous secret has the same shape as the current one, and all three columns are set together or not at all.
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_previous_secret_check"
  CHECK (
    ("previous_secret_ciphertext" IS NULL) = ("previous_secret_key_id" IS NULL)
    AND ("previous_secret_ciphertext" IS NULL) = ("previous_secret_expires_at" IS NULL)
  );

ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_previous_secret_ciphertext_check"
  CHECK ("previous_secret_ciphertext" IS NULL OR octet_length("previous_secret_ciphertext") >= 29);

ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_previous_secret_key_id_check"
  CHECK ("previous_secret_key_id" IS NULL OR "previous_secret_key_id" ~ '^k_[0-9a-f]{16}$');

-- A rotation window ends after the endpoint was created.
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_previous_secret_expires_check"
  CHECK ("previous_secret_expires_at" IS NULL OR "previous_secret_expires_at" > "created_at");

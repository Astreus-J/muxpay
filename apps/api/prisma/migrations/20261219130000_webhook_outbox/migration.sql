-- CreateEnum
CREATE TYPE "webhook_delivery_status" AS ENUM ('pending', 'delivered', 'failed');
-- CreateTable
CREATE TABLE "webhook_events" (
    "id" TEXT NOT NULL,
    "tenant_id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "payment_id" UUID,
    "dedupe_key" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "webhook_events_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "webhook_deliveries" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "event_id" TEXT NOT NULL,
    "endpoint_id" UUID NOT NULL,
    "status" "webhook_delivery_status" NOT NULL DEFAULT 'pending',
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) DEFAULT CURRENT_TIMESTAMP,
    "last_status_code" INTEGER,
    "last_error" TEXT,
    "delivered_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "webhook_deliveries_pkey" PRIMARY KEY ("id")
);
-- CreateIndex
CREATE UNIQUE INDEX "webhook_events_dedupe_key_key" ON "webhook_events"("dedupe_key");
-- CreateIndex
CREATE INDEX "webhook_events_payment_id_idx" ON "webhook_events"("payment_id");
-- CreateIndex
CREATE UNIQUE INDEX "webhook_events_tenant_id_id_key" ON "webhook_events"("tenant_id", "id");
-- CreateIndex
CREATE INDEX "webhook_deliveries_status_next_attempt_at_idx" ON "webhook_deliveries"("status", "next_attempt_at");
-- CreateIndex
CREATE INDEX "webhook_deliveries_endpoint_id_idx" ON "webhook_deliveries"("endpoint_id");
-- CreateIndex
CREATE UNIQUE INDEX "webhook_deliveries_event_id_endpoint_id_key" ON "webhook_deliveries"("event_id", "endpoint_id");
-- CreateIndex
CREATE UNIQUE INDEX "webhook_endpoints_tenant_id_id_key" ON "webhook_endpoints"("tenant_id", "id");
-- AddForeignKey
ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
-- AddForeignKey
ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_tenant_id_payment_id_fkey" FOREIGN KEY ("tenant_id", "payment_id") REFERENCES "payments"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;
-- AddForeignKey
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_tenant_id_event_id_fkey" FOREIGN KEY ("tenant_id", "event_id") REFERENCES "webhook_events"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;
-- AddForeignKey
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_tenant_id_endpoint_id_fkey" FOREIGN KEY ("tenant_id", "endpoint_id") REFERENCES "webhook_endpoints"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;


-- =====================================================================
-- Hand-written part. Prisma cannot express the rules below, so they are
-- tested directly (src/webhooks/outbox.integration.test.ts).
-- =====================================================================

-- ---- webhook_events: the row is the envelope, and the envelope says what the columns say ----

ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_id_format"
  CHECK ("id" ~ '^evt_[A-Za-z0-9_-]+$' AND char_length("id") <= 64);

-- `payment.confirmed`, `reconciliation.mismatch`: a new kind needs no migration.
ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_type_format"
  CHECK ("type" ~ '^[a-z]+(\.[a-z_]+)+$');

-- The stored payload is the whole envelope; it names the same id and type as its row.
ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_payload_envelope"
  CHECK (jsonb_typeof("payload") = 'object' AND "payload"->>'id' = "id" AND "payload"->>'type' = "type");

-- A payment event names its payment and a payment-less one does not.
ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_payment_link"
  CHECK (("type" LIKE 'payment.%') = ("payment_id" IS NOT NULL));

-- The dedupe key of a payment event is `<type>:<payment id>`, so a second event for the same payment and kind cannot
-- exist under another key; and the payload announces that same payment.
ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_payment_dedupe"
  CHECK ("payment_id" IS NULL OR ("dedupe_key" = "type" || ':' || "payment_id"::text AND "payload"->'data'->>'id' = "payment_id"::text));

ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_dedupe_key_length"
  CHECK (char_length("dedupe_key") BETWEEN 3 AND 200);

-- An event is what was announced: it is never edited, so every retry sends the same body under the same id.
-- (Deleting stays possible for a future retention job; a delivery keeps its event from going while it exists.)
CREATE FUNCTION reject_webhook_event_update() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'webhook_events rows are never updated (event %)', OLD."id" USING ERRCODE = 'integrity_constraint_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "webhook_events_no_update" BEFORE UPDATE ON "webhook_events"
  FOR EACH ROW EXECUTE FUNCTION reject_webhook_event_update();

-- ---- webhook_deliveries: the state says what is left to do ----

ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_attempt_count"
  CHECK ("attempt_count" >= 0);

-- Due time exactly while pending: the delivery worker asks for `status = 'pending' AND next_attempt_at <= now()`.
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_pending_is_due"
  CHECK (("status" = 'pending') = ("next_attempt_at" IS NOT NULL));

ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_delivered_at"
  CHECK (("status" = 'delivered') = ("delivered_at" IS NOT NULL));

ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_delivered_was_attempted"
  CHECK ("status" <> 'delivered' OR "attempt_count" >= 1);

ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_status_code_range"
  CHECK ("last_status_code" IS NULL OR "last_status_code" BETWEEN 100 AND 599);

ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_last_error_length"
  CHECK ("last_error" IS NULL OR char_length("last_error") <= 2000);

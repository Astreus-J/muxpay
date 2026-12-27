-- CreateTable
CREATE TABLE "webhook_attempts" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "delivery_id" UUID NOT NULL,
    "attempt_number" INTEGER NOT NULL,
    "attempted_at" TIMESTAMPTZ(3) NOT NULL,
    "status_code" INTEGER,
    "duration_ms" INTEGER NOT NULL,
    "error" TEXT,
    CONSTRAINT "webhook_attempts_pkey" PRIMARY KEY ("id")
);
-- CreateIndex
CREATE UNIQUE INDEX "webhook_attempts_delivery_id_attempt_number_key" ON "webhook_attempts"("delivery_id", "attempt_number");
-- CreateIndex
CREATE UNIQUE INDEX "webhook_deliveries_tenant_id_id_key" ON "webhook_deliveries"("tenant_id", "id");
-- AddForeignKey
ALTER TABLE "webhook_attempts" ADD CONSTRAINT "webhook_attempts_tenant_id_delivery_id_fkey" FOREIGN KEY ("tenant_id", "delivery_id") REFERENCES "webhook_deliveries"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;


-- =====================================================================
-- Hand-written part. Prisma cannot express the rules below, so they are
-- tested directly (src/webhooks/delivery/delivery.integration.test.ts).
-- =====================================================================

ALTER TABLE "webhook_attempts" ADD CONSTRAINT "webhook_attempts_number_check"
  CHECK ("attempt_number" >= 1);

ALTER TABLE "webhook_attempts" ADD CONSTRAINT "webhook_attempts_status_code_check"
  CHECK ("status_code" IS NULL OR "status_code" BETWEEN 100 AND 599);

ALTER TABLE "webhook_attempts" ADD CONSTRAINT "webhook_attempts_duration_check"
  CHECK ("duration_ms" >= 0);

ALTER TABLE "webhook_attempts" ADD CONSTRAINT "webhook_attempts_error_length_check"
  CHECK ("error" IS NULL OR char_length("error") <= 2000);

-- Every attempt says how it went: with an answer (a status) or without one (an error). A 2xx has no error; anything
-- else must say why.
ALTER TABLE "webhook_attempts" ADD CONSTRAINT "webhook_attempts_outcome_check"
  CHECK ("status_code" IS NOT NULL OR "error" IS NOT NULL);

-- The log of what happened is not edited. (Deleting stays possible for the retention job, 90 days, database-design.md.)
CREATE FUNCTION reject_webhook_attempt_update() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'webhook_attempts rows are never updated (attempt %)', OLD."id" USING ERRCODE = 'integrity_constraint_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "webhook_attempts_no_update" BEFORE UPDATE ON "webhook_attempts"
  FOR EACH ROW EXECUTE FUNCTION reject_webhook_attempt_update();

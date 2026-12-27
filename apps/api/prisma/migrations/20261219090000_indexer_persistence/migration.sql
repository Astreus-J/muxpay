-- CreateTable
CREATE TABLE "chain_cursors" (
    "stream_key" TEXT NOT NULL,
    "network" "network" NOT NULL,
    "cursor" TEXT NOT NULL,
    "last_ledger" INTEGER NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chain_cursors_pkey" PRIMARY KEY ("stream_key")
);

-- CreateTable
CREATE TABLE "raw_events" (
    "network" "network" NOT NULL,
    "event_id" TEXT NOT NULL,
    "ledger" INTEGER NOT NULL,
    "closed_at" TIMESTAMPTZ(3) NOT NULL,
    "tx_hash" TEXT NOT NULL,
    "contract_id" TEXT NOT NULL,
    "topics" JSONB NOT NULL,
    "value" TEXT NOT NULL,
    "ingested_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "raw_events_pkey" PRIMARY KEY ("network","event_id")
);

-- CreateIndex
CREATE INDEX "raw_events_network_ledger_idx" ON "raw_events"("network", "ledger");

-- Hand-written from here: what Prisma cannot express.

-- Shapes the node guarantees (VF-27): a cursor and an event id are `<19-digit TOID>-<10-digit index>`. A row that
-- breaks them was not read from a node, so the page is refused instead of stored.
ALTER TABLE "chain_cursors" ADD CONSTRAINT "chain_cursors_cursor_format" CHECK ("cursor" ~ '^[0-9]{19}-[0-9]{10}$');
ALTER TABLE "chain_cursors" ADD CONSTRAINT "chain_cursors_last_ledger_range" CHECK ("last_ledger" > 0);
ALTER TABLE "raw_events" ADD CONSTRAINT "raw_events_event_id_format" CHECK ("event_id" ~ '^[0-9]{19}-[0-9]{10}$');
ALTER TABLE "raw_events" ADD CONSTRAINT "raw_events_contract_id_format" CHECK ("contract_id" ~ '^C[A-Z2-7]{55}$');
ALTER TABLE "raw_events" ADD CONSTRAINT "raw_events_tx_hash_format" CHECK ("tx_hash" ~ '^[0-9a-f]{64}$');
ALTER TABLE "raw_events" ADD CONSTRAINT "raw_events_ledger_range" CHECK ("ledger" > 0);
ALTER TABLE "raw_events" ADD CONSTRAINT "raw_events_topics_is_array" CHECK (jsonb_typeof("topics") = 'array');

-- Provenance (T-02): a stored event is never edited or removed, so the payment derived from it can always be traced
-- back to what the node said. The statement-level trigger closes the TRUNCATE path.
CREATE FUNCTION reject_raw_event_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP USING ERRCODE = 'integrity_constraint_violation';
END $$;

CREATE TRIGGER "raw_events_append_only" BEFORE UPDATE OR DELETE ON "raw_events"
  FOR EACH ROW EXECUTE FUNCTION reject_raw_event_mutation();
CREATE TRIGGER "raw_events_no_truncate" BEFORE TRUNCATE ON "raw_events"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_raw_event_mutation();

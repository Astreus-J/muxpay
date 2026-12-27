-- CreateEnum
CREATE TYPE "cursor_status" AS ENUM ('running', 'gap');

-- AlterTable
ALTER TABLE "chain_cursors" ADD COLUMN     "gap_detected_at" TIMESTAMPTZ(3),
ADD COLUMN     "gap_from" INTEGER,
ADD COLUMN     "gap_to" INTEGER,
ADD COLUMN     "status" "cursor_status" NOT NULL DEFAULT 'running';

-- CreateTable
CREATE TABLE "gap_acceptances" (
    "id" UUID NOT NULL,
    "stream_key" TEXT NOT NULL,
    "network" "network" NOT NULL,
    "from_ledger" INTEGER NOT NULL,
    "to_ledger" INTEGER NOT NULL,
    "ledgers_skipped" INTEGER NOT NULL,
    "cursor_before" TEXT NOT NULL,
    "cursor_after" TEXT NOT NULL,
    "operator" TEXT NOT NULL,
    "os_user" TEXT NOT NULL,
    "reason" TEXT,
    "accepted_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "gap_acceptances_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "gap_acceptances_stream_key_accepted_at_idx" ON "gap_acceptances"("stream_key", "accepted_at");

-- Hand-written from here: what Prisma cannot express.

-- A stream in a gap says where it stopped and when it noticed; one that runs carries none of it. `gap_to`, the oldest
-- ledger the node served, may be unknown when the node's message did not say. The ledgers named make sense: the first
-- one not read comes before the first one the node still has.
ALTER TABLE "chain_cursors" ADD CONSTRAINT "chain_cursors_gap_state" CHECK (
  ("status" = 'gap' AND "gap_from" IS NOT NULL AND "gap_detected_at" IS NOT NULL)
  OR ("status" = 'running' AND "gap_from" IS NULL AND "gap_to" IS NULL AND "gap_detected_at" IS NULL)
);
ALTER TABLE "chain_cursors" ADD CONSTRAINT "chain_cursors_gap_ledgers" CHECK (
  "gap_from" IS NULL OR ("gap_from" > 0 AND ("gap_to" IS NULL OR "gap_to" > "gap_from"))
);

-- An acceptance skips at least one ledger, says how many, and keeps cursors that are cursors (VF-27). The operator is
-- a name a person gave: not empty, not a paragraph.
ALTER TABLE "gap_acceptances" ADD CONSTRAINT "gap_acceptances_ledgers" CHECK (
  "from_ledger" > 0 AND "to_ledger" > "from_ledger" AND "ledgers_skipped" = "to_ledger" - "from_ledger"
);
ALTER TABLE "gap_acceptances" ADD CONSTRAINT "gap_acceptances_cursors" CHECK (
  "cursor_before" ~ '^[0-9]{19}-[0-9]{10}$' AND "cursor_after" ~ '^[0-9]{19}-[0-9]{10}$'
);
ALTER TABLE "gap_acceptances" ADD CONSTRAINT "gap_acceptances_operator" CHECK (
  char_length(btrim("operator")) BETWEEN 1 AND 100 AND char_length(btrim("os_user")) BETWEEN 1 AND 100
);
ALTER TABLE "gap_acceptances" ADD CONSTRAINT "gap_acceptances_reason" CHECK ("reason" IS NULL OR char_length("reason") BETWEEN 1 AND 500);

-- The record of who accepted a loss is itself never edited or removed (T-03, T-02). `reject_raw_event_mutation` is
-- generic: it names the table and the operation it refused.
CREATE TRIGGER "gap_acceptances_append_only" BEFORE UPDATE OR DELETE ON "gap_acceptances"
  FOR EACH ROW EXECUTE FUNCTION reject_raw_event_mutation();
CREATE TRIGGER "gap_acceptances_no_truncate" BEFORE TRUNCATE ON "gap_acceptances"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_raw_event_mutation();

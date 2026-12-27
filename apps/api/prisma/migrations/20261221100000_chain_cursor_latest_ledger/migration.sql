-- AlterTable
ALTER TABLE "chain_cursors" ADD COLUMN     "latest_ledger" INTEGER;

-- The node's tip is a ledger sequence number: positive when known. NULL for a row written before this column existed;
-- the next page fills it.
ALTER TABLE "chain_cursors" ADD CONSTRAINT "chain_cursors_latest_ledger_range" CHECK ("latest_ledger" IS NULL OR "latest_ledger" > 0);

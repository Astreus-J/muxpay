-- The two values the vault movements of I-09 need. They are alone in this migration on purpose: Postgres does not
-- let a value added to an enum be used (in a CHECK, for example) in the transaction that adds it, so the next
-- migration, which uses them, runs after this one has committed.

-- AlterEnum
ALTER TYPE "account_type" ADD VALUE 'vault_outflows';

-- AlterEnum
ALTER TYPE "journal_kind" ADD VALUE 'movement';

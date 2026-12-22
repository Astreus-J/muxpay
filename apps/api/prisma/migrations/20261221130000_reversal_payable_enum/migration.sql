-- The account a reversal credits (P-05). Alone in this migration on purpose: Postgres does not let a value added to an
-- enum be used (in a CHECK, for example) in the transaction that adds it, so the next migration runs after this one has committed.

-- AlterEnum
ALTER TYPE "account_type" ADD VALUE 'reversal_payable';

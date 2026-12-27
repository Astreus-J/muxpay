-- A reversal does not move the vault's holdings: the money is still in the vault until the refund leaves it (P-05).
-- The reversal credits a vault-scoped account for what is owed back to the payer, so the holdings keep matching the
-- chain at every step, and the refund is booked later as a vault movement (I-09), as any other outflow.
ALTER TABLE "accounts" DROP CONSTRAINT "accounts_type_columns";
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_type_columns" CHECK (
  ("type" = 'customer' AND "customer_id" IS NOT NULL AND "vault_id" IS NULL)
  OR ("type" IN ('vault_holdings', 'unattributed', 'vault_outflows', 'reversal_payable') AND "vault_id" IS NOT NULL AND "customer_id" IS NULL)
);

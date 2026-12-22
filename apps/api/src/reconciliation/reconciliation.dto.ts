import { createZodDto } from "nestjs-zod";
import { z } from "zod";

const amount = z.string().regex(/^-?(0|[1-9][0-9]{0,38})$/);

export const runReconciliationSchema = z.object({
  vaultId: z.uuid(),
  assetId: z.uuid(),
});

export const reconciliationSchema = z.object({
  vaultId: z.uuid(),
  assetId: z.uuid(),
  status: z
    .enum(["matched", "in_flight", "mismatch"])
    .describe(
      "`matched`: the books agree with the chain. `mismatch`: they differ. `in_flight`: they differ, but the indexer is only a few ledgers behind the chain, so the difference may be ledgers it has not applied yet; ask again in a few seconds.",
    ),
  onChainBalance: amount.describe("What the vault holds of the asset on chain, in base units, as of `chainLedger`."),
  subledgerBalance: amount.describe("`VAULT_HOLDINGS` of the vault and asset, in base units, as of `indexedLedger`."),
  difference: amount.describe("`onChainBalance - subledgerBalance`: above zero when the chain holds more than the books."),
  indexedLedger: z.number().int().min(0).describe("The ledger the indexer had scanned up to when the books were read. 0 when it never ran."),
  chainLedger: z.number().int().min(0).describe("The ledger the chain balance was read at."),
  lagLedgers: z.number().int().min(0).describe("How many ledgers the chain read is ahead of the indexer."),
  causes: z
    .array(z.enum(["unindexed_ledger", "unattributed", "clawback"]))
    .describe("Candidate explanations of a difference, not proofs. Empty when matched, or when nothing explains it."),
  unattributedBalance: amount.describe("Part of the books that is money no customer owns."),
  outflows: amount.describe("What has left the vault with no customer behind it: sweeps, withdrawals, burns and clawbacks."),
  webhookQueued: z
    .boolean()
    .describe("True when this run queued a `reconciliation.mismatch` event. Only a `mismatch` does, once per chain ledger and difference."),
});

export type RunReconciliationInput = z.infer<typeof runReconciliationSchema>;
export type ReconciliationView = z.infer<typeof reconciliationSchema>;

export class RunReconciliationDto extends createZodDto(runReconciliationSchema) {}
export class ReconciliationDto extends createZodDto(reconciliationSchema) {}

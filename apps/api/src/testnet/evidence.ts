export interface FlowEvidence {
  readonly paymentId: string;
  readonly customerId: string;
  readonly wAddress: string;
  readonly amount: bigint;
  readonly txHash: string;
  readonly ledger: number;
  readonly from: string;
}

/** One line of public values: what a run of the flow test shows for the submission. */
export function formatEvidence(evidence: FlowEvidence): string {
  return (
    `QA-03 evidence: payment ${evidence.paymentId} confirmed for customer ${evidence.customerId}; ${evidence.amount.toString()} base units ` +
    `from ${evidence.from} to ${evidence.wAddress}; tx ${evidence.txHash} (ledger ${evidence.ledger}) https://stellar.expert/explorer/testnet/tx/${evidence.txHash}`
  );
}

/**
 * Where the line goes besides the test output, which Vitest may not show: the file named by MUXPAY_TESTNET_EVIDENCE_FILE,
 * or the job summary of GitHub Actions. `undefined` when neither is set.
 */
export function evidenceFile(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const named = env.MUXPAY_TESTNET_EVIDENCE_FILE;
  if (named !== undefined && named !== "") return named;
  const summary = env.GITHUB_STEP_SUMMARY;
  return summary !== undefined && summary !== "" ? summary : undefined;
}

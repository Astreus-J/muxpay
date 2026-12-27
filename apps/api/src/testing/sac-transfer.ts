import { Account, Asset, BASE_FEE, Keypair, Networks, TransactionBuilder, rpc } from "@stellar/stellar-sdk";

/** What the test needs from a node. `rpc.Server` has it. */
export type TransferNode = Pick<rpc.Server, "getAccount" | "sendTransaction" | "getTransaction">;

export interface SacTransfer {
  readonly node: TransferNode;
  /** The payer's secret key; it signs one transaction and is not kept. */
  readonly secret: string;
  readonly asset: Asset;
  /** A `W...` address, or any address the SAC `transfer` accepts. */
  readonly destination: string;
  /** Base units, positive. */
  readonly amount: bigint;
  readonly sleep: (ms: number) => Promise<void>;
  /** How many one-second polls to wait for the ledger. Default 30. */
  readonly attempts?: number;
}

export interface SentTransfer {
  readonly txHash: string;
  readonly ledger: number;
  readonly from: string;
}

export class TransferError extends Error {
  override readonly name = "TransferError";
}

/** Pays `amount` of a SAC asset to `destination` on testnet and answers when the transaction is in a ledger. */
export async function sendSacTransfer(input: SacTransfer): Promise<SentTransfer> {
  const keypair = Keypair.fromSecret(input.secret);
  const from = keypair.publicKey();
  const account = await input.node.getAccount(from);
  const transaction = new TransactionBuilder(new Account(from, account.sequenceNumber()), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addSacTransferOperation(input.destination, input.asset, input.amount)
    .setTimeout(300)
    .build();
  transaction.sign(keypair);
  const sent = await input.node.sendTransaction(transaction);
  if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") throw new TransferError(`The node did not accept the transfer: ${sent.status}.`);
  const attempts = input.attempts ?? 30;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const status = await input.node.getTransaction(sent.hash);
    if (status.status === rpc.Api.GetTransactionStatus.SUCCESS) return { txHash: sent.hash, ledger: status.ledger, from };
    if (status.status === rpc.Api.GetTransactionStatus.FAILED) throw new TransferError(`The transfer ${sent.hash} failed on the network.`);
    await input.sleep(1000);
  }
  throw new TransferError(`The transfer ${sent.hash} was not in a ledger after ${attempts} s.`);
}

import { execFileSync } from "node:child_process";
import { Asset, Keypair, Networks, rpc } from "@stellar/stellar-sdk";
import { buildSacTransfer } from "@muxpay/sdk/stellar";
import { DemoError } from "./config.ts";
import type { DemoConfig, PayerRef } from "./config.ts";
import type { Chain } from "./scenario.ts";

/** The secret key of a Stellar CLI identity. It is read when the payment is made, kept in memory only, and never printed. */
export type SecretFor = (identity: string) => string;

export const secretFromStellarCli: SecretFor = (identity) => {
  try {
    return execFileSync("stellar", ["keys", "secret", identity], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    throw new DemoError(`Could not read the key of the Stellar CLI identity ${identity}. Run scripts/testnet-setup.sh, which creates the demo identities.`);
  }
};

/** What the demo needs from a node. `rpc.Server` has it. */
export type DemoNode = Pick<rpc.Server, "getAccount" | "sendTransaction" | "getTransaction">;

export interface TestnetChainOptions {
  readonly node: DemoNode;
  readonly secretFor: SecretFor;
  readonly sleep: (ms: number) => Promise<void>;
  readonly attempts?: number;
}

/**
 * Pays with the SDK's `buildSacTransfer`, signed with the payer's own key, which is held for the length of one payment.
 * The only network is testnet.
 */
export function testnetChain(config: DemoConfig, options: TestnetChainOptions): Chain {
  const asset = new Asset(config.assetCode, config.assetIssuer);
  const attempts = options.attempts ?? 30;
  return {
    async pay({ payer, destination, amount }: { payer: PayerRef; destination: string; amount: bigint }) {
      const secret = options.secretFor(payer.identity);
      const keypair = Keypair.fromSecret(secret);
      if (keypair.publicKey() !== payer.address) {
        throw new DemoError(`The key of ${payer.identity} is not the account ${payer.address} that .env.demo lists for it.`);
      }
      const account = await options.node.getAccount(payer.address);
      const { transaction } = buildSacTransfer({
        source: payer.address,
        sequence: account.sequenceNumber(),
        destination,
        asset,
        amount,
        networkPassphrase: Networks.TESTNET,
      });
      transaction.sign(keypair);
      const sent = await options.node.sendTransaction(transaction);
      if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
        throw new DemoError(
          `The node did not accept the payment from ${payer.identity}: ${sent.status}${sent.errorResult === undefined ? "" : ` (${sent.errorResult.toXDR("base64")})`}.`,
        );
      }
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        const status = await options.node.getTransaction(sent.hash);
        if (status.status === rpc.Api.GetTransactionStatus.SUCCESS) return { txHash: sent.hash, ledger: status.ledger };
        if (status.status === rpc.Api.GetTransactionStatus.FAILED) throw new DemoError(`The payment ${sent.hash} failed on the network.`);
        await options.sleep(1000);
      }
      throw new DemoError(`The payment ${sent.hash} was not in a ledger after ${attempts} s.`);
    },
  };
}

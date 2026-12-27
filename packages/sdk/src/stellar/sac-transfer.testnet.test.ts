import { Asset, encodeMuxedContractAddress, Keypair, Networks, rpc, TransactionBuilder } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { buildSacTransfer } from "./index.js";

const RPC_URL = process.env.MUXPAY_TESTNET_RPC_URL ?? "https://soroban-testnet.stellar.org";
const PAYER_SECRET = process.env.MUXPAY_TESTNET_PAYER_SECRET;
// Public vault contract id accepted by testnet in experiment E-01 (VF-21); mux id 1001 is its W address.
const VAULT_CONTRACT_ID = "CD2ZKRSCM3KRVVDG4WRBTGESO4WJAUGP4JYCHD6MSMYU6XPH4SDNL7DG";
const DESTINATION = encodeMuxedContractAddress(VAULT_CONTRACT_ID, "1001");

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// The helper builds; the caller signs. This test pays 1 stroop of native XLM to a W address on real testnet.
describe("buildSacTransfer on Stellar testnet", { tags: ["testnet"] }, () => {
  it("produces an unsigned transaction that the caller signs and testnet accepts", { timeout: 120_000 }, async () => {
    if (!PAYER_SECRET) {
      throw new Error("Set MUXPAY_TESTNET_PAYER_SECRET to a funded testnet account secret and run npm run test:testnet (never commit it).");
    }
    const payer = Keypair.fromSecret(PAYER_SECRET);
    const server = new rpc.Server(RPC_URL);
    const account = await server.getAccount(payer.publicKey());

    const unsigned = buildSacTransfer({
      source: payer.publicKey(),
      sequence: account.sequenceNumber(),
      destination: DESTINATION,
      asset: Asset.native(),
      amount: 1n,
      networkPassphrase: Networks.TESTNET,
    });

    expect(unsigned.transaction.signatures).toHaveLength(0);
    const decoded = TransactionBuilder.fromXDR(unsigned.xdr, Networks.TESTNET);
    expect(decoded.signatures).toHaveLength(0);

    unsigned.transaction.sign(payer);
    expect(unsigned.transaction.signatures).toHaveLength(1);

    const sent = await server.sendTransaction(unsigned.transaction);
    expect(sent.status, `sendTransaction errorResult: ${sent.errorResult?.toXDR("base64") ?? "none"}`).not.toBe("ERROR");

    let status = await server.getTransaction(sent.hash);
    for (let attempt = 0; attempt < 30 && status.status === rpc.Api.GetTransactionStatus.NOT_FOUND; attempt += 1) {
      await sleep(1000);
      status = await server.getTransaction(sent.hash);
    }
    expect(status.status, `tx ${sent.hash} (${RPC_URL}/transactions/${sent.hash})`).toBe(rpc.Api.GetTransactionStatus.SUCCESS);
  });
});

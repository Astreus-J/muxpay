import { Account, Asset, Keypair, Networks, StrKey, TransactionBuilder, encodeMuxedContractAddress } from "@stellar/stellar-sdk";
import type { FeeBumpTransaction, Transaction } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { sendSacTransfer, TransferError, type TransferNode } from "./sac-transfer.js";

const payer = Keypair.random();
const asset = new Asset("MUXUSD", Keypair.random().publicKey());
const W = encodeMuxedContractAddress(StrKey.encodeContract(Buffer.alloc(32, 7)), "1001");

class FakeNode implements TransferNode {
  readonly sent: (Transaction | FeeBumpTransaction)[] = [];
  polls = 0;
  private readonly script: { send?: "PENDING" | "ERROR" | "TRY_AGAIN_LATER"; results?: ("NOT_FOUND" | "SUCCESS" | "FAILED")[] };

  constructor(script: { send?: "PENDING" | "ERROR" | "TRY_AGAIN_LATER"; results?: ("NOT_FOUND" | "SUCCESS" | "FAILED")[] } = {}) {
    this.script = script;
  }

  getAccount(address: string) {
    return Promise.resolve(new Account(address, "100"));
  }

  sendTransaction(transaction: Transaction | FeeBumpTransaction) {
    this.sent.push(transaction);
    return Promise.resolve({ status: this.script.send ?? "PENDING", hash: "ab".repeat(32) } as Awaited<ReturnType<TransferNode["sendTransaction"]>>);
  }

  getTransaction() {
    const status = this.script.results?.[this.polls] ?? "SUCCESS";
    this.polls += 1;
    return Promise.resolve({ status, ledger: 6_500_123 } as unknown as Awaited<ReturnType<TransferNode["getTransaction"]>>);
  }
}

const transfer = (node: FakeNode, extra: Partial<Parameters<typeof sendSacTransfer>[0]> = {}) =>
  sendSacTransfer({ node, secret: payer.secret(), asset, destination: W, amount: 10_000_042n, sleep: () => Promise.resolve(), ...extra });

describe("sendSacTransfer", () => {
  it("signs one transaction with the payer's key for the right network, and answers with the hash, the ledger and the sender", async () => {
    const node = new FakeNode();
    expect(await transfer(node)).toEqual({ txHash: "ab".repeat(32), ledger: 6_500_123, from: payer.publicKey() });
    const tx = node.sent[0] as Transaction;
    expect(tx.source).toBe(payer.publicKey());
    expect(tx.networkPassphrase).toBe(Networks.TESTNET);
    expect(tx.operations).toHaveLength(1);
    expect(tx.operations[0]?.type).toBe("invokeHostFunction");
    expect(tx.signatures).toHaveLength(1);
    expect(payer.verify(Buffer.from(tx.hash()), Buffer.from(tx.signatures[0]?.signature.toXDR("raw").subarray(4) ?? []))).toBe(true);
    expect(TransactionBuilder.fromXDR(tx.toXDR(), Networks.TESTNET).toXDR()).toBe(tx.toXDR());
  });

  it("pays the destination and the amount it was given", async () => {
    const node = new FakeNode();
    await transfer(node, { amount: 10_000_042n });
    const op = (node.sent[0] as Transaction).operations[0] as unknown as { func: unknown };
    const plain = JSON.parse(JSON.stringify(op.func, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))) as {
      invoke_contract: { function_name: string; args: Json[] };
    };
    expect(plain.invoke_contract.function_name).toBe("transfer");
    expect(plain.invoke_contract.args[0]).toEqual({ address: payer.publicKey() });
    expect(plain.invoke_contract.args[1]).toEqual({ address: W });
    expect(plain.invoke_contract.args[2]).toEqual({ i128: "10000042" });
  });

  it("waits a second between polls while the node does not know the transaction yet", async () => {
    const node = new FakeNode({ results: ["NOT_FOUND", "NOT_FOUND", "SUCCESS"] });
    const waits: number[] = [];
    await transfer(node, {
      sleep: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    });
    expect(node.polls).toBe(3);
    expect(waits).toEqual([1000, 1000]);
  });

  it.each([["ERROR"], ["TRY_AGAIN_LATER"]] as const)("fails when the node answers %s, and polls nothing", async (send) => {
    const node = new FakeNode({ send });
    await expect(transfer(node)).rejects.toThrow(TransferError);
    expect(node.polls).toBe(0);
  });

  it("fails when the transaction failed on the network", async () => {
    await expect(transfer(new FakeNode({ results: ["FAILED"] }))).rejects.toThrow(/failed on the network/);
  });

  it("gives up after the attempts it was given", async () => {
    const node = new FakeNode({ results: Array.from({ length: 5 }, () => "NOT_FOUND" as const) });
    await expect(transfer(node, { attempts: 3 })).rejects.toThrow(/not in a ledger after 3 s/);
    expect(node.polls).toBe(3);
  });

  it("never puts the secret in a message", async () => {
    const node = new FakeNode({ send: "ERROR" });
    const error = await transfer(node).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(error?.message).toBeDefined();
    expect(error?.message).not.toContain(payer.secret());
  });
});

type Json = Record<string, unknown>;

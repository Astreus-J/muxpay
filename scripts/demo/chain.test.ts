import { Account, Keypair, Networks, TransactionBuilder, encodeMuxedContractAddress, StrKey } from "@stellar/stellar-sdk";
import type { FeeBumpTransaction, Transaction } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { NODE_CALL_TRIES, NODE_RETRY_WAIT_MS, testnetChain, withNodeRetries } from "./chain.ts";
import type { DemoNode } from "./chain.ts";
import { DemoError } from "./config.ts";
import type { DemoConfig } from "./config.ts";

const payer = Keypair.random();
const issuer = Keypair.random();
const vault = StrKey.encodeContract(Buffer.alloc(32, 7));
const W = encodeMuxedContractAddress(vault, "1001");
const config: DemoConfig = {
  rpcUrl: "https://rpc.invalid",
  assetCode: "MUXUSD",
  assetIssuer: issuer.publicKey(),
  assetSacId: "CSAC",
  vaultContractId: vault,
  payers: [
    { address: payer.publicKey(), identity: "payer-1" },
    { address: payer.publicKey(), identity: "payer-2" },
    { address: payer.publicKey(), identity: "payer-3" },
  ],
};
const ref = { address: payer.publicKey(), identity: "payer-1" };

class FakeNode implements DemoNode {
  readonly sent: (Transaction | FeeBumpTransaction)[] = [];
  readonly polls: string[] = [];
  private readonly script: { send?: "PENDING" | "ERROR" | "TRY_AGAIN_LATER"; results?: ("NOT_FOUND" | "SUCCESS" | "FAILED")[] };

  constructor(script: { send?: "PENDING" | "ERROR" | "TRY_AGAIN_LATER"; results?: ("NOT_FOUND" | "SUCCESS" | "FAILED")[] } = {}) {
    this.script = script;
  }

  getAccount(address: string) {
    return Promise.resolve(new Account(address, "100"));
  }

  sendTransaction(transaction: Transaction | FeeBumpTransaction) {
    this.sent.push(transaction);
    return Promise.resolve({ status: this.script.send ?? "PENDING", hash: "ab".repeat(32) } as Awaited<ReturnType<DemoNode["sendTransaction"]>>);
  }

  getTransaction(hash: string) {
    this.polls.push(hash);
    const status = this.script.results?.[this.polls.length - 1] ?? "SUCCESS";
    return Promise.resolve({ status, ledger: 6_500_123 } as unknown as Awaited<ReturnType<DemoNode["getTransaction"]>>);
  }
}

const options = (node: DemoNode, secretFor = (): string => payer.secret()) => ({ node, secretFor, sleep: () => Promise.resolve() });

describe("testnetChain", () => {
  it("builds the payment with the SDK, signs it with the payer's own key and answers with the hash and the ledger", async () => {
    const node = new FakeNode();
    const result = await testnetChain(config, options(node)).pay({ payer: ref, destination: W, amount: 250_000_000n });

    expect(result).toEqual({ txHash: "ab".repeat(32), ledger: 6_500_123 });
    const tx = node.sent[0] as Transaction;
    expect(tx.source).toBe(payer.publicKey());
    expect(tx.operations).toHaveLength(1);
    expect(tx.operations[0]?.type).toBe("invokeHostFunction");
    expect(tx.networkPassphrase).toBe(Networks.TESTNET);
    expect(tx.signatures).toHaveLength(1);
    expect(payer.verify(Buffer.from(tx.hash()), Buffer.from(tx.signatures[0]?.signature.toXDR("raw").subarray(4) ?? []))).toBe(true);
    expect(TransactionBuilder.fromXDR(tx.toXDR(), Networks.TESTNET).toXDR()).toBe(tx.toXDR());
  });

  it("waits while the node does not know the transaction yet", async () => {
    const node = new FakeNode({ results: ["NOT_FOUND", "NOT_FOUND", "SUCCESS"] });
    await testnetChain(config, options(node)).pay({ payer: ref, destination: W, amount: 1n });
    expect(node.polls).toHaveLength(3);
  });

  it("says so when the network rejects the transaction, and when it is never in a ledger", async () => {
    await expect(testnetChain(config, options(new FakeNode({ results: ["FAILED"] }))).pay({ payer: ref, destination: W, amount: 1n })).rejects.toThrow(
      /failed on the network/,
    );
    await expect(testnetChain(config, options(new FakeNode({ send: "ERROR" }))).pay({ payer: ref, destination: W, amount: 1n })).rejects.toThrow(
      /did not accept the payment from payer-1: ERROR/,
    );
    const never = new FakeNode({ results: Array.from({ length: 5 }, () => "NOT_FOUND" as const) });
    await expect(testnetChain(config, { ...options(never), attempts: 5 }).pay({ payer: ref, destination: W, amount: 1n })).rejects.toThrow(
      /not in a ledger after 5 s/,
    );
    expect(never.polls).toHaveLength(5);
  });

  it("refuses a key that is not the account .env.demo lists for the payer, before anything is sent", async () => {
    const node = new FakeNode();
    const other = Keypair.random();
    await expect(
      testnetChain(
        config,
        options(node, () => other.secret()),
      ).pay({ payer: ref, destination: W, amount: 1n }),
    ).rejects.toThrow(/key of payer-1 is not the account/);
    expect(node.sent).toEqual([]);
  });

  it("never puts the secret key in an error", async () => {
    const node = new FakeNode({ send: "ERROR" });
    const failure = await testnetChain(config, options(node))
      .pay({ payer: ref, destination: W, amount: 1n })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DemoError);
    expect((failure as Error).message).not.toContain(payer.secret());
  });

  it("pays the vault's plain C address too, for the beats that send what the vault cannot attribute", async () => {
    const node = new FakeNode();
    await testnetChain(config, options(node)).pay({ payer: ref, destination: vault, amount: 15_000_000n });
    await testnetChain(config, options(node)).pay({ payer: ref, destination: W, amount: 15_000_000n });
    const recipient = (tx: Transaction | FeeBumpTransaction | undefined): string | undefined => {
      const func = (tx as Transaction).operations[0] as unknown as { func: unknown };
      // The host function serializes to its plain form: { invoke_contract: { args: [{ address }, { address }, { i128 }] } }.
      const plain = JSON.parse(JSON.stringify(func.func, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value))) as {
        invoke_contract: { args: { address?: string }[] };
      };
      return plain.invoke_contract.args[1]?.address;
    };
    expect(recipient(node.sent[0])).toBe(vault);
    expect(recipient(node.sent[1])).toBe(W);
    expect((node.sent[0] as Transaction).signatures).toHaveLength(1);
    expect((node.sent[0] as Transaction).networkPassphrase).toBe(Networks.TESTNET);
  });

  it("refuses what is not an address, and an amount of zero, before anything is sent", async () => {
    const node = new FakeNode();
    await expect(testnetChain(config, options(node)).pay({ payer: ref, destination: "not-an-address", amount: 1n })).rejects.toThrow(/valid Stellar address/);
    await expect(testnetChain(config, options(node)).pay({ payer: ref, destination: W, amount: 0n })).rejects.toThrow(/positive integer/);
    await expect(testnetChain(config, options(node)).pay({ payer: ref, destination: vault, amount: 0n })).rejects.toThrow(/positive integer/);
    expect(node.sent).toEqual([]);
  });
});

describe("withNodeRetries (QA-04: retry only at the network call)", () => {
  const flaky = (failures: number, answer: unknown): { node: DemoNode; calls: () => number } => {
    let calls = 0;
    const call = (): Promise<never> => {
      calls += 1;
      if (calls <= failures) return Promise.reject(new Error(`network down ${calls}`));
      return Promise.resolve(answer as never);
    };
    return { node: { getAccount: call, getTransaction: call, sendTransaction: call }, calls: () => calls };
  };
  const waits = (): { sleep: (ms: number) => Promise<void>; waited: number[] } => {
    const waited: number[] = [];
    return { waited, sleep: (ms) => (waited.push(ms), Promise.resolve()) };
  };

  it("tries a call that throws again, waiting longer each time, and returns the first answer", async () => {
    const { node, calls } = flaky(2, { status: "SUCCESS", ledger: 7 });
    const { sleep, waited } = waits();
    await expect(withNodeRetries(node, sleep).getTransaction("h")).resolves.toEqual({ status: "SUCCESS", ledger: 7 });
    expect(calls()).toBe(3);
    expect(waited).toEqual([NODE_RETRY_WAIT_MS, NODE_RETRY_WAIT_MS * 2]);
  });

  it("gives up after the tries and throws the last error, not the first", async () => {
    const { node, calls } = flaky(99, undefined);
    await expect(withNodeRetries(node, waits().sleep).getAccount("G")).rejects.toThrow(`network down ${NODE_CALL_TRIES}`);
    expect(calls()).toBe(NODE_CALL_TRIES);
  });

  it("does not retry an answer, even a bad one: the node said no", async () => {
    for (const status of ["ERROR", "TRY_AGAIN_LATER", "FAILED"]) {
      const { node, calls } = flaky(0, { status, hash: "ab" });
      const answer = await withNodeRetries(node, waits().sleep).sendTransaction({} as Transaction);
      expect(answer.status).toBe(status);
      expect(calls()).toBe(1);
    }
  });

  it("takes DUPLICATE (the node already has the same signed transaction) for accepted", async () => {
    const { node } = flaky(1, { status: "DUPLICATE", hash: "ab" });
    await expect(withNodeRetries(node, waits().sleep).sendTransaction({} as Transaction)).resolves.toMatchObject({ status: "PENDING", hash: "ab" });
  });

  it("is what testnetChain uses: a dropped connection while sending does not fail the payment", async () => {
    const real = new FakeNode();
    let dropped = false;
    const node: DemoNode = {
      getAccount: (address) => real.getAccount(address),
      getTransaction: (hash) => real.getTransaction(hash),
      sendTransaction: (tx) => {
        if (!dropped) {
          dropped = true;
          return Promise.reject(new Error("socket hang up"));
        }
        return real.sendTransaction(tx);
      },
    };
    const result = await testnetChain(config, options(node)).pay({ payer: ref, destination: W, amount: 1n });
    expect(result.txHash).toBe("ab".repeat(32));
    expect(real.sent).toHaveLength(1);
  });
});

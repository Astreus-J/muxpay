import { Account, Address, Keypair, MuxedAccount, Networks, scValToNative, type Transaction } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { checkDeployInput, deployVault, renderDeploymentEnv, sha256Hex, VaultDeployError, type VaultRoles } from "./vault-deploy.js";

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { LedgerEntryReader } from "./contract-instance.js";
import type { GetLedgerEntriesResponse } from "./rpc-client.js";
import { ROLES, CONTRACT_ID, FakeChain, WASM, WASM_HASH, createOf, fakeReader, invokeContractOf, kindOf, uploadOf } from "./vault-deploy.testing.js";

const { owner, operator, treasury } = ROLES;

// The real instance entry of the USDC Stellar Asset Contract, captured from the testnet: a contract that is not Wasm.
const usdcCapture = JSON.parse(readFileSync(fileURLToPath(new URL("../fixtures/sac-instance-usdc-testnet.json", import.meta.url)), "utf8")) as {
  contractId: string;
  response: GetLedgerEntriesResponse;
};

function run(chain: FakeChain, overrides: Partial<Parameters<typeof deployVault>[0]> = {}) {
  const deployer = Keypair.random();
  const lines: string[] = [];
  const promise = deployVault({
    chain: chain.asChain(),
    reader: fakeReader(WASM_HASH),
    networkPassphrase: Networks.TESTNET,
    deployer,
    wasm: WASM,
    roles: ROLES,
    log: (line) => lines.push(line),
    salt: Buffer.alloc(32, 9),
    ...overrides,
  });
  return { deployer, lines, promise };
}

const failure = async (promise: Promise<unknown>): Promise<VaultDeployError> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof VaultDeployError) return error;
    throw error;
  }
  throw new Error("expected the deployment to fail");
};

describe("sha256Hex", () => {
  it("is the SHA-256 of the bytes as 64 lowercase hex characters", () => {
    expect(sha256Hex(Buffer.from("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex(new Uint8Array())).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });
});

describe("deployVault", () => {
  it("uploads the wasm, creates the contract from its hash, initializes it, and reads it back", async () => {
    const chain = new FakeChain();
    const { deployer, promise } = run(chain);
    const deployed = await promise;

    expect(chain.sent.map((s) => s.kind)).toEqual(["upload", "create", "init"]);
    const [upload, create, init] = chain.sent.map((s) => s.tx);
    expect(Buffer.from(uploadOf(upload!)).equals(WASM)).toBe(true);
    const created = createOf(create!);
    if (created.executable.type !== "contractExecutableWasm") throw new Error("not a wasm executable");
    expect(Buffer.from(created.executable.wasmHash.toXDR("raw")).toString("hex")).toBe(WASM_HASH);
    if (created.contractIdPreimage.type !== "contractIdPreimageFromAddress") throw new Error("not from an address");
    expect(Address.fromScAddress(created.contractIdPreimage.fromAddress.address).toString()).toBe(deployer.publicKey());
    expect(Buffer.from(created.contractIdPreimage.fromAddress.salt.toXDR("raw")).equals(Buffer.alloc(32, 9))).toBe(true);
    const call = invokeContractOf(init!);
    expect(Address.fromScAddress(call.contractAddress).toString()).toBe(CONTRACT_ID);
    expect(call.functionName.toString()).toBe("init");
    expect(call.args.map((a) => scValToNative(a) as string)).toEqual([owner, operator, treasury]);

    // Each one is signed by the deployer and by no one else.
    for (const { tx } of chain.sent) {
      expect(tx.signatures).toHaveLength(1);
      expect(deployer.verify(Buffer.from(tx.hash()), Buffer.from(tx.signatures[0]!.signature.toXDR("raw")).subarray(4))).toBe(true);
      expect(tx.source).toBe(deployer.publicKey());
    }

    expect(deployed).toMatchObject({ contractId: CONTRACT_ID, wasmHash: WASM_HASH, roles: ROLES, version: 1, verifiedAtLedger: 4321 });
    expect(deployed.transactions).toEqual({
      upload: Buffer.from(chain.sent[0]!.tx.hash()).toString("hex"),
      create: Buffer.from(chain.sent[1]!.tx.hash()).toString("hex"),
      init: Buffer.from(chain.sent[2]!.tx.hash()).toString("hex"),
    });
    expect(chain.simulated).toEqual(["owner", "operator", "treasury", "version"]);
  });

  it("uses a different salt, and so a different contract address, each time by default", async () => {
    const salts = new Set<string>();
    for (let i = 0; i < 3; i += 1) {
      const chain = new FakeChain();
      await run(chain, { salt: undefined as never }).promise;
      const preimage = createOf(chain.sent[1]!.tx).contractIdPreimage;
      if (preimage.type !== "contractIdPreimageFromAddress") throw new Error("not from an address");
      salts.add(Buffer.from(preimage.fromAddress.salt.toXDR("raw")).toString("hex"));
    }
    expect(salts.size).toBe(3);
  });

  it("sends nothing when the wasm does not hash to the expected value", async () => {
    const chain = new FakeChain();
    const error = await failure(run(chain, { expectedWasmHash: "ab".repeat(32) }).promise);
    expect(error.reason).toBe("hash_mismatch");
    expect(error.message).toContain(WASM_HASH);
    expect(chain.sent).toHaveLength(0);
  });

  it("goes ahead when the wasm hashes to the expected value", async () => {
    const chain = new FakeChain();
    await run(chain, { expectedWasmHash: WASM_HASH }).promise;
    expect(chain.sent).toHaveLength(3);
  });

  it.each([["Ab".repeat(32)], ["abc"], [""], ["g".repeat(64)]])("refuses an expected hash that is not 64 lowercase hex characters (%s)", async (bad) => {
    const chain = new FakeChain();
    expect((await failure(run(chain, { expectedWasmHash: bad }).promise)).reason).toBe("invalid_input");
    expect(chain.sent).toHaveLength(0);
  });

  it("refuses any network but testnet before anything is sent", async () => {
    const chain = new FakeChain();
    const error = await failure(run(chain, { networkPassphrase: Networks.PUBLIC }).promise);
    expect(error.reason).toBe("wrong_network");
    expect((await failure(run(chain, { networkPassphrase: "" }).promise)).reason).toBe("wrong_network");
    expect(chain.sent).toHaveLength(0);
  });

  it("refuses a role that is not a G or C address, a muxed account included", async () => {
    const muxed = new MuxedAccount(new Account(owner, "0"), "7").accountId();
    expect(muxed.startsWith("M")).toBe(true);
    for (const role of ["owner", "operator", "treasury"] as const) {
      for (const bad of [muxed, "nope", "", Keypair.random().secret()]) {
        const chain = new FakeChain();
        const error = await failure(run(chain, { roles: { ...ROLES, [role]: bad } }).promise);
        expect(error.reason).toBe("invalid_input");
        expect(error.message).toContain(role);
        expect(error.message).not.toContain(bad === "" ? "\u0000" : bad);
        expect(chain.sent).toHaveLength(0);
      }
    }
  });

  it("accepts a contract address as a role", () => {
    expect(() => checkDeployInput({ networkPassphrase: Networks.TESTNET, wasm: WASM, roles: { ...ROLES, treasury: CONTRACT_ID } })).not.toThrow();
  });

  it("refuses an empty wasm", async () => {
    const chain = new FakeChain();
    expect((await failure(run(chain, { wasm: new Uint8Array() }).promise)).reason).toBe("invalid_input");
    expect(chain.sent).toHaveLength(0);
  });

  it("stops after the upload when the node stored it under another hash", async () => {
    const chain = new FakeChain({ uploadedHash: "cd".repeat(32) });
    const error = await failure(run(chain).promise);
    expect(error.reason).toBe("upload_hash_mismatch");
    expect(error.message).toContain("cd".repeat(32));
    expect(error.message).toContain(WASM_HASH);
    expect(chain.sent.map((s) => s.kind)).toEqual(["upload"]);
  });

  it.each(["upload", "create", "init"] as const)("reports a %s transaction the node rejects, and sends nothing after it", async (kind) => {
    const chain = new FakeChain({ rejectAt: kind });
    const error = await failure(run(chain).promise);
    expect(error.reason).toBe("transaction_failed");
    expect(error.message).toBe(`The ${kind} transaction was rejected by the node.`);
    expect(chain.sent.at(-1)!.kind).toBe(kind);
  });

  it("fails when the instance on the ledger runs other code than the build", async () => {
    const error = await failure(run(new FakeChain(), { reader: fakeReader("ef".repeat(32)) }).promise);
    expect(error.reason).toBe("instance_hash_mismatch");
    expect(error.message).toContain("ef".repeat(32));
  });

  it("fails when the contract the ledger shows is not a Wasm contract at all", async () => {
    const chain = new FakeChain({ createsContract: usdcCapture.contractId });
    const reader: LedgerEntryReader = { getLedgerEntries: () => Promise.resolve(usdcCapture.response) };
    const error = await failure(run(chain, { reader }).promise);
    expect(error.reason).toBe("instance_hash_mismatch");
    expect(error.message).toContain("is not a Wasm contract");
  });

  it("fails when the create transaction does not answer with a contract address", async () => {
    const chain = new FakeChain({ createReturnsNothing: true });
    const error = await failure(run(chain).promise);
    expect(error.reason).toBe("transaction_failed");
    expect(error.message).toBe("The create transaction did not return a contract address.");
    expect(chain.sent.map((s) => s.kind)).toEqual(["upload", "create"]);
  });

  it("records the ledger `init` was included in, and waits up to 30 polls for each transaction", async () => {
    const chain = new FakeChain();
    const deployed = await run(chain).promise;
    expect(deployed.initLedger).toBe(1003);
    expect(chain.polled).toEqual([{ attempts: 30 }, { attempts: 30 }, { attempts: 30 }]);
  });

  it("fails when the ledger has no instance entry for the contract", async () => {
    expect((await failure(run(new FakeChain(), { reader: fakeReader(null) }).promise)).reason).toBe("instance_not_found");
  });

  it("says someone else was first when `init` fails because the vault already has other roles", async () => {
    const thief = Keypair.random().publicKey();
    const chain = new FakeChain({ alreadyInitializedBy: { owner: thief, operator: thief, treasury: thief } });
    const error = await failure(run(chain).promise);
    expect(error.reason).toBe("roles_mismatch");
    expect(error.message).toContain(thief);
    expect(error.message).toContain("do not register or fund");
  });

  it("reports the plain failure when `init` fails and the roles cannot be read to explain why", async () => {
    const chain = new FakeChain({ rejectAt: "init" });
    const error = await failure(run(chain).promise);
    expect(error.reason).toBe("transaction_failed");
  });

  it("does not hide an `init` failure when the roles are the ones that were asked for", async () => {
    const chain = new FakeChain({ alreadyInitializedBy: ROLES });
    const error = await failure(run(chain).promise);
    expect(error.reason).toBe("transaction_failed");
    expect(error.message).toContain("init");
  });

  it.each(["operator", "treasury"] as const)("fails when the %s the vault reports is not the one that was asked for", async (role) => {
    const other = Keypair.random().publicKey();
    const chain = new FakeChain(role === "operator" ? { answerOperator: other } : {});
    if (role === "treasury") {
      // The chain answers with the roles that `init` stored; make `init` store another treasury.
      const real = chain.sendTransaction.bind(chain);
      chain.sendTransaction = async (tx: Transaction) => {
        if (kindOf(tx) !== "init") return real(tx);
        const sent = await real(tx);
        (chain as unknown as { roles: VaultRoles }).roles = { ...ROLES, treasury: other };
        return sent;
      };
    }
    const error = await failure(run(chain).promise);
    expect(error.reason).toBe("roles_mismatch");
    expect(error.message).toContain(other);
    expect(error.message).toContain(`The ${role} `);
  });

  it("fails when a role cannot be read back", async () => {
    expect((await failure(run(new FakeChain({ failReads: true })).promise)).reason).toBe("transaction_failed");
  });

  it("never lets the deployer's seed into a message, a log line or the result", async () => {
    const cases: Partial<Parameters<typeof deployVault>[0]>[] = [{}, { expectedWasmHash: "ab".repeat(32) }, { reader: fakeReader("ef".repeat(32)) }];
    for (const overrides of cases) {
      const { deployer, lines, promise } = run(new FakeChain(), overrides);
      const outcome = await promise.then(
        (deployed) => JSON.stringify(deployed),
        (error: Error) => `${error.name} ${error.message} ${error.stack ?? ""}`,
      );
      const everything = [...lines, outcome].join("\n");
      expect(everything).not.toContain(deployer.secret());
      expect(everything).not.toContain(Buffer.from(deployer.rawSecretKey()).toString("hex"));
      expect(everything).not.toContain(Buffer.from(deployer.rawSecretKey()).toString("base64"));
    }
  });

  it("logs only public values: transactions, the contract id and the verification", async () => {
    const { lines, promise } = run(new FakeChain());
    await promise;
    expect(lines).toEqual([
      expect.stringMatching(/^upload: transaction [0-9a-f]{64} in ledger \d+$/),
      expect.stringMatching(/^create: transaction [0-9a-f]{64} in ledger \d+$/),
      `contract id: ${CONTRACT_ID}`,
      expect.stringMatching(/^init: transaction [0-9a-f]{64} in ledger \d+$/),
      `verified in ledger 4321: code ${WASM_HASH}, roles as asked, version 1`,
    ]);
  });
});

describe("renderDeploymentEnv", () => {
  it("writes the deployment as env lines, public values only", async () => {
    const deployed = await run(new FakeChain()).promise;
    const text = renderDeploymentEnv(deployed);
    expect(text.split("\n")).toEqual([
      "# Generated by scripts/deploy-vault.mjs. Public values only; no key is ever written here.",
      "VAULT_NETWORK=testnet",
      `VAULT_CONTRACT_ID=${CONTRACT_ID}`,
      `VAULT_WASM_SHA256=${WASM_HASH}`,
      `VAULT_OWNER=${owner}`,
      `VAULT_OPERATOR=${operator}`,
      `VAULT_TREASURY=${treasury}`,
      "VAULT_VERSION=1",
      `VAULT_INIT_LEDGER=${deployed.initLedger}`,
      `VAULT_UPLOAD_TX=${deployed.transactions.upload}`,
      `VAULT_CREATE_TX=${deployed.transactions.create}`,
      `VAULT_INIT_TX=${deployed.transactions.init}`,
      "",
    ]);
    expect(text).not.toMatch(/\bS[A-Z2-7]{55}\b/);
  });
});

import { Address, Asset, encodeMuxedContractAddress, Keypair, Networks, scValToNative, StrKey, Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MuxPayError } from "../index.js";
import { buildSacTransfer, type BuildSacTransferInput, SacTransferError } from "./index.js";

const payer = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1));
const other = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2));
const issuer = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3));
const contractId = StrKey.encodeContract(Buffer.alloc(32, 4));
const wAddress = encodeMuxedContractAddress(contractId, "1001");
const asset = new Asset("MUXUSD", issuer.publicKey());
// A transaction's `maxTime` comes from the clock. It is frozen, so that two builds can be compared byte by byte and a
// timeout can be checked to the second.
const NOW_SECONDS = 1_766_000_000;

const input = (overrides: Partial<BuildSacTransferInput> = {}): BuildSacTransferInput => ({
  source: payer.publicKey(),
  sequence: "41",
  destination: wAddress,
  asset,
  amount: 25_0000000n,
  networkPassphrase: Networks.TESTNET,
  ...overrides,
});

function decode(xdr: string, networkPassphrase = Networks.TESTNET): Transaction {
  const tx = TransactionBuilder.fromXDR(xdr, networkPassphrase);
  if (!(tx instanceof Transaction)) throw new Error("Expected a Transaction, got a FeeBumpTransaction.");
  return tx;
}

function transferOf(xdr: string, networkPassphrase = Networks.TESTNET) {
  const tx = decode(xdr, networkPassphrase);
  const [operation] = tx.operations;
  if (operation?.type !== "invokeHostFunction") throw new Error("Expected one invokeHostFunction operation.");
  if (operation.func.type !== "hostFunctionTypeInvokeContract") throw new Error("Expected an invokeContract host function.");
  const { contractAddress, functionName, args } = operation.func.invokeContract;
  return {
    tx,
    contractAddress: Address.fromScAddress(contractAddress).toString(),
    functionName: functionName.toString(),
    args: args.map((arg): unknown => scValToNative(arg)),
    auth: operation.auth,
  };
}

function refusal(run: () => unknown): SacTransferError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(SacTransferError);
    return error as SacTransferError;
  }
  throw new Error("Expected the helper to refuse the input.");
}

describe("buildSacTransfer", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW_SECONDS * 1000));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("builds an unsigned SAC transfer transaction to a W address", () => {
    const result = buildSacTransfer(input());
    const { tx, contractAddress, functionName, args, auth } = transferOf(result.xdr);

    expect(result.xdr).toBe(result.transaction.toXDR());
    expect(result.transaction.signatures).toHaveLength(0);
    expect(tx.signatures).toHaveLength(0);
    expect(tx.source).toBe(payer.publicKey());
    expect(tx.sequence).toBe("42"); // Account sequence 41, incremented once by build()
    expect(tx.operations).toHaveLength(1);

    expect(contractAddress).toBe(asset.contractId(Networks.TESTNET));
    expect(functionName).toBe("transfer");
    expect(args).toEqual([payer.publicKey(), wAddress, 250000000n]);
    expect(auth).toHaveLength(1);
  });

  it("accepts the amount as a decimal string and produces the same transaction as a bigint", () => {
    const fromBigint = buildSacTransfer(input({ amount: 25_0000000n }));
    const fromString = buildSacTransfer(input({ amount: "250000000" }));

    expect(fromString.xdr).toBe(fromBigint.xdr);
    expect(transferOf(fromString.xdr).args[2]).toBe(250000000n);
  });

  it("leaves signing to the caller: the same envelope becomes signed only after the caller signs it", () => {
    const result = buildSacTransfer(input());
    expect(result.transaction.signatures).toHaveLength(0);

    result.transaction.sign(payer);
    expect(result.transaction.signatures).toHaveLength(1);
    const signed = decode(result.transaction.toXDR());
    expect(signed.signatures).toHaveLength(1);
    expect(result.xdr).not.toBe(result.transaction.toXDR());
  });

  it("defaults the fee to the base fee plus the Soroban resource fee, and allows both to be overridden", () => {
    const defaultTx = decode(buildSacTransfer(input()).xdr);
    expect(defaultTx.fee).toBe("5000100"); // 5,000,000 resource fee + 100 base fee
    expect(defaultTx.timeBounds?.maxTime).toBe(String(NOW_SECONDS + 120));

    const customFee = decode(buildSacTransfer(input({ fee: "250" })).xdr);
    expect(customFee.fee).toBe("5000250");

    const customSoroban = decode(
      buildSacTransfer(input({ fee: "200", sorobanFees: { instructions: 500_000, readBytes: 2_000, writeBytes: 2_000, resourceFee: 7_000_000n } })).xdr,
    );
    expect(customSoroban.fee).toBe("7000200");
  });

  it("uses the given network passphrase and a custom timeout", () => {
    const result = buildSacTransfer(input({ networkPassphrase: Networks.PUBLIC, timeoutSeconds: 30 }));
    const { tx, contractAddress } = transferOf(result.xdr, Networks.PUBLIC);

    expect(contractAddress).toBe(asset.contractId(Networks.PUBLIC));
    expect(tx.timeBounds?.maxTime).toBe(String(NOW_SECONDS + 30));
  });

  it("never accepts or stores a secret key", () => {
    const secret = payer.secret();
    for (const bad of [input({ source: secret }), input({ destination: secret }), input({ source: payer as unknown as string })]) {
      const error = refusal(() => buildSacTransfer(bad));
      expect(error).toBeInstanceOf(MuxPayError);
      expect(["invalid_source_account", "invalid_destination"]).toContain(error.code);
      expect(error.message).not.toContain(secret);
    }

    const withExtra = buildSacTransfer({ ...input(), signerSecret: secret } as unknown as BuildSacTransferInput);
    expect(Object.keys(withExtra).sort()).toEqual(["transaction", "xdr"]);
    expect(withExtra.xdr).not.toContain(secret);
  });

  it("refuses a source that is not a G public account, without echoing the input", () => {
    const bad = "not-a-public-key";
    for (const source of [bad, "", other.publicKey().replace("G", "M"), contractId, undefined]) {
      const error = refusal(() => buildSacTransfer(input({ source: source as string })));
      expect(error.code).toBe("invalid_source_account");
      if (typeof source === "string" && source.length > 0) expect(error.message).not.toContain(source);
    }
  });

  it("refuses a destination that is not a W address, without echoing the input", () => {
    const tampered = `${wAddress.slice(0, -1)}${wAddress.endsWith("A") ? "B" : "A"}`;
    for (const destination of [
      contractId,
      payer.publicKey(),
      "MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVAAAAAAAAAAAAAJLK",
      tampered,
      "",
      undefined,
    ]) {
      const error = refusal(() => buildSacTransfer(input({ destination: destination as string })));
      expect(error.code).toBe("invalid_destination");
      if (typeof destination === "string" && destination.length > 0) expect(error.message).not.toContain(destination);
    }
  });

  it.each([
    ["zero bigint", 0n],
    ["negative bigint", -1n],
    ["zero string", "0"],
    ["fractional string", "1.5"],
    ["negative string", "-1"],
    ["empty string", ""],
    ["number", 25],
    ["above int64", 2n ** 63n],
    ["string above int64", (2n ** 63n).toString()],
  ])("refuses an invalid amount (%s)", (_label, amount) => {
    expect(refusal(() => buildSacTransfer(input({ amount: amount as bigint }))).code).toBe("invalid_amount");
  });

  it("refuses invalid sequence, asset, network passphrase, fee and timeout with stable codes", () => {
    const cases: Array<[Partial<BuildSacTransferInput>, string]> = [
      [{ sequence: "" }, "invalid_sequence"],
      [{ sequence: "-1" }, "invalid_sequence"],
      [{ sequence: "12abc" }, "invalid_sequence"],
      [{ sequence: (2n ** 63n).toString() }, "invalid_sequence"],
      [{ asset: { code: "MUXUSD" } as unknown as Asset }, "invalid_asset"],
      [{ asset: "native" as unknown as Asset }, "invalid_asset"],
      [{ networkPassphrase: "" }, "invalid_network_passphrase"],
      [{ networkPassphrase: undefined as unknown as string }, "invalid_network_passphrase"],
      [{ fee: "0" }, "invalid_fee"],
      [{ fee: "-1" }, "invalid_fee"],
      [{ fee: "1.5" }, "invalid_fee"],
      [{ fee: (2n ** 32n).toString() }, "invalid_fee"],
      [{ timeoutSeconds: 0 }, "invalid_timeout"],
      [{ timeoutSeconds: -5 }, "invalid_timeout"],
      [{ timeoutSeconds: 1.5 }, "invalid_timeout"],
      [{ timeoutSeconds: Number.NaN }, "invalid_timeout"],
    ];
    for (const [overrides, code] of cases) {
      expect(refusal(() => buildSacTransfer(input(overrides))).code, JSON.stringify(overrides)).toBe(code);
    }
    expect(refusal(() => buildSacTransfer(null as unknown as BuildSacTransferInput)).code).toBe("invalid_input");
    expect(refusal(() => buildSacTransfer([] as unknown as BuildSacTransferInput)).code).toBe("invalid_input");
  });
});

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseSacEvent, type RpcContractEvent } from "./sac-event.js";

/**
 * Experiment E-02 (R-02): the edges of a SAC transfer to a `W...` address, captured on testnet on 2026-12-24 by
 * `scripts/spikes/r02-edge-cases.mjs`. Each fixture is a raw RPC event; the table in
 * `docs/research/technical-validation.md` (section 11) has the transaction hashes and the outcomes that did not
 * produce an event (refused by the network, so there is nothing to capture).
 */

interface Fixture {
  txHash: string;
  ledger: number;
  sacContractId: string;
  destinationW: string;
  amountStroops: string;
  event: { id: string; ledgerClosedAt: string; topicXdr: string[]; valueXdr: string };
}
const load = (name: string): Fixture => JSON.parse(readFileSync(fileURLToPath(new URL(`../fixtures/r02/${name}.json`, import.meta.url)), "utf8")) as Fixture;
const asRpc = (f: Fixture): RpcContractEvent => ({
  id: f.event.id,
  type: "contract",
  ledger: f.ledger,
  ledgerClosedAt: f.event.ledgerClosedAt,
  contractId: f.sacContractId,
  txHash: f.txHash,
  topic: f.event.topicXdr,
  value: f.event.valueXdr,
});
const parse = (name: string) => {
  const f = load(name);
  return { f, result: parseSacEvent(asRpc(f), new Set([f.sacContractId])) };
};

const U64_MAX = 2n ** 64n - 1n;
const VAULT = "CD2ZKRSCM3KRVVDG4WRBTGESO4WJAUGP4JYCHD6MSMYU6XPH4SDNL7DG";

describe("E-02 edge cases, as the network answered them", () => {
  it("mux id 0: the network accepts it, the event carries to_muxed_id 0, and the parser keeps it apart from no id", () => {
    const { result } = parse("id-zero");
    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.transfer).toMatchObject({ kind: "transfer", to: VAULT, amount: 1_000_000n, muxedId: 0n });
    expect(result.transfer.muxedId).not.toBeNull();
  });

  it("mux id 2^64-1: the network accepts it and the parser returns it exactly, as a bigint", () => {
    const { result } = parse("id-u64-max");
    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.transfer.muxedId).toBe(U64_MAX);
    expect(Number(U64_MAX)).toBe(Number(U64_MAX - 1n)); // a double cannot tell these two ids apart, so the id must stay a bigint
  });

  it("a W over a contract that has no instance: the network accepts the transfer, the event names that contract", () => {
    const { result } = parse("undeployed");
    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.transfer.to).not.toBe(VAULT);
    expect(result.transfer.to).toMatch(/^C[A-Z2-7]{55}$/);
    expect(result.transfer.muxedId).toBe(7n);
  });

  it("the issuer as sender is a mint: two topics after the name, no sender, and the mux id is kept", () => {
    const { result } = parse("mint");
    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.transfer).toMatchObject({ kind: "mint", from: null, to: VAULT, amount: 1_000_000n, muxedId: 1002n });
    expect(result.transfer.asset).toMatch(/^MUXUSD:G/);
  });

  it("an AUTH_REQUIRED asset after the issuer authorized the vault parses like any other mint", () => {
    const { result } = parse("authreq-mint-after");
    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.transfer).toMatchObject({ kind: "mint", from: null, to: VAULT, muxedId: 1010n });
    expect(result.transfer.asset).toMatch(/^AUTHREQ:G/);
  });

  it("none of the five is accepted from a contract that is not registered", () => {
    for (const name of ["id-zero", "id-u64-max", "undeployed", "mint", "authreq-mint-after"]) {
      const f = load(name);
      expect(parseSacEvent(asRpc(f), new Set()), name).toEqual({ status: "ignored", reason: "unregistered_contract" });
    }
  });
});

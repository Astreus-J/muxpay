import type { NormalizedRemoval, NormalizedTransfer } from "@muxpay/stellar";
import { describe, expect, it } from "vitest";
import {
  decideMatch,
  decideMovement,
  destinationKey,
  outflowOf,
  removalOf,
  TenantMismatchError,
  type MatchDecision,
  type MatchDestination,
  type MatchVault,
} from "./match-decision.js";

const SAC = "CSAC1";
const OTHER_SAC = "CSAC2";
const VAULT_A = "CVAULTA";
const VAULT_B = "CVAULTB";

const vaultA: MatchVault = { id: "va", tenantId: "tenant-1", assets: new Map([[SAC, "asset-1"]]) };
const vaultB: MatchVault = { id: "vb", tenantId: "tenant-2", assets: new Map([[SAC, "asset-1"]]) };
const vaults = new Map([
  [VAULT_A, vaultA],
  [VAULT_B, vaultB],
]);

const destinations = new Map<string, MatchDestination>([
  [destinationKey("va", 7n), { id: "d-a7", tenantId: "tenant-1", customerId: "cust-a" }],
  [destinationKey("va", 0n), { id: "d-a0", tenantId: "tenant-1", customerId: "cust-zero" }],
  [destinationKey("vb", 7n), { id: "d-b7", tenantId: "tenant-2", customerId: "cust-b" }],
  [destinationKey("va", 18_446_744_073_709_551_615n), { id: "d-a-max", tenantId: "tenant-1", customerId: "cust-max" }],
]);

function transfer(over: Partial<NormalizedTransfer>): NormalizedTransfer {
  return {
    kind: "transfer",
    eventId: "0000000000000000001-0000000000",
    ledger: 1,
    ledgerClosedAt: "2026-12-18T10:00:00Z",
    txHash: "ab".repeat(32),
    contractId: SAC,
    asset: "MUXUSD:GISSUER",
    from: "GSENDER",
    to: VAULT_A,
    amount: 100n,
    muxedId: null,
    ...over,
  };
}

const confirmed = (vault: MatchVault, destinationId: string, customerId: string): MatchDecision => ({
  outcome: "payment",
  status: "confirmed",
  tenantId: vault.tenantId,
  vaultId: vault.id,
  assetId: "asset-1",
  destinationId,
  customerId,
});
const unattributed = (vault: MatchVault): MatchDecision => ({
  outcome: "payment",
  status: "unattributed",
  tenantId: vault.tenantId,
  vaultId: vault.id,
  assetId: "asset-1",
  destinationId: null,
  customerId: null,
});

describe("decideMatch", () => {
  const cases: { name: string; transfer: Partial<NormalizedTransfer>; expected: MatchDecision }[] = [
    // rule 1: ignore
    {
      name: "ignores a transfer to an account that is not a vault",
      transfer: { to: "GSOMEWALLET", muxedId: 7n },
      expected: { outcome: "ignore", reason: "not_a_vault" },
    },
    {
      name: "ignores a transfer to a contract that is not a vault",
      transfer: { to: "COTHERCONTRACT" },
      expected: { outcome: "ignore", reason: "not_a_vault" },
    },
    {
      name: "ignores a transfer of an asset the vault does not hold",
      transfer: { contractId: OTHER_SAC, muxedId: 7n },
      expected: { outcome: "ignore", reason: "asset_not_held" },
    },
    { name: "ignores a transfer that moved nothing", transfer: { amount: 0n, muxedId: 7n }, expected: { outcome: "ignore", reason: "zero_amount" } },
    // a vault sending to itself: nothing came in, with or without a mux id
    { name: "ignores a vault sending to itself", transfer: { from: VAULT_A }, expected: { outcome: "ignore", reason: "self_transfer" } },
    {
      name: "ignores a vault sending to itself with a mux id of one of its customers",
      transfer: { from: VAULT_A, muxedId: 7n },
      expected: { outcome: "ignore", reason: "self_transfer" },
    },
    { name: "a vault sending to another vault is still a payment of the receiver", transfer: { from: VAULT_B, to: VAULT_A }, expected: unattributed(vaultA) },
    // rule 2: plain transfer
    { name: "a plain transfer into a vault is unattributed", transfer: {}, expected: unattributed(vaultA) },
    { name: "a mint into a vault, with no sender, is unattributed", transfer: { kind: "mint", from: null }, expected: unattributed(vaultA) },
    // rule 3: known destination
    { name: "a known mux id is confirmed with its customer", transfer: { muxedId: 7n }, expected: confirmed(vaultA, "d-a7", "cust-a") },
    {
      name: "mux id 0 is looked up like any id (it is tested against null, not for being falsy)",
      transfer: { muxedId: 0n },
      expected: confirmed(vaultA, "d-a0", "cust-zero"),
    },
    {
      name: "the largest u64 mux id is matched exactly",
      transfer: { muxedId: 18_446_744_073_709_551_615n },
      expected: confirmed(vaultA, "d-a-max", "cust-max"),
    },
    {
      name: "the same mux id in another vault is another destination, of another tenant",
      transfer: { to: VAULT_B, muxedId: 7n },
      expected: confirmed(vaultB, "d-b7", "cust-b"),
    },
    // rule 4: unknown destination
    { name: "an unknown mux id is unattributed, without a customer", transfer: { muxedId: 8n }, expected: unattributed(vaultA) },
    {
      name: "a mux id that exists only in another vault is unattributed here",
      transfer: { to: VAULT_B, muxedId: 0n },
      expected: unattributed(vaultB),
    },
    {
      name: "an id one above the largest known is not confused with it",
      transfer: { muxedId: 18_446_744_073_709_551_614n },
      expected: unattributed(vaultA),
    },
  ];

  it.each(cases)("$name", ({ transfer: over, expected }) => {
    expect(decideMatch(transfer(over), vaults, destinations)).toEqual(expected);
  });

  it("never gives a payment a customer of another tenant than its vault", () => {
    const corrupt = new Map<string, MatchDestination>([[destinationKey("va", 7n), { id: "d-x", tenantId: "tenant-2", customerId: "cust-b" }]]);
    expect(() => decideMatch(transfer({ muxedId: 7n }), vaults, corrupt)).toThrow(TenantMismatchError);
  });

  it("takes the tenant from the vault, whatever the transfer says", () => {
    const decision = decideMatch(transfer({ to: VAULT_B }), vaults, destinations);
    expect(decision).toMatchObject({ tenantId: "tenant-2", vaultId: "vb" });
  });

  it("a destination key does not collide for ids that share a prefix", () => {
    expect(destinationKey("va", 1n)).not.toBe(destinationKey("va", 11n));
    expect(destinationKey("v", 11n)).not.toBe(destinationKey("v1", 1n));
  });
});

describe("decideMovement", () => {
  const outflow = (over: Partial<NormalizedTransfer>) => {
    const candidate = outflowOf(transfer({ from: VAULT_A, to: "GWALLET", ...over }));
    if (candidate === null) throw new Error("no candidate");
    return candidate;
  };
  const removal = (over: Partial<NormalizedRemoval>): NormalizedRemoval => ({
    kind: "clawback",
    eventId: "0000000000000000001-0000000000",
    ledger: 1,
    ledgerClosedAt: "2026-12-18T10:00:00Z",
    txHash: "ab".repeat(32),
    contractId: SAC,
    asset: "MUXUSD:GISSUER",
    from: VAULT_A,
    amount: 40n,
    ...over,
  });

  it("is a movement of the vault the amount left", () => {
    expect(decideMovement(outflow({}), vaults)).toEqual({ outcome: "movement", tenantId: "tenant-1", vaultId: "va", assetId: "asset-1" });
    expect(decideMovement(outflow({ from: VAULT_B }), vaults)).toEqual({ outcome: "movement", tenantId: "tenant-2", vaultId: "vb", assetId: "asset-1" });
  });

  it("reads a transfer as an outflow, and a burn or a clawback as what they are", () => {
    expect(outflow({}).kind).toBe("outflow");
    expect(removalOf(removal({ kind: "burn" })).kind).toBe("burn");
    expect(removalOf(removal({ kind: "clawback" }))).toEqual({ kind: "clawback", from: VAULT_A, contractId: SAC, amount: 40n });
    expect(decideMovement(removalOf(removal({})), vaults)).toMatchObject({ outcome: "movement", vaultId: "va" });
  });

  it("has no outflow in a mint, which has no sender", () => {
    expect(outflowOf(transfer({ kind: "mint", from: null }))).toBeNull();
  });

  it("ignores an address that is not a vault we follow", () => {
    expect(decideMovement(outflow({ from: "GWALLET" }), vaults)).toEqual({ outcome: "ignore", reason: "not_a_vault" });
    expect(decideMovement(removalOf(removal({ from: "CSOMEONE" })), vaults)).toEqual({ outcome: "ignore", reason: "not_a_vault" });
  });

  it("ignores an asset the vault does not hold", () => {
    expect(decideMovement(outflow({ contractId: OTHER_SAC }), vaults)).toEqual({ outcome: "ignore", reason: "asset_not_held" });
    expect(decideMovement(removalOf(removal({ contractId: OTHER_SAC })), vaults)).toEqual({ outcome: "ignore", reason: "asset_not_held" });
  });

  it("ignores an amount of zero", () => {
    expect(decideMovement(outflow({ amount: 0n }), vaults)).toEqual({ outcome: "ignore", reason: "zero_amount" });
  });
});

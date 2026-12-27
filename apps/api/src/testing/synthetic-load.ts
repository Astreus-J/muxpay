import type { RpcContractEvent } from "@muxpay/stellar";
import { accountAddress, contractAddress, sacEvent } from "./sac-events.js";

/**
 * A deterministic generator of SAC `transfer` events for volume tests (QA-07). The same spec always gives the same
 * events, so two runs measure the same work. The events are real XDR and go through the real parser.
 */

/** How many events of each kind a ledger holds, as weights: only their proportions matter. */
export interface LoadMix {
  /** To a vault with a mux id that one of its destinations owns: becomes a `confirmed` payment. */
  confirmed: number;
  /** To a vault with a mux id nobody owns: becomes an `unattributed` payment. */
  unknownId: number;
  /** To a vault with no mux id: becomes an `unattributed` payment. */
  plain: number;
  /** To a wallet that is not a vault: stored and ignored. */
  noise: number;
}

/** What most of the traffic of a SAC looks like for an operator: mostly known customers, the rest is noise and strays. */
export const DEFAULT_MIX: LoadMix = { confirmed: 60, unknownId: 5, plain: 5, noise: 30 };

export interface LoadVault {
  contractId: string;
  /** Mux ids that belong to a destination of this vault. */
  muxIds: bigint[];
}

export interface SyntheticLoadSpec {
  /** The SAC that emits every event. */
  sac: string;
  vaults: LoadVault[];
  /** The first ledger. Event ids are unique per database, so a test that shares one must pick a range of its own. */
  startLedger: number;
  ledgers: number;
  eventsPerLedger: number;
  mix?: LoadMix;
  seed?: number;
}

export type LoadKind = keyof LoadMix;
const KINDS: LoadKind[] = ["confirmed", "unknownId", "plain", "noise"];

/** Whole events per kind, by the largest remainder, so that they add up to `total` and follow the weights as closely as whole events can. */
export function mixCounts(total: number, mix: LoadMix): Record<LoadKind, number> {
  const weight = KINDS.reduce((sum, kind) => sum + mix[kind], 0);
  if (!(weight > 0) || KINDS.some((kind) => !(mix[kind] >= 0)))
    throw new RangeError("The mix needs weights that are not negative and add up to more than zero.");
  const exact = KINDS.map((kind) => ({ kind, share: (total * mix[kind]) / weight }));
  const counts = Object.fromEntries(exact.map(({ kind, share }) => [kind, Math.floor(share)])) as Record<LoadKind, number>;
  let left = total - KINDS.reduce((sum, kind) => sum + counts[kind], 0);
  for (const { kind } of [...exact].sort((a, b) => (b.share % 1) - (a.share % 1) || KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind))) {
    if (left === 0) break;
    counts[kind] += 1;
    left -= 1;
  }
  return counts;
}

/** A small seeded generator (mulberry32): the same seed gives the same numbers on every machine. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function pick<T>(items: readonly T[], next: () => number): T {
  const item = items[Math.floor(next() * items.length)];
  if (item === undefined) throw new RangeError("Nothing to pick from.");
  return item;
}

/** 32 bytes of hex that differ for every event. */
const txHashOf = (ledger: number, index: number): string => (ledger.toString(16).padStart(8, "0") + index.toString(16).padStart(8, "0")).repeat(4);

/** A mux id above anything a destination holds, so it can never match one. */
export function unknownMuxId(known: ReadonlySet<bigint>, next: () => number): bigint {
  let candidate = 1_000_000_000n + BigInt(Math.floor(next() * 1_000_000_000));
  while (known.has(candidate)) candidate += 1n;
  return candidate;
}

/** The events of the ledger `startLedger + offset`, in the node's order. */
export function syntheticLedger(spec: SyntheticLoadSpec, offset: number): RpcContractEvent[] {
  if (spec.vaults.length === 0 || spec.vaults.some((vault) => vault.muxIds.length === 0)) throw new RangeError("Every vault needs at least one mux id.");
  const next = random((spec.seed ?? 1) * 1_000_003 + offset);
  const counts = mixCounts(spec.eventsPerLedger, spec.mix ?? DEFAULT_MIX);
  const slots = KINDS.flatMap((kind) => Array.from({ length: counts[kind] }, () => kind));
  for (let i = slots.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    const held = slots[i];
    const other = slots[j];
    if (held === undefined || other === undefined) continue;
    slots[i] = other;
    slots[j] = held;
  }
  const ledger = spec.startLedger + offset;
  const known = new Set(spec.vaults.flatMap((vault) => vault.muxIds));
  return slots.map((kind, index) => {
    const base = { sac: spec.sac, ledger, index, amount: BigInt(1 + Math.floor(next() * 1_000_000)), txHash: txHashOf(ledger, index) };
    const vault = pick(spec.vaults, next);
    switch (kind) {
      case "confirmed":
        return sacEvent({ ...base, to: vault.contractId, muxId: pick(vault.muxIds, next) });
      case "unknownId":
        return sacEvent({ ...base, to: vault.contractId, muxId: unknownMuxId(known, next) });
      case "plain":
        return sacEvent({ ...base, to: vault.contractId });
      case "noise":
        return sacEvent({ ...base, to: accountAddress(1_000_000 + Math.floor(next() * 50_000)) });
    }
  });
}

/** The ledgers of the spec, one after the other, made when asked for so that a long run never holds them all. */
export function* syntheticLedgers(spec: SyntheticLoadSpec): Generator<RpcContractEvent[]> {
  for (let offset = 0; offset < spec.ledgers; offset += 1) yield syntheticLedger(spec, offset);
}

/** Contract addresses for `count` vaults, distinct per seed. */
export const syntheticVaultAddresses = (count: number, firstSeed: number): string[] => Array.from({ length: count }, (_, i) => contractAddress(firstSeed + i));

import type { ContractInstance } from "./contract-instance.js";

/**
 * Decides whether a contract read from the chain may be registered as a MuxPay vault (S-05, threat T-15).
 *
 * The only evidence MuxPay has that a contract can be trusted to hold funds the tenant believes are recoverable is its code:
 * the vault is not upgradeable, so the Wasm hash on its instance entry identifies exactly what it can do. The hash is compared
 * with an allow-list taken from a reproducible build (`MUXPAY_VAULT_WASM_HASHES`).
 *
 * The development override (`allowUnverified`) lets an unknown *code* through and nothing else: a contract that does not exist,
 * or that is not Wasm (a Stellar Asset Contract has no code to check), is refused whatever the policy says.
 *
 * This function decides; it does not log. A caller that gets `unverified` must say so loudly, since it is a vault nobody checked.
 */

export interface VaultCodePolicy {
  /** Wasm hashes (64 lowercase hex characters) of builds that are trusted as vaults. */
  allowList: readonly string[];
  /** Development only: accept Wasm code that is not on the allow-list. */
  allowUnverified: boolean;
}

export type VaultCodeRefusal =
  /** The ledger has no instance entry for the address. */
  | { status: "refused"; reason: "not_found" }
  /** The entry is a Stellar Asset Contract or an executable this code does not know. */
  | { status: "refused"; reason: "not_wasm" }
  /** Wasm code whose hash is not on the allow-list, and the override is off. */
  | { status: "refused"; reason: "unknown_code"; wasmHash: string };

export type VaultCodeVerdict =
  /** On the allow-list. */
  | { status: "trusted"; wasmHash: string }
  /** Not on the allow-list, let through only because the development override is on. */
  | { status: "unverified"; wasmHash: string }
  | VaultCodeRefusal;

export function verifyVaultCode(instance: ContractInstance | null, policy: VaultCodePolicy): VaultCodeVerdict {
  if (instance === null) return { status: "refused", reason: "not_found" };
  if (instance.kind !== "wasm") return { status: "refused", reason: "not_wasm" };
  if (policy.allowList.includes(instance.wasmHash)) return { status: "trusted", wasmHash: instance.wasmHash };
  if (policy.allowUnverified) return { status: "unverified", wasmHash: instance.wasmHash };
  return { status: "refused", reason: "unknown_code", wasmHash: instance.wasmHash };
}

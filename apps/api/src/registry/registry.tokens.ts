import type { ContractInstanceLookup } from "@muxpay/stellar";

/** Reads what a contract is from the chain. The module wires the RPC client in; tests wire a fake. */
export type ReadContract = (contractId: string) => Promise<ContractInstanceLookup>;

export const READ_CONTRACT = Symbol("READ_CONTRACT");

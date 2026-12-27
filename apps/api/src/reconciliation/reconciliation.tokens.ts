import type { TokenBalanceLookup } from "@muxpay/stellar";

/** Reads what a contract holds of a token from the chain. The module wires the RPC client in; tests wire a fake. */
export type ReadTokenBalance = (tokenContractId: string, holderContractId: string) => Promise<TokenBalanceLookup>;

export const READ_TOKEN_BALANCE = Symbol("READ_TOKEN_BALANCE");

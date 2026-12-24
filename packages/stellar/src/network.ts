/**
 * The networks MuxPay runs on. `STELLAR_NETWORK` in the API names one of these; the passphrase is what signs and what a
 * contract id is derived from, so two networks never share a contract id for the same asset.
 */
export type StellarNetwork = "testnet" | "mainnet";

export interface NetworkPreset {
  /** The network passphrase, as `Networks.TESTNET` and `Networks.PUBLIC` in `@stellar/stellar-sdk`. */
  readonly passphrase: string;
  /** A public RPC to use when none is configured. Mainnet has none: a deployment picks its own provider. */
  readonly defaultRpcUrl: string | undefined;
}

export const NETWORKS: Readonly<Record<StellarNetwork, NetworkPreset>> = {
  testnet: { passphrase: "Test SDF Network ; September 2015", defaultRpcUrl: "https://soroban-testnet.stellar.org" },
  mainnet: { passphrase: "Public Global Stellar Network ; September 2015", defaultRpcUrl: undefined },
};

export function isStellarNetwork(value: unknown): value is StellarNetwork {
  return value === "testnet" || value === "mainnet";
}

/** The network a passphrase belongs to, or `undefined` for any other (a standalone or futurenet passphrase). */
export function networkOfPassphrase(passphrase: string): StellarNetwork | undefined {
  return (Object.keys(NETWORKS) as StellarNetwork[]).find((name) => NETWORKS[name].passphrase === passphrase);
}

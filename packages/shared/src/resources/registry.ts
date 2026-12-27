import { z } from "zod";

export const networkSchema = z.enum(["testnet", "mainnet"]).describe("Must be the network this deployment is configured for.");
const contractId = z.string().regex(/^C[A-Z2-7]{55}$/, "Must be a contract id: C and 55 base32 characters.");

export const registerAssetSchema = z.object({
  network: networkSchema,
  sacContractId: contractId.describe("The Stellar Asset Contract of the asset. The code, issuer and decimals are read from the chain."),
});

export const assetSchema = z.object({
  id: z.uuid(),
  network: networkSchema,
  sacContractId: contractId,
  code: z.string().describe("`XLM` for the native asset."),
  issuer: z.string().nullable().describe("Null for the native asset."),
  decimals: z.number().int().min(0).max(38),
});

export const registerVaultSchema = z.object({ network: networkSchema, contractId });

export const vaultSchema = z.object({
  id: z.uuid(),
  network: networkSchema,
  contractId,
  wasmHash: z.string().regex(/^[0-9a-f]{64}$/),
  status: z.enum(["pending", "verified", "disabled"]).describe("Only a verified vault is followed by the indexer."),
  registeredFromLedger: z.string().nullable().describe("The ledger the node was at when the vault was registered. A string: ledgers are 64-bit."),
  createdAt: z.iso.datetime(),
  assets: z.array(z.object({ assetId: z.uuid(), enabled: z.boolean() })),
});

export const enableVaultAssetSchema = z.object({ assetId: z.uuid() });
export const vaultAssetSchema = z.object({ vaultId: z.uuid(), assetId: z.uuid(), enabled: z.boolean() });

export type Network = z.infer<typeof networkSchema>;
export type Asset = z.infer<typeof assetSchema>;
export type Vault = z.infer<typeof vaultSchema>;
export type VaultAsset = z.infer<typeof vaultAssetSchema>;
export type RegisterAssetInput = z.infer<typeof registerAssetSchema>;
export type RegisterVaultInput = z.infer<typeof registerVaultSchema>;
export type EnableVaultAssetInput = z.infer<typeof enableVaultAssetSchema>;

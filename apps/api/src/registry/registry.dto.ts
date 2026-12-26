import { assetSchema, enableVaultAssetSchema, registerAssetSchema, registerVaultSchema, vaultAssetSchema, vaultSchema } from "@muxpay/shared";
import type { Asset, RegisterAssetInput, RegisterVaultInput, Vault, VaultAsset } from "@muxpay/shared";
import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import { pageOf } from "../common/pagination.js";

export { assetSchema, enableVaultAssetSchema, registerAssetSchema, registerVaultSchema, vaultAssetSchema, vaultSchema };
export type AssetView = Asset;
export type VaultView = Vault;
export type VaultAssetView = VaultAsset;
export type { RegisterAssetInput, RegisterVaultInput };

export class RegisterAssetDto extends createZodDto(registerAssetSchema) {}
export class AssetDto extends createZodDto(assetSchema) {}
export class AssetPageDto extends createZodDto(pageOf(assetSchema)) {}
export class RegisterVaultDto extends createZodDto(registerVaultSchema) {}
export class VaultDto extends createZodDto(vaultSchema) {}
export class VaultPageDto extends createZodDto(pageOf(vaultSchema)) {}
export class EnableAssetDto extends createZodDto(enableVaultAssetSchema) {}
export class VaultAssetDto extends createZodDto(vaultAssetSchema) {}
export class VaultIdParams extends createZodDto(z.object({ id: z.uuid() })) {}

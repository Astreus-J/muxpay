import { deriveSacContractId, type ContractInstanceLookup, type SacAsset } from "@muxpay/stellar";
import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { loadConfig, type AppConfig } from "../common/config.js";
import { TEST_ENV } from "../common/test-config.js";
import { AppException } from "../common/errors.js";
import type { PrismaService } from "../database/prisma.service.js";
import { AssetsService } from "./assets.service.js";

// What the service decides for a deployment on each network, with no database: the registry table is a fake that keeps what is created.
const asset: SacAsset = { type: "credit", code: "USDC", issuer: Keypair.random().publicKey() };

function serviceFor(network: "testnet" | "mainnet", chain: Map<string, ContractInstanceLookup["instance"]>) {
  const config: AppConfig = loadConfig({ ...TEST_ENV, STELLAR_NETWORK: network, STELLAR_RPC_URLS: "https://rpc.example" });
  const created: unknown[] = [];
  const prisma = {
    asset: {
      findUnique: () => Promise.resolve(null),
      create: ({ data }: { data: Record<string, unknown> }) => {
        created.push(data);
        return Promise.resolve({ id: "asset-1", ...data });
      },
    },
  } as unknown as PrismaService;
  const read = (id: string): Promise<ContractInstanceLookup> => Promise.resolve({ instance: chain.get(id) ?? null, latestLedger: 9 });
  return { service: new AssetsService(prisma, config, read), created };
}

describe("AssetsService.register on each network", () => {
  it("accepts a SAC at the address its asset has on the network the deployment follows", async () => {
    for (const network of ["testnet", "mainnet"] as const) {
      const id = deriveSacContractId(asset, network);
      const { service, created } = serviceFor(network, new Map([[id, { kind: "stellar_asset", asset, decimals: 7 }]]));
      const registered = await service.register({ network, sacContractId: id });
      expect(registered.created).toBe(true);
      expect(created).toEqual([expect.objectContaining({ network, sacContractId: id, code: "USDC", issuer: asset.issuer })]);
    }
  });

  it("refuses, on mainnet, a SAC at the address its asset has on testnet", async () => {
    const onTestnet = deriveSacContractId(asset, "testnet");
    const { service, created } = serviceFor("mainnet", new Map([[onTestnet, { kind: "stellar_asset", asset, decimals: 7 }]]));
    const failure = await service.register({ network: "mainnet", sacContractId: onTestnet }).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(AppException);
    expect(failure).toMatchObject({ status: 422 });
    expect(String((failure as AppException).message)).toContain("mainnet");
    expect(created).toEqual([]);
  });
});

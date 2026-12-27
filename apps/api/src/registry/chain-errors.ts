import { ContractInstanceError, isRpcError, type ContractInstanceLookup } from "@muxpay/stellar";
import { AppException, ErrorCode } from "../common/errors.js";
import type { ReadContract } from "./registry.tokens.js";

type Refusal = typeof ErrorCode.AssetNotSupported | typeof ErrorCode.VaultNotVerified;

/**
 * Reads a contract for a registration. What the chain says about the contract becomes a 422 with the code of the
 * registration (`asset_not_supported`, `vault_not_verified`); a node that cannot be reached becomes a 503, because
 * the caller did nothing wrong and can retry. A request the node calls invalid is our bug and stays a 500.
 */
export async function readForRegistration(read: ReadContract, contractId: string, refusal: Refusal): Promise<ContractInstanceLookup> {
  try {
    return await read(contractId);
  } catch (err) {
    if (err instanceof ContractInstanceError) throw new AppException(422, refusal, "The contract's instance on the ledger could not be read.");
    if (isRpcError(err) && err.kind !== "request") {
      throw new AppException(503, ErrorCode.ServiceUnavailable, "The Stellar node could not be reached to verify the contract. Try again.");
    }
    throw err;
  }
}

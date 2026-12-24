import { createHash, randomBytes } from "node:crypto";
import {
  Address,
  BASE_FEE,
  Contract,
  Networks,
  Operation,
  rpc,
  scValToNative,
  StrKey,
  TransactionBuilder,
  xdr,
  type Keypair,
  type Transaction,
} from "@stellar/stellar-sdk";
import { readContractInstance, type LedgerEntryReader } from "./contract-instance.js";

/**
 * Deploys a `MuxPayVault` and proves, from the chain, that it is the code that was built (C-05).
 *
 * This is tenant-side tooling: the deployer pays the fees and signs nothing else. It never holds the owner key, because
 * `init` needs no authorization and the three roles are only addresses. The only secret that passes through here is the
 * deployer's seed, which is held in memory, handed to the SDK to sign and never put in a message, a log line or a file.
 *
 * Steps, each one transaction: upload the Wasm, create the contract from its hash, call `init`. Then the chain is read back:
 *  1. the hash the node reports for the upload equals the SHA-256 of the build output;
 *  2. the contract instance entry (`getLedgerEntries`, the same read that registers a vault) holds that hash;
 *  3. `owner()`, `operator()` and `treasury()` are the roles that were asked for.
 * The third check is not decoration: `init` can be called by anyone, once, so a vault that someone initialized in the gap
 * between the create and the `init` would answer with someone else's roles.
 */

/** Testnet only: this tooling is the demo's. A different passphrase is refused rather than guessed at. */
export const DEPLOY_NETWORK_PASSPHRASE: string = Networks.TESTNET;

export type VaultDeployErrorReason =
  | "invalid_input"
  | "wrong_network"
  | "hash_mismatch"
  | "transaction_failed"
  | "upload_hash_mismatch"
  | "instance_not_found"
  | "instance_hash_mismatch"
  | "roles_mismatch";

export class VaultDeployError extends Error {
  readonly reason: VaultDeployErrorReason;

  constructor(reason: VaultDeployErrorReason, message: string) {
    super(message);
    this.name = "VaultDeployError";
    this.reason = reason;
  }
}

export interface VaultRoles {
  owner: string;
  operator: string;
  treasury: string;
}

/** The part of `rpc.Server` this module uses, so a test can hand it a fake. */
export type DeployChain = Pick<rpc.Server, "getAccount" | "prepareTransaction" | "sendTransaction" | "pollTransaction" | "simulateTransaction">;

export interface DeployVaultOptions {
  chain: DeployChain;
  /** Reads the instance entry back; the `RpcClient` of this package fits. */
  reader: LedgerEntryReader;
  networkPassphrase: string;
  /** Pays the fees. Not an owner, operator or treasury. */
  deployer: Keypair;
  /** The build output (`muxpay_vault.wasm`). */
  wasm: Uint8Array;
  /** When given, the build output must hash to this (64 lowercase hex characters), or nothing is sent. */
  expectedWasmHash?: string;
  roles: VaultRoles;
  /** Progress lines. They carry public values only. */
  log?: (line: string) => void;
  /** Test seam. Default: 32 random bytes. */
  salt?: Uint8Array;
  /** Test seam: how long to wait for a transaction to be included, per attempt. */
  pollAttempts?: number;
}

export interface DeployedVault {
  contractId: string;
  /** SHA-256 of the build output, 64 lowercase hex characters; also what the node reports for the contract. */
  wasmHash: string;
  roles: VaultRoles;
  version: number;
  transactions: { upload: string; create: string; init: string };
  /** The ledger `init` was included in: the earliest a vault's events can start. */
  initLedger: number;
  /** The ledger the node answered at when the instance was read back. */
  verifiedAtLedger: number;
}

const HASH = /^[0-9a-f]{64}$/;

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const isRoleAddress = (value: unknown): value is string =>
  typeof value === "string" && (StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value));

/** Refuses what cannot be deployed before anything is sent. Messages never include the deployer's seed. */
export function checkDeployInput(options: Pick<DeployVaultOptions, "networkPassphrase" | "wasm" | "expectedWasmHash" | "roles">): string {
  if (options.networkPassphrase !== DEPLOY_NETWORK_PASSPHRASE) {
    throw new VaultDeployError("wrong_network", "Only Stellar testnet is supported by this tooling.");
  }
  if (options.wasm.length === 0) throw new VaultDeployError("invalid_input", "The Wasm file is empty.");
  for (const role of ["owner", "operator", "treasury"] as const) {
    if (!isRoleAddress(options.roles[role])) {
      throw new VaultDeployError("invalid_input", `The ${role} must be a G... account or a C... contract address.`);
    }
  }
  const localHash = sha256Hex(options.wasm);
  if (options.expectedWasmHash !== undefined) {
    if (!HASH.test(options.expectedWasmHash)) {
      throw new VaultDeployError("invalid_input", "The expected Wasm hash must be 64 lowercase hex characters.");
    }
    if (options.expectedWasmHash !== localHash) {
      throw new VaultDeployError("hash_mismatch", `The Wasm file hashes to ${localHash}, not to the expected ${options.expectedWasmHash}. Nothing was sent.`);
    }
  }
  return localHash;
}

interface Submitted {
  hash: string;
  ledger: number;
  returnValue: xdr.ScVal | undefined;
}

export async function deployVault(options: DeployVaultOptions): Promise<DeployedVault> {
  const localHash = checkDeployInput(options);
  const log = options.log ?? (() => undefined);
  const { chain, deployer, roles } = options;

  async function submit(label: string, operation: xdr.Operation): Promise<Submitted> {
    const account = await chain.getAccount(deployer.publicKey());
    const built = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: options.networkPassphrase })
      .addOperation(operation)
      .setTimeout(60)
      .build();
    const prepared: Transaction = await chain.prepareTransaction(built);
    prepared.sign(deployer);
    const sent = await chain.sendTransaction(prepared);
    if (sent.status === "ERROR") throw new VaultDeployError("transaction_failed", `The ${label} transaction was rejected by the node.`);
    const done = await chain.pollTransaction(sent.hash, { attempts: options.pollAttempts ?? 30 });
    if (done.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
      throw new VaultDeployError("transaction_failed", `The ${label} transaction ${sent.hash} did not succeed (${done.status}).`);
    }
    log(`${label}: transaction ${sent.hash} in ledger ${done.ledger}`);
    return { hash: sent.hash, ledger: done.ledger, returnValue: done.returnValue };
  }

  // 1. Upload. The node answers with the hash it stored the code under.
  const upload = await submit("upload", Operation.uploadContractWasm({ wasm: Buffer.from(options.wasm) }));
  const uploadedHash = upload.returnValue?.type === "scvBytes" ? Buffer.from(scValToNative(upload.returnValue) as Uint8Array).toString("hex") : undefined;
  if (uploadedHash !== localHash) {
    throw new VaultDeployError(
      "upload_hash_mismatch",
      `The node stored the upload under ${uploadedHash ?? "no hash"}, but the build output hashes to ${localHash}.`,
    );
  }

  // 2. Create the contract from that hash.
  const create = await submit(
    "create",
    Operation.createCustomContract({
      address: new Address(deployer.publicKey()),
      wasmHash: Buffer.from(localHash, "hex"),
      salt: Buffer.from(options.salt ?? randomBytes(32)),
    }),
  );
  const contractId = create.returnValue?.type === "scvAddress" ? Address.fromScVal(create.returnValue).toString() : undefined;
  if (contractId === undefined || !StrKey.isValidContract(contractId)) {
    throw new VaultDeployError("transaction_failed", "The create transaction did not return a contract address.");
  }
  log(`contract id: ${contractId}`);

  const read = async (fn: "owner" | "operator" | "treasury" | "version"): Promise<xdr.ScVal> => {
    const account = await chain.getAccount(deployer.publicKey());
    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: options.networkPassphrase })
      .addOperation(new Contract(contractId).call(fn))
      .setTimeout(60)
      .build();
    const sim = await chain.simulateTransaction(tx);
    if (!rpc.Api.isSimulationSuccess(sim) || sim.result === undefined) {
      throw new VaultDeployError("transaction_failed", `Reading ${fn}() from ${contractId} failed.`);
    }
    return sim.result.retval;
  };
  const notYours = (role: keyof VaultRoles, actual: string): VaultDeployError =>
    new VaultDeployError(
      "roles_mismatch",
      `The ${role} of ${contractId} is ${actual}, not ${roles[role]}. Someone initialized it first: do not register or fund this vault.`,
    );

  // 3. Initialize. Anyone could do this once the contract exists, so the roles are read back below.
  let init: Submitted;
  try {
    init = await submit(
      "init",
      new Contract(contractId).call("init", new Address(roles.owner).toScVal(), new Address(roles.operator).toScVal(), new Address(roles.treasury).toScVal()),
    );
  } catch (error) {
    // `init` fails when the vault already has roles. If they are not the ones asked for, say that instead of "failed".
    const owner = await read("owner").then(
      (value) => Address.fromScVal(value).toString(),
      () => undefined,
    );
    if (owner !== undefined && owner !== roles.owner) throw notYours("owner", owner);
    throw error;
  }

  // 4. Read it back from the chain.
  const lookup = await readContractInstance(options.reader, contractId);
  if (lookup.instance === null) throw new VaultDeployError("instance_not_found", `The ledger has no instance entry for ${contractId}.`);
  if (lookup.instance.kind !== "wasm") throw new VaultDeployError("instance_hash_mismatch", `${contractId} is not a Wasm contract.`);
  if (lookup.instance.wasmHash !== localHash) {
    throw new VaultDeployError("instance_hash_mismatch", `${contractId} runs code ${lookup.instance.wasmHash}, not the build output ${localHash}.`);
  }

  const actual: VaultRoles = {
    owner: Address.fromScVal(await read("owner")).toString(),
    operator: Address.fromScVal(await read("operator")).toString(),
    treasury: Address.fromScVal(await read("treasury")).toString(),
  };
  for (const role of ["owner", "operator", "treasury"] as const) {
    if (actual[role] !== roles[role]) throw notYours(role, actual[role]);
  }
  const versionValue = await read("version");
  const version = versionValue.type === "scvU32" ? versionValue.u32 : -1;
  log(`verified in ledger ${lookup.latestLedger}: code ${localHash}, roles as asked, version ${version}`);

  return {
    contractId,
    wasmHash: localHash,
    roles: actual,
    version,
    transactions: { upload: upload.hash, create: create.hash, init: init.hash },
    initLedger: init.ledger,
    verifiedAtLedger: lookup.latestLedger,
  };
}

/** The deployment as `.env` lines: public values only, for a person or a script to read. */
export function renderDeploymentEnv(deployed: DeployedVault, header = "Generated by scripts/deploy-vault.mjs"): string {
  return (
    [
      `# ${header}. Public values only; no key is ever written here.`,
      "VAULT_NETWORK=testnet",
      `VAULT_CONTRACT_ID=${deployed.contractId}`,
      `VAULT_WASM_SHA256=${deployed.wasmHash}`,
      `VAULT_OWNER=${deployed.roles.owner}`,
      `VAULT_OPERATOR=${deployed.roles.operator}`,
      `VAULT_TREASURY=${deployed.roles.treasury}`,
      `VAULT_VERSION=${deployed.version}`,
      `VAULT_INIT_LEDGER=${deployed.initLedger}`,
      `VAULT_UPLOAD_TX=${deployed.transactions.upload}`,
      `VAULT_CREATE_TX=${deployed.transactions.create}`,
      `VAULT_INIT_TX=${deployed.transactions.init}`,
    ].join("\n") + "\n"
  );
}

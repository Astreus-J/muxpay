/* eslint-disable @typescript-eslint/require-await -- the fake node answers at once, without waiting for anything */
import { Account, Address, Keypair, StrKey, xdr, type Transaction } from "@stellar/stellar-sdk";
import type { LedgerEntryReader } from "./contract-instance.js";
import { sha256Hex, type DeployChain, type VaultRoles } from "./vault-deploy.js";

// A fake node that is just enough of one: it records what was sent, answers like the real thing for each of the three
// transactions, and can be told to misbehave in the ways a real deployment can.

export const WASM = Buffer.from("not a real wasm, but the hash only cares about the bytes");
export const WASM_HASH = sha256Hex(WASM);
export const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 7));

export interface FakeChainOptions {
  /** What the node says the upload was stored under. Default: the real hash. */
  uploadedHash?: string;
  /** Who owns the vault when `init` runs: another owner here means someone was first. */
  alreadyInitializedBy?: VaultRoles;
  /** The roles `operator()` and `treasury()` answer with after a successful `init`, when they differ from the ones sent. */
  answerOperator?: string;
  /** Reject a transaction outright at `sendTransaction`. */
  rejectAt?: "upload" | "create" | "init";
  /** Make reads fail. */
  failReads?: boolean;
  /** Throw this from `getAccount`. */
  explodeWith?: Error;
  /** The contract address the create transaction answers with. Default: `CONTRACT_ID`. */
  createsContract?: string;
  /** Make the create transaction answer with nothing instead of an address. */
  createReturnsNothing?: boolean;
}

type Kind = "upload" | "create" | "init";

export class FakeChain {
  readonly sent: { kind: Kind; tx: Transaction }[] = [];
  readonly simulated: string[] = [];
  readonly polled: unknown[] = [];
  private roles: VaultRoles | undefined;
  private sequence = 100;
  private readonly results = new Map<string, { kind: Kind; ok: boolean }>();

  constructor(private readonly options: FakeChainOptions = {}) {
    this.roles = options.alreadyInitializedBy;
  }

  asChain(): DeployChain {
    return this as unknown as DeployChain;
  }

  async getAccount(address: string): Promise<Account> {
    if (this.options.explodeWith !== undefined) throw this.options.explodeWith;
    return new Account(address, String(this.sequence++));
  }

  async prepareTransaction(tx: Transaction): Promise<Transaction> {
    return tx;
  }

  async sendTransaction(tx: Transaction): Promise<{ status: string; hash: string }> {
    const kind = kindOf(tx);
    this.sent.push({ kind, tx });
    const hash = Buffer.from(tx.hash()).toString("hex");
    if (this.options.rejectAt === kind) return { status: "ERROR", hash };
    let ok = true;
    if (kind === "init") {
      if (this.roles !== undefined) ok = false;
      else this.roles = rolesOf(tx);
    }
    this.results.set(hash, { kind, ok });
    return { status: "PENDING", hash };
  }

  async pollTransaction(hash: string, options?: unknown): Promise<{ status: string; ledger: number; returnValue?: xdr.ScVal }> {
    this.polled.push(options);
    const result = this.results.get(hash);
    if (result === undefined || !result.ok) return { status: "FAILED", ledger: 0 };
    const ledger = 1000 + this.results.size;
    if (result.kind === "upload")
      return { status: "SUCCESS", ledger, returnValue: xdr.ScVal.scvBytes(Buffer.from(this.options.uploadedHash ?? WASM_HASH, "hex")) };
    if (result.kind === "create") {
      return {
        status: "SUCCESS",
        ledger,
        returnValue: this.options.createReturnsNothing === true ? xdr.ScVal.scvVoid() : new Address(this.options.createsContract ?? CONTRACT_ID).toScVal(),
      };
    }
    return { status: "SUCCESS", ledger, returnValue: xdr.ScVal.scvVoid() };
  }

  async simulateTransaction(tx: Transaction): Promise<unknown> {
    const name = invoked(tx).name;
    this.simulated.push(name);
    if (this.options.failReads === true || (this.roles === undefined && name !== "version")) return { error: "HostError: not initialized" };
    const roles = this.roles;
    const value =
      name === "version"
        ? xdr.ScVal.scvU32(1)
        : name === "operator" && this.options.answerOperator !== undefined
          ? new Address(this.options.answerOperator).toScVal()
          : new Address((roles as VaultRoles)[name as keyof VaultRoles]).toScVal();
    return { transactionData: {}, result: { auth: [], retval: value } };
  }
}

export function hostFunction(tx: Transaction): xdr.HostFunction {
  const op = tx.operations[0];
  if (op?.type !== "invokeHostFunction") throw new Error("not an invokeHostFunction");
  return op.func;
}

export function kindOf(tx: Transaction): Kind {
  const name = hostFunction(tx).type;
  if (name === "hostFunctionTypeUploadContractWasm") return "upload";
  if (name === "hostFunctionTypeCreateContract" || name === "hostFunctionTypeCreateContractV2") return "create";
  return "init";
}

export function invokeContractOf(tx: Transaction): xdr.InvokeContractArgs {
  const func = hostFunction(tx);
  if (func.type !== "hostFunctionTypeInvokeContract") throw new Error("not a contract call");
  return func.invokeContract;
}

export function createOf(tx: Transaction): xdr.CreateContractArgsV2 {
  const func = hostFunction(tx);
  if (func.type !== "hostFunctionTypeCreateContractV2") throw new Error("not a create");
  return func.createContractV2;
}

export function uploadOf(tx: Transaction): Uint8Array {
  const func = hostFunction(tx);
  if (func.type !== "hostFunctionTypeUploadContractWasm") throw new Error("not an upload");
  return func.wasm;
}

export function invoked(tx: Transaction): { name: string; args: xdr.ScVal[] } {
  const call = invokeContractOf(tx);
  return { name: call.functionName.toString(), args: call.args };
}

export function rolesOf(tx: Transaction): VaultRoles {
  const [owner, operator, treasury] = invoked(tx).args.map((arg) => Address.fromScVal(arg).toString());
  return { owner: owner as string, operator: operator as string, treasury: treasury as string };
}

/** A node that has the instance of `CONTRACT_ID` running `hash`, or nothing at all when `hash` is null. */
export function fakeReader(hash: string | null): LedgerEntryReader {
  return {
    async getLedgerEntries(keys) {
      const entries =
        hash === null
          ? []
          : [
              {
                key: keys[0] as string,
                xdr: xdr.LedgerEntryData.contractData(
                  new xdr.ContractDataEntry({
                    ext: xdr.ExtensionPoint.v0(),
                    contract: Address.fromString(CONTRACT_ID).toScAddress(),
                    key: xdr.ScVal.scvLedgerKeyContractInstance(),
                    durability: xdr.ContractDataDurability.persistent,
                    val: xdr.ScVal.scvContractInstance(
                      new xdr.ScContractInstance({ executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.from(hash, "hex")), storage: null }),
                    ),
                  }),
                ).toXDR("base64"),
              },
            ];
      return { entries, latestLedger: 4321 } as Awaited<ReturnType<LedgerEntryReader["getLedgerEntries"]>>;
    },
  };
}

export const ROLES: VaultRoles = { owner: Keypair.random().publicKey(), operator: Keypair.random().publicKey(), treasury: Keypair.random().publicKey() };

import { ConflictError } from "@muxpay/sdk";
import type { Asset, Customer, Destination, MuxPay, Vault } from "@muxpay/sdk";
import { DemoError } from "./config.ts";
import type { DemoConfig, PayerRef } from "./config.ts";

/** Seven decimals: the unit of a Stellar asset is 0.0000001 of it. */
const DECIMALS = 7;
export const UNIT = 10n ** BigInt(DECIMALS);

export interface DemoCustomer {
  readonly externalId: string;
  readonly name: string;
  /** In base units (7 decimals): 25, 40 and 7.5 MUXUSD. */
  readonly amount: bigint;
}

/** The scenario of docs/demo/demo-plan.md: three customers, each pays a different amount. */
export const DEMO_CUSTOMERS: readonly [DemoCustomer, DemoCustomer, DemoCustomer] = [
  { externalId: "alice", name: "Alice", amount: 25n * UNIT },
  { externalId: "bob", name: "Bob", amount: 40n * UNIT },
  { externalId: "carol", name: "Carol", amount: 75n * (UNIT / 10n) },
];

export function formatAmount(base: string | bigint): string {
  const value = typeof base === "bigint" ? base : BigInt(base);
  const whole = value / UNIT;
  const fraction = (value % UNIT).toString().padStart(DECIMALS, "0").replace(/0+$/, "");
  return fraction === "" ? whole.toString() : `${whole}.${fraction}`;
}

/** The payment object of the API (docs/api/README.md). */
export interface Payment {
  readonly id: string;
  readonly status: string;
  readonly customerId: string | null;
  readonly destinationId: string | null;
  readonly vaultId: string;
  readonly assetId: string;
  readonly amount: string;
  readonly from: string | null;
  readonly txHash: string;
  readonly ledger: number;
  readonly eventId: string;
  readonly occurredAt: string;
}

interface PageOf<T> {
  readonly data: readonly T[];
  readonly nextCursor: string | null;
}

interface CustomerBalances {
  readonly customerId: string;
  readonly balances: readonly { assetId: string; amount: string }[];
}

interface VaultBalances {
  readonly vaultId: string;
  readonly assets: readonly { assetId: string; total: string; attributed: string; unattributed: string; owedBack: string; outflows: string }[];
}

export interface Prepared {
  readonly asset: Asset;
  readonly vault: Vault;
  readonly rows: readonly { readonly spec: DemoCustomer; readonly customer: Customer; readonly destination: Destination }[];
}

export type Log = (line: string) => void;

async function findCustomer(mux: MuxPay, externalId: string): Promise<Customer | undefined> {
  for await (const customer of mux.customers.list({ limit: 100 })) {
    if (customer.externalId === externalId) return customer;
  }
  return undefined;
}

export async function ensureCustomer(mux: MuxPay, spec: DemoCustomer): Promise<{ customer: Customer; created: boolean }> {
  const known = await findCustomer(mux, spec.externalId);
  if (known !== undefined) return { customer: known, created: false };
  try {
    return { customer: await mux.customers.create({ externalId: spec.externalId, name: spec.name }), created: true };
  } catch (error) {
    // Created in the meantime by another run of this script: that is the customer asked for.
    if (!(error instanceof ConflictError)) throw error;
    const winner = await findCustomer(mux, spec.externalId);
    if (winner === undefined) throw error;
    return { customer: winner, created: false };
  }
}

export async function ensureDestination(mux: MuxPay, customer: Customer, vault: Vault): Promise<{ destination: Destination; created: boolean }> {
  const known = await mux.destinations.list({ customerId: customer.id, vaultId: vault.id, limit: 1 }).page();
  const first = known.data[0];
  if (first !== undefined) return { destination: first, created: false };
  return { destination: await mux.destinations.create({ customerId: customer.id, vaultId: vault.id, label: "demo" }), created: true };
}

/**
 * Registers the asset and the vault, lets the vault hold the asset, and gives each demo customer one destination on the
 * vault. Everything is looked up first, so running it again changes nothing.
 */
export async function prepare(mux: MuxPay, config: DemoConfig, log: Log): Promise<Prepared> {
  const asset = await mux.assets.register({ network: "testnet", sacContractId: config.assetSacId });
  log(`asset    ${config.assetCode} ${asset.id} (SAC ${config.assetSacId})`);
  const vault = await mux.vaults.register({ network: "testnet", contractId: config.vaultContractId });
  log(`vault    ${vault.id} (contract ${vault.contractId}, wasm ${vault.wasmHash})`);
  await mux.vaults.enableAsset(vault.id, asset.id);

  const rows: { spec: DemoCustomer; customer: Customer; destination: Destination }[] = [];
  for (const spec of DEMO_CUSTOMERS) {
    const { customer, created } = await ensureCustomer(mux, spec);
    const { destination, created: destinationCreated } = await ensureDestination(mux, customer, vault);
    log(
      `customer ${spec.externalId.padEnd(6)} ${created ? "created" : "found  "} ${customer.id}  destination ${destinationCreated ? "created" : "found  "} ${destination.wAddress}`,
    );
    rows.push({ spec, customer, destination });
  }
  return { asset, vault, rows };
}

export async function allPayments(mux: MuxPay, query: Record<string, string>): Promise<Payment[]> {
  const out: Payment[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await mux.http.request<PageOf<Payment>>({ method: "GET", path: "/payments", query: { ...query, limit: 100, cursor } });
    out.push(...page.data);
    if (page.nextCursor === null) return out;
    cursor = page.nextCursor;
  }
}

export interface Chain {
  /** Pays `amount` of the demo asset from the payer to the `W...` address, and answers when the transaction is in a ledger. */
  pay(input: { payer: PayerRef; destination: string; amount: bigint }): Promise<{ txHash: string; ledger: number }>;
}

export interface RunDeps {
  readonly chain: Chain;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  readonly log: Log;
  /** How long to wait for the indexer to report a payment that is in a ledger. */
  readonly waitMs: number;
  readonly pollMs: number;
}

export interface EvidenceRow {
  readonly externalId: string;
  readonly customerId: string;
  readonly wAddress: string;
  readonly muxId: string;
  readonly amount: string;
  readonly sent: boolean;
  readonly payment: Payment;
  readonly balance: string;
}

export interface Evidence {
  readonly assetCode: string;
  readonly vaultId: string;
  readonly vaultContractId: string;
  readonly rows: readonly EvidenceRow[];
  readonly vaultBalance: VaultBalances["assets"][number] | undefined;
  readonly paymentsInTenant: number;
}

export interface ExpectedPayment {
  /** `null` for a payment nobody owns. */
  readonly customerId: string | null;
  readonly destinationId: string | null;
  readonly vaultId: string;
  readonly assetId: string;
  readonly amount: string;
  /** Default `confirmed`. */
  readonly status?: "confirmed" | "unattributed";
}

/** Everything that differs between what the API recorded and what was paid. Empty means the record is right. */
export function problems(payment: Payment, expected: ExpectedPayment): string[] {
  const out: string[] = [];
  const status = expected.status ?? "confirmed";
  if (payment.status !== status) out.push(`status is ${payment.status}, not ${status}`);
  if (payment.customerId !== expected.customerId) {
    out.push(
      expected.customerId === null
        ? `attributed to ${payment.customerId ?? "nobody"}, but nobody owns that destination`
        : `attributed to ${payment.customerId ?? "nobody"}, not to the customer who paid`,
    );
  }
  if (payment.destinationId !== expected.destinationId)
    out.push(`destination is ${payment.destinationId ?? "none"}, not ${expected.destinationId === null ? "none" : "the one that was paid"}`);
  if (payment.vaultId !== expected.vaultId) out.push("another vault");
  if (payment.assetId !== expected.assetId) out.push("another asset");
  if (payment.amount !== expected.amount) out.push(`amount is ${payment.amount}, not ${expected.amount}`);
  return out;
}

export async function waitForPayment(mux: MuxPay, txHash: string, deps: RunDeps): Promise<Payment> {
  const deadline = deps.now() + deps.waitMs;
  for (;;) {
    const found = (await allPayments(mux, {})).find((payment) => payment.txHash === txHash);
    if (found !== undefined) return found;
    if (deps.now() >= deadline) {
      throw new DemoError(
        `The transaction ${txHash} is in a ledger but the API has no payment for it after ${Math.round(deps.waitMs / 1000)} s. ` +
          "Is the indexer running (npm run start:indexer -w @muxpay/api) and following this network?",
      );
    }
    await deps.sleep(deps.pollMs);
  }
}

/**
 * Pays each demo customer's destination from its own payer, waits for the indexer, and checks what the API recorded.
 * A customer who already has a confirmed payment of the demo amount is not paid again (`again` sends another round),
 * so running the script twice leaves one payment per customer.
 */
export async function runScenario(mux: MuxPay, config: DemoConfig, prepared: Prepared, deps: RunDeps, options: { again: boolean }): Promise<Evidence> {
  const { asset, vault } = prepared;
  const rows: EvidenceRow[] = [];
  for (const [index, { spec, customer, destination }] of prepared.rows.entries()) {
    const payer = config.payers[index];
    if (payer === undefined) throw new DemoError("The demo has three customers and needs three payers.");
    const amount = spec.amount.toString();
    const expected = { customerId: customer.id, destinationId: destination.id, vaultId: vault.id, assetId: asset.id, amount };

    let payment: Payment | undefined;
    let sent = false;
    if (!options.again) {
      payment = (await allPayments(mux, { customerId: customer.id, status: "confirmed" })).find(
        (candidate) => candidate.amount === amount && candidate.assetId === asset.id && candidate.vaultId === vault.id,
      );
    }
    if (payment === undefined) {
      deps.log(`pay      ${spec.externalId}: ${formatAmount(amount)} ${config.assetCode} from ${payer.address} to ${destination.wAddress}`);
      const { txHash, ledger } = await deps.chain.pay({ payer, destination: destination.wAddress, amount: spec.amount });
      deps.log(`sent     ${txHash} (ledger ${ledger}); waiting for the indexer`);
      payment = await waitForPayment(mux, txHash, deps);
      sent = true;
    } else {
      deps.log(
        `skip     ${spec.externalId} already has confirmed payment ${payment.id} of ${formatAmount(amount)} ${config.assetCode} (use --again for another round)`,
      );
    }

    const wrong = problems(payment, expected);
    if (wrong.length > 0) throw new DemoError(`Payment ${payment.id} (${payment.txHash}) for ${spec.externalId}: ${wrong.join("; ")}.`);

    const balances = await mux.http.request<CustomerBalances>({ method: "GET", path: `/customers/${customer.id}/balances` });
    const balance = balances.balances.find((entry) => entry.assetId === asset.id)?.amount ?? "0";
    rows.push({
      externalId: spec.externalId,
      customerId: customer.id,
      wAddress: destination.wAddress,
      muxId: destination.muxId,
      amount,
      sent,
      payment,
      balance,
    });
  }

  const vaultBalances = await mux.http.request<VaultBalances>({ method: "GET", path: `/vaults/${vault.id}/balances` });
  return {
    assetCode: config.assetCode,
    vaultId: vault.id,
    vaultContractId: vault.contractId,
    rows,
    vaultBalance: vaultBalances.assets.find((entry) => entry.assetId === asset.id),
    paymentsInTenant: (await allPayments(mux, {})).length,
  };
}

export const EXPLORER = "https://stellar.expert/explorer/testnet";

/** The evidence summary: what a person pastes in the submission. Public values only. */
export function renderEvidence(evidence: Evidence): string[] {
  const lines = ["", `Evidence (testnet, ${evidence.assetCode})`, `vault ${evidence.vaultContractId}  ${EXPLORER}/contract/${evidence.vaultContractId}`, ""];
  for (const row of evidence.rows) {
    lines.push(
      `${row.externalId.padEnd(6)} paid ${formatAmount(row.amount).padStart(5)} ${evidence.assetCode}  to ${row.wAddress}`,
      `       payment ${row.payment.id}  ${row.payment.status}  ledger ${row.payment.ledger}  ${row.sent ? "sent in this run" : "already recorded"}`,
      `       tx ${row.payment.txHash}  ${EXPLORER}/tx/${row.payment.txHash}`,
      `       balance of ${row.externalId}: ${formatAmount(row.balance)} ${evidence.assetCode}`,
    );
  }
  const held = evidence.vaultBalance;
  lines.push("");
  if (held !== undefined) {
    lines.push(
      `vault holds ${formatAmount(held.total)} ${evidence.assetCode} by the ledger: ${formatAmount(held.attributed)} attributed, ${formatAmount(held.unattributed)} unattributed`,
    );
  }
  lines.push(`payments recorded for this tenant: ${evidence.paymentsInTenant}`, "");
  return lines;
}

import { MuxPay } from "@muxpay/sdk";
import type { Chain, Payment } from "./scenario.ts";
import type { DemoConfig } from "./config.ts";

export const CONFIG: DemoConfig = {
  rpcUrl: "https://rpc.invalid",
  assetCode: "MUXUSD",
  assetIssuer: "GBISSUERISSUERISSUERISSUERISSUERISSUERISSUERISSUERISSUERIS",
  assetSacId: "CASAC",
  vaultContractId: "CAVAULT",
  payers: [
    { address: "GPAYER1", identity: "muxpay-demo-payer-1" },
    { address: "GPAYER2", identity: "muxpay-demo-payer-2" },
    { address: "GPAYER3", identity: "muxpay-demo-payer-3" },
  ],
};

interface Row {
  id: string;
  [key: string]: unknown;
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": status >= 400 ? "application/problem+json" : "application/json" } });

/** A MuxPay API in memory: the routes the demo calls, with the rules of the real one that the demo relies on. */
export class FakeApi {
  readonly assets: Row[] = [];
  readonly vaults: Row[] = [];
  readonly customers: Row[] = [];
  readonly destinations: Row[] = [];
  readonly payments: Payment[] = [];
  /** Every request, as `METHOD /path?query`, in order. */
  readonly requests: string[] = [];
  /** The Authorization header of each request. */
  readonly authorizations: string[] = [];
  private counter = 0;

  /** A transaction hash no other transaction of this fake network has. */
  readonly nextTxHash = (): string => (++this.counter).toString(16).padStart(2, "0").repeat(32).slice(0, 64);

  readonly id = (prefix: string): string => `${prefix}-${++this.counter}`;

  readonly mux = (apiKey = "mpk_test"): MuxPay =>
    new MuxPay({ baseUrl: "https://api.invalid", apiKey, maxRetries: 0, fetch: (url, init) => this.handle(url, init) }, { sleep: () => Promise.resolve() });

  private async handle(url: string, init: RequestInit): Promise<Response> {
    const { pathname, searchParams } = new URL(url);
    const method = init.method ?? "GET";
    this.requests.push(`${method} ${pathname.replace("/v1", "")}${searchParams.size > 0 ? `?${searchParams.toString()}` : ""}`);
    this.authorizations.push(String((init.headers as Record<string, string>).Authorization));
    const body = init.body === undefined ? {} : (JSON.parse(init.body as string) as Record<string, unknown>);
    const path = pathname.replace("/v1", "");
    await Promise.resolve();

    const page = (rows: readonly unknown[]): Response => json(200, { data: rows.slice(0, Number(searchParams.get("limit") ?? 20)), nextCursor: null });

    if (method === "POST" && path === "/assets") {
      const known = this.assets.find((a) => a.sacContractId === body.sacContractId);
      if (known !== undefined) return json(200, known);
      const asset = { id: this.id("asset"), network: body.network, sacContractId: body.sacContractId, code: "MUXUSD", issuer: "G", decimals: 7 };
      this.assets.push(asset);
      return json(201, asset);
    }
    if (method === "POST" && path === "/vaults") {
      const known = this.vaults.find((v) => v.contractId === body.contractId);
      if (known !== undefined) return json(200, known);
      const vault = { id: this.id("vault"), network: body.network, contractId: body.contractId, wasmHash: "ab".repeat(32), status: "verified", assets: [] };
      this.vaults.push(vault);
      return json(201, vault);
    }
    if (method === "POST" && /^\/vaults\/[^/]+\/assets$/.test(path)) return json(201, { vaultId: path.split("/")[2], assetId: body.assetId, enabled: true });
    if (method === "GET" && path === "/customers") return page(this.customers);
    if (method === "POST" && path === "/customers") {
      if (this.customers.some((c) => c.externalId === body.externalId))
        return json(409, { type: "about:blank", title: "Conflict", status: 409, code: "conflict" });
      const customer = { id: this.id("cus"), externalId: body.externalId ?? null, name: body.name ?? null, metadata: {} };
      this.customers.push(customer);
      return json(201, customer);
    }
    if (method === "GET" && path === "/destinations") {
      return page(
        this.destinations.filter(
          (d) => d.customerId === (searchParams.get("customerId") ?? d.customerId) && d.vaultId === (searchParams.get("vaultId") ?? d.vaultId),
        ),
      );
    }
    if (method === "POST" && path === "/destinations") {
      const n = this.destinations.length + 1;
      const destination = {
        id: this.id("dst"),
        customerId: body.customerId,
        vaultId: body.vaultId,
        muxId: String(1000 + n),
        wAddress: `W-${1000 + n}`,
        label: body.label ?? null,
      };
      this.destinations.push(destination);
      return json(201, destination);
    }
    if (method === "GET" && path === "/payments") {
      const customerId = searchParams.get("customerId");
      const status = searchParams.get("status");
      return page(this.payments.filter((p) => (customerId === null || p.customerId === customerId) && (status === null || p.status === status)));
    }
    const balance = /^\/customers\/([^/]+)\/balances$/.exec(path);
    if (method === "GET" && balance !== null) {
      const customerId = balance[1];
      const mine = this.payments.filter((p) => p.customerId === customerId && p.status === "confirmed");
      const total = mine.reduce((sum, p) => sum + BigInt(p.amount), 0n);
      return json(200, { customerId, balances: mine.length === 0 ? [] : [{ assetId: mine[0]?.assetId, amount: total.toString() }] });
    }
    const vaultBalance = /^\/vaults\/([^/]+)\/balances$/.exec(path);
    if (method === "GET" && vaultBalance !== null) {
      const mine = this.payments.filter((p) => p.vaultId === vaultBalance[1]);
      const attributed = mine.filter((p) => p.customerId !== null).reduce((sum, p) => sum + BigInt(p.amount), 0n);
      const unattributed = mine.filter((p) => p.customerId === null).reduce((sum, p) => sum + BigInt(p.amount), 0n);
      return json(200, {
        vaultId: vaultBalance[1],
        assets:
          mine.length === 0
            ? []
            : [
                {
                  assetId: mine[0]?.assetId,
                  total: (attributed + unattributed).toString(),
                  attributed: attributed.toString(),
                  unattributed: unattributed.toString(),
                  owedBack: "0",
                  outflows: "0",
                },
              ],
      });
    }
    return json(404, { type: "about:blank", title: "Not found", status: 404, code: "not_found" });
  }
}

export interface FakeChainOptions {
  /** The indexer does not report anything. */
  readonly indexerOff?: boolean;
  /** The indexer attributes the payment to this customer instead of the one that paid. */
  readonly attributeTo?: string;
  /** The indexer cannot tell whose it is. */
  readonly unattributed?: boolean;
  /** The indexer records one field of the payment wrongly. */
  readonly wrong?: "destinationId" | "vaultId" | "assetId" | "amount";
}

/** The testnet, as far as the demo sees it: a payment is in a ledger at once, and "the indexer" records it in the fake API. */
export class FakeChain implements Chain {
  readonly paid: { payer: string; destination: string; amount: bigint; txHash: string }[] = [];
  private ledger = 6_500_000;

  private readonly api: FakeApi;
  private readonly options: FakeChainOptions;

  constructor(api: FakeApi, options: FakeChainOptions = {}) {
    this.api = api;
    this.options = options;
  }

  pay(input: { payer: { address: string; identity: string }; destination: string; amount: bigint }): Promise<{ txHash: string; ledger: number }> {
    const txHash = this.api.nextTxHash();
    const ledger = ++this.ledger;
    this.paid.push({ payer: input.payer.address, destination: input.destination, amount: input.amount, txHash });
    const destination = this.api.destinations.find((d) => d.wAddress === input.destination);
    if (this.options.indexerOff !== true && destination !== undefined) {
      const customerId = this.options.unattributed === true ? null : (this.options.attributeTo ?? (destination.customerId as string));
      const payment: Payment = {
        id: this.api.id("pay"),
        status: customerId === null ? "unattributed" : "confirmed",
        customerId,
        destinationId: customerId === null ? null : destination.id,
        vaultId: destination.vaultId as string,
        assetId: this.api.assets[0]?.id ?? "",
        amount: input.amount.toString(),
        from: input.payer.address,
        txHash,
        ledger,
        eventId: `${ledger}-0000000001`,
        occurredAt: "2026-12-24T12:00:00Z",
      };
      const wrong = this.options.wrong;
      const recorded = wrong === undefined ? payment : { ...payment, [wrong]: wrong === "amount" ? "1" : "somewhere-else" };
      this.api.payments.push(recorded);
    }
    return Promise.resolve({ txHash, ledger });
  }
}

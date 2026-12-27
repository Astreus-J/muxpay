import { describe, expect, it } from "vitest";
import { DemoError } from "./config.ts";
import { CONFIG, FakeApi, FakeChain } from "./fake-api.testing.ts";
import type { FakeChainOptions } from "./fake-api.testing.ts";
import { DEMO_CUSTOMERS, formatAmount, prepare, renderEvidence, runScenario } from "./scenario.ts";
import type { RunDeps } from "./scenario.ts";

function deps(chain: FakeChain, overrides: Partial<RunDeps> = {}): RunDeps & { logs: string[]; slept: number[] } {
  const logs: string[] = [];
  const slept: number[] = [];
  let clock = 0;
  return {
    chain,
    sleep: (ms) => {
      slept.push(ms);
      clock += ms;
      return Promise.resolve();
    },
    now: () => clock,
    log: (line) => logs.push(line),
    waitMs: 10_000,
    pollMs: 2_000,
    logs,
    slept,
    ...overrides,
  };
}

async function demo(api: FakeApi, options: FakeChainOptions = {}, again = false) {
  const mux = api.mux();
  const chain = new FakeChain(api, options);
  const d = deps(chain);
  const prepared = await prepare(mux, CONFIG, d.log);
  const evidence = await runScenario(mux, CONFIG, prepared, d, { again });
  return { evidence, chain, d, prepared };
}

describe("the scenario of the demo", () => {
  it("makes three customers with one destination each, pays each from its own payer and finds three confirmed payments", async () => {
    const api = new FakeApi();
    const { evidence, chain } = await demo(api);

    expect(api.customers.map((c) => c.externalId)).toEqual(["alice", "bob", "carol"]);
    expect(api.destinations).toHaveLength(3);
    expect(chain.paid.map((p) => [p.payer, p.amount])).toEqual([
      ["GPAYER1", 250_000_000n],
      ["GPAYER2", 400_000_000n],
      ["GPAYER3", 75_000_000n],
    ]);
    expect(chain.paid.map((p) => p.destination)).toEqual(api.destinations.map((d) => d.wAddress));
    expect(evidence.rows.map((r) => [r.externalId, r.payment.status, r.payment.customerId === r.customerId, r.sent, r.balance])).toEqual([
      ["alice", "confirmed", true, true, "250000000"],
      ["bob", "confirmed", true, true, "400000000"],
      ["carol", "confirmed", true, true, "75000000"],
    ]);
    expect(evidence.paymentsInTenant).toBe(3);
    expect(evidence.vaultBalance).toMatchObject({ total: "725000000", attributed: "725000000", unattributed: "0" });
  });

  it("registers the asset and the vault of the config, and lets the vault hold the asset", async () => {
    const api = new FakeApi();
    await demo(api);
    expect(api.assets).toMatchObject([{ sacContractId: "CASAC", network: "testnet" }]);
    expect(api.vaults).toMatchObject([{ contractId: "CAVAULT", network: "testnet" }]);
    expect(api.requests).toContain(`POST /vaults/${String(api.vaults[0]?.id)}/assets`);
  });

  it("does not duplicate anything when it runs again: same records, no new payment, no transfer sent", async () => {
    const api = new FakeApi();
    await demo(api);
    const before = {
      customers: api.customers.length,
      destinations: api.destinations.length,
      payments: api.payments.length,
      assets: api.assets.length,
      vaults: api.vaults.length,
    };

    const second = await demo(api);

    expect(second.chain.paid).toEqual([]);
    expect({
      customers: api.customers.length,
      destinations: api.destinations.length,
      payments: api.payments.length,
      assets: api.assets.length,
      vaults: api.vaults.length,
    }).toEqual(before);
    expect(second.evidence.rows.every((r) => !r.sent && r.payment.status === "confirmed")).toBe(true);
    expect(second.d.logs.filter((l) => l.startsWith("skip"))).toHaveLength(3);
  });

  it("sends another round with --again, on the same customers and destinations, and the balances add up", async () => {
    const api = new FakeApi();
    await demo(api);
    const second = await demo(api, {}, true);

    expect(api.customers).toHaveLength(3);
    expect(api.destinations).toHaveLength(3);
    expect(api.payments).toHaveLength(6);
    expect(second.evidence.rows.map((r) => r.balance)).toEqual(["500000000", "800000000", "150000000"]);
  });

  it("pays only the customer who has no payment yet when the first run stopped half way", async () => {
    const api = new FakeApi();
    const mux = api.mux();
    const first = new FakeChain(api);
    const d = deps(first);
    const prepared = await prepare(mux, CONFIG, d.log);
    // Only alice got paid before the first run stopped.
    const alice = prepared.rows[0];
    await first.pay({ payer: CONFIG.payers[0], destination: alice?.destination.wAddress ?? "", amount: DEMO_CUSTOMERS[0].amount });

    const second = new FakeChain(api);
    await runScenario(mux, CONFIG, prepared, deps(second), { again: false });

    expect(second.paid.map((p) => p.payer)).toEqual(["GPAYER2", "GPAYER3"]);
    expect(api.payments).toHaveLength(3);
  });

  it("recovers when another run created the customer between the look-up and the create (409)", async () => {
    const api = new FakeApi();
    const mux = api.mux();
    const real = api.customers;
    // The first GET /customers sees nothing; the customer exists by the time of the POST.
    let first = true;
    const originalPush = real.push.bind(real);
    api.customers.push = (...rows) => originalPush(...rows);
    const handle = (api as unknown as { handle: (u: string, i: RequestInit) => Promise<Response> }).handle.bind(api);
    (api as unknown as { handle: unknown }).handle = async (url: string, init: RequestInit) => {
      if (first && (init.method ?? "GET") === "GET" && url.includes("/customers")) {
        first = false;
        real.push({ id: "cus-raced", externalId: "alice", name: "Alice", metadata: {} });
        return new Response(JSON.stringify({ data: [], nextCursor: null }), { status: 200 });
      }
      return handle(url, init);
    };
    const prepared = await prepare(mux, CONFIG, () => undefined);
    expect(prepared.rows[0]?.customer.id).toBe("cus-raced");
    expect(api.customers.filter((c) => c.externalId === "alice")).toHaveLength(1);
  });

  it("sends the API key on every call and never prints it", async () => {
    const api = new FakeApi();
    const { d } = await demo(api);
    expect(new Set(api.authorizations)).toEqual(new Set(["Bearer mpk_test"]));
    expect(d.logs.join("\n")).not.toContain("mpk_test");
  });
});

describe("what the demo refuses to call a success", () => {
  it("fails when the payment is attributed to another customer", async () => {
    const api = new FakeApi();
    await expect(demo(api, { attributeTo: "cus-wrong" })).rejects.toThrow(/attributed to cus-wrong, not to the customer who paid/);
  });

  it("fails when the payment stays unattributed", async () => {
    const api = new FakeApi();
    await expect(demo(api, { unattributed: true })).rejects.toThrow(/status is unattributed, not confirmed; attributed to nobody/);
  });

  it.each([
    ["destinationId", /destination is somewhere-else, not the one that was paid/],
    ["vaultId", /another vault/],
    ["assetId", /another asset/],
    ["amount", /amount is 1, not 250000000/],
  ] as const)("fails when the payment is recorded with another %s", async (field, message) => {
    await expect(demo(new FakeApi(), { wrong: field })).rejects.toThrow(message);
  });

  it("registers the asset and the vault on testnet", async () => {
    const api = new FakeApi();
    await demo(api);
    expect([api.assets[0]?.network, api.vaults[0]?.network]).toEqual(["testnet", "testnet"]);
  });

  it("pays a customer whose only matching payment is on another vault or asset, or belongs to another customer", async () => {
    const api = new FakeApi();
    const mux = api.mux();
    const first = new FakeChain(api);
    const d = deps(first);
    const prepared = await prepare(mux, CONFIG, d.log);
    const [alice, bob, carol] = prepared.rows;
    const base = {
      status: "confirmed",
      destinationId: null,
      from: null,
      txHash: "ff".repeat(32),
      ledger: 1,
      eventId: "1-1",
      occurredAt: "2026-12-24T00:00:00Z",
    };
    api.payments.push(
      // Alice's amount, but on another vault.
      { ...base, id: "p1", customerId: alice?.customer.id ?? "", vaultId: "other-vault", assetId: prepared.asset.id, amount: "250000000" },
      // Bob's amount, but another asset.
      { ...base, id: "p2", customerId: bob?.customer.id ?? "", vaultId: prepared.vault.id, assetId: "other-asset", amount: "400000000" },
      // Carol's amount, but it is Alice's payment.
      { ...base, id: "p3", customerId: alice?.customer.id ?? "", vaultId: prepared.vault.id, assetId: prepared.asset.id, amount: "75000000" },
    );
    const second = new FakeChain(api);
    await runScenario(mux, CONFIG, prepared, deps(second), { again: false });
    expect(second.paid.map((p) => p.payer)).toEqual(["GPAYER1", "GPAYER2", "GPAYER3"]);
    expect(carol?.customer.externalId).toBe("carol");
  });

  it("fails with a hint when the indexer never reports the transaction, after the time it was given", async () => {
    const api = new FakeApi();
    const mux = api.mux();
    const chain = new FakeChain(api, { indexerOff: true });
    const d = deps(chain, { waitMs: 6_000, pollMs: 2_000 });
    const prepared = await prepare(mux, CONFIG, d.log);
    const failure = await runScenario(mux, CONFIG, prepared, d, { again: false }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DemoError);
    expect((failure as DemoError).message).toMatch(/no payment for it after 6 s\. Is the indexer running/);
    expect(d.slept).toEqual([2000, 2000, 2000]);
  });

  it("does not take a confirmed payment of another amount for the demo payment", async () => {
    const api = new FakeApi();
    await demo(api);
    // The customer has a confirmed payment, but not of the demo amount: a new payment is sent.
    const alice = api.customers[0]?.id as string;
    const odd = api.payments.find((p) => p.customerId === alice) as unknown as { amount: string };
    odd.amount = "1";
    const second = await demo(api);
    expect(second.chain.paid.map((p) => p.payer)).toEqual(["GPAYER1"]);
  });
});

describe("the printout", () => {
  it("shows amounts in units of the asset", () => {
    expect([0n, 1n, 10_000_000n, 75_000_000n, 250_000_000n, 123_456_789n].map(formatAmount)).toEqual(["0", "0.0000001", "1", "7.5", "25", "12.3456789"]);
    expect(formatAmount("400000000")).toBe("40");
  });

  it("lists, for each customer, the W address, the payment, the transaction with a testnet link and the balance", async () => {
    const api = new FakeApi();
    const { evidence } = await demo(api);
    const text = renderEvidence(evidence).join("\n");
    for (const row of evidence.rows) {
      expect(text).toContain(row.wAddress);
      expect(text).toContain(`https://stellar.expert/explorer/testnet/tx/${row.payment.txHash}`);
    }
    expect(text).toContain("paid    25 MUXUSD");
    expect(text).toContain("paid   7.5 MUXUSD");
    expect(text).toContain("balance of carol: 7.5 MUXUSD");
    expect(text).toContain("vault holds 72.5 MUXUSD by the ledger: 72.5 attributed, 0 unattributed");
    expect(text).toContain("https://stellar.expert/explorer/testnet/contract/CAVAULT");
  });
});

import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { Asset, Payment } from "../api/types.js";
import { PaymentFeed } from "./PaymentFeed.js";
import type { Lookups } from "./useDashboardFeed.js";

const VAULT = "01890000-0000-7000-8000-0000000000f1";
const ASSET = "01890000-0000-7000-8000-0000000000a1";
const CUSTOMER = "01890000-0000-7000-8000-0000000000c1";

function payment(id: string, overrides: Partial<Payment> = {}): Payment {
  return {
    id,
    status: "confirmed",
    customerId: CUSTOMER,
    destinationId: "01890000-0000-7000-8000-0000000000d1",
    vaultId: VAULT,
    assetId: ASSET,
    amount: "25000000",
    from: null,
    txHash: `${id.slice(-2)}`.repeat(32),
    ledger: 42,
    eventId: "0000000042-0000",
    occurredAt: "2026-12-24T12:00:00.000Z",
    ...overrides,
  };
}

const asset: Asset = { id: ASSET, network: "testnet", sacContractId: `C${"A".repeat(55)}`, code: "MUXUSD", issuer: `G${"B".repeat(55)}`, decimals: 7 };
const lookups: Lookups = { assets: new Map([[ASSET, asset]]), networks: new Map([[VAULT, "testnet"]]) };
const none: Lookups = { assets: new Map(), networks: new Map() };

describe("PaymentFeed", () => {
  it("shows each payment's status, amount with its code, customer and a link to its transaction", () => {
    render(<PaymentFeed payments={[payment("p-000000000001")]} lookups={lookups} fresh={new Set()} />);

    const row = screen.getByRole("listitem");
    expect(within(row).getByText("confirmed")).toBeTruthy();
    expect(within(row).getByText("2.5 MUXUSD")).toBeTruthy();
    expect(within(row).getByText("Customer 018900…00c1")).toBeTruthy();
    const link = within(row).getByRole("link");
    expect(link.getAttribute("href")).toBe(`https://stellar.expert/explorer/testnet/tx/${"01".repeat(32)}`);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
  });

  it("gives each status its own badge, and says when no customer was matched", () => {
    render(
      <PaymentFeed
        payments={[payment("p-1", { status: "unattributed", customerId: null }), payment("p-2", { status: "reversed" })]}
        lookups={lookups}
        fresh={new Set()}
      />,
    );

    const [unattributed, reversed] = screen.getAllByRole("listitem");
    expect(
      within(unattributed as HTMLElement)
        .getByText("unattributed")
        .getAttribute("data-status"),
    ).toBe("unattributed");
    expect(within(unattributed as HTMLElement).getByText("No customer")).toBeTruthy();
    expect(
      within(reversed as HTMLElement)
        .getByText("reversed")
        .getAttribute("data-status"),
    ).toBe("reversed");
  });

  it("marks only the payments that arrived since the last poll", () => {
    render(<PaymentFeed payments={[payment("p-new"), payment("p-old")]} lookups={lookups} fresh={new Set(["p-new"])} />);

    const [fresh, old] = screen.getAllByRole("listitem");
    expect(fresh?.getAttribute("data-new")).toBe("true");
    expect(within(fresh as HTMLElement).getByText("New")).toBeTruthy();
    expect(old?.getAttribute("data-new")).toBeNull();
    expect(within(old as HTMLElement).queryByText("New")).toBeNull();
  });

  it("shows base units and no link until the asset and the vault's network are known", () => {
    render(<PaymentFeed payments={[payment("p-000000000001")]} lookups={none} fresh={new Set()} />);

    expect(screen.getByText("25000000 base units")).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByTitle("01".repeat(32))).toBeTruthy();
  });

  it("says the feed is waiting when there are no payments", () => {
    render(<PaymentFeed payments={[]} lookups={lookups} fresh={new Set()} />);

    expect(screen.getByText("No payments yet. New ones appear here within a few seconds.")).toBeTruthy();
    expect(screen.queryByRole("list")).toBeNull();
  });
});

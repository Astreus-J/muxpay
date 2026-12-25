import type { Network } from "../api/types.js";

/**
 * Base units to a decimal string, exactly: `BigInt`, never a float, because amounts go past 2^53.
 * Trailing zeros of the fraction are dropped; an amount that is not an integer is shown as it came.
 */
export function formatAmount(amount: string, decimals: number): string {
  if (!/^-?\d+$/.test(amount) || !Number.isInteger(decimals) || decimals < 0) return amount;
  const negative = amount.startsWith("-");
  const digits = (negative ? amount.slice(1) : amount).padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals).replace(/^0+(?=\d)/, "");
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction === "" ? "" : `.${fraction}`}`;
}

const EXPLORER_NETWORK: Record<Network, string> = { testnet: "testnet", mainnet: "public" };

/** stellar.expert, the explorer the demo plan links to. */
export function explorerTxUrl(network: Network, txHash: string): string {
  return `https://stellar.expert/explorer/${EXPLORER_NETWORK[network]}/tx/${encodeURIComponent(txHash)}`;
}

/** `abcdef…7890`: enough to tell two ids apart on screen; the full value stays in the title. */
export function shortId(value: string, head = 6, tail = 4): string {
  return value.length <= head + tail + 1 ? value : `${value.slice(0, head)}…${value.slice(-tail)}`;
}

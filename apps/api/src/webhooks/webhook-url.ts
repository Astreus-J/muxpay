import { BlockList, isIP } from "node:net";

/** Longest webhook URL accepted; the database CHECK uses the same limit. */
export const MAX_WEBHOOK_URL_LENGTH = 2048;

/**
 * Addresses a webhook must never target (webhook-security.md, SSRF): unspecified, loopback,
 * private, carrier-grade NAT, link-local (cloud metadata), benchmarking, documentation, multicast and reserved,
 * plus the IPv6 forms that embed an IPv4 address (NAT64, 6to4, Teredo, IPv4-compatible).
 */
const BLOCKED = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["192.88.99.0", 24],
  ["198.18.0.0", 15],
  ["192.0.2.0", 24],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  BLOCKED.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  // ::/96 holds the unspecified and loopback addresses and the deprecated IPv4-compatible form.
  ["::", 96],
  // NAT64, 6to4 and Teredo carry an IPv4 address inside; a gateway would deliver to it.
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  // IPv4-translated (RFC 2765, SIIT): ::ffff:0:a.b.c.d, not to be mixed up with the IPv4-mapped ::ffff:a.b.c.d that BlockList already reads as IPv4.
  ["::ffff:0:0:0", 96],
  ["2001::", 32],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["fec0::", 10],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  BLOCKED.addSubnet(network, prefix, "ipv6");
}

/** True for an IP literal in a blocked range. BlockList applies the IPv4 ranges to IPv4-mapped IPv6 too. */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  return BLOCKED.check(address, family === 4 ? "ipv4" : "ipv6");
}

/** `localhost` and anything under it: names that always mean this machine, whatever the resolver says. */
export function isLocalName(hostname: string): boolean {
  const name = hostname.replace(/\.$/, "").toLowerCase();
  return name === "localhost" || name.endsWith(".localhost");
}

export interface WebhookUrlOptions {
  /** WEBHOOK_ALLOW_PRIVATE_TARGETS, development only: allows http and private or local hosts. */
  readonly allowPrivateTargets: boolean;
}

export type WebhookUrlResult = { readonly ok: true; readonly url: string } | { readonly ok: false; readonly reason: string };

/**
 * Validates a webhook URL at registration. Hostnames are resolved again at delivery (W-05),
 * so a name that later points at a private address is caught there; here only IP literals
 * and local names can be refused.
 */
export function validateWebhookUrl(input: string, options: WebhookUrlOptions): WebhookUrlResult {
  if (input.length > MAX_WEBHOOK_URL_LENGTH) return { ok: false, reason: `must be at most ${MAX_WEBHOOK_URL_LENGTH} characters` };
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return { ok: false, reason: "must be an absolute URL" };
  }

  const allowedProtocols = options.allowPrivateTargets ? ["https:", "http:"] : ["https:"];
  if (!allowedProtocols.includes(url.protocol)) return { ok: false, reason: "must use https" };
  if (url.username !== "" || url.password !== "") return { ok: false, reason: "must not contain credentials" };
  if (url.hash !== "") return { ok: false, reason: "must not contain a fragment" };

  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  if (!options.allowPrivateTargets && (isLocalName(host) || isBlockedAddress(host))) {
    return { ok: false, reason: "must not target a private, loopback or link-local address" };
  }

  const normalized = url.toString();
  if (normalized.length > MAX_WEBHOOK_URL_LENGTH) return { ok: false, reason: `must be at most ${MAX_WEBHOOK_URL_LENGTH} characters` };
  return { ok: true, url: normalized };
}

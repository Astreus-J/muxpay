import { describe, expect, it } from "vitest";
import { isBlockedAddress, MAX_WEBHOOK_URL_LENGTH, validateWebhookUrl } from "./webhook-url.js";

const strict = { allowPrivateTargets: false };
const dev = { allowPrivateTargets: true };
const reasonOf = (url: string, options = strict): string | undefined => {
  const result = validateWebhookUrl(url, options);
  return result.ok ? undefined : result.reason;
};

describe("validateWebhookUrl", () => {
  it.each([
    ["https://hooks.example.com/muxpay", "https://hooks.example.com/muxpay"],
    ["HTTPS://Hooks.Example.COM:8443/a?b=1", "https://hooks.example.com:8443/a?b=1"],
    ["https://8.8.8.8/hook", "https://8.8.8.8/hook"],
    ["https://[2001:4860:4860::8888]/hook", "https://[2001:4860:4860::8888]/hook"],
  ])("accepts %s as %s", (input, normalized) => {
    expect(validateWebhookUrl(input, strict)).toEqual({ ok: true, url: normalized });
  });

  it.each(["http://hooks.example.com/", "ftp://hooks.example.com/", "file:///etc/passwd", "javascript:alert(1)", "ws://hooks.example.com/"])(
    "requires https: %s",
    (url) => {
      expect(reasonOf(url)).toBe("must use https");
    },
  );

  it.each(["hooks.example.com/path", "/relative", "", "https://"])("requires an absolute URL: %j", (url) => {
    expect(reasonOf(url)).toBe("must be an absolute URL");
  });

  it("refuses credentials and fragments", () => {
    expect(reasonOf("https://user:pass@hooks.example.com/")).toBe("must not contain credentials");
    expect(reasonOf("https://user@hooks.example.com/")).toBe("must not contain credentials");
    expect(reasonOf("https://:pass@hooks.example.com/")).toBe("must not contain credentials");
    expect(reasonOf("https://hooks.example.com/#x")).toBe("must not contain a fragment");
  });

  it("limits the length to 2048 characters, before and after normalisation", () => {
    const base = "https://hooks.example.com/";
    expect(validateWebhookUrl(base + "a".repeat(MAX_WEBHOOK_URL_LENGTH - base.length), strict).ok).toBe(true);
    expect(reasonOf(base + "a".repeat(MAX_WEBHOOK_URL_LENGTH - base.length + 1))).toMatch(/at most 2048/);
    // A space becomes %20, so the normalised URL grows past the limit.
    expect(reasonOf(`${base}${"a b".repeat(600)}`)).toMatch(/at most 2048/);
  });

  it.each([
    "https://127.0.0.1/",
    "https://127.255.255.254/",
    "https://10.1.2.3/",
    "https://172.16.0.1/",
    "https://172.31.255.255/",
    "https://192.168.1.1/",
    "https://169.254.169.254/latest/meta-data",
    "https://100.64.0.1/",
    "https://100.127.255.255/",
    "https://0.0.0.0/",
    "https://198.18.0.1/",
    "https://224.0.0.1/",
    "https://255.255.255.255/",
    "https://2130706433/",
    "https://0x7f.0.0.1/",
    "https://[::1]/",
    "https://[::]/",
    "https://[fc00::1]/",
    "https://[fd12:3456::1]/",
    "https://[fe80::1]/",
    "https://[ff02::1]/",
    "https://[::ffff:127.0.0.1]/",
    "https://[::ffff:a9fe:a9fe]/",
    "https://[64:ff9b::7f00:1]/",
    "https://[64:ff9b::a9fe:a9fe]/",
    "https://[64:ff9b:1::1]/",
    "https://[2002:7f00:1::]/",
    "https://[2002:a9fe:a9fe::1]/",
    "https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/",
    "https://[::127.0.0.1]/",
    "https://[fec0::1]/",
    "https://[2001:db8::1]/",
    "https://192.0.0.8/",
    "https://192.0.2.1/",
    "https://198.51.100.7/",
    "https://203.0.113.9/",
    "https://192.88.99.1/",
    "https://localhost/",
    "https://LOCALHOST./",
    "https://api.localhost/",
  ])("refuses the private or local target %s", (url) => {
    expect(reasonOf(url)).toBe("must not target a private, loopback or link-local address");
  });

  it.each([
    "https://11.0.0.1/",
    "https://172.15.255.255/",
    "https://172.32.0.1/",
    "https://100.128.0.1/",
    "https://192.169.0.1/",
    "https://[2001:4860:4860::8888]/",
    "https://[2606:4700:4700::1111]/",
    "https://[2003::1]/",
    "https://[64:ff9a::1]/",
    "https://[64:ff9b:2::1]/",
    "https://localhost.example.com/",
  ])("accepts the public neighbour %s", (url) => {
    expect(validateWebhookUrl(url, strict).ok).toBe(true);
  });

  it("allows http and private targets only with the development flag", () => {
    for (const url of ["http://localhost:3000/hook", "https://127.0.0.1/", "http://10.0.0.5/"]) {
      expect(validateWebhookUrl(url, strict).ok).toBe(false);
      expect(validateWebhookUrl(url, dev).ok).toBe(true);
    }
    expect(reasonOf("ftp://localhost/", dev)).toBe("must use https");
    expect(reasonOf("http://u:p@localhost/", dev)).toBe("must not contain credentials");
  });
});

describe("isBlockedAddress", () => {
  it("ignores host names, which are checked again at delivery", () => {
    expect(isBlockedAddress("hooks.example.com")).toBe(false);
  });

  it("applies the IPv4 ranges to IPv4-mapped IPv6 addresses", () => {
    expect(isBlockedAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isBlockedAddress("::ffff:a9fe:a9fe")).toBe(true);
    expect(isBlockedAddress("::ffff:808:808")).toBe(false);
  });
});

describe("isBlockedAddress range edges", () => {
  // Written out again here, not read from the source, so a wrong prefix in `webhook-url.ts` shows up.
  const V4: ReadonlyArray<readonly [string, number]> = [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.88.99.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4],
  ];
  const V6: ReadonlyArray<readonly [string, number]> = [
    ["::", 96],
    ["64:ff9b::", 96],
    ["64:ff9b:1::", 48],
    ["2001::", 32],
    ["2001:db8::", 32],
    ["2002::", 16],
    ["fec0::", 10],
    ["fc00::", 7],
    ["fe80::", 10],
    ["ff00::", 8],
  ];

  const v4ToInt = (a: string): bigint => a.split(".").reduce((n, part) => n * 256n + BigInt(part), 0n);
  const intToV4 = (n: bigint): string => [24n, 16n, 8n, 0n].map((shift) => String((n >> shift) & 255n)).join(".");
  // Every ::-form here is spelled out in full, so the helper needs no compression logic.
  const v6ToInt = (a: string): bigint => {
    const [head = "", tail = ""] = a.split("::");
    const left = head === "" ? [] : head.split(":");
    const right = tail === "" ? [] : tail.split(":");
    const groups = [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
    return groups.reduce((n, g) => n * 65536n + BigInt(`0x${g}`), 0n);
  };
  const intToV6 = (n: bigint): string => Array.from({ length: 8 }, (_, i) => ((n >> BigInt(16 * (7 - i))) & 0xffffn).toString(16)).join(":");

  const ranges = (list: ReadonlyArray<readonly [string, number]>, bits: number, toInt: (a: string) => bigint) =>
    list.map(([network, prefix]) => {
      const first = toInt(network);
      return { network, prefix, first, last: first + (1n << BigInt(bits - prefix)) - 1n };
    });
  const v4 = ranges(V4, 32, v4ToInt);
  const v6 = ranges(V6, 128, v6ToInt);
  const covered = (list: typeof v4, n: bigint): boolean => list.some((r) => n >= r.first && n <= r.last);

  describe.each([
    { label: "IPv4", list: v4, max: (1n << 32n) - 1n, format: intToV4 },
    { label: "IPv6", list: v6, max: (1n << 128n) - 1n, format: intToV6 },
  ])("$label", ({ list, max, format }) => {
    it.each(list.map((r) => [`${r.network}/${r.prefix}`, r] as const))("%s: first and last address are blocked", (_name, r) => {
      expect(isBlockedAddress(format(r.first))).toBe(true);
      expect(isBlockedAddress(format(r.last))).toBe(true);
    });

    it.each(list.map((r) => [`${r.network}/${r.prefix}`, r] as const))("%s: the addresses just outside follow the other ranges", (_name, r) => {
      if (r.first > 0n) expect(isBlockedAddress(format(r.first - 1n))).toBe(covered(list, r.first - 1n));
      if (r.last < max) expect(isBlockedAddress(format(r.last + 1n))).toBe(covered(list, r.last + 1n));
    });
  });
});

describe("IPv4-translated IPv6 addresses (QA-09)", () => {
  it.each(["::ffff:0:7f00:1", "::ffff:0:127.0.0.1", "::ffff:0:a00:1", "::ffff:0:a9fe:a9fe", "0:0:0:0:ffff:0:c0a8:1"])(
    "blocks %s, which a translator would deliver to a private IPv4 address",
    (address) => {
      expect(isBlockedAddress(address)).toBe(true);
      expect(reasonOf(`https://[${address}]/`)).toBe("must not target a private, loopback or link-local address");
    },
  );

  it("still allows the public IPv6 addresses around that prefix", () => {
    for (const address of ["2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:1:0:0:0"]) expect(isBlockedAddress(address), address).toBe(false);
  });

  it("keeps treating an IPv4-mapped address as the IPv4 address it carries", () => {
    expect(isBlockedAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isBlockedAddress("::ffff:8.8.8.8")).toBe(false);
  });
});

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

import { afterEach, describe, expect, it, vi } from "vitest";
import { BROWSER_WARNING, MuxPay } from "./client.js";
import { HttpClient } from "./http.js";

const OPTIONS = { apiKey: `mpk_0123456789ab_${"c".repeat(64)}`, baseUrl: "https://api.example.com", fetch: vi.fn() };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const asBrowser = (): void => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("document", {});
};

describe("MuxPay", () => {
  it("builds the HTTP layer from its options", () => {
    const muxpay = new MuxPay({ ...OPTIONS, timeoutMs: 5000, maxRetries: 1 });
    expect(muxpay.http).toBeInstanceOf(HttpClient);
    expect([muxpay.http.baseUrl, muxpay.http.timeoutMs, muxpay.http.maxRetries]).toEqual(["https://api.example.com", 5000, 1]);
  });

  it("says nothing outside a browser", () => {
    const warn = vi.fn();
    new MuxPay({ ...OPTIONS, warn });
    expect(warn).not.toHaveBeenCalled();
  });

  it("warns once in a browser that the API key is exposed", () => {
    asBrowser();
    const warn = vi.fn();
    new MuxPay({ ...OPTIONS, warn });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(BROWSER_WARNING);
    expect(BROWSER_WARNING).toMatch(/exposes the API key/);
    expect(BROWSER_WARNING).not.toContain(OPTIONS.apiKey);
  });

  it("warns through console.warn by default", () => {
    asBrowser();
    const spy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    new MuxPay(OPTIONS);
    expect(spy).toHaveBeenCalledWith(BROWSER_WARNING);
  });

  it("stays quiet in a browser when dangerouslyAllowBrowser is set", () => {
    asBrowser();
    const warn = vi.fn();
    new MuxPay({ ...OPTIONS, warn, dangerouslyAllowBrowser: true });
    expect(warn).not.toHaveBeenCalled();
  });

  it("needs both window and document: a worker or server runtime is not a browser", () => {
    const warn = vi.fn();
    vi.stubGlobal("window", {});
    new MuxPay({ ...OPTIONS, warn });
    vi.unstubAllGlobals();
    vi.stubGlobal("document", {});
    new MuxPay({ ...OPTIONS, warn });
    vi.unstubAllGlobals();
    vi.stubGlobal("window", null);
    vi.stubGlobal("document", null);
    new MuxPay({ ...OPTIONS, warn });
    expect(warn).not.toHaveBeenCalled();
  });

  it("does not warn before the options are valid", () => {
    asBrowser();
    const warn = vi.fn();
    expect(() => new MuxPay({ ...OPTIONS, baseUrl: "http://api.example.com", warn })).toThrow(/https/);
    expect(warn).not.toHaveBeenCalled();
  });
});

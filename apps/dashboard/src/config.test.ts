import { describe, expect, it } from "vitest";
import { apiBaseUrlForPage, resolveApiBaseUrl } from "./config.js";

describe("API base URL", () => {
  it("uses the page origin when VITE_MUXPAY_API_URL is absent or blank", () => {
    expect(resolveApiBaseUrl(undefined, "http://localhost:5173")).toBe("http://localhost:5173");
    expect(resolveApiBaseUrl("   ", "http://localhost:5173")).toBe("http://localhost:5173");
  });

  it("uses the trimmed configured URL when set", () => {
    expect(resolveApiBaseUrl(" https://api.muxpay.test/ ", "http://localhost:5173")).toBe("https://api.muxpay.test/");
  });

  it("reads only the API URL from the public env", () => {
    expect(apiBaseUrlForPage({ VITE_MUXPAY_API_URL: "https://api.muxpay.test" }, "http://localhost:5173")).toBe("https://api.muxpay.test");
    expect(apiBaseUrlForPage({}, "http://localhost:5173")).toBe("http://localhost:5173");
  });

  it("ignores any other public variable, such as one that holds a key", () => {
    const env = { VITE_MUXPAY_API_URL: undefined, VITE_API_KEY: "mpk_not_this" } as Parameters<typeof apiBaseUrlForPage>[0];
    expect(apiBaseUrlForPage(env, "http://localhost:5173")).toBe("http://localhost:5173");
  });
});

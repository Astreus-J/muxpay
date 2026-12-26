import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { securityHeaders } from "./security-headers.js";

describe("securityHeaders", () => {
  it("sets nosniff and no-store, then lets the request go on", () => {
    const headers = new Map<string, string>();
    const response = { setHeader: (name: string, value: string) => headers.set(name, value) } as unknown as ServerResponse;
    const next = vi.fn();
    securityHeaders({} as IncomingMessage, response, next);
    expect(Object.fromEntries(headers)).toEqual({ "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" });
    expect(next).toHaveBeenCalledTimes(1);
  });
});

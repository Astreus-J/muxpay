import { describe, expect, it } from "vitest";
import { ApiKeysController } from "./api-keys.controller.js";

describe("ApiKeysController.current", () => {
  it("returns the id and scopes the guard resolved, and nothing about the tenant", () => {
    const view = new ApiKeysController(undefined as never).current({
      tenantId: "0192f1c0-0000-7000-8000-0000000000aa",
      keyId: "0192f1c0-0000-7000-8000-0000000000bb",
      scopes: ["read", "write"],
    });

    expect(view).toEqual({ id: "0192f1c0-0000-7000-8000-0000000000bb", scopes: ["read", "write"] });
  });

  it("returns a copy of the scopes, so the response cannot change the request's context", () => {
    const scopes = ["read"] as const;
    const view = new ApiKeysController(undefined as never).current({ tenantId: "t", keyId: "k", scopes });

    expect(view.scopes).not.toBe(scopes);
    expect(view.scopes).toEqual(["read"]);
  });
});

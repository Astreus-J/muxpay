import { API_ERROR_CODES } from "@muxpay/shared";
import { describe, expect, it } from "vitest";
import { ErrorCode } from "./errors.js";

describe("ErrorCode", () => {
  it("lists exactly the codes published in @muxpay/shared, which the SDK relies on", () => {
    expect([...Object.values(ErrorCode)].sort()).toEqual([...API_ERROR_CODES].sort());
  });
});

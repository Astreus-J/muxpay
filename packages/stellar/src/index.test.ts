import { describe, expect, it } from "vitest";
import * as entry from "./index.js";

// Example unit test from F-05: it shows where tests live and how they run. Replace it with real tests
// when the package gets its first module.
describe("@muxpay/stellar", () => {
  it("loads its entry point", () => {
    expect(entry).toBeTypeOf("object");
  });
});

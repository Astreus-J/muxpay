import { describe, expect, it } from "vitest";
import { AcceptGapError, parseAcceptGapArgs } from "./accept-gap.js";

const refused = (argv: string[]): AcceptGapError => {
  try {
    parseAcceptGapArgs(argv);
  } catch (error) {
    if (error instanceof AcceptGapError) return error;
    throw error;
  }
  throw new Error("expected the arguments to be refused");
};

describe("parseAcceptGapArgs", () => {
  it("reads the ledger, the operator and the reason", () => {
    expect(parseAcceptGapArgs(["--to", "6300000", "--operator", "Ana Souza", "--reason", "indexer was down for 9 days"])).toEqual({
      toLedger: 6_300_000,
      operator: "Ana Souza",
      reason: "indexer was down for 9 days",
    });
  });

  it("trims the operator and the reason, and the reason is optional", () => {
    expect(parseAcceptGapArgs(["--to", "10", "--operator", "  ana  "])).toEqual({ toLedger: 10, operator: "ana", reason: undefined });
    expect(parseAcceptGapArgs(["--to", "10", "--operator", "ana", "--reason", "   "]).reason).toBeUndefined();
  });

  it("refuses to run without a ledger: a gap is never accepted without naming where the stream resumes", () => {
    const error = refused(["--operator", "ana"]);
    expect(error.code).toBe("bad_input");
    expect(error.message).toContain("--to");
  });

  it.each(["", "0", "-5", "1.5", "12abc", "0x10", "1e6", " 10", "10 ", "99999999999", "2147483648", "٣"])("refuses %j as a ledger", (value) => {
    expect(refused(["--to", value, "--operator", "ana"]).code).toBe("bad_input");
  });

  it("accepts the largest ledger the database column holds", () => {
    expect(parseAcceptGapArgs(["--to", "2147483647", "--operator", "ana"]).toLedger).toBe(2_147_483_647);
  });

  it("refuses a missing, empty or oversized operator, and control characters", () => {
    expect(refused(["--to", "10"]).message).toContain("--operator");
    expect(refused(["--to", "10", "--operator", "   "]).code).toBe("bad_input");
    expect(refused(["--to", "10", "--operator", "a".repeat(101)]).code).toBe("bad_input");
    expect(parseAcceptGapArgs(["--to", "10", "--operator", "a".repeat(100)]).operator).toHaveLength(100);
    expect(refused(["--to", "10", "--operator", "ana\nroot"]).code).toBe("bad_input");
    expect(refused(["--to", "10", "--operator", "ana\u001b[31m"]).code).toBe("bad_input");
  });

  it("limits the reason to 500 characters and no control characters", () => {
    expect(parseAcceptGapArgs(["--to", "10", "--operator", "ana", "--reason", "r".repeat(500)]).reason).toHaveLength(500);
    expect(refused(["--to", "10", "--operator", "ana", "--reason", "r".repeat(501)]).code).toBe("bad_input");
    expect(refused(["--to", "10", "--operator", "ana", "--reason", "a\tb"]).code).toBe("bad_input");
  });

  it("refuses options it does not know and positional arguments, so a typo cannot be taken for consent", () => {
    expect(refused(["--to", "10", "--operator", "ana", "--force"]).code).toBe("bad_input");
    expect(refused(["--to", "10", "--operator", "ana", "yes"]).code).toBe("bad_input");
    expect(refused(["--to", "10", "--operator"]).code).toBe("bad_input");
  });
});

import { describe, expect, it } from "vitest";
import { evidenceFile, formatEvidence } from "./evidence.js";

describe("formatEvidence", () => {
  it("is one line with the payment, the customer, the amount, the sender, the address, the transaction, the ledger and the explorer link", () => {
    const line = formatEvidence({
      paymentId: "pay-1",
      customerId: "cus-1",
      wAddress: "WADDR",
      amount: 10_000_042n,
      txHash: "ab".repeat(32),
      ledger: 6_418_500,
      from: "GPAYER",
    });
    expect(line).toBe(
      `QA-03 evidence: payment pay-1 confirmed for customer cus-1; 10000042 base units from GPAYER to WADDR; tx ${"ab".repeat(32)} (ledger 6418500) https://stellar.expert/explorer/testnet/tx/${"ab".repeat(32)}`,
    );
    expect(line).not.toContain("\n");
  });
});

describe("evidenceFile", () => {
  it("prefers the file named for it, then the job summary, and is undefined without either", () => {
    expect(evidenceFile({ MUXPAY_TESTNET_EVIDENCE_FILE: "/tmp/e.txt", GITHUB_STEP_SUMMARY: "/tmp/s.md" })).toBe("/tmp/e.txt");
    expect(evidenceFile({ GITHUB_STEP_SUMMARY: "/tmp/s.md" })).toBe("/tmp/s.md");
    expect(evidenceFile({ MUXPAY_TESTNET_EVIDENCE_FILE: "", GITHUB_STEP_SUMMARY: "/tmp/s.md" })).toBe("/tmp/s.md");
    expect(evidenceFile({ MUXPAY_TESTNET_EVIDENCE_FILE: "", GITHUB_STEP_SUMMARY: "" })).toBeUndefined();
    expect(evidenceFile({})).toBeUndefined();
  });
});

import { expect, it } from "vitest";

// F-07 acceptance: proves a failing test turns the test check red. Reverted in the next commit.
it("fails on purpose", () => {
  expect(1).toBe(2);
});

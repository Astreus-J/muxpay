import { describe, expect, it } from "vitest";
import { TESTNET_MODE, VOLUME_MODE, coverage, testTags } from "./vitest-preset.js";

const tag = (mode: string, name: string) => testTags(mode).find((definition) => definition.name === name);

describe("testTags", () => {
  it("skips testnet tests unless the run asks for testnet mode", () => {
    expect(tag("test", "testnet")?.skip).toBe(true);
    expect(tag("production", "testnet")?.skip).toBe(true);
    expect(tag(TESTNET_MODE, "testnet")?.skip).toBe(false);
  });

  it("skips volume tests unless the run asks for volume mode, so no other run spends minutes on a measurement", () => {
    expect(tag("test", "volume")?.skip).toBe(true);
    expect(tag("production", "volume")?.skip).toBe(true);
    expect(tag(TESTNET_MODE, "volume")?.skip).toBe(true);
    expect(tag(VOLUME_MODE, "volume")?.skip).toBe(false);
    expect(tag(VOLUME_MODE, "testnet")?.skip).toBe(true);
  });

  it("never skips integration tests by itself: npm test leaves them out with a tag filter", () => {
    expect(tag("test", "integration")?.skip).toBeUndefined();
  });

  it("describes every tag, so vitest --list-tags explains how to run it", () => {
    for (const definition of testTags("test")) expect(definition.description).toMatch(/npm run test:/);
  });
});

describe("coverage", () => {
  it("is reported without thresholds, so it never blocks a merge", () => {
    expect(coverage).not.toHaveProperty("thresholds");
  });

  it("leaves out tests and the generated Prisma client", () => {
    expect(coverage.exclude).toEqual(expect.arrayContaining(["**/*.test.ts", "**/src/generated/**"]));
  });
});

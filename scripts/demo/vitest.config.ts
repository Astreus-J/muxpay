import { defineProject } from "vitest/config";

export default defineProject({
  test: { name: "demo-scripts", include: ["*.test.ts"], environment: "node" },
});

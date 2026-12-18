import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const distDir = path.join(packageDir, "dist");
const runNode = (file: string): string => execFileSync(process.execPath, [path.join(packageDir, "examples", file)], { encoding: "utf8" });

function jsFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".js"))
    .map((file) => path.join(dir, file));
}

// Acceptance criteria of K-01 run against the real build, as a consumer would load it.
describe("built package", { timeout: 120_000 }, () => {
  beforeAll(() => {
    execFileSync("npm", ["run", "build", "-w", "@muxpay/sdk"], { cwd: path.join(packageDir, "../.."), stdio: "ignore", shell: process.platform === "win32" });
  }, 120_000);

  it("is imported by a sample ES module", () => {
    expect(runNode("esm.mjs")).toBe("esm: RateLimitError rate_limited retryAfter=2\n");
  });

  it("is required by a sample CommonJS script", () => {
    expect(runNode("cjs.cjs")).toBe("cjs: NotFoundError not_found\n");
  });

  it("marks the CommonJS build as CommonJS", () => {
    expect(JSON.parse(readFileSync(path.join(distDir, "cjs", "package.json"), "utf8"))).toEqual({ type: "commonjs" });
  });

  it("has no runtime dependencies", () => {
    const manifest = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8")) as Record<string, unknown>;
    expect(manifest).not.toHaveProperty("dependencies");
    expect(manifest).not.toHaveProperty("peerDependencies");
    expect(manifest).not.toHaveProperty("optionalDependencies");
  });

  it("loads nothing but its own files at runtime", () => {
    const specifiers = jsFiles(distDir).flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(/(?:\bfrom\s+|\brequire\(|\bimport\()\s*["']([^"']+)["']/g)].map((match) => match[1]),
    );
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) expect(specifier).toMatch(/^\.\.?\//);
  });

  it("ships type declarations for both builds", () => {
    for (const build of ["esm", "cjs"]) expect(readFileSync(path.join(distDir, build, "index.d.ts"), "utf8")).toContain("MuxPayError");
  });
});

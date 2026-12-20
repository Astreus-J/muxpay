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

function specifiersOf(file: string): string[] {
  return [...readFileSync(file, "utf8").matchAll(/(?:\bfrom\s+|\brequire\(|\bimport\()\s*["']([^"']+)["']/g)].map((match) => match[1] ?? "");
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

  it("is imported and required through the stellar subpath", () => {
    expect(runNode("stellar.mjs")).toBe("stellar-esm: ops=1 unsigned=0\n");
    expect(runNode("stellar.cjs")).toBe("stellar-cjs: ops=1 unsigned=0\n");
  });

  it("keeps runtime dependencies out of the root and declares only the optional stellar peer", () => {
    const manifest = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8")) as Record<string, unknown>;
    expect(manifest).not.toHaveProperty("dependencies");
    expect(manifest).not.toHaveProperty("optionalDependencies");
    expect(manifest.peerDependencies).toEqual({ "@stellar/stellar-sdk": ">=17.3.0" });
    expect(manifest.peerDependenciesMeta).toEqual({ "@stellar/stellar-sdk": { optional: true } });
  });

  it("keeps the root entry self-contained and allows only @stellar/stellar-sdk inside the stellar subpath", () => {
    const built = jsFiles(distDir).map((file) => ({
      subpath: path.relative(distDir, file).replaceAll("\\", "/").includes("/stellar/"),
      specifiers: specifiersOf(file),
    }));
    const root = built.filter((file) => !file.subpath);
    const stellar = built.filter((file) => file.subpath);

    expect(root.flatMap((file) => file.specifiers).length).toBeGreaterThan(0);
    expect(stellar.length).toBeGreaterThan(0);
    for (const file of root) for (const specifier of file.specifiers) expect(specifier).toMatch(/^\.\.?\//);
    for (const file of stellar) for (const specifier of file.specifiers) expect(specifier).toMatch(/^(\.\.?\/|@stellar\/stellar-sdk$)/);
  });

  it("ships type declarations for both builds", () => {
    for (const build of ["esm", "cjs"]) {
      expect(readFileSync(path.join(distDir, build, "index.d.ts"), "utf8")).toContain("MuxPayError");
      expect(readFileSync(path.join(distDir, build, "stellar", "index.d.ts"), "utf8")).toContain("buildSacTransfer");
    }
  });
});

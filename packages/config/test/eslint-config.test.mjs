import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { createEslintConfig } from "../eslint.mjs";

const packageDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(packageDir, "../../..");
const fixtureDir = path.join(packageDir, "fixtures");

// Drop the repository-wide ignore list so the deliberately invalid fixtures are linted.
const config = createEslintConfig({ tsconfigRootDir: repoRoot }).filter((entry) => !("ignores" in entry && Object.keys(entry).length === 1));
const eslint = new ESLint({ cwd: repoRoot, overrideConfigFile: true, overrideConfig: config });

async function lintFixture(name) {
  const [result] = await eslint.lintFiles([path.join(fixtureDir, name)]);
  assert.ok(result, `no lint result for ${name}`);
  return result;
}

function ruleIds(result) {
  return result.messages.map((message) => message.ruleId);
}

test("clean TypeScript passes the shared config", async () => {
  const result = await lintFixture("clean.ts");
  assert.deepEqual(ruleIds(result), []);
  assert.equal(result.errorCount, 0);
});

test("explicit any fails lint", async () => {
  const result = await lintFixture("explicit-any.ts");
  assert.ok(ruleIds(result).includes("@typescript-eslint/no-explicit-any"));
});

test("importing an undeclared dependency fails lint", async () => {
  const result = await lintFixture("extraneous-dependency.ts");
  assert.ok(ruleIds(result).includes("import-x/no-extraneous-dependencies"));
});

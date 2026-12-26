import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkPrTitle } from "../pr-title.mjs";

// Structure checks for .github/dependabot.yml (F-10). GitHub reports a bad file only in the Dependabot tab, after the
// merge, so the mistakes that would silently turn updates off are caught here. The file is read as text: it is a plain
// list of blocks, and the repository has no YAML dependency to justify for this.

const root = fileURLToPath(new URL("../../../", import.meta.url));
const text = readFileSync(`${root}.github/dependabot.yml`, "utf8");

/** The `updates` blocks, each as the text from its `- package-ecosystem:` line to the next one. */
const blocks = text
  .split(/^ {2}- (?=package-ecosystem:)/m)
  .slice(1)
  .map((block) => {
    const value = (key) => new RegExp(`^ *${key}: *"?([^"\\n#]+?)"?\\s*$`, "m").exec(block)?.[1];
    return {
      text: block,
      ecosystem: value("package-ecosystem"),
      directory: value("directory"),
      prefix: value("prefix"),
      prefixDev: value("prefix-development"),
    };
  });

test("the file is version 2 and covers npm, cargo, docker, docker-compose and github-actions once each", () => {
  assert.match(text, /^version: 2$/m);
  assert.deepEqual(blocks.map((b) => b.ecosystem).sort(), ["cargo", "docker", "docker-compose", "github-actions", "npm"]);
});

test("every directory holds the files its ecosystem reads", () => {
  const needs = {
    npm: ["package.json", "package-lock.json"],
    cargo: ["Cargo.toml", "Cargo.lock"],
    docker: ["Dockerfile"],
    "docker-compose": ["docker-compose.yml"],
    "github-actions": [".github/workflows/ci.yml"],
  };
  for (const { ecosystem, directory } of blocks) {
    assert.ok(directory?.startsWith("/"), `${ecosystem}: directory must be absolute from the repository root`);
    for (const file of needs[ecosystem])
      assert.ok(existsSync(`${root}${directory.slice(1)}/${file}`.replace("//", "/")), `${ecosystem}: ${directory}/${file} is missing`);
  }
});

test("every ecosystem runs weekly and limits its open pull requests", () => {
  for (const block of blocks) {
    assert.match(block.text, /interval: weekly/, block.ecosystem);
    assert.match(block.text, /open-pull-requests-limit: [1-9]\d*/, block.ecosystem);
  }
});

test("the titles Dependabot builds from the commit prefixes pass the pull request title check (F-09)", () => {
  for (const { ecosystem, prefix, prefixDev } of blocks) {
    assert.ok(prefix, `${ecosystem}: commit-message prefix is missing`);
    for (const p of [prefix, prefixDev].filter(Boolean)) {
      for (const subject of ["bump lodash from 4.17.20 to 4.17.21", "bump the npm-minor-and-patch group across 1 directory with 12 updates"]) {
        const title = `${p}: ${subject}`;
        assert.deepEqual(checkPrTitle(title), [], title);
      }
    }
  }
});

test("minor and patch updates are grouped for the ecosystems that have many, and majors are not", () => {
  for (const name of ["npm", "cargo", "github-actions"]) {
    const block = blocks.find((b) => b.ecosystem === name);
    assert.match(block?.text ?? "", /groups:\n\s+[a-z-]+:\n\s+update-types:\n\s+- minor\n\s+- patch\n?/, name);
    assert.doesNotMatch(block?.text ?? "", /- major/, `${name}: majors must stay separate`);
  }
});

test("a new release waits before it is proposed (cooldown), longer for a major", () => {
  for (const block of blocks) assert.match(block.text, /cooldown:\n\s+default-days: [1-9]/, block.ecosystem);
  for (const name of ["npm", "cargo"]) assert.match(blocks.find((b) => b.ecosystem === name)?.text ?? "", /semver-major-days: [1-9]/, name);
});

test("only labels that exist in the repository are used", () => {
  const known = new Set(["area: devops", "area: smart-contracts"]);
  for (const [, label] of text.matchAll(/^ +- "([^"]+)"$/gm)) assert.ok(known.has(label), `unknown label ${label}`);
});

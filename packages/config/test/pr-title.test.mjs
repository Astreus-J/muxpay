import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkPrTitle, PR_TITLE_MAX_LENGTH, PR_TITLE_TYPES } from "../pr-title.mjs";

const script = fileURLToPath(new URL("../pr-title.mjs", import.meta.url));

/** Runs the CLI the way the pr-title workflow does. */
function runCli(title) {
  const env = { ...process.env };
  if (title === undefined) delete env.PR_TITLE;
  else env.PR_TITLE = title;
  return spawnSync(process.execPath, [script], { env, encoding: "utf8" });
}

/** Asserts the title breaks exactly one rule, whose message contains `expected`. */
function assertOneProblem(title, expected) {
  const problems = checkPrTitle(title);
  assert.equal(problems.length, 1, `${JSON.stringify(title)}: ${JSON.stringify(problems)}`);
  assert.match(problems[0], expected);
}

// Titles squash-merged into develop before this check existed: the rules must accept them.
const MERGED_TITLES = [
  "test(api): add integration harness with reset, Redis and fake Stellar RPC (QA-02)",
  "ci: scan every commit for secrets with gitleaks (QA-06)",
  "feat(stellar): add RPC client with timeouts, retries, failover and typed errors",
  "fix(api): equalise bad-credential work, accept any Bearer case, patch effect (audit)",
  "build(config): Vitest setup with test tags and coverage (F-05)",
  "docs(research): measure getEvents ordering, cursors, retention and volume (E-03, E-05)",
  "docs: adopt gitflow with develop and SemVer releases",
  "chore(repo): add npm workspaces skeleton for apps and packages",
];

test("accepts every type the conventions list", () => {
  assert.deepEqual(PR_TITLE_TYPES, ["feat", "fix", "docs", "refactor", "test", "chore", "ci", "perf", "build"]);
  for (const type of PR_TITLE_TYPES) assert.deepEqual(checkPrTitle(`${type}: do something`), [], type);
});

test("accepts titles already merged into develop", () => {
  for (const title of MERGED_TITLES) assert.deepEqual(checkPrTitle(title), [], title);
});

test("accepts a scope, a breaking change marker and both", () => {
  for (const title of ["feat(api): add customers", "feat!: drop v0 webhooks", "feat(api)!: drop v0 webhooks", "fix(shared-ui2): align", "feat(a-b-c): x"]) {
    assert.deepEqual(checkPrTitle(title), [], title);
  }
});

test("accepts a title of exactly the maximum length", () => {
  const title = `feat: ${"a".repeat(PR_TITLE_MAX_LENGTH - "feat: ".length)}`;
  assert.equal(title.length, PR_TITLE_MAX_LENGTH);
  assert.deepEqual(checkPrTitle(title), []);
});

test("rejects an empty or blank title", () => {
  for (const title of ["", "   "]) assert.deepEqual(checkPrTitle(title), ["The title is empty."]);
});

test("rejects a title over the maximum length", () => {
  assertOneProblem(`feat: ${"a".repeat(PR_TITLE_MAX_LENGTH - "feat: ".length + 1)}`, /at most 100 characters/);
});

test("rejects leading or trailing whitespace", () => {
  assertOneProblem(" feat: add x", /whitespace/);
  assertOneProblem("feat: add x ", /whitespace/);
});

test("rejects a title without a type and colon", () => {
  for (const title of ["Add customers API", "feat add customers", "feat(api) add customers", "(api): add customers", "Merge branch 'develop'"]) {
    const problems = checkPrTitle(title);
    assert.ok(
      problems.some((problem) => /type\(scope\)!: description|type must be one of/.test(problem)),
      `${title}: ${JSON.stringify(problems)}`,
    );
  }
});

test("rejects an unknown, capitalised or misspelled type", () => {
  for (const type of ["feature", "Feat", "FIX", "revert", "docs2", "wip"]) assertOneProblem(`${type}: add x`, /type must be one of/);
});

test("rejects an empty or malformed scope", () => {
  for (const scope of ["", "API", "api sdk", "api,sdk", "-api", "api-", "a--b", "api_v2"]) assertOneProblem(`feat(${scope}): add x`, /scope must be lowercase/);
});

test("rejects anything but exactly one space after the colon", () => {
  for (const title of ["feat:add x", "feat:  add x", "feat(api):add x", "feat!:\tadd x"]) assertOneProblem(title, /one space/);
});

test("rejects an empty description", () => {
  assert.ok(checkPrTitle("feat:").includes("The description after the colon is empty."));
  assert.ok(checkPrTitle("feat(api)!: ").length > 0);
});

test("rejects a description ending with a period", () => {
  assertOneProblem("fix(api): handle empty bodies.", /period/);
});

test("reports every broken rule at once", () => {
  assert.equal(checkPrTitle(`Feat(API):x${"a".repeat(PR_TITLE_MAX_LENGTH)}.`).length, 5);
});

test("never repeats the title in a message", () => {
  const title = "::error::INJECTED(Bad Scope):nope.";
  for (const problem of checkPrTitle(title)) assert.ok(!problem.includes("INJECTED"), problem);
});

test("the CLI exits 0 for a valid title and 1 with the broken rules otherwise", () => {
  const valid = runCli("feat(api): add customers");
  assert.equal(valid.status, 0);
  assert.match(valid.stdout, /valid Conventional Commit/);

  const invalid = runCli("Add customers API.");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /not a valid Conventional Commit/);
  assert.match(invalid.stderr, /conventions\.md#pull-request-titles/);
  assert.ok(!invalid.stderr.includes("Add customers API"));
});

test("the CLI fails when PR_TITLE is missing", () => {
  const result = runCli(undefined);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /The title is empty/);
});

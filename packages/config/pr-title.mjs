// Pull request title check (F-09). Work branches are squash-merged, so the title becomes the
// commit message on develop and must be a Conventional Commit: type(scope)!: description.
// Rules: docs/development/conventions.md#pull-request-titles. No dependencies, so CI runs it
// without npm ci: PR_TITLE="..." node packages/config/pr-title.mjs
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

/** The types listed in docs/development/conventions.md. */
export const PR_TITLE_TYPES = Object.freeze(["feat", "fix", "docs", "refactor", "test", "chore", "ci", "perf", "build"]);

/** commitlint's default header limit; Conventional Commits itself sets none. */
export const PR_TITLE_MAX_LENGTH = 100;

const HEADER = /^(?<type>[^(!:\s]*)(?:\((?<scope>[^()]*)\))?(?<breaking>!)?:(?<rest>.*)$/;
const SCOPE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Returns every rule the title breaks; an empty list means the title is valid.
 * Messages never repeat the title, so CI output cannot be steered by it.
 * @param {string} title
 * @returns {string[]}
 */
export function checkPrTitle(title) {
  if (title.trim() === "") return ["The title is empty."];

  const problems = [];
  if (title !== title.trim()) problems.push("The title must not start or end with whitespace.");
  if (title.length > PR_TITLE_MAX_LENGTH) problems.push(`The title must be at most ${PR_TITLE_MAX_LENGTH} characters.`);

  const header = HEADER.exec(title.trim())?.groups;
  if (header === undefined) {
    problems.push("The title must look like type(scope)!: description, with scope and ! optional.");
    return problems;
  }

  const { type = "", scope, rest = "" } = header;
  if (!PR_TITLE_TYPES.includes(type)) problems.push(`The type must be one of: ${PR_TITLE_TYPES.join(", ")}.`);
  if (scope !== undefined && !SCOPE.test(scope)) problems.push("The scope must be lowercase letters, digits and single hyphens, like (api) or (shared-ui).");
  if (!rest.startsWith(" ") || rest.startsWith("  ")) problems.push("Exactly one space must follow the colon.");

  const description = rest.trim();
  if (description === "") problems.push("The description after the colon is empty.");
  else if (description.endsWith(".")) problems.push("The description must not end with a period.");
  return problems;
}

/** CLI for the pr-title workflow: reads PR_TITLE, prints the broken rules and exits 1 on any. */
function main() {
  const problems = checkPrTitle(process.env.PR_TITLE ?? "");
  if (problems.length === 0) {
    process.stdout.write("The pull request title is a valid Conventional Commit.\n");
    return;
  }
  const lines = ["The pull request title is not a valid Conventional Commit:", ...problems.map((problem) => `- ${problem}`)];
  lines.push("See docs/development/conventions.md#pull-request-titles.");
  process.stderr.write(`${lines.join("\n")}\n`);
  process.exitCode = 1;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

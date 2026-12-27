#!/usr/bin/env node
// Mutation check of the idempotency constraints (I-05, T-02). For each unique constraint that stands between a replay and
// a duplicate row, it removes the constraint from a throwaway database, runs the integration suite and lists the tests
// that fail. A constraint no test misses is a hole in the suite, and the script exits 1.
//
//   DATABASE_URL=postgresql://postgres:...@127.0.0.1:5432/postgres node scripts/check-idempotency-constraints.mjs [name ...]
//
// The mutation is applied after the migrations by apps/api/src/database/test-database.ts, which refuses it in CI.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
if (process.env.CI === "true") throw new Error("this check breaks the schema on purpose and must not run in CI");

const CONSTRAINTS = [
  ["raw_events (network, event_id)", "ALTER TABLE raw_events DROP CONSTRAINT raw_events_pkey CASCADE"],
  ["payments (network, event_id)", "DROP INDEX payments_network_event_id_key CASCADE"],
  ["vault_movements (network, event_id)", "DROP INDEX vault_movements_network_event_id_key CASCADE"],
  ["journals (kind, payment_id)", "DROP INDEX journals_kind_payment_id_key CASCADE"],
  ["journals (kind, movement_id)", "DROP INDEX journals_kind_movement_id_key CASCADE"],
  ["accounts (type, vault, customer, asset)", "DROP INDEX accounts_type_vault_id_customer_id_asset_id_key CASCADE"],
  ["webhook_events (dedupe_key)", "DROP INDEX webhook_events_dedupe_key_key CASCADE"],
  ["webhook_deliveries (event_id, endpoint_id)", "DROP INDEX webhook_deliveries_event_id_endpoint_id_key CASCADE"],
  ["chain_cursors (stream_key)", "ALTER TABLE chain_cursors DROP CONSTRAINT chain_cursors_pkey CASCADE"],
];
const only = process.argv.slice(2);
const dir = mkdtempSync(join(tmpdir(), "muxpay-mutation-"));
let holes = 0;
try {
  for (const [name, sql] of CONSTRAINTS) {
    if (only.length > 0 && !only.some((o) => name.includes(o))) continue;
    const out = join(dir, "result.json");
    const run = spawnSync("npx", ["vitest", "run", "--project", "@muxpay/api", "--reporter=json", `--outputFile=${out}`, "--tags-filter=integration"], {
      env: { ...process.env, MUXPAY_TEST_SCHEMA_MUTATION: sql },
      encoding: "utf8",
    });
    let failed = [];
    try {
      const report = JSON.parse(readFileSync(out, "utf8"));
      for (const file of report.testResults)
        for (const t of file.assertionResults) if (t.status === "failed") failed.push(`${file.name.split("/src/").pop()} > ${t.fullName}`);
      if (failed.length === 0 && report.numFailedTestSuites > 0) failed.push("(a test file failed to run)");
    } catch {
      failed = [`(no report; exit ${run.status})`];
    }
    const caught = failed.length > 0;
    if (!caught) holes += 1;
    console.log(`${caught ? "caught " : "MISSED "} ${name}: ${failed.length} failing test(s)`);
    for (const f of failed.slice(0, 5)) console.log(`    ${f}`);
    if (failed.length > 5) console.log(`    ... and ${failed.length - 5} more`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exit(holes === 0 ? 0 : 1);

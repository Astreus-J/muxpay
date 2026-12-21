import { Pool } from "pg";
import { loadConfig } from "../common/config.js";
import { IndexerStatusReader } from "../metrics/indexer-status.reader.js";
import { formatStatus } from "../metrics/status-report.js";

let exitCode = 0;
const config = loadConfig();
const pool = new Pool({ connectionString: config.DATABASE_URL, max: 1, connectionTimeoutMillis: 3_000, query_timeout: 3_000 });
try {
  const report = await new IndexerStatusReader(pool, config).read();
  for (const line of formatStatus(report)) console.log(line);
  // Scriptable: 0 healthy, 1 degraded or down, 2 cannot tell.
  if (report.indexer.health === "degraded" || report.indexer.health === "down") exitCode = 1;
  else if (report.indexer.health === "unknown") exitCode = 2;
} catch (error) {
  // The message can carry connection details; name the kind of failure only.
  console.error(`Could not read the indexer status${error instanceof Error ? ` (${error.name})` : ""}. Is Postgres up and DATABASE_URL right?`);
  exitCode = 2;
} finally {
  await pool.end();
}
process.exit(exitCode);

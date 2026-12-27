import { parseArgs } from "node:util";
import { revokeApiKey } from "../auth/seed.js";
import { loadConfig } from "../common/config.js";
import { PrismaService } from "../database/prisma.service.js";

const USAGE = `Usage: node dist/cli/revoke-key.js --key-id <uuid> [--operator <name>]

Revokes an API key at once and writes it to the audit log. Revoking a revoked key changes nothing.
Needs DATABASE_URL in the environment.`;

const { values } = parseArgs({ options: { "key-id": { type: "string" }, operator: { type: "string" }, help: { type: "boolean", short: "h" } } });

if (values.help === true) {
  console.log(USAGE);
  process.exit(0);
}
if (values["key-id"] === undefined) {
  console.error("--key-id is required");
  process.exit(2);
}

const prisma = new PrismaService(loadConfig());
try {
  const revoked = await revokeApiKey(prisma, values["key-id"], values.operator ?? null);
  console.log(revoked.changed ? `revoked ${revoked.keyId} (tenant ${revoked.tenantId})` : `${revoked.keyId} was already revoked; nothing changed`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}

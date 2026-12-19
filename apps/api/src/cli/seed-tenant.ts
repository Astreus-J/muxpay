import { parseArgs } from "node:util";
import { createTenantKey } from "../auth/seed.js";
import { SCOPES, type Scope } from "../auth/tenant-context.js";
import { loadConfig } from "../common/config.js";
import { PrismaService } from "../database/prisma.service.js";

const USAGE = `Usage: node dist/cli/seed-tenant.js [--name <tenant name> | --tenant-id <uuid>] [--scopes read,write] [--expires-in-days <n>] [--operator <name>]

Creates a tenant (or adds a key to an existing one) and prints the API key ONCE.
The creation is written to the audit log; --operator says who ran it.
Needs DATABASE_URL and API_KEY_PEPPER in the environment.`;

const { values } = parseArgs({
  options: {
    name: { type: "string" },
    "tenant-id": { type: "string" },
    scopes: { type: "string" },
    "expires-in-days": { type: "string" },
    operator: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});

if (values.help === true) {
  console.log(USAGE);
  process.exit(0);
}

const scopes = (values.scopes ?? "read,write")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const unknown = scopes.filter((s) => !(SCOPES as readonly string[]).includes(s));
if (unknown.length > 0) {
  console.error(`Unknown scope(s): ${unknown.join(", ")}. Valid: ${SCOPES.join(", ")}`);
  process.exit(2);
}
const days = values["expires-in-days"] === undefined ? undefined : Number(values["expires-in-days"]);
if (days !== undefined && (!Number.isFinite(days) || days <= 0)) {
  console.error("--expires-in-days must be a positive number");
  process.exit(2);
}

const config = loadConfig();
const prisma = new PrismaService(config);
try {
  const seeded = await createTenantKey(prisma, config.API_KEY_PEPPER, {
    ...(values.name === undefined ? {} : { name: values.name }),
    ...(values["tenant-id"] === undefined ? {} : { tenantId: values["tenant-id"] }),
    scopes: scopes as Scope[],
    ...(values.operator === undefined ? {} : { operator: values.operator }),
    ...(days === undefined ? {} : { expiresInDays: days }),
  });
  // Plain stdout on purpose: this is the one moment the secret exists. It is not logged.
  console.log(`tenant_id  ${seeded.tenantId}`);
  console.log(`key_id     ${seeded.keyId}`);
  console.log(`scopes     ${seeded.scopes.join(",")}`);
  console.log(`expires    ${seeded.expiresAt?.toISOString() ?? "never"}`);
  console.log("");
  console.log(`API key (shown once, store it now):`);
  console.log(seeded.key);
} finally {
  await prisma.$disconnect();
}

import { loadConfig } from "../common/config.js";
import { PrismaService } from "../database/prisma.service.js";
import { ACCEPT_GAP_USAGE, AcceptGapError, acceptGap, parseAcceptGapArgs } from "../indexer/accept-gap.js";
import { streamKeyOf } from "../indexer/postgres-page-sink.js";

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(ACCEPT_GAP_USAGE);
  process.exit(0);
}

let exitCode = 0;
try {
  const { toLedger, operator, reason } = parseAcceptGapArgs(args);
  const config = loadConfig();
  const prisma = new PrismaService(config);
  try {
    const done = await acceptGap({ prisma, databaseUrl: config.DATABASE_URL }, { streamKey: streamKeyOf(config.STELLAR_NETWORK), toLedger, operator, reason });
    console.log(`stream          ${done.streamKey}`);
    console.log(`given up        ledgers ${done.fromLedger} to ${done.toLedger - 1} (${done.ledgersSkipped} ledgers), never read`);
    console.log(`resumes at      ledger ${done.toLedger}`);
    console.log(`cursor          ${done.cursorBefore} -> ${done.cursorAfter}`);
    console.log(`recorded        ${done.auditId} by ${done.operator}`);
    console.log("");
    console.log("Start the indexer. Payments in the skipped ledgers were not seen: run reconciliation (P-04) against the vault balances.");
  } finally {
    await prisma.$disconnect();
  }
} catch (error) {
  if (error instanceof AcceptGapError) {
    console.error(error.message);
    if (error.code === "bad_input") console.error(`\n${ACCEPT_GAP_USAGE}`);
    exitCode = error.code === "bad_input" ? 2 : 1;
  } else {
    console.error(error instanceof Error ? `${error.name}: ${error.message}` : "Unexpected error.");
    exitCode = 1;
  }
}
process.exit(exitCode);

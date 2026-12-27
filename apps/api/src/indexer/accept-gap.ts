import os from "node:os";
import { parseArgs } from "node:util";
import pg from "pg";
import type { PrismaService } from "../database/prisma.service.js";
import { endOfLedgerCursor } from "./cursor.js";
import { lockKeyOf } from "./postgres-page-sink.js";

/**
 * `accept-gap` (I-06): the one way past a retention gap that loses ledgers, and it never happens by itself. The operator
 * names the ledger the stream resumes at, and who they are; the stream's cursor moves to just before it, and an
 * append-only row records what was given up and by whom. Everything between the cursor and that ledger is never read.
 * Reconciliation (P-04) is what finds out which payments, if any, that cost.
 *
 * It takes the stream's advisory lock, so it refuses while an indexer runs: stop the indexer first, or the two would
 * disagree about where the stream is.
 */

export const ACCEPT_GAP_USAGE = `Usage: node dist/cli/accept-gap.js --to <ledger> --operator <name> [--reason <text>]

Accepts a retention gap: the indexer stopped because the node no longer serves the ledgers it needs. The stream
resumes at --to; every ledger from where it stopped up to --to - 1 is given up and will never be read. The decision is
recorded (who, how many ledgers, the cursors before and after).

  --to <ledger>       The first ledger to read from now on. Required. Pick one the node still serves, well inside its window.
  --operator <name>   Who is accepting the loss. Required. Recorded.
  --reason <text>     Why. Optional. Recorded.

Stop the indexer first: it holds the stream's lock and this command refuses to run beside it.
Needs DATABASE_URL (and the other variables the application needs) in the environment.`;

export type AcceptGapErrorCode = "bad_input" | "stream_busy" | "stream_not_found" | "not_in_gap" | "bad_ledger";

export class AcceptGapError extends Error {
  override readonly name = "AcceptGapError";

  constructor(
    readonly code: AcceptGapErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface AcceptGapInput {
  streamKey: string;
  /** The first ledger the stream reads after the acceptance. */
  toLedger: number;
  operator: string;
  reason?: string | undefined;
  /** The operating-system user running the command; read from the system when absent. */
  osUser?: string | undefined;
}

export interface AcceptedGap {
  streamKey: string;
  fromLedger: number;
  toLedger: number;
  ledgersSkipped: number;
  cursorBefore: string;
  cursorAfter: string;
  auditId: string;
  operator: string;
}

export interface AcceptGapDeps {
  prisma: Pick<PrismaService, "$transaction">;
  databaseUrl: string;
}

const MAX_LEDGER = 2 ** 31 - 1;
/** Control characters would let a name or a reason forge lines in a terminal or a log. */
const hasControl = (value: string): boolean => [...value].some((char) => (char.codePointAt(0) ?? 0) < 32 || char === "\u007f");

function text(name: string, value: string | undefined, max: number, required: boolean): string | undefined {
  const trimmed = value?.trim();
  if (trimmed === undefined || trimmed === "") {
    if (required) throw new AcceptGapError("bad_input", `${name} is required.`);
    return undefined;
  }
  if (trimmed.length > max) throw new AcceptGapError("bad_input", `${name} is longer than ${max} characters.`);
  if (hasControl(trimmed)) throw new AcceptGapError("bad_input", `${name} must not contain control characters.`);
  return trimmed;
}

/** Reads `--to`, `--operator` and `--reason`. Anything else, or a ledger that is not a plain number, is refused. */
export function parseAcceptGapArgs(argv: readonly string[]): { toLedger: number; operator: string; reason: string | undefined } {
  let values: { to?: string | undefined; operator?: string | undefined; reason?: string | undefined };
  try {
    values = parseArgs({ args: [...argv], options: { to: { type: "string" }, operator: { type: "string" }, reason: { type: "string" } }, strict: true }).values;
  } catch (error) {
    throw new AcceptGapError("bad_input", error instanceof Error ? error.message : "Invalid arguments.");
  }
  if (values.to === undefined)
    throw new AcceptGapError("bad_input", "--to <ledger> is required: the gap is never accepted without naming where the stream resumes.");
  if (!/^[1-9][0-9]{0,9}$/.test(values.to) || Number(values.to) > MAX_LEDGER) throw new AcceptGapError("bad_input", "--to must be a ledger number.");
  const operator = text("--operator", values.operator, 100, true) as string;
  return { toLedger: Number(values.to), operator, reason: text("--reason", values.reason, 500, false) };
}

function currentOsUser(): string {
  try {
    return os.userInfo().username;
  } catch {
    return "unknown";
  }
}

export async function acceptGap(deps: AcceptGapDeps, input: AcceptGapInput): Promise<AcceptedGap> {
  const { toLedger } = input;
  if (!Number.isSafeInteger(toLedger) || toLedger < 2 || toLedger > MAX_LEDGER)
    throw new AcceptGapError("bad_input", "The ledger to resume at must be an integer of at least 2.");
  const operator = text("The operator", input.operator, 100, true) as string;
  const reason = text("The reason", input.reason, 500, false);
  const osUser = text("The operating-system user", input.osUser ?? currentOsUser(), 100, true) as string;

  const lock = new pg.Client({ connectionString: deps.databaseUrl, application_name: "muxpay-accept-gap" });
  await lock.connect();
  try {
    const key = lockKeyOf(input.streamKey);
    const got = await lock.query<{ locked: boolean }>("SELECT pg_try_advisory_lock($1::bigint) AS locked", [key]);
    if (got.rows[0]?.locked !== true) {
      throw new AcceptGapError("stream_busy", "The stream's lock is held, so an indexer is running for it. Stop the indexer first, then run this again.");
    }
    return await deps.prisma.$transaction(async (tx) => {
      const row = await tx.chainCursor.findUnique({ where: { streamKey: input.streamKey } });
      if (row === null)
        throw new AcceptGapError("stream_not_found", `There is no stream ${input.streamKey}: nothing has been indexed, so there is no gap to accept.`);
      if (row.status !== "gap" || row.gapFrom === null) {
        throw new AcceptGapError("not_in_gap", `Stream ${input.streamKey} is not in a gap (status ${row.status}); there is nothing to accept.`);
      }
      if (toLedger <= row.gapFrom) {
        throw new AcceptGapError(
          "bad_ledger",
          `--to ${toLedger} is not after ledger ${row.gapFrom}, the first one the stream has not read: nothing would be skipped.`,
        );
      }
      if (row.gapTo !== null && toLedger < row.gapTo) {
        throw new AcceptGapError(
          "bad_ledger",
          `--to ${toLedger} is older than ledger ${row.gapTo}, the oldest the node served when the gap was found: it would be refused again. Pick a ledger the node still has.`,
        );
      }
      const cursorAfter = endOfLedgerCursor(toLedger - 1);
      const moved = await tx.chainCursor.updateMany({
        where: { streamKey: input.streamKey, cursor: row.cursor, status: "gap" },
        data: { cursor: cursorAfter, lastLedger: toLedger - 1, status: "running", gapFrom: null, gapTo: null, gapDetectedAt: null, updatedAt: new Date() },
      });
      if (moved.count !== 1) throw new AcceptGapError("not_in_gap", "The stream changed while the gap was being accepted; nothing was done.");
      const audit = await tx.gapAcceptance.create({
        data: {
          streamKey: input.streamKey,
          network: row.network,
          fromLedger: row.gapFrom,
          toLedger,
          ledgersSkipped: toLedger - row.gapFrom,
          cursorBefore: row.cursor,
          cursorAfter,
          operator,
          osUser,
          reason: reason ?? null,
        },
      });
      return {
        streamKey: input.streamKey,
        fromLedger: row.gapFrom,
        toLedger,
        ledgersSkipped: toLedger - row.gapFrom,
        cursorBefore: row.cursor,
        cursorAfter,
        auditId: audit.id,
        operator,
      };
    });
  } finally {
    await lock.end().catch(() => undefined);
  }
}

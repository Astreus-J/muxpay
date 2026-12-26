import { createZodDto } from "nestjs-zod";
import { z } from "zod";

export const healthLiveSchema = z.object({
  status: z.literal("ok").describe("The process is up."),
});

export const healthIndexerSchema = z.object({
  health: z
    .enum(["ok", "degraded", "down", "unknown"])
    .describe("`degraded` when the indexer lags or has stalled, `down` on an unaccepted gap, `unknown` before the first page or when it cannot be read."),
  lagLedgers: z.number().int().min(0).nullable().describe("Ledgers between the node's tip and the last applied event; null when unknown."),
  lastLedger: z.number().int().nullable().describe("Ledger of the last event the indexer applied; null before the first page."),
  latestLedger: z.number().int().nullable().describe("The node's tip when the indexer last read a page; null when unknown."),
  reasons: z.array(z.enum(["gap", "lag", "stale", "no_cursor", "no_tip"])).describe("Why `health` is not `ok`."),
});

export const healthReadySchema = z.object({
  status: z.enum(["ok", "unavailable"]).describe("Overall readiness."),
  checks: z.record(z.string(), z.enum(["ok", "fail"])).describe("State of each dependency probe."),
  indexer: healthIndexerSchema.describe("Informational: a lagging or stopped indexer does not make the API unready, since reads and writes still work."),
});

export type HealthLiveView = z.infer<typeof healthLiveSchema>;
export type HealthReadyView = z.infer<typeof healthReadySchema>;

export class HealthLiveDto extends createZodDto(healthLiveSchema) {}
export class HealthReadyDto extends createZodDto(healthReadySchema) {}

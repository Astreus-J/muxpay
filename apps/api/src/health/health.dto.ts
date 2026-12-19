import { createZodDto } from "nestjs-zod";
import { z } from "zod";

export const healthLiveSchema = z.object({
  status: z.literal("ok").describe("The process is up."),
});

export const healthReadySchema = z.object({
  status: z.enum(["ok", "unavailable"]).describe("Overall readiness."),
  checks: z.record(z.string(), z.enum(["ok", "fail"])).describe("State of each dependency probe."),
});

export type HealthLiveView = z.infer<typeof healthLiveSchema>;
export type HealthReadyView = z.infer<typeof healthReadySchema>;

export class HealthLiveDto extends createZodDto(healthLiveSchema) {}
export class HealthReadyDto extends createZodDto(healthReadySchema) {}

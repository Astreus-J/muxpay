import { Module } from "@nestjs/common";
import { CorrectionsController } from "./corrections.controller.js";
import { CorrectionsService } from "./corrections.service.js";

/** Manual reversal and adjustment journals (P-05, ADR-0015). */
@Module({ controllers: [CorrectionsController], providers: [CorrectionsService] })
export class CorrectionsModule {}

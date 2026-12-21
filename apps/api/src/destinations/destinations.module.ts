import { Module } from "@nestjs/common";
import { DestinationsController } from "./destinations.controller.js";
import { DestinationsService } from "./destinations.service.js";

/** Allocating mux ids and deriving the `W...` addresses customers pay to (B-06, ADR-0008). */
@Module({ controllers: [DestinationsController], providers: [DestinationsService] })
export class DestinationsModule {}

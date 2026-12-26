import { createDestinationSchema, destinationSchema, listDestinationsQuerySchema } from "@muxpay/shared";
import type { CreateDestinationInput, Destination, ListDestinationsQuery } from "@muxpay/shared";
import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import { pageOf } from "../common/pagination.js";

export { createDestinationSchema, destinationSchema, listDestinationsQuerySchema };
export type DestinationView = Destination;
export type { CreateDestinationInput, ListDestinationsQuery };

export class DestinationDto extends createZodDto(destinationSchema) {}
export class DestinationPageDto extends createZodDto(pageOf(destinationSchema)) {}
export class CreateDestinationDto extends createZodDto(createDestinationSchema) {}
export class ListDestinationsQueryDto extends createZodDto(listDestinationsQuerySchema) {}
export class DestinationIdParams extends createZodDto(z.object({ id: z.uuid() })) {}

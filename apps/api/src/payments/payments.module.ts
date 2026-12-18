import { Module } from "@nestjs/common";
import { CustomerBalancesController, PaymentsController } from "./payments.controller.js";
import { PaymentsService } from "./payments.service.js";

@Module({ controllers: [PaymentsController, CustomerBalancesController], providers: [PaymentsService] })
export class PaymentsModule {}

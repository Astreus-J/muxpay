import { Module } from "@nestjs/common";
import { CustomerBalancesController, PaymentsController, VaultBalancesController } from "./payments.controller.js";
import { PaymentsService } from "./payments.service.js";

@Module({ controllers: [PaymentsController, CustomerBalancesController, VaultBalancesController], providers: [PaymentsService] })
export class PaymentsModule {}

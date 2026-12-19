import { Module } from "@nestjs/common";
import { APP_INTERCEPTOR } from "@nestjs/core";
import { IdempotencyInterceptor } from "./idempotency.interceptor.js";
import { IDEMPOTENCY_CLOCK, IdempotencyService } from "./idempotency.service.js";

@Module({
  providers: [
    IdempotencyService,
    { provide: IDEMPOTENCY_CLOCK, useValue: { now: () => new Date() } },
    { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
  ],
  exports: [IdempotencyService],
})
export class IdempotencyModule {}

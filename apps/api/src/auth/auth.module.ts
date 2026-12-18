import { Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { ApiKeyGuard } from "./api-key.guard.js";
import { ApiKeyService, CLOCK } from "./api-key.service.js";

@Module({
  providers: [ApiKeyService, { provide: CLOCK, useValue: { now: () => new Date() } }, { provide: APP_GUARD, useClass: ApiKeyGuard }],
  exports: [ApiKeyService],
})
export class AuthModule {}

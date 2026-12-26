import { Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import type { Redis } from "ioredis";
import { REDIS_CLIENT } from "../common/tokens.js";
import { RATE_LIMIT_STORE } from "../rate-limit/rate-limit.js";
import { IpRateLimitGuard, KeyRateLimitGuard } from "../rate-limit/rate-limit.guard.js";
import { RedisRateLimitStore } from "../rate-limit/rate-limit.store.js";
import { ApiKeyGuard } from "./api-key.guard.js";
import { ApiKeyService, CLOCK } from "./api-key.service.js";
import { ApiKeysController } from "./api-keys.controller.js";
import { ApiKeysService } from "./api-keys.service.js";

/** Global guards run in the order listed: IP limit, then authentication, then the per-key limit. */
@Module({
  controllers: [ApiKeysController],
  providers: [
    ApiKeyService,
    ApiKeysService,
    { provide: CLOCK, useValue: { now: () => new Date() } },
    { provide: RATE_LIMIT_STORE, inject: [REDIS_CLIENT], useFactory: (redis: Redis) => new RedisRateLimitStore(redis) },
    { provide: APP_GUARD, useClass: IpRateLimitGuard },
    { provide: APP_GUARD, useClass: ApiKeyGuard },
    { provide: APP_GUARD, useClass: KeyRateLimitGuard },
  ],
  exports: [ApiKeyService],
})
export class AuthModule {}

import { Global, Module } from "@nestjs/common";
import { PrismaService } from "./prisma.service.js";
import { TenantDbService } from "./tenant-db.js";

@Global()
@Module({ providers: [PrismaService, TenantDbService], exports: [PrismaService, TenantDbService] })
export class DatabaseModule {}

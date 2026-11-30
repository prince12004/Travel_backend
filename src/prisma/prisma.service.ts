import { Global, Injectable, Module, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { explicitNulls } from "./explicit-nulls";

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor() {
    // The database is remote (MongoDB Atlas), so give transactions more room than the 5s default.
    super({ transactionOptions: { maxWait: 10_000, timeout: 30_000 } });
  }

  async onModuleInit() {
    await this.$connect();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}

/**
 * The injected PrismaService is the client with the explicit-nulls extension
 * (see explicit-nulls.ts). Query extensions don't change the client's types,
 * so it is still typed as PrismaService.
 */
function createPrisma() {
  return new PrismaService().$extends(explicitNulls) as unknown as PrismaService;
}

@Global()
@Module({ providers: [{ provide: PrismaService, useFactory: createPrisma }], exports: [PrismaService] })
export class PrismaModule {}

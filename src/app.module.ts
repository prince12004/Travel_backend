import { Controller, Get, Module } from "@nestjs/common";
import { APP_FILTER, APP_GUARD } from "@nestjs/core";
import { JwtModule } from "@nestjs/jwt";
import { ApiTags } from "@nestjs/swagger";
import { ThrottlerGuard, ThrottlerModule } from "@nestjs/throttler";
import { AdminModule } from "./admin/admin.module";
import { AuthController, MeController } from "./auth/auth.controller";
import { AuthService } from "./auth/auth.service";
import { JwtGuard, PermissionsGuard } from "./auth/guards";
import { BookingsModule } from "./bookings/bookings.module";
import { ReviewsModule } from "./reviews/reviews.module";
import { SupportModule } from "./support/support.module";
import { ErrorFilter, Public } from "./common/http";
import { ContentController } from "./content/content.controller";
import { ContentService } from "./content/content.service";
import { LeadsModule } from "./leads/leads.module";
import { NotificationsModule } from "./notifications/notifications.module";
import { PaymentsModule } from "./payments/payments.module";
import { PrismaModule, PrismaService } from "./prisma/prisma.service";
import { PartnersModule } from "./partners/partners.module";
import { DocumentsModule } from "./documents/documents.controller";
import { ChatModule } from "./chat/chat.controller";
import { AccountModule } from "./account/account.controller";

@ApiTags("Health")
@Public()
@Controller("health")
class HealthController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async health() {
    await this.prisma.$runCommandRaw({ ping: 1 });
    return { ok: true };
  }
}

@Module({
  imports: [
    PrismaModule,
    JwtModule.register({}),
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 300 }]),
    NotificationsModule,
    LeadsModule,
    BookingsModule,
    ReviewsModule,
    SupportModule,
    PaymentsModule,
    AdminModule,
    PartnersModule,
    DocumentsModule,
    ChatModule,
    AccountModule,
  ],
  controllers: [HealthController, AuthController, MeController, ContentController],
  providers: [
    AuthService,
    ContentService,
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: JwtGuard },
    { provide: APP_GUARD, useClass: PermissionsGuard },
    { provide: APP_FILTER, useClass: ErrorFilter },
  ],
})
export class AppModule {}

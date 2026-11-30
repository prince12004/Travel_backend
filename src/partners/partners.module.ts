import { Module } from "@nestjs/common";
import { JwtModule } from "@nestjs/jwt";
import { AdminModule } from "../admin/admin.module";
import { AuthService } from "../auth/auth.service";
import { BookingsModule } from "../bookings/bookings.module";
import { ContentService } from "../content/content.service";
import { NotificationsModule } from "../notifications/notifications.module";
import { PaymentsModule } from "../payments/payments.module";
import { AgentController, AgentService } from "./agent.controller";
import { PartnerController, PartnerService } from "./partner.controller";
import { VendorController, VendorService } from "./vendor.controller";

/** Agent and vendor portals: registration, KYC, and each partner's own API. */
@Module({
  imports: [JwtModule.register({}), NotificationsModule, BookingsModule, PaymentsModule, AdminModule],
  controllers: [PartnerController, AgentController, VendorController],
  providers: [AuthService, ContentService, PartnerService, AgentService, VendorService],
})
export class PartnersModule {}

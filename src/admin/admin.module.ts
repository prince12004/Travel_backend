import { Module } from "@nestjs/common";
import { BookingsModule } from "../bookings/bookings.module";
import { NotificationsModule } from "../notifications/notifications.module";
import { BookingsAdminController, BookingsAdminService } from "./bookings-admin.controller";
import { CatalogAdminController, CatalogAdminService } from "./catalog.controller";
import { CrmController, CrmService } from "./crm.controller";
import { DashboardController } from "./dashboard.controller";
import { FinanceService, PartnersFinanceController, PartnersService } from "./partners-finance.controller";
import { ReportsController } from "./reports.controller";
import { ResourceController, ResourceService } from "./resource.controller";
import { AuditService, RevalidateService, StorageService } from "./support";
import { SystemController, SystemService } from "./system.controller";

@Module({
  imports: [BookingsModule, NotificationsModule],
  controllers: [DashboardController, ResourceController, BookingsAdminController, CrmController, ReportsController, SystemController, PartnersFinanceController, CatalogAdminController],
  providers: [AuditService, RevalidateService, StorageService, ResourceService, BookingsAdminService, CrmService, SystemService, PartnersService, FinanceService, CatalogAdminService],
  exports: [AuditService, RevalidateService, StorageService, CatalogAdminService, FinanceService],
})
export class AdminModule {}

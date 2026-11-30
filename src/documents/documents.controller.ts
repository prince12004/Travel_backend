import { Controller, Get, Module, Param, Query, Res } from "@nestjs/common";
import { ApiBearerAuth, ApiTags } from "@nestjs/swagger";
import type { Response } from "express";
import { CurrentUser, RequirePermissions, type AuthUser } from "../common/http";
import { loadAgent } from "../partners/common";
import { PrismaService } from "../prisma/prisma.service";
import { DocumentsService, sendPdf } from "./documents.service";

/** PDF invoices, vouchers and quotations, each scoped to who may see them. */
@ApiTags("Documents")
@ApiBearerAuth()
@Controller()
export class DocumentsController {
  constructor(private readonly documents: DocumentsService, private readonly prisma: PrismaService) {}

  /* Customers: their own bookings (by account or booking email). */
  @Get("me/bookings/:reference/pdf/invoice")
  async myInvoice(@Param("reference") reference: string, @CurrentUser() user: AuthUser, @Res() response: Response) {
    sendPdf(response, await this.documents.invoice({ reference, userId: user.id, email: user.email }));
  }

  @Get("me/bookings/:reference/pdf/voucher")
  async myVoucher(@Param("reference") reference: string, @CurrentUser() user: AuthUser, @Res() response: Response) {
    sendPdf(response, await this.documents.voucher({ reference, userId: user.id, email: user.email }));
  }

  /* Agents: bookings they made and their quotations. */
  @Get("agent/bookings/:reference/pdf/invoice")
  async agentInvoice(@Param("reference") reference: string, @CurrentUser() user: AuthUser, @Res() response: Response) {
    await loadAgent(this.prisma, user.id, false);
    sendPdf(response, await this.documents.invoice({ reference, agentId: user.id }));
  }

  @Get("agent/bookings/:reference/pdf/voucher")
  async agentVoucher(@Param("reference") reference: string, @CurrentUser() user: AuthUser, @Res() response: Response) {
    await loadAgent(this.prisma, user.id, false);
    sendPdf(response, await this.documents.voucher({ reference, agentId: user.id }));
  }

  @Get("agent/quotations/:id/pdf")
  async quotation(@Param("id") id: string, @CurrentUser() user: AuthUser, @Res() response: Response) {
    await loadAgent(this.prisma, user.id, false);
    sendPdf(response, await this.documents.quotation(user.id, id));
  }

  /* Staff. */
  @RequirePermissions("bookings.read")
  @Get("admin/bookings/:reference/pdf/invoice")
  async adminInvoice(@Param("reference") reference: string, @Query("number") number: string | undefined, @Res() response: Response) {
    sendPdf(response, await this.documents.invoice({ reference }, number));
  }

  @RequirePermissions("bookings.read")
  @Get("admin/bookings/:reference/pdf/voucher")
  async adminVoucher(@Param("reference") reference: string, @Res() response: Response) {
    sendPdf(response, await this.documents.voucher({ reference }));
  }
}

@Module({ controllers: [DocumentsController], providers: [DocumentsService], exports: [DocumentsService] })
export class DocumentsModule {}

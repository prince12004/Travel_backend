import { Body, Controller, Get, HttpCode, Injectable, Module, Post } from "@nestjs/common";
import { ApiBearerAuth, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import type { Lead, LeadInput } from "@travel/types";
import { leadInputSchema, newsletterSchema } from "@travel/validations";
import { randomBytes } from "node:crypto";
import type { z } from "zod";
import { CurrentUser, Public, ZodPipe, type AuthUser } from "../common/http";
import { NotificationsModule } from "../notifications/notifications.module";
import { NotificationsService } from "../notifications/notifications.service";
import { PrismaService } from "../prisma/prisma.service";

const statusLabel = { NEW: "New", CONTACTED: "Contacted", QUALIFIED: "Qualified", QUOTED: "Quoted", CONVERTED: "Converted", LOST: "Lost" } as const;
const lastTen = (mobile: string) => mobile.replace(/\D/g, "").slice(-10);

@Injectable()
export class LeadsService {
  constructor(private readonly prisma: PrismaService, private readonly notifications: NotificationsService) {}

  async create(input: LeadInput, user?: AuthUser): Promise<Lead> {
    const row = await this.prisma.lead.create({
      data: {
        reference: `EN${randomBytes(5).toString("hex").toUpperCase()}`,
        type: input.type, name: input.name, mobile: input.mobile, email: input.email?.toLowerCase(), topic: input.topic, message: input.message,
        details: input.details ?? undefined, source: input.source, customerId: user?.id,
      },
    });
    const message = { title: "Enquiry received", body: `We've logged your enquiry ${row.reference}. A consultant will call you soon.`, href: "/my-account/enquiries" };
    if (user) await this.notifications.notify(user.id, message);
    else if (row.email) await this.notifications.notifyEmailOwner(row.email, message);
    await this.notifications.notifyStaff("leads.read", { title: "New enquiry", body: `${row.reference}: ${row.name} · ${row.type}${row.topic ? ` · ${row.topic}` : ""}`, href: `/admin/leads/${row.id}` });
    return this.toLead(row);
  }

  async mine(user: AuthUser): Promise<Lead[]> {
    const account = await this.prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    const rows = await this.prisma.lead.findMany({
      where: { OR: [{ customerId: user.id }, { email: account.email }, ...(account.mobile ? [{ mobile: { endsWith: lastTen(account.mobile) } }] : [])] },
      orderBy: { createdAt: "desc" },
      take: 100,
    });
    return rows.map((row) => this.toLead(row));
  }

  private toLead(row: Awaited<ReturnType<PrismaService["lead"]["create"]>>): Lead {
    return { id: row.id, reference: row.reference, type: row.type as Lead["type"], status: statusLabel[row.status], name: row.name, mobile: row.mobile, email: row.email ?? undefined, topic: row.topic ?? undefined, message: row.message ?? undefined, details: (row.details as Lead["details"]) ?? undefined, source: row.source, createdAt: row.createdAt.toISOString() };
  }
}

@ApiTags("Leads")
@Controller()
export class LeadsController {
  constructor(private readonly leads: LeadsService, private readonly prisma: PrismaService) {}

  @Public()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post("leads")
  create(@Body(new ZodPipe(leadInputSchema)) body: z.infer<typeof leadInputSchema>, @CurrentUser() user?: AuthUser) {
    return this.leads.create(body as LeadInput, user);
  }

  @ApiBearerAuth()
  @Get("me/leads")
  mine(@CurrentUser() user: AuthUser) {
    return this.leads.mine(user);
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @Post("newsletter")
  async subscribe(@Body(new ZodPipe(newsletterSchema)) body: z.infer<typeof newsletterSchema>) {
    const email = body.email.toLowerCase();
    await this.prisma.newsletterSubscriber.upsert({ where: { email }, update: { unsubscribedAt: null }, create: { email } });
    return { subscribed: true as const };
  }
}

@Module({ imports: [NotificationsModule], controllers: [LeadsController], providers: [LeadsService] })
export class LeadsModule {}

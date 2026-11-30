import { Body, Controller, Get, HttpStatus, Injectable, Module, NotFoundException, Param, Patch, Post, Query } from "@nestjs/common";
import { ApiBearerAuth, ApiTags } from "@nestjs/swagger";
import type { Prisma } from "@prisma/client";
import { randomInt } from "node:crypto";
import { z } from "zod";
import { AdminModule } from "../admin/admin.module";
import { AuditService } from "../admin/support";
import { AppError, CurrentUser, RequirePermissions, ZodPipe, type AuthUser } from "../common/http";
import { NotificationsModule } from "../notifications/notifications.module";
import { NotificationsService } from "../notifications/notifications.service";
import { PrismaService } from "../prisma/prisma.service";

const CATEGORIES = ["booking", "payment", "listing", "payout", "account", "other"] as const;
const STATUSES = ["OPEN", "AWAITING_REPLY", "RESOLVED", "CLOSED"] as const;
const body = z.string().trim().min(2, "Write a message").max(5000);
const createSchema = z.object({ subject: z.string().trim().min(4, "Add a short subject").max(140), category: z.enum(CATEGORIES), bookingReference: z.string().trim().max(40).optional(), message: body });
const replySchema = z.object({ message: body });
const staffReplySchema = z.object({ message: body, internal: z.boolean().default(false) });
const updateSchema = z.object({ status: z.enum(STATUSES).optional(), priority: z.enum(["LOW", "NORMAL", "HIGH"]).optional(), assigneeId: z.string().uuid().nullable().optional() });

/** Where each kind of requester reads their tickets. */
const HOME = { customer: "/my-account/support", vendor: "/vendor/support", agent: "/agent/support" } as Record<string, string>;
const roleOf = (user: AuthUser) => (user.roles.includes("vendor") ? "vendor" : user.roles.includes("agent") ? "agent" : "customer");

/**
 * Support tickets. Customers, vendors and agents open tickets and reply;
 * staff answer from Admin → Support, can add internal notes (never shown to
 * the requester), assign tickets and change their status.
 */
@Injectable()
export class SupportService {
  constructor(private readonly prisma: PrismaService, private readonly notifications: NotificationsService, private readonly audit: AuditService) {}

  private async names(ids: string[]) {
    const users = ids.length ? await this.prisma.user.findMany({ where: { id: { in: [...new Set(ids)] } }, select: { id: true, email: true, profile: { select: { name: true } } } }) : [];
    return new Map(users.map((user) => [user.id, user.profile?.name || user.email]));
  }

  private async view(ticket: Prisma.SupportTicketGetPayload<{ include: { messages: true } }>, staff: boolean) {
    const messages = ticket.messages.filter((message) => staff || !message.internal).sort((a, b) => +a.createdAt - +b.createdAt);
    const names = await this.names([ticket.requesterId, ...(ticket.assigneeId ? [ticket.assigneeId] : []), ...messages.map((message) => message.authorId)]);
    return {
      reference: ticket.reference, subject: ticket.subject, category: ticket.category, bookingReference: ticket.bookingReference, status: ticket.status, priority: ticket.priority,
      requester: { id: ticket.requesterId, role: ticket.requesterRole, name: names.get(ticket.requesterId) ?? "" },
      assignee: ticket.assigneeId ? { id: ticket.assigneeId, name: names.get(ticket.assigneeId) ?? "" } : null,
      createdAt: ticket.createdAt, lastMessageAt: ticket.lastMessageAt,
      messages: messages.map((message) => ({ id: message.id, body: message.body, fromStaff: message.fromStaff, internal: message.internal, author: message.fromStaff && !staff ? "Support team" : names.get(message.authorId) ?? "", createdAt: message.createdAt })),
    };
  }

  private async own(user: AuthUser, reference: string) {
    const ticket = await this.prisma.supportTicket.findFirst({ where: { reference, requesterId: user.id }, include: { messages: true } });
    if (!ticket) throw new NotFoundException({ message: "Ticket not found", code: "NOT_FOUND" });
    return ticket;
  }

  /* ----- Requesters (customers, vendors, agents) ----- */

  async mine(user: AuthUser) {
    const rows = await this.prisma.supportTicket.findMany({ where: { requesterId: user.id }, orderBy: { lastMessageAt: "desc" }, take: 100 });
    return rows.map((row) => ({ reference: row.reference, subject: row.subject, category: row.category, status: row.status, lastMessageAt: row.lastMessageAt, createdAt: row.createdAt }));
  }

  async open(user: AuthUser, input: z.infer<typeof createSchema>) {
    if (input.bookingReference) {
      const booking = await this.prisma.booking.findFirst({ where: { reference: input.bookingReference, OR: [{ userId: user.id }, { agentId: user.id }, { contactEmail: user.email.toLowerCase() }, { reservations: { some: { vendorId: user.id } } }] }, select: { id: true } });
      if (!booking) throw new AppError("We couldn't find that booking on your account. Check the reference or leave it empty.", HttpStatus.BAD_REQUEST, "BAD_BOOKING");
    }
    if ((await this.prisma.supportTicket.count({ where: { requesterId: user.id, createdAt: { gt: new Date(Date.now() - 3600_000) } } })) >= 10) throw new AppError("You've opened a lot of tickets in the last hour. Please reply on an existing one.", HttpStatus.TOO_MANY_REQUESTS, "RATE_LIMITED");
    const reference = `TKT-${new Date().toISOString().slice(2, 7).replace("-", "")}-${randomInt(100000, 999999)}`;
    const ticket = await this.prisma.supportTicket.create({
      data: { reference, requesterId: user.id, requesterRole: roleOf(user), subject: input.subject, category: input.category, bookingReference: input.bookingReference || null, messages: { create: [{ authorId: user.id, body: input.message }] } },
      include: { messages: true },
    });
    await this.notifications.notifyStaff("support.read", { title: "New support ticket", body: `${reference}: ${input.subject}`, href: `/admin/support/${reference}` });
    return this.view(ticket, false);
  }

  async get(user: AuthUser, reference: string) {
    return this.view(await this.own(user, reference), false);
  }

  async reply(user: AuthUser, reference: string, message: string) {
    const ticket = await this.own(user, reference);
    if (ticket.status === "CLOSED") throw new AppError("This ticket is closed. Open a new one if you still need help.", HttpStatus.CONFLICT, "CLOSED");
    await this.prisma.$transaction([
      this.prisma.ticketMessage.create({ data: { ticketId: ticket.id, authorId: user.id, body: message } }),
      this.prisma.supportTicket.update({ where: { id: ticket.id }, data: { status: "OPEN", lastMessageAt: new Date() } }),
    ]);
    if (ticket.assigneeId) await this.notifications.notify(ticket.assigneeId, { title: "Ticket reply", body: `${reference}: ${ticket.subject}`, href: `/admin/support/${reference}` });
    else await this.notifications.notifyStaff("support.read", { title: "Ticket reply", body: `${reference}: ${ticket.subject}`, href: `/admin/support/${reference}` });
    return this.get(user, reference);
  }

  async close(user: AuthUser, reference: string) {
    const ticket = await this.own(user, reference);
    await this.prisma.supportTicket.update({ where: { id: ticket.id }, data: { status: "CLOSED" } });
    return this.get(user, reference);
  }

  /* ----- Staff ----- */

  async inbox(query: Record<string, string | undefined>, staff: AuthUser) {
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 20));
    const where: Prisma.SupportTicketWhereInput = {
      ...(query.status ? { status: query.status } : { status: { in: ["OPEN", "AWAITING_REPLY"] } }),
      ...(query.role ? { requesterRole: query.role } : {}),
      ...(query.mine === "true" ? { assigneeId: staff.id } : {}),
      ...(query.q ? { OR: [{ reference: { contains: query.q.toUpperCase() } }, { subject: { contains: query.q, mode: "insensitive" } }, { bookingReference: { contains: query.q.toUpperCase() } }] } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.supportTicket.findMany({ where, orderBy: [{ lastMessageAt: "desc" }], skip: (page - 1) * pageSize, take: pageSize }),
      this.prisma.supportTicket.count({ where }),
    ]);
    const names = await this.names(rows.flatMap((row) => [row.requesterId, ...(row.assigneeId ? [row.assigneeId] : [])]));
    return {
      items: rows.map((row) => ({ reference: row.reference, subject: row.subject, category: row.category, status: row.status, priority: row.priority, requester: { role: row.requesterRole, name: names.get(row.requesterId) ?? "" }, assignee: row.assigneeId ? names.get(row.assigneeId) ?? "" : null, lastMessageAt: row.lastMessageAt })),
      total, page, pageSize,
    };
  }

  private async load(reference: string) {
    const ticket = await this.prisma.supportTicket.findUnique({ where: { reference }, include: { messages: true } });
    if (!ticket) throw new NotFoundException({ message: "Ticket not found", code: "NOT_FOUND" });
    return ticket;
  }

  async staffGet(reference: string) {
    return this.view(await this.load(reference), true);
  }

  async staffReply(staff: AuthUser, reference: string, input: z.infer<typeof staffReplySchema>) {
    const ticket = await this.load(reference);
    if (ticket.status === "CLOSED" && !input.internal) throw new AppError("This ticket is closed. Reopen it to reply.", HttpStatus.CONFLICT, "CLOSED");
    await this.prisma.$transaction([
      this.prisma.ticketMessage.create({ data: { ticketId: ticket.id, authorId: staff.id, fromStaff: true, internal: input.internal, body: input.message } }),
      this.prisma.supportTicket.update({ where: { id: ticket.id }, data: input.internal ? {} : { status: "AWAITING_REPLY", lastMessageAt: new Date(), ...(ticket.assigneeId ? {} : { assigneeId: staff.id }) } }),
    ]);
    if (!input.internal) await this.notifications.notify(ticket.requesterId, { title: "Support replied", body: `${reference}: ${ticket.subject}`, href: `${HOME[ticket.requesterRole] ?? HOME.customer}/${reference}` });
    return this.staffGet(reference);
  }

  async update(staff: AuthUser, reference: string, input: z.infer<typeof updateSchema>) {
    const ticket = await this.load(reference);
    if (input.assigneeId) {
      const assignee = await this.prisma.user.findUnique({ where: { id: input.assigneeId }, select: { roles: { select: { role: { select: { isStaff: true } } } } } });
      if (!assignee?.roles.some((link) => link.role.isStaff)) throw new AppError("Assign the ticket to a staff member.", HttpStatus.BAD_REQUEST, "NOT_STAFF");
    }
    await this.prisma.supportTicket.update({ where: { id: ticket.id }, data: input });
    await this.audit.log(staff.id, "ticket.update", "support_ticket", ticket.id, { status: ticket.status, priority: ticket.priority, assigneeId: ticket.assigneeId }, input);
    if (input.status === "RESOLVED" && ticket.status !== "RESOLVED") await this.notifications.notify(ticket.requesterId, { title: "Ticket resolved", body: `${reference}: ${ticket.subject}. Reply if you still need help.`, href: `${HOME[ticket.requesterRole] ?? HOME.customer}/${reference}` });
    return this.staffGet(reference);
  }
}

@ApiTags("Support")
@ApiBearerAuth()
@Controller()
export class SupportController {
  constructor(private readonly support: SupportService) {}

  @Get("me/tickets") mine(@CurrentUser() user: AuthUser) { return this.support.mine(user); }
  @Post("me/tickets") open(@CurrentUser() user: AuthUser, @Body(new ZodPipe(createSchema)) input: z.infer<typeof createSchema>) { return this.support.open(user, input); }
  @Get("me/tickets/:reference") get(@CurrentUser() user: AuthUser, @Param("reference") reference: string) { return this.support.get(user, reference); }
  @Post("me/tickets/:reference/messages") reply(@CurrentUser() user: AuthUser, @Param("reference") reference: string, @Body(new ZodPipe(replySchema)) input: z.infer<typeof replySchema>) { return this.support.reply(user, reference, input.message); }
  @Post("me/tickets/:reference/close") close(@CurrentUser() user: AuthUser, @Param("reference") reference: string) { return this.support.close(user, reference); }

  @RequirePermissions("support.read") @Get("admin/tickets") inbox(@Query() query: Record<string, string>, @CurrentUser() user: AuthUser) { return this.support.inbox(query, user); }
  @RequirePermissions("support.read") @Get("admin/tickets/:reference") staffGet(@Param("reference") reference: string) { return this.support.staffGet(reference); }
  @RequirePermissions("support.write") @Post("admin/tickets/:reference/messages") staffReply(@CurrentUser() user: AuthUser, @Param("reference") reference: string, @Body(new ZodPipe(staffReplySchema)) input: z.infer<typeof staffReplySchema>) { return this.support.staffReply(user, reference, input); }
  @RequirePermissions("support.write") @Patch("admin/tickets/:reference") update(@CurrentUser() user: AuthUser, @Param("reference") reference: string, @Body(new ZodPipe(updateSchema)) input: z.infer<typeof updateSchema>) { return this.support.update(user, reference, input); }
}

@Module({ imports: [AdminModule, NotificationsModule], controllers: [SupportController], providers: [SupportService] })
export class SupportModule {}

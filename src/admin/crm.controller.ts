import { Body, Controller, Delete, Get, HttpStatus, Injectable, NotFoundException, Param, Patch, Post, Query, Res, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { ApiBearerAuth, ApiTags } from "@nestjs/swagger";
import type { LeadStatus, Prisma } from "@prisma/client";
import argon2 from "argon2";
import type { Response } from "express";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { AppError, CurrentUser, RequirePermissions, ZodPipe, type AuthUser } from "../common/http";
import { config } from "../config";
import { NotificationsService } from "../notifications/notifications.service";
import { PrismaService } from "../prisma/prisma.service";
import { sendTable } from "./reports.controller";
import { AuditService } from "./support";

const LEAD_STATUSES = ["NEW", "CONTACTED", "QUALIFIED", "QUOTED", "CONVERTED", "LOST"] as const;
const leadUpdateSchema = z.object({ status: z.enum(LEAD_STATUSES).optional(), assigneeId: z.string().uuid().nullable().optional() });
const noteSchema = z.object({ body: z.string().trim().min(1).max(2000) });
const followUpSchema = z.object({ dueAt: z.string().datetime({ offset: true }).or(z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/)), channel: z.enum(["call", "email", "whatsapp", "meeting"]), note: z.string().trim().max(500).optional() });
const convertSchema = z.object({ bookingReference: z.string().trim().max(20).optional() });
const customerCreateSchema = z.object({ name: z.string().trim().min(2).max(80), email: z.string().trim().email(), mobile: z.string().trim().regex(/^(?:\+?91[\s-]?)?[6-9]\d{9}$/, "Enter a valid 10-digit mobile number"), invite: z.boolean().default(true) });
const customerSchema = z.object({ name: z.string().trim().min(2).max(80), email: z.string().trim().email(), mobile: z.string().trim().regex(/^(?:\+?91[\s-]?)?[6-9]\d{9}$/, "Enter a valid 10-digit mobile number") });

const leadColumns = [
  { key: "reference", label: "Reference" }, { key: "createdAt", label: "Created" }, { key: "type", label: "Type" }, { key: "status", label: "Status" },
  { key: "name", label: "Name" }, { key: "mobile", label: "Mobile" }, { key: "email", label: "Email" }, { key: "topic", label: "Topic" }, { key: "source", label: "Source" }, { key: "assignee", label: "Assigned to" },
];

@Injectable()
export class CrmService implements OnModuleInit, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly notifications: NotificationsService) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.remindDueFollowUps().catch(() => undefined), 60_000);
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  /** Sends an in-app reminder to the owner of each follow-up that has come due. */
  async remindDueFollowUps() {
    const due = await this.prisma.followUpActivity.findMany({ where: { doneAt: null, remindedAt: null, dueAt: { lte: new Date() }, ownerId: { not: null } }, include: { lead: { select: { name: true, reference: true, id: true } } }, take: 50 });
    for (const item of due) {
      await this.notifications.notify(item.ownerId!, { title: "Follow-up due", body: `${item.channel} ${item.lead.name} (${item.lead.reference})${item.note ? `: ${item.note}` : ""}`, href: `/admin/leads/${item.lead.id}` });
      await this.prisma.followUpActivity.update({ where: { id: item.id }, data: { remindedAt: new Date() } });
    }
  }

  private leadWhere(query: Record<string, string | undefined>): Prisma.LeadWhereInput {
    return {
      ...(query.status ? { status: query.status as LeadStatus } : {}),
      ...(query.type ? { type: query.type } : {}),
      ...(query.source ? { source: { startsWith: query.source } } : {}),
      ...(query.assignee === "me" && query.userId ? { assigneeId: query.userId } : query.assignee === "none" ? { assigneeId: null } : query.assignee ? { assigneeId: query.assignee } : {}),
      ...(query.from || query.to ? { createdAt: { ...(query.from ? { gte: new Date(`${query.from}T00:00:00Z`) } : {}), ...(query.to ? { lt: new Date(Date.parse(`${query.to}T00:00:00Z`) + 86_400_000) } : {}) } } : {}),
      ...(query.q ? { OR: [{ reference: { contains: query.q, mode: "insensitive" } }, { name: { contains: query.q, mode: "insensitive" } }, { email: { contains: query.q, mode: "insensitive" } }, { mobile: { contains: query.q } }, { topic: { contains: query.q, mode: "insensitive" } }] } : {}),
    };
  }

  private async currentAssignees(leadIds: string[]) {
    const rows = await this.prisma.leadAssignment.findMany({ where: { leadId: { in: leadIds } }, orderBy: { assignedAt: "desc" }, include: { staff: { select: { id: true, email: true, profile: { select: { name: true } } } } } });
    const map = new Map<string, { id: string; name: string }>();
    for (const row of rows) if (!map.has(row.leadId)) map.set(row.leadId, { id: row.staff.id, name: row.staff.profile?.name ?? row.staff.email });
    return map;
  }

  async listLeads(query: Record<string, string | undefined>) {
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 20));
    const where = this.leadWhere(query);
    const [rows, total] = await Promise.all([
      this.prisma.lead.findMany({ where, orderBy: { createdAt: query.dir === "asc" ? "asc" : "desc" }, skip: (page - 1) * pageSize, take: pageSize, include: { followUps: { where: { doneAt: null }, orderBy: { dueAt: "asc" }, take: 1 } } }),
      this.prisma.lead.count({ where }),
    ]);
    const assignees = await this.currentAssignees(rows.map((row) => row.id));
    return { items: rows.map((row) => ({ ...row, assignee: assignees.get(row.id) ?? null, nextFollowUp: row.followUps[0]?.dueAt ?? null, followUps: undefined })), total, page, pageSize };
  }

  async exportLeads(query: Record<string, string | undefined>, format: string, response: Response) {
    const rows = await this.prisma.lead.findMany({ where: this.leadWhere(query), orderBy: { createdAt: "desc" }, take: 20_000 });
    const assignees = await this.currentAssignees(rows.map((row) => row.id));
    await sendTable(response, format, "leads", leadColumns, rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString(), assignee: assignees.get(row.id)?.name ?? "" })));
  }

  async lead(id: string) {
    const row = await this.prisma.lead.findUnique({
      where: { id },
      include: {
        notes: { orderBy: { createdAt: "desc" } },
        followUps: { orderBy: { dueAt: "asc" } },
        assignments: { orderBy: { assignedAt: "desc" }, include: { staff: { select: { id: true, email: true, profile: { select: { name: true } } } } } },
        conversations: { take: 1, include: { messages: { orderBy: { createdAt: "asc" } } } },
        customer: { select: { id: true, email: true, profile: { select: { name: true } } } },
      },
    });
    if (!row) throw new NotFoundException({ message: "Enquiry not found", code: "NOT_FOUND" });
    const authors = await this.prisma.user.findMany({ where: { id: { in: [...row.notes.map((note) => note.authorId), ...row.followUps.map((item) => item.ownerId).filter((id): id is string => !!id)] } }, select: { id: true, email: true, profile: { select: { name: true } } } });
    const name = new Map(authors.map((author) => [author.id, author.profile?.name ?? author.email]));
    const { conversations, ...lead } = row;
    return {
      ...lead,
      conversation: conversations[0] ?? null,
      assignee: row.assignments[0] ? { id: row.assignments[0].staff.id, name: row.assignments[0].staff.profile?.name ?? row.assignments[0].staff.email } : null,
      notes: row.notes.map((note) => ({ ...note, author: name.get(note.authorId) ?? "Staff" })),
      followUps: row.followUps.map((item) => ({ ...item, owner: item.ownerId ? (name.get(item.ownerId) ?? "Staff") : null })),
    };
  }

  async updateLead(id: string, input: z.infer<typeof leadUpdateSchema>, user: AuthUser) {
    const before = await this.prisma.lead.findUnique({ where: { id } });
    if (!before) throw new NotFoundException({ message: "Enquiry not found", code: "NOT_FOUND" });
    if (input.status) await this.prisma.lead.update({ where: { id }, data: { status: input.status } });
    if (input.assigneeId !== undefined && input.assigneeId) {
      const staff = await this.prisma.user.findFirst({ where: { id: input.assigneeId, status: "ACTIVE", roles: { some: { role: { isStaff: true } } } } });
      if (!staff) throw new AppError("Choose an active staff member.", HttpStatus.BAD_REQUEST, "NOT_STAFF");
      const current = await this.prisma.leadAssignment.findFirst({ where: { leadId: id }, orderBy: { assignedAt: "desc" } });
      if (current?.staffId !== staff.id) await this.prisma.$transaction([this.prisma.leadAssignment.create({ data: { leadId: id, staffId: staff.id } }), this.prisma.lead.update({ where: { id }, data: { assigneeId: staff.id } })]);
      if (current?.staffId !== staff.id && staff.id !== user.id) await this.notifications.notify(staff.id, { title: "Enquiry assigned to you", body: `${before.reference}: ${before.name}`, href: `/admin/leads/${id}` });
    }
    await this.audit.log(user.id, "lead.update", "lead", id, { status: before.status }, input);
    return this.lead(id);
  }

  async addNote(id: string, body: string, user: AuthUser) {
    await this.prisma.leadNote.create({ data: { leadId: id, authorId: user.id, body } });
    await this.audit.log(user.id, "lead.note", "lead", id);
    return this.lead(id);
  }

  async addFollowUp(id: string, input: z.infer<typeof followUpSchema>, user: AuthUser) {
    await this.prisma.followUpActivity.create({ data: { leadId: id, dueAt: new Date(input.dueAt), channel: input.channel, note: input.note, ownerId: user.id } });
    await this.audit.log(user.id, "lead.follow_up", "lead", id, undefined, input);
    return this.lead(id);
  }

  async completeFollowUp(id: string, followUpId: string, user: AuthUser) {
    await this.prisma.followUpActivity.updateMany({ where: { id: followUpId, leadId: id }, data: { doneAt: new Date() } });
    await this.audit.log(user.id, "lead.follow_up.done", "lead", id);
    return this.lead(id);
  }

  /**
   * Marks the lead converted and links it to a customer account, creating one
   * if needed. New accounts get no usable password; the customer sets one
   * with "Forgot password".
   */
  async convert(id: string, input: z.infer<typeof convertSchema>, user: AuthUser) {
    const lead = await this.prisma.lead.findUnique({ where: { id } });
    if (!lead) throw new NotFoundException({ message: "Enquiry not found", code: "NOT_FOUND" });
    let customerId = lead.customerId;
    if (!customerId && lead.email) {
      const existing = await this.prisma.user.findUnique({ where: { email: lead.email } });
      if (existing) customerId = existing.id;
      else {
        const customer = await this.prisma.role.findUniqueOrThrow({ where: { key: "customer" } });
        const created = await this.prisma.user.create({ data: { email: lead.email, mobile: lead.mobile, passwordHash: await argon2.hash(randomBytes(32).toString("hex")), profile: { create: { name: lead.name } }, roles: { create: [{ roleId: customer.id }] }, wallet: { create: {} } } });
        customerId = created.id;
      }
    }
    if (input.bookingReference) {
      const booking = await this.prisma.booking.findUnique({ where: { reference: input.bookingReference } });
      if (!booking) throw new AppError("No booking has that reference.", HttpStatus.BAD_REQUEST, "BOOKING_NOT_FOUND");
      if (customerId && !booking.userId) await this.prisma.booking.update({ where: { id: booking.id }, data: { userId: customerId } });
    }
    await this.prisma.lead.update({ where: { id }, data: { status: "CONVERTED", customerId } });
    await this.prisma.leadNote.create({ data: { leadId: id, authorId: user.id, body: `Converted${input.bookingReference ? ` to booking ${input.bookingReference}` : ""}${customerId ? "; linked to customer account" : ""}.` } });
    await this.audit.log(user.id, "lead.convert", "lead", id, undefined, input);
    return this.lead(id);
  }

  /* ---------- Customers ---------- */

  async customers(query: Record<string, string | undefined>) {
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 20));
    const where: Prisma.UserWhereInput = {
      roles: { some: { role: { key: "customer" } } },
      ...(query.status ? { status: query.status as "ACTIVE" } : {}),
      ...(query.q ? { OR: [{ email: { contains: query.q, mode: "insensitive" } }, { mobile: { contains: query.q } }, { profile: { name: { contains: query.q, mode: "insensitive" } } }] } : {}),
    };
    const sort = query.sort === "lastLoginAt" ? "lastLoginAt" : "createdAt";
    const [rows, total] = await Promise.all([
      this.prisma.user.findMany({ where, orderBy: { [sort]: query.dir === "asc" ? "asc" : "desc" }, skip: (page - 1) * pageSize, take: pageSize, include: { profile: true, _count: { select: { bookings: true } } } }),
      this.prisma.user.count({ where }),
    ]);
    return { items: rows.map((row) => ({ id: row.id, name: row.profile?.name ?? "", email: row.email, mobile: row.mobile, status: row.status, emailVerified: row.emailVerified, mobileVerified: row.mobileVerified, bookings: row._count.bookings, createdAt: row.createdAt, lastLoginAt: row.lastLoginAt })), total, page, pageSize };
  }

  async customer(id: string) {
    const user = await this.prisma.user.findUnique({ where: { id }, include: { profile: true, wallet: true } });
    if (!user) throw new NotFoundException({ message: "Customer not found", code: "NOT_FOUND" });
    const [bookings, payments, leads, activity, sessions] = await Promise.all([
      this.prisma.booking.findMany({ where: { OR: [{ userId: id }, { contactEmail: user.email }] }, orderBy: { createdAt: "desc" }, take: 100, select: { reference: true, title: true, status: true, totalAmount: true, createdAt: true, category: true } }),
      this.prisma.payment.findMany({ where: { booking: { OR: [{ userId: id }, { contactEmail: user.email }] } }, orderBy: { createdAt: "desc" }, take: 100, include: { booking: { select: { reference: true } } } }),
      this.prisma.lead.findMany({ where: { OR: [{ customerId: id }, { email: user.email }] }, orderBy: { createdAt: "desc" }, take: 100 }),
      this.prisma.auditLog.findMany({ where: { OR: [{ actorId: id }, { entityId: id }] }, orderBy: { createdAt: "desc" }, take: 50 }),
      this.prisma.refreshToken.count({ where: { userId: id, revokedAt: null, expiresAt: { gt: new Date() } } }),
    ]);
    return { id: user.id, name: user.profile?.name ?? "", email: user.email, mobile: user.mobile, status: user.status, emailVerified: user.emailVerified, mobileVerified: user.mobileVerified, createdAt: user.createdAt, lastLoginAt: user.lastLoginAt, walletBalance: user.wallet?.balance ?? 0, activeSessions: sessions, bookings, payments, leads, activity };
  }

  async updateCustomer(id: string, input: z.infer<typeof customerSchema>, user: AuthUser) {
    const before = await this.prisma.user.findUnique({ where: { id }, include: { profile: true } });
    if (!before) throw new NotFoundException({ message: "Customer not found", code: "NOT_FOUND" });
    const email = input.email.toLowerCase();
    if (email !== before.email && (await this.prisma.user.findUnique({ where: { email } }))) throw new AppError("Another account already uses this email.", HttpStatus.CONFLICT, "EMAIL_TAKEN");
    await this.prisma.user.update({ where: { id }, data: { email, mobile: input.mobile, emailVerified: email === before.email && before.emailVerified, mobileVerified: input.mobile === before.mobile && before.mobileVerified, profile: { upsert: { create: { name: input.name }, update: { name: input.name } } } } });
    await this.audit.log(user.id, "customer.update", "user", id, { name: before.profile?.name, email: before.email, mobile: before.mobile }, input);
    return this.customer(id);
  }

  /** Blocking also signs the customer out everywhere. */
  /**
   * Creates a customer account for someone who booked by phone or in person.
   * The account has no usable password; with `invite` the customer gets an
   * email link (valid 7 days) to set one.
   */
  async createCustomer(input: z.infer<typeof customerCreateSchema>, actor: AuthUser) {
    const email = input.email.toLowerCase();
    if (await this.prisma.user.findUnique({ where: { email } })) throw new AppError("An account with this email already exists.", HttpStatus.CONFLICT, "EMAIL_TAKEN");
    const role = await this.prisma.role.findUniqueOrThrow({ where: { key: "customer" } });
    const created = await this.prisma.user.create({ data: { email, mobile: input.mobile, passwordHash: await argon2.hash(randomBytes(32).toString("hex")), profile: { create: { name: input.name } }, roles: { create: [{ roleId: role.id }] }, wallet: { create: {} } } });
    if (input.invite) {
      const token = randomBytes(32).toString("base64url");
      await this.prisma.otpVerification.create({ data: { userId: created.id, purpose: "RESET_PASSWORD", codeHash: createHash("sha256").update(token).digest("hex"), expiresAt: new Date(Date.now() + 7 * 86_400_000) } });
      await this.notifications.dispatch("password.reset", "email", email, { link: `${config.adminUrl.replace(/\/admin$/, "")}/reset-password?token=${token}` });
    }
    await this.audit.log(actor.id, "customer.create", "user", created.id, undefined, { name: input.name, email, mobile: input.mobile, invite: input.invite });
    return this.customer(created.id);
  }

  /**
   * Deletes a customer account that has no bookings or wallet history. Accounts
   * with bookings keep them for the business records: block those instead.
   */
  async deleteCustomer(id: string, actor: AuthUser) {
    if (id === actor.id) throw new AppError("You can't delete your own account.", HttpStatus.BAD_REQUEST, "SELF");
    const user = await this.prisma.user.findUnique({ where: { id }, include: { roles: { include: { role: true } }, wallet: { include: { _count: { select: { entries: true, topUps: true } } } }, profile: true } });
    if (!user) throw new NotFoundException({ message: "Customer not found", code: "NOT_FOUND" });
    if (user.roles.some((link) => link.role.key !== "customer")) throw new AppError("Only customer accounts can be deleted here. Staff and partners are managed in their own sections.", HttpStatus.CONFLICT, "NOT_CUSTOMER");
    const bookings = await this.prisma.booking.count({ where: { OR: [{ userId: id }, { contactEmail: user.email }] } });
    if (bookings) throw new AppError(`This customer has ${bookings} booking${bookings === 1 ? "" : "s"}, which must be kept for your records. Block the account instead.`, HttpStatus.CONFLICT, "HAS_BOOKINGS");
    if (user.wallet && (user.wallet.balance !== 0 || user.wallet._count.entries || user.wallet._count.topUps)) throw new AppError("This customer has wallet history. Block the account instead.", HttpStatus.CONFLICT, "HAS_WALLET");
    await this.prisma.$transaction(async (tx) => {
      if (user.wallet) await tx.wallet.delete({ where: { id: user.wallet.id } });
      await tx.user.delete({ where: { id } });
    });
    await this.audit.log(actor.id, "customer.delete", "user", id, { email: user.email, name: user.profile?.name });
    return { deleted: true };
  }

  async setBlocked(id: string, blocked: boolean, user: AuthUser) {
    if (id === user.id) throw new AppError("You can't block your own account.", HttpStatus.BAD_REQUEST, "SELF");
    await this.prisma.user.update({ where: { id }, data: { status: blocked ? "BLOCKED" : "ACTIVE" } });
    if (blocked) await this.prisma.refreshToken.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
    await this.audit.log(user.id, blocked ? "user.block" : "user.unblock", "user", id);
    return this.customer(id);
  }
}

@ApiTags("Admin · CRM")
@ApiBearerAuth()
@Controller("admin")
export class CrmController {
  constructor(private readonly crm: CrmService) {}

  @RequirePermissions("leads.read") @Get("leads") leads(@Query() query: Record<string, string>, @CurrentUser() user: AuthUser) { return this.crm.listLeads({ ...query, userId: user.id }); }
  @RequirePermissions("leads.export") @Get("leads/export") export(@Query() query: Record<string, string>, @Query("format") format: string, @Res() response: Response, @CurrentUser() user: AuthUser) { return this.crm.exportLeads({ ...query, userId: user.id }, format, response); }
  @RequirePermissions("leads.read") @Get("leads/:id") lead(@Param("id") id: string) { return this.crm.lead(id); }
  @RequirePermissions("leads.write") @Patch("leads/:id") update(@Param("id") id: string, @Body(new ZodPipe(leadUpdateSchema)) body: z.infer<typeof leadUpdateSchema>, @CurrentUser() user: AuthUser) { return this.crm.updateLead(id, body, user); }
  @RequirePermissions("leads.write") @Post("leads/:id/notes") note(@Param("id") id: string, @Body(new ZodPipe(noteSchema)) body: z.infer<typeof noteSchema>, @CurrentUser() user: AuthUser) { return this.crm.addNote(id, body.body, user); }
  @RequirePermissions("leads.write") @Post("leads/:id/follow-ups") followUp(@Param("id") id: string, @Body(new ZodPipe(followUpSchema)) body: z.infer<typeof followUpSchema>, @CurrentUser() user: AuthUser) { return this.crm.addFollowUp(id, body, user); }
  @RequirePermissions("leads.write") @Post("leads/:id/follow-ups/:followUpId/done") done(@Param("id") id: string, @Param("followUpId") followUpId: string, @CurrentUser() user: AuthUser) { return this.crm.completeFollowUp(id, followUpId, user); }
  @RequirePermissions("leads.write") @Post("leads/:id/convert") convert(@Param("id") id: string, @Body(new ZodPipe(convertSchema)) body: z.infer<typeof convertSchema>, @CurrentUser() user: AuthUser) { return this.crm.convert(id, body, user); }

  @RequirePermissions("users.read") @Get("customers") customers(@Query() query: Record<string, string>) { return this.crm.customers(query); }
  @RequirePermissions("users.write") @Post("customers") createCustomer(@Body(new ZodPipe(customerCreateSchema)) body: z.infer<typeof customerCreateSchema>, @CurrentUser() user: AuthUser) { return this.crm.createCustomer(body, user); }
  @RequirePermissions("users.write") @Delete("customers/:id") deleteCustomer(@Param("id") id: string, @CurrentUser() user: AuthUser) { return this.crm.deleteCustomer(id, user); }
  @RequirePermissions("users.read") @Get("customers/:id") customer(@Param("id") id: string) { return this.crm.customer(id); }
  @RequirePermissions("users.write") @Patch("customers/:id") updateCustomer(@Param("id") id: string, @Body(new ZodPipe(customerSchema)) body: z.infer<typeof customerSchema>, @CurrentUser() user: AuthUser) { return this.crm.updateCustomer(id, body, user); }
  @RequirePermissions("users.write") @Post("customers/:id/block") block(@Param("id") id: string, @CurrentUser() user: AuthUser) { return this.crm.setBlocked(id, true, user); }
  @RequirePermissions("users.write") @Delete("customers/:id/block") unblock(@Param("id") id: string, @CurrentUser() user: AuthUser) { return this.crm.setBlocked(id, false, user); }
}

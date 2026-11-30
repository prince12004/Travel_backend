import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Injectable, NotFoundException, Param, Post, Put, Query } from "@nestjs/common";
import { ApiBearerAuth, ApiTags } from "@nestjs/swagger";
import type { Prisma } from "@prisma/client";
import argon2 from "argon2";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { AppError, CurrentUser, RequirePermissions, ZodPipe, type AuthUser } from "../common/http";
import { config } from "../config";
import { NotificationsService } from "../notifications/notifications.service";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService, RevalidateService } from "./support";

const staffCreateSchema = z.object({ name: z.string().trim().min(2).max(80), email: z.string().trim().email(), mobile: z.string().trim().max(20).optional(), roleIds: z.array(z.string().uuid()).min(1, "Give the staff member at least one role") });
const staffUpdateSchema = z.object({ name: z.string().trim().min(2).max(80), roleIds: z.array(z.string().uuid()).min(1), active: z.boolean() });
const roleSchema = z.object({ name: z.string().trim().min(2).max(60), key: z.string().trim().regex(/^[a-z][a-z0-9_]{1,40}$/, "Use lowercase letters, numbers and underscores").optional(), permissions: z.array(z.string()).max(100) });
const tempPassword = () => `${randomBytes(9).toString("base64url")}9a`;

/** Editable JSON settings and the shape each must keep. */
const settingSchemas: Record<string, z.ZodType> = {
  site: z.object({
    name: z.string().min(1).max(60), suffix: z.string().max(40), description: z.string().max(400), phone: z.string().max(30), phoneHref: z.string().regex(/^(tel:\+?\d+)?$/, "Use tel: followed by digits"),
    whatsapp: z.string().max(30).optional(), email: z.union([z.literal(""), z.string().email()]), address: z.string().max(300), hours: z.string().max(120),
    social: z.array(z.object({ network: z.enum(["facebook", "instagram", "x", "youtube", "linkedin"]), href: z.string().url() })).max(10),
    announcement: z.object({ offerText: z.string().max(80), offerHref: z.string().max(200), secondaryText: z.string().max(80) }), copyright: z.string().max(200),
  }),
  "pricing.rules": z.object({
    taxRates: z.object({ stay: z.number().min(0).max(1), package: z.number().min(0).max(1), vehicle: z.number().min(0).max(1), services: z.number().min(0).max(1) }),
    platformFee: z.object({ custom: z.number().int().min(0), stay: z.number().int().min(0), package: z.number().int().min(0), flight: z.number().int().min(0) }),
    longStayDiscount: z.object({ minNights: z.number().int().min(1), percent: z.number().min(0).max(100) }),
    childPackageFactor: z.number().min(0).max(1),
  }),
  "visa.countries": z.array(z.object({ country: z.string().min(1), slug: z.string().regex(/^[a-z0-9-]+$/), types: z.array(z.string().min(1)).min(1), processing: z.string().min(1), fee: z.number().int().min(0), documents: z.array(z.string().min(1)) })),
  "forex.rates": z.array(z.object({ code: z.string().length(3), name: z.string().min(1), rate: z.number().positive() })),
  "forex.services": z.array(z.string().min(1)).min(1),
  "partner.bank": z.object({ accountName: z.string().trim().max(120), bankName: z.string().trim().max(120), accountNumber: z.string().trim().max(20), ifsc: z.string().trim().toUpperCase().regex(/^([A-Z]{4}0[A-Z0-9]{6})?$/, "Enter a valid IFSC"), instructions: z.string().trim().max(500) }),
  "insurance.plans": z.array(z.object({ id: z.string().min(1), name: z.string().min(1), summary: z.string(), covers: z.array(z.string()), indicativePremium: z.string() })),
};

const SETTING_LABELS: Record<string, string> = { "partner.bank": "Partner bank account", site: "Company details", "pricing.rules": "Taxes and fees", "visa.countries": "Visa countries", "forex.rates": "Forex rates", "forex.services": "Forex services", "insurance.plans": "Insurance plans" };

@Injectable()
export class SystemService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly notifications: NotificationsService, private readonly revalidate: RevalidateService) {}

  async me(user: AuthUser) {
    const row = await this.prisma.user.findUniqueOrThrow({ where: { id: user.id }, include: { profile: true, roles: { include: { role: true } } } });
    return { id: row.id, name: row.profile?.name ?? row.email, email: row.email, roles: row.roles.map((entry) => ({ key: entry.role.key, name: entry.role.name })), permissions: user.permissions };
  }

  /** Active sign-ins, one per refresh-token family. */
  async sessions(userId: string) {
    const tokens = await this.prisma.refreshToken.findMany({ where: { userId, revokedAt: null, expiresAt: { gt: new Date() } }, orderBy: { createdAt: "desc" } });
    const families = new Map<string, { family: string; lastActive: Date; expiresAt: Date }>();
    for (const token of tokens) if (!families.has(token.family)) families.set(token.family, { family: token.family, lastActive: token.createdAt, expiresAt: token.expiresAt });
    return [...families.values()];
  }

  async revokeSession(userId: string, family: string, actor: AuthUser) {
    await this.prisma.refreshToken.updateMany({ where: { userId, family, revokedAt: null }, data: { revokedAt: new Date() } });
    await this.audit.log(actor.id, "session.revoke", "user", userId, undefined, { family });
  }

  async staff() {
    const rows = await this.prisma.user.findMany({ where: { roles: { some: { role: { isStaff: true } } } }, include: { profile: true, roles: { include: { role: true } } }, orderBy: { createdAt: "asc" } });
    return rows.map((row) => ({ id: row.id, name: row.profile?.name ?? row.email, email: row.email, mobile: row.mobile, active: row.status === "ACTIVE", lastLoginAt: row.lastLoginAt, createdAt: row.createdAt, roles: row.roles.map((entry) => ({ id: entry.role.id, key: entry.role.key, name: entry.role.name })) }));
  }

  private async assertStaffRoles(roleIds: string[]) {
    const roles = await this.prisma.role.findMany({ where: { id: { in: roleIds } } });
    if (roles.length !== roleIds.length || roles.some((role) => !role.isStaff)) throw new AppError("Choose staff roles only.", HttpStatus.BAD_REQUEST, "BAD_ROLE");
    return roles;
  }

  /** Creates a staff account with a one-time password shown to the admin (and emailed when email is configured). */
  async createStaff(input: z.infer<typeof staffCreateSchema>, actor: AuthUser) {
    const email = input.email.toLowerCase();
    await this.assertStaffRoles(input.roleIds);
    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing) throw new AppError("An account with this email already exists.", HttpStatus.CONFLICT, "EMAIL_TAKEN");
    const password = tempPassword();
    const user = await this.prisma.user.create({ data: { email, mobile: input.mobile, passwordHash: await argon2.hash(password), emailVerified: false, profile: { create: { name: input.name } }, roles: { create: input.roleIds.map((roleId) => ({ roleId })) } } });
    await this.audit.log(actor.id, "staff.create", "user", user.id, undefined, { email, roleIds: input.roleIds });
    await this.notifications.dispatch("staff.invited", "email", email, { link: `${config.adminUrl}/login` });
    return { id: user.id, temporaryPassword: password };
  }

  /** Guards against locking everyone out: the last active Super Admin can't be removed or deactivated. */
  private async assertNotLastAdmin(userId: string, keepsAdmin: boolean, active: boolean) {
    if (keepsAdmin && active) return;
    const admins = await this.prisma.user.count({ where: { id: { not: userId }, status: "ACTIVE", roles: { some: { role: { key: "admin" } } } } });
    if (admins === 0) throw new AppError("At least one active Super Admin is required.", HttpStatus.CONFLICT, "LAST_ADMIN");
  }

  async updateStaff(id: string, input: z.infer<typeof staffUpdateSchema>, actor: AuthUser) {
    const roles = await this.assertStaffRoles(input.roleIds);
    const current = await this.prisma.user.findUnique({ where: { id }, include: { roles: { include: { role: true } } } });
    if (!current || !current.roles.some((entry) => entry.role.isStaff)) throw new NotFoundException({ message: "Staff member not found", code: "NOT_FOUND" });
    if (id === actor.id && !input.active) throw new AppError("You can't deactivate your own account.", HttpStatus.BAD_REQUEST, "SELF");
    if (current.roles.some((entry) => entry.role.key === "admin")) await this.assertNotLastAdmin(id, roles.some((role) => role.key === "admin"), input.active);
    await this.prisma.$transaction([
      this.prisma.userRole.deleteMany({ where: { userId: id, role: { isStaff: true } } }),
      this.prisma.userRole.createMany({ data: input.roleIds.map((roleId) => ({ userId: id, roleId })) }),
      this.prisma.user.update({ where: { id }, data: { status: input.active ? "ACTIVE" : "BLOCKED", profile: { upsert: { create: { name: input.name }, update: { name: input.name } } } } }),
      ...(input.active ? [] : [this.prisma.refreshToken.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } })]),
    ]);
    await this.audit.log(actor.id, "staff.update", "user", id, { roles: current.roles.map((entry) => entry.role.key), status: current.status }, input);
    return this.staff();
  }

  async resetStaffPassword(id: string, actor: AuthUser) {
    const password = tempPassword();
    await this.prisma.user.update({ where: { id }, data: { passwordHash: await argon2.hash(password) } });
    await this.prisma.refreshToken.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
    await this.audit.log(actor.id, "staff.reset_password", "user", id);
    return { temporaryPassword: password };
  }

  async roles() {
    const [roles, permissions] = await Promise.all([
      this.prisma.role.findMany({ where: { isStaff: true }, include: { permissions: { include: { permission: true } }, _count: { select: { users: true } } }, orderBy: { name: "asc" } }),
      this.prisma.permission.findMany({ orderBy: { key: "asc" } }),
    ]);
    return {
      roles: roles.map((role) => ({ id: role.id, key: role.key, name: role.name, users: role._count.users, permissions: role.permissions.map((link) => link.permission.key), system: role.key === "admin" })),
      permissions: permissions.map((permission) => permission.key),
    };
  }

  private async setPermissions(roleId: string, keys: string[]) {
    const permissions = await this.prisma.permission.findMany({ where: { key: { in: keys } } });
    await this.prisma.$transaction([
      this.prisma.rolePermission.deleteMany({ where: { roleId } }),
      ...(permissions.length ? [this.prisma.rolePermission.createMany({ data: permissions.map((permission) => ({ roleId, permissionId: permission.id })) })] : []),
    ]);
  }

  async createRole(input: z.infer<typeof roleSchema>, actor: AuthUser) {
    if (!input.key) throw new AppError("Give the role a key.", HttpStatus.BAD_REQUEST, "KEY_REQUIRED");
    if (await this.prisma.role.findUnique({ where: { key: input.key } })) throw new AppError("A role with this key already exists.", HttpStatus.CONFLICT, "DUPLICATE");
    const role = await this.prisma.role.create({ data: { key: input.key, name: input.name, isStaff: true } });
    await this.setPermissions(role.id, input.permissions);
    await this.audit.log(actor.id, "role.create", "role", role.id, undefined, input);
    return this.roles();
  }

  async updateRole(id: string, input: z.infer<typeof roleSchema>, actor: AuthUser) {
    const role = await this.prisma.role.findUnique({ where: { id }, include: { permissions: { include: { permission: true } } } });
    if (!role || !role.isStaff) throw new NotFoundException({ message: "Role not found", code: "NOT_FOUND" });
    if (role.key === "admin") throw new AppError("The Super Admin role always has every permission.", HttpStatus.CONFLICT, "SYSTEM_ROLE");
    await this.prisma.role.update({ where: { id }, data: { name: input.name } });
    await this.setPermissions(id, input.permissions);
    await this.audit.log(actor.id, "role.update", "role", id, { permissions: role.permissions.map((link) => link.permission.key) }, input);
    return this.roles();
  }

  async deleteRole(id: string, actor: AuthUser) {
    const role = await this.prisma.role.findUnique({ where: { id }, include: { _count: { select: { users: true } } } });
    if (!role || !role.isStaff) throw new NotFoundException({ message: "Role not found", code: "NOT_FOUND" });
    if (role.key === "admin") throw new AppError("The Super Admin role can't be deleted.", HttpStatus.CONFLICT, "SYSTEM_ROLE");
    if (role._count.users) throw new AppError("Move this role's staff to another role first.", HttpStatus.CONFLICT, "IN_USE");
    await this.prisma.role.delete({ where: { id } });
    await this.audit.log(actor.id, "role.delete", "role", id);
    return this.roles();
  }

  async auditLog(query: Record<string, string | undefined>) {
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 30));
    const where: Prisma.AuditLogWhereInput = {
      ...(query.entity ? { entity: query.entity } : {}),
      ...(query.actorId ? { actorId: query.actorId } : {}),
      ...(query.q ? { OR: [{ action: { contains: query.q, mode: "insensitive" } }, { entityId: { contains: query.q } }] } : {}),
    };
    const [items, total] = await Promise.all([
      this.prisma.auditLog.findMany({ where, orderBy: { createdAt: "desc" }, skip: (page - 1) * pageSize, take: pageSize, include: { actor: { select: { email: true, profile: { select: { name: true } } } } } }),
      this.prisma.auditLog.count({ where }),
    ]);
    return { items: items.map((row) => ({ ...row, by: row.actor?.profile?.name ?? row.actor?.email ?? "System", actor: undefined })), total, page, pageSize };
  }

  async notificationLogs(query: Record<string, string | undefined>) {
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 30));
    const where: Prisma.NotificationLogWhereInput = { ...(query.status ? { status: query.status } : {}), ...(query.channel ? { channel: query.channel } : {}), ...(query.q ? { OR: [{ recipient: { contains: query.q } }, { event: { contains: query.q } }] } : {}) };
    const [items, total] = await Promise.all([this.prisma.notificationLog.findMany({ where, orderBy: { createdAt: "desc" }, skip: (page - 1) * pageSize, take: pageSize, omit: { payload: true } }), this.prisma.notificationLog.count({ where })]);
    return { items, total, page, pageSize, providers: this.notifications.providers() };
  }

  async retryNotification(id: string, actor: AuthUser) {
    const log = await this.prisma.notificationLog.findUnique({ where: { id } });
    if (!log || log.status !== "FAILED") throw new AppError("Only failed messages can be retried.", HttpStatus.CONFLICT, "NOT_FAILED");
    await this.notifications.retry(id);
    await this.audit.log(actor.id, "notification.retry", "notification_log", id);
  }

  async settings() {
    const rows = await this.prisma.systemSetting.findMany({ where: { key: { in: Object.keys(settingSchemas) } } });
    return Object.keys(settingSchemas).map((key) => ({ key, label: SETTING_LABELS[key], value: rows.find((row) => row.key === key)?.value ?? null, updatedAt: rows.find((row) => row.key === key)?.updatedAt ?? null }));
  }

  async updateSetting(key: string, value: unknown, actor: AuthUser) {
    const schema = settingSchemas[key];
    if (!schema) throw new NotFoundException({ message: "Unknown setting", code: "NOT_FOUND" });
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new AppError(`${issue.path.join(".") || key}: ${issue.message}`, HttpStatus.BAD_REQUEST, "VALIDATION_FAILED");
    }
    const before = await this.prisma.systemSetting.findUnique({ where: { key } });
    await this.prisma.systemSetting.upsert({ where: { key }, update: { value: parsed.data as Prisma.InputJsonValue }, create: { key, value: parsed.data as Prisma.InputJsonValue } });
    await this.audit.log(actor.id, "setting.update", "system_setting", key, before?.value, parsed.data);
    this.revalidate.trigger();
    return this.settings();
  }

  async staffNotifications(userId: string) {
    const [items, unread] = await Promise.all([this.prisma.notification.findMany({ where: { userId }, orderBy: { createdAt: "desc" }, take: 30 }), this.prisma.notification.count({ where: { userId, readAt: null } })]);
    return { items, unread };
  }
}

@ApiTags("Admin · System")
@ApiBearerAuth()
@Controller("admin")
export class SystemController {
  constructor(private readonly system: SystemService, private readonly prisma: PrismaService) {}

  /** Any staff member: who am I and what can I do. */
  @Get("me")
  async me(@CurrentUser() user: AuthUser) {
    if (!(await this.prisma.userRole.count({ where: { userId: user.id, role: { isStaff: true } } }))) throw new AppError("This account doesn't have admin access.", HttpStatus.FORBIDDEN, "NOT_STAFF");
    return this.system.me(user);
  }

  @Get("me/sessions") mySessions(@CurrentUser() user: AuthUser) { return this.system.sessions(user.id); }
  @HttpCode(204) @Delete("me/sessions/:family") async revokeMine(@Param("family") family: string, @CurrentUser() user: AuthUser) { await this.system.revokeSession(user.id, family, user); }
  @Get("me/notifications") myNotifications(@CurrentUser() user: AuthUser) { return this.system.staffNotifications(user.id); }
  @HttpCode(204) @Post("me/notifications/read-all") async readAll(@CurrentUser() user: AuthUser) { await this.prisma.notification.updateMany({ where: { userId: user.id, readAt: null }, data: { readAt: new Date() } }); }

  @RequirePermissions("staff.read") @Get("staff") staff() { return this.system.staff(); }
  /** Names only, for assigning enquiries; doesn't need staff-management access. */
  @RequirePermissions("leads.write") @Get("staff-directory") async directory() { return (await this.system.staff()).filter((member) => member.active).map((member) => ({ id: member.id, name: member.name })); }
  @RequirePermissions("staff.write") @Post("staff") createStaff(@Body(new ZodPipe(staffCreateSchema)) body: z.infer<typeof staffCreateSchema>, @CurrentUser() user: AuthUser) { return this.system.createStaff(body, user); }
  @RequirePermissions("staff.write") @Put("staff/:id") updateStaff(@Param("id") id: string, @Body(new ZodPipe(staffUpdateSchema)) body: z.infer<typeof staffUpdateSchema>, @CurrentUser() user: AuthUser) { return this.system.updateStaff(id, body, user); }
  @RequirePermissions("staff.write") @Post("staff/:id/reset-password") resetPassword(@Param("id") id: string, @CurrentUser() user: AuthUser) { return this.system.resetStaffPassword(id, user); }
  @RequirePermissions("staff.read") @Get("staff/:id/sessions") staffSessions(@Param("id") id: string) { return this.system.sessions(id); }
  @RequirePermissions("staff.write") @HttpCode(204) @Delete("staff/:id/sessions/:family") async revokeStaff(@Param("id") id: string, @Param("family") family: string, @CurrentUser() user: AuthUser) { await this.system.revokeSession(id, family, user); }

  @RequirePermissions("staff.read") @Get("roles") roles() { return this.system.roles(); }
  @RequirePermissions("staff.write") @Post("roles") createRole(@Body(new ZodPipe(roleSchema)) body: z.infer<typeof roleSchema>, @CurrentUser() user: AuthUser) { return this.system.createRole(body, user); }
  @RequirePermissions("staff.write") @Put("roles/:id") updateRole(@Param("id") id: string, @Body(new ZodPipe(roleSchema)) body: z.infer<typeof roleSchema>, @CurrentUser() user: AuthUser) { return this.system.updateRole(id, body, user); }
  @RequirePermissions("staff.write") @Delete("roles/:id") deleteRole(@Param("id") id: string, @CurrentUser() user: AuthUser) { return this.system.deleteRole(id, user); }

  @RequirePermissions("audit.read") @Get("audit") audit(@Query() query: Record<string, string>) { return this.system.auditLog(query); }
  @RequirePermissions("notifications.read") @Get("notification-logs") logs(@Query() query: Record<string, string>) { return this.system.notificationLogs(query); }
  @RequirePermissions("notifications.write") @HttpCode(204) @Post("notification-logs/:id/retry") async retry(@Param("id") id: string, @CurrentUser() user: AuthUser) { await this.system.retryNotification(id, user); }

  @RequirePermissions("settings.read") @Get("settings") settings() { return this.system.settings(); }
  @RequirePermissions("settings.write") @Put("settings/:key") updateSetting(@Param("key") key: string, @Body() body: { value: unknown }, @CurrentUser() user: AuthUser) { return this.system.updateSetting(key, body?.value, user); }
}



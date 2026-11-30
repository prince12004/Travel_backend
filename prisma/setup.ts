/**
 * One-time system setup (safe to re-run). Creates only what the platform needs
 * to run, never business data:
 *   - permissions and staff roles (RBAC)
 *   - default message templates (editable in Admin → Messages)
 *   - the first Super Admin, if there isn't one yet
 *
 * Everything else (company details, taxes, destinations, packages, stays,
 * vehicles, pages, menus, offers, categories, commission rules) is created by
 * staff in the Admin panel.
 *
 * First admin: SETUP_ADMIN_EMAIL (required when no Super Admin exists) and
 * optionally SETUP_ADMIN_PASSWORD; otherwise a password is generated and shown once.
 */
import { PrismaClient } from "@prisma/client";
import argon2 from "argon2";
import { randomBytes } from "node:crypto";
import { explicitNulls } from "../src/prisma/explicit-nulls";

const prisma = new PrismaClient().$extends(explicitNulls);

/** Permission keys checked by the API's RBAC guard. */
export const PERMISSIONS = [
  "dashboard.read", "cms.read", "cms.write", "media.write", "catalog.read", "catalog.write", "catalog.approve",
  "bookings.read", "bookings.write", "bookings.refund", "leads.read", "leads.write", "leads.export", "support.read", "support.write",
  "users.read", "users.write", "agents.read", "agents.write", "vendors.read", "vendors.write",
  "payments.read", "payments.write", "reports.read", "reports.export", "notifications.read", "notifications.write",
  "settings.read", "settings.write", "staff.read", "staff.write", "audit.read",
];

const STAFF_ROLES: Record<string, { name: string; permissions: string[] }> = {
  admin: { name: "Super Admin", permissions: PERMISSIONS },
  booking_manager: { name: "Booking Manager", permissions: ["dashboard.read", "bookings.read", "bookings.write", "leads.read", "users.read", "catalog.read", "payments.read", "reports.read"] },
  customer_support: { name: "Customer Support", permissions: ["dashboard.read", "bookings.read", "leads.read", "leads.write", "users.read", "support.read", "support.write"] },
  finance_manager: { name: "Finance Manager", permissions: ["dashboard.read", "bookings.read", "bookings.refund", "payments.read", "payments.write", "reports.read", "reports.export", "agents.read", "vendors.read"] },
  agent_manager: { name: "Agent Manager", permissions: ["dashboard.read", "agents.read", "agents.write", "bookings.read", "reports.read"] },
  vendor_manager: { name: "Vendor Manager", permissions: ["dashboard.read", "vendors.read", "vendors.write", "catalog.read", "catalog.write", "catalog.approve", "media.write"] },
  content_manager: { name: "Content Manager", permissions: ["dashboard.read", "cms.read", "cms.write", "media.write", "catalog.read", "catalog.write"] },
};

async function accessControl() {
  for (const key of PERMISSIONS) await prisma.permission.upsert({ where: { key }, update: {}, create: { key, name: key } });
  for (const key of ["customer", "agent", "vendor"]) await prisma.role.upsert({ where: { key }, update: {}, create: { key, name: key[0].toUpperCase() + key.slice(1) } });
  // Built-in roles get their default permissions when first created; after that
  // they're edited in Admin → Staff & roles, so re-running doesn't undo those
  // edits. Super Admin always has every permission (including new ones).
  for (const [key, role] of Object.entries(STAFF_ROLES)) {
    const existing = await prisma.role.findUnique({ where: { key }, include: { permissions: true } });
    const saved = existing ?? (await prisma.role.create({ data: { key, name: role.name, isStaff: true } }));
    if (existing && key !== "admin") continue;
    const have = new Set(existing?.permissions.map((link) => link.permissionId) ?? []);
    const permissions = (await prisma.permission.findMany({ where: { key: { in: role.permissions } } })).filter((permission) => !have.has(permission.id));
    if (permissions.length) await prisma.rolePermission.createMany({ data: permissions.map((permission) => ({ roleId: saved.id, permissionId: permission.id })) });
  }
}

async function messageTemplates() {
  const templates = [
    { event: "otp", channel: "sms", body: "{{code}} is your verification code. It expires in 5 minutes." },
    { event: "otp", channel: "email", subject: "Your verification code", body: "Your verification code is {{code}}. It expires in 5 minutes." },
    { event: "password.reset", channel: "email", subject: "Reset your password", body: "Reset your password here: {{link}}. The link expires in 30 minutes." },
    { event: "booking.created", channel: "email", subject: "Booking {{reference}} received", body: "Thanks for booking with us. Your reference is {{reference}}. Complete payment to confirm." },
    { event: "payment.captured", channel: "email", subject: "Payment received for {{reference}}", body: "We've received your payment for {{reference}} and are confirming with the supplier." },
    { event: "booking.confirmed", channel: "email", subject: "Booking {{reference}} confirmed", body: "Your booking {{reference}} is confirmed. Your vouchers are in My Account." },
    { event: "booking.cancelled", channel: "email", subject: "Booking {{reference}} cancelled", body: "Your booking {{reference}} has been cancelled." },
    { event: "refund.processed", channel: "email", subject: "Refund for {{reference}}", body: "Your refund of ₹{{amount}} for {{reference}} has been processed." },
    { event: "staff.invited", channel: "email", subject: "Your admin account", body: "An admin account has been created for you. Sign in at {{link}} with this email." },
  ];
  for (const template of templates) {
    await prisma.notificationTemplate.upsert({ where: { event_channel: { event: template.event, channel: template.channel } }, update: {}, create: template });
  }
}

async function firstAdmin() {
  const adminRole = await prisma.role.findUniqueOrThrow({ where: { key: "admin" } });
  if (await prisma.userRole.count({ where: { roleId: adminRole.id } })) return;
  const email = process.env.SETUP_ADMIN_EMAIL?.trim().toLowerCase();
  if (!email) throw new Error("No Super Admin exists yet. Set SETUP_ADMIN_EMAIL (and optionally SETUP_ADMIN_PASSWORD) and run again.");
  const password = process.env.SETUP_ADMIN_PASSWORD ?? `${randomBytes(9).toString("base64url")}9a`;
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) await prisma.userRole.create({ data: { userId: existing.id, roleId: adminRole.id } });
  else await prisma.user.create({ data: { email, passwordHash: await argon2.hash(password), emailVerified: true, profile: { create: { name: "Administrator" } }, roles: { create: [{ roleId: adminRole.id }] } } });
  console.log(existing ? `\n  ${email} is now a Super Admin.\n` : `\n  Super Admin created: ${email}\n  Password: ${process.env.SETUP_ADMIN_PASSWORD ? "(as provided)" : password}\n  Change it after first sign-in.\n`);
}

async function main() {
  await accessControl();
  await messageTemplates();
  await firstAdmin();
  console.log("Setup complete. Add company details, taxes and content in the Admin panel.");
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

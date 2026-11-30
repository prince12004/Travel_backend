import { Body, Controller, Get, HttpStatus, Injectable, NotFoundException, Param, Post, Query } from "@nestjs/common";
import { ApiBearerAuth, ApiTags } from "@nestjs/swagger";
import type { BookingStatus, Prisma } from "@prisma/client";
import { z } from "zod";
import { BookingsService, statusLabel } from "../bookings/bookings.service";
import { releaseBooked, withRetry, type Hold } from "../bookings/inventory";
import { moveMoney } from "../finance/wallet";
import { AppError, CurrentUser, RequirePermissions, ZodPipe, type AuthUser } from "../common/http";
import { config } from "../config";
import { NotificationsService } from "../notifications/notifications.service";
import { PrismaService } from "../prisma/prisma.service";
import { releaseCoupon } from "../bookings/coupons";
import { AuditService } from "./support";

const UNPAID: BookingStatus[] = ["DRAFT", "PENDING_PAYMENT", "PAYMENT_FAILED"];
const PAID: BookingStatus[] = ["PAID", "SUPPLIER_PENDING", "CONFIRMED"];

const cancelSchema = z.object({ reason: z.string().trim().min(3).max(500), charge: z.coerce.number().int().min(0).default(0) });
const noteSchema = z.object({ note: z.string().trim().min(1).max(2000) });
const refundSchema = z.object({ refundId: z.string().uuid(), method: z.enum(["gateway", "manual", "wallet"]), reference: z.string().trim().max(120).optional() });
const assignSchema = z.object({ vendorId: z.string().uuid(), amount: z.coerce.number().int().min(0).max(10_000_000).default(0), note: z.string().trim().max(1000).optional() });
const decisionSchema = z.object({ approve: z.boolean(), charge: z.coerce.number().int().min(0).default(0), note: z.string().trim().max(500).optional() });

@Injectable()
export class BookingsAdminService {
  constructor(private readonly prisma: PrismaService, private readonly bookings: BookingsService, private readonly audit: AuditService, private readonly notifications: NotificationsService) {}

  async list(query: Record<string, string | undefined>) {
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 20));
    const where: Prisma.BookingWhereInput = {
      ...(query.status ? { status: query.status as BookingStatus } : {}),
      ...(query.category ? { category: query.category as Prisma.BookingWhereInput["category"] } : {}),
      ...(query.channel ? { channel: query.channel as "B2C" } : {}),
      ...(query.from || query.to ? { createdAt: { ...(query.from ? { gte: new Date(`${query.from}T00:00:00Z`) } : {}), ...(query.to ? { lt: new Date(Date.parse(`${query.to}T00:00:00Z`) + 86_400_000) } : {}) } } : {}),
      ...(query.q ? { OR: [{ reference: { contains: query.q, mode: "insensitive" } }, { contactEmail: { contains: query.q, mode: "insensitive" } }, { contactName: { contains: query.q, mode: "insensitive" } }, { title: { contains: query.q, mode: "insensitive" } }] } : {}),
      ...(query.cancellationRequested === "true" ? { cancellations: { some: { status: "REQUESTED" } } } : {}),
    };
    const sortable = ["createdAt", "totalAmount", "travelStart", "reference"];
    const sort = sortable.includes(query.sort ?? "") ? query.sort! : "createdAt";
    const [items, total] = await Promise.all([
      this.prisma.booking.findMany({ where, orderBy: { [sort]: query.dir === "asc" ? "asc" : "desc" }, skip: (page - 1) * pageSize, take: pageSize, include: { payments: { select: { status: true } }, cancellations: { where: { status: "REQUESTED" }, select: { id: true } } } }),
      this.prisma.booking.count({ where }),
    ]);
    return {
      items: items.map((row) => ({
        reference: row.reference, category: row.category, channel: row.channel, status: row.status, statusLabel: statusLabel[row.status], title: row.title, contactName: row.contactName, contactEmail: row.contactEmail,
        totalAmount: row.totalAmount, travelStart: row.travelStart, createdAt: row.createdAt, paymentStatus: row.payments.some((payment) => payment.status === "CAPTURED") ? "Paid" : row.payments.some((payment) => payment.status === "FAILED") ? "Failed" : "Unpaid",
        cancellationRequested: row.cancellations.length > 0,
      })),
      total, page, pageSize,
    };
  }

  async detail(reference: string) {
    const row = await this.prisma.booking.findUnique({
      where: { reference },
      include: { items: true, travellers: true, history: { orderBy: { createdAt: "asc" } }, payments: { include: { refunds: true }, orderBy: { createdAt: "asc" } }, invoices: true, cancellations: { orderBy: { createdAt: "desc" } }, commissions: true, user: { select: { id: true, email: true } }, reservations: { include: { vendor: { select: { businessName: true } } }, orderBy: { createdAt: "asc" } } },
    });
    if (!row) throw new NotFoundException({ message: "Booking not found", code: "NOT_FOUND" });
    const actors = await this.prisma.user.findMany({ where: { id: { in: row.history.map((entry) => entry.actorId).filter((id): id is string => !!id) } }, select: { id: true, email: true, profile: { select: { name: true } } } });
    const actorName = new Map(actors.map((actor) => [actor.id, actor.profile?.name ?? actor.email]));
    return {
      ...this.bookings.toBooking(row),
      vendors: row.reservations.map((item) => ({ id: item.id, vendorId: item.vendorId, name: item.vendor.businessName, status: item.status, assigned: !!item.assignedBy, note: item.note, payable: row.commissions.filter((entry) => entry.party === "VENDOR" && entry.partyId === item.vendorId).reduce((sum, entry) => sum + entry.amount, 0) })),
      dbStatus: row.status, channel: row.channel, holdExpiresAt: row.holdExpiresAt, internalNotes: row.internalNotes, userId: row.userId,
      historyDetailed: row.history.map((entry) => ({ status: statusLabel[entry.status], at: entry.createdAt, note: entry.note, by: entry.actorId ? (actorName.get(entry.actorId) ?? "Staff") : "System" })),
      payments: row.payments.map((payment) => ({ id: payment.id, provider: payment.provider, orderId: payment.providerOrderId, paymentId: payment.providerPaymentId, amount: payment.amount, status: payment.status, failureReason: payment.failureReason, createdAt: payment.createdAt, refunds: payment.refunds })),
      invoices: row.invoices, cancellations: row.cancellations, commissions: row.commissions,
      canConfirm: row.status === "PAID" || row.status === "SUPPLIER_PENDING",
      voucherAvailable: row.status === "CONFIRMED",
    };
  }

  private async load(reference: string) {
    const booking = await this.prisma.booking.findUnique({ where: { reference }, include: { payments: true } });
    if (!booking) throw new NotFoundException({ message: "Booking not found", code: "NOT_FOUND" });
    return booking;
  }

  private async transition(tx: Prisma.TransactionClient, id: string, from: BookingStatus[], to: BookingStatus, note: string, actorId: string) {
    const changed = await tx.booking.updateMany({ where: { id, status: { in: from } }, data: { status: to, ...(to === "CANCELLED" ? { holdExpiresAt: null } : {}) } });
    if (changed.count !== 1) throw new AppError("This booking changed while you were working on it. Refresh and try again.", HttpStatus.CONFLICT, "STALE");
    await tx.bookingStatusHistory.create({ data: { bookingId: id, status: to, note, actorId } });
    if (to === "CANCELLED") await releaseCoupon(tx, id);
  }

  /**
   * Assigns a vendor (e.g. a local partner for a package) to a paid booking:
   * they get a reservation to accept. A non-zero amount is recorded as what
   * the vendor is owed for it and shows in their earnings.
   */
  async assignVendor(reference: string, input: z.infer<typeof assignSchema>, user: AuthUser) {
    const booking = await this.load(reference);
    if (!["PAID", "SUPPLIER_PENDING", "CONFIRMED"].includes(booking.status)) throw new AppError("Vendors can be assigned once the booking is paid.", HttpStatus.CONFLICT, "NOT_PAID");
    const vendor = await this.prisma.vendorProfile.findUnique({ where: { userId: input.vendorId } });
    if (!vendor || vendor.kycStatus !== "APPROVED" || vendor.suspended) throw new AppError("Choose an approved, active vendor.", HttpStatus.BAD_REQUEST, "BAD_VENDOR");
    if (await this.prisma.vendorReservation.count({ where: { bookingId: booking.id, vendorId: input.vendorId, status: { not: "DECLINED" } } })) throw new AppError("This vendor is already on the booking.", HttpStatus.CONFLICT, "ALREADY_ASSIGNED");
    await this.prisma.$transaction(async (tx) => {
      await tx.vendorReservation.create({ data: { bookingId: booking.id, vendorId: input.vendorId, assignedBy: user.id, note: input.note || null } });
      if (input.amount > 0) await tx.commissionTransaction.create({ data: { bookingId: booking.id, party: "VENDOR", partyId: input.vendorId, amount: input.amount } });
      await tx.bookingStatusHistory.create({ data: { bookingId: booking.id, status: booking.status, note: `Assigned to ${vendor.businessName}${input.amount ? ` (₹${input.amount.toLocaleString("en-IN")} payable)` : ""}.`, actorId: user.id } });
    });
    await this.notifications.notify(input.vendorId, { title: "New reservation assigned", body: `${reference}: ${booking.title}`, href: "/vendor/reservations" });
    await this.audit.log(user.id, "booking.assign_vendor", "booking", booking.id, undefined, input);
    return this.detail(reference);
  }

  async confirm(reference: string, user: AuthUser) {
    const booking = await this.load(reference);
    if (!booking.payments.some((payment) => payment.status === "CAPTURED")) throw new AppError("Only paid bookings can be confirmed.", HttpStatus.CONFLICT, "NOT_PAID");
    await this.prisma.$transaction((tx) => this.transition(tx, booking.id, ["PAID", "SUPPLIER_PENDING"], "CONFIRMED", "Supplier confirmed. Booking confirmed.", user.id));
    await this.audit.log(user.id, "booking.confirm", "booking", booking.id);
    await this.notifications.notifyEmailOwner(booking.contactEmail, { title: "Booking confirmed", body: `${reference} is confirmed. Your vouchers are ready.`, href: `/my-account/bookings/${reference}` });
    await this.notifications.dispatch("booking.confirmed", "email", booking.contactEmail, { reference });
    return this.detail(reference);
  }

  /**
   * Cancels any booking. Unpaid: releases holds. Paid: releases booked
   * room-nights and opens a refund for the amount paid minus the charge.
   */
  async cancel(reference: string, input: z.infer<typeof cancelSchema>, user: AuthUser) {
    const booking = await this.load(reference);
    const holds = (booking.holds as Hold[] | null) ?? [];
    const captured = booking.payments.filter((payment) => payment.status === "CAPTURED");
    const paid = captured.reduce((sum, payment) => sum + payment.amount, 0);
    if (input.charge > paid) throw new AppError("The cancellation charge can't be more than the amount paid.", HttpStatus.BAD_REQUEST, "CHARGE_TOO_HIGH");
    await withRetry(() => this.prisma.$transaction(async (tx) => {
      if (UNPAID.includes(booking.status)) {
        await this.transition(tx, booking.id, UNPAID, "CANCELLED", `Cancelled by staff: ${input.reason}`, user.id);
        await this.bookings.release(tx, holds);
        return;
      }
      if (!PAID.includes(booking.status)) throw new AppError(`A ${statusLabel[booking.status].toLowerCase()} booking can't be cancelled.`, HttpStatus.CONFLICT, "NOT_CANCELLABLE");
      await releaseBooked(tx, holds);
      const refundAmount = paid - input.charge;
      await tx.bookingCancellation.create({ data: { bookingId: booking.id, requestedBy: user.id, reason: input.reason, charge: input.charge, refundAmount, status: "APPROVED", resolvedAt: new Date() } });
      if (refundAmount > 0 && captured[0]) {
        await tx.refund.create({ data: { paymentId: captured[0].id, amount: refundAmount, status: "PENDING" } });
        await this.transition(tx, booking.id, PAID, "REFUND_PENDING", `Cancelled by staff: ${input.reason}. Refund of ₹${refundAmount.toLocaleString("en-IN")} due.`, user.id);
      } else {
        await this.transition(tx, booking.id, PAID, "CANCELLED", `Cancelled by staff: ${input.reason}. No refund due.`, user.id);
      }
    }));
    await this.audit.log(user.id, "booking.cancel", "booking", booking.id, { status: booking.status }, input);
    await this.notifications.notifyEmailOwner(booking.contactEmail, { title: "Booking cancelled", body: `${reference} has been cancelled.`, href: `/my-account/bookings/${reference}` });
    await this.notifications.dispatch("booking.cancelled", "email", booking.contactEmail, { reference });
    return this.detail(reference);
  }

  /** Customer cancellation requests: approve (cancel with a charge) or reject. */
  async decideCancellation(reference: string, input: z.infer<typeof decisionSchema>, user: AuthUser) {
    const booking = await this.load(reference);
    const request = await this.prisma.bookingCancellation.findFirst({ where: { bookingId: booking.id, status: "REQUESTED" }, orderBy: { createdAt: "desc" } });
    if (!request) throw new AppError("There's no open cancellation request.", HttpStatus.CONFLICT, "NO_REQUEST");
    await this.prisma.bookingCancellation.update({ where: { id: request.id }, data: { status: input.approve ? "APPROVED" : "REJECTED", resolvedAt: new Date() } });
    await this.audit.log(user.id, input.approve ? "booking.cancellation.approve" : "booking.cancellation.reject", "booking", booking.id, undefined, input);
    if (input.approve) return this.cancel(reference, { reason: input.note || "Customer request approved", charge: input.charge }, user);
    await this.prisma.bookingStatusHistory.create({ data: { bookingId: booking.id, status: booking.status, note: `Cancellation request declined${input.note ? `: ${input.note}` : ""}.`, actorId: user.id } });
    return this.detail(reference);
  }

  /**
   * Pays out a pending refund. "gateway" calls Razorpay for gateway payments;
   * "manual" records a bank transfer the finance team has already made, with its UTR.
   */
  async processRefund(reference: string, input: z.infer<typeof refundSchema>, user: AuthUser) {
    const booking = await this.load(reference);
    const refund = await this.prisma.refund.findUnique({ where: { id: input.refundId }, include: { payment: true } });
    if (!refund || refund.payment.bookingId !== booking.id) throw new NotFoundException({ message: "Refund not found", code: "NOT_FOUND" });
    if (refund.status === "PROCESSED") throw new AppError("This refund has already been processed.", HttpStatus.CONFLICT, "ALREADY_DONE");

    let providerRefundId: string | undefined;
    if (input.method === "gateway") {
      if (refund.payment.provider !== "razorpay" || !refund.payment.providerPaymentId || !config.razorpay.keySecret) throw new AppError("This payment can't be refunded through the gateway. Record a manual refund instead.", HttpStatus.CONFLICT, "GATEWAY_UNAVAILABLE");
      const response = await fetch(`https://api.razorpay.com/v1/payments/${refund.payment.providerPaymentId}/refund`, {
          signal: AbortSignal.timeout(20_000), // a slow provider mustn't hang the request
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Basic ${Buffer.from(`${config.razorpay.keyId}:${config.razorpay.keySecret}`).toString("base64")}` },
        body: JSON.stringify({ amount: refund.amount * 100, notes: { booking: reference } }),
      });
      if (!response.ok) throw new AppError(`The gateway refused the refund: ${await response.text()}`, HttpStatus.BAD_GATEWAY, "GATEWAY_ERROR");
      providerRefundId = ((await response.json()) as { id: string }).id;
    } else if (input.method === "wallet") {
      if (refund.payment.provider !== "wallet" || !booking.agentId) throw new AppError("Only bookings paid from an agent wallet can be refunded to the wallet.", HttpStatus.CONFLICT, "NOT_WALLET");
      providerRefundId = `wallet:${refund.id}`;
    } else if (!input.reference) {
      throw new AppError("Enter the bank transfer reference (UTR) for a manual refund.", HttpStatus.BAD_REQUEST, "UTR_REQUIRED");
    }

    await withRetry(() => this.prisma.$transaction(async (tx) => {
      if (input.method === "wallet") await moveMoney(tx, { userId: booking.agentId!, kind: "CREDIT", amount: refund.amount, reason: "REFUND", reference: reference, idempotencyKey: `refund:${refund.id}` });
      await tx.refund.update({ where: { id: refund.id }, data: { status: "PROCESSED", providerRefundId: providerRefundId ?? `manual:${input.reference}` } });
      await tx.payment.update({ where: { id: refund.paymentId }, data: { status: "REFUNDED" } });
      const open = await tx.refund.count({ where: { payment: { bookingId: booking.id }, status: "PENDING" } });
      const via = input.method === "gateway" ? `gateway ${providerRefundId}` : input.method === "wallet" ? "credited to the agent's wallet" : `bank transfer ${input.reference}`;
      if (!open) await this.transition(tx, booking.id, ["REFUND_PENDING"], "REFUNDED", `Refund of ₹${refund.amount.toLocaleString("en-IN")} processed (${via}).`, user.id);
    }));
    await this.audit.log(user.id, "booking.refund", "refund", refund.id, undefined, input);
    await this.notifications.dispatch("refund.processed", "email", booking.contactEmail, { reference, amount: refund.amount.toLocaleString("en-IN") });
    return this.detail(reference);
  }

  async addNote(reference: string, note: string, user: AuthUser) {
    const booking = await this.load(reference);
    const actor = await this.prisma.user.findUnique({ where: { id: user.id }, select: { email: true, profile: { select: { name: true } } } });
    const line = `[${new Date().toISOString().slice(0, 16).replace("T", " ")} ${actor?.profile?.name ?? actor?.email}] ${note}`;
    await this.prisma.booking.update({ where: { id: booking.id }, data: { internalNotes: booking.internalNotes ? `${booking.internalNotes}\n${line}` : line } });
    await this.audit.log(user.id, "booking.note", "booking", booking.id, undefined, { note });
    return this.detail(reference);
  }

  /** Issues a proforma (unpaid) or tax invoice (paid). One of each kind per booking. */
  async invoice(reference: string, user: AuthUser) {
    const booking = await this.load(reference);
    const kind = booking.payments.some((payment) => payment.status === "CAPTURED") ? "TAX" : "PROFORMA";
    if (kind === "PROFORMA" && booking.status === "CANCELLED") throw new AppError("This booking was cancelled before payment, so there's nothing to invoice.", HttpStatus.CONFLICT, "CANCELLED");
    const number = `${kind === "TAX" ? "INV" : "PRO"}-${reference}`;
    await this.prisma.invoice.upsert({ where: { number }, update: {}, create: { number, bookingId: booking.id, kind, amount: booking.totalAmount } });
    await this.audit.log(user.id, "booking.invoice", "booking", booking.id, undefined, { number });
    return this.detail(reference);
  }
}

@ApiTags("Admin · Bookings")
@ApiBearerAuth()
@Controller("admin/bookings")
export class BookingsAdminController {
  constructor(private readonly service: BookingsAdminService) {}

  @RequirePermissions("bookings.read") @Get() list(@Query() query: Record<string, string>) { return this.service.list(query); }
  @RequirePermissions("bookings.read") @Get(":reference") detail(@Param("reference") reference: string) { return this.service.detail(reference); }
  @RequirePermissions("bookings.write") @Post(":reference/assign-vendor") assignVendor(@Param("reference") reference: string, @Body(new ZodPipe(assignSchema)) body: z.infer<typeof assignSchema>, @CurrentUser() user: AuthUser) { return this.service.assignVendor(reference, body, user); }
  @RequirePermissions("bookings.write") @Post(":reference/confirm") confirm(@Param("reference") reference: string, @CurrentUser() user: AuthUser) { return this.service.confirm(reference, user); }
  @RequirePermissions("bookings.write") @Post(":reference/cancel") cancel(@Param("reference") reference: string, @Body(new ZodPipe(cancelSchema)) body: z.infer<typeof cancelSchema>, @CurrentUser() user: AuthUser) { return this.service.cancel(reference, body, user); }
  @RequirePermissions("bookings.write") @Post(":reference/cancellation-decision") decide(@Param("reference") reference: string, @Body(new ZodPipe(decisionSchema)) body: z.infer<typeof decisionSchema>, @CurrentUser() user: AuthUser) { return this.service.decideCancellation(reference, body, user); }
  @RequirePermissions("bookings.refund") @Post(":reference/refund") refund(@Param("reference") reference: string, @Body(new ZodPipe(refundSchema)) body: z.infer<typeof refundSchema>, @CurrentUser() user: AuthUser) { return this.service.processRefund(reference, body, user); }
  @RequirePermissions("bookings.write") @Post(":reference/notes") note(@Param("reference") reference: string, @Body(new ZodPipe(noteSchema)) body: z.infer<typeof noteSchema>, @CurrentUser() user: AuthUser) { return this.service.addNote(reference, body.note, user); }
  @RequirePermissions("bookings.write") @Post(":reference/invoice") invoice(@Param("reference") reference: string, @CurrentUser() user: AuthUser) { return this.service.invoice(reference, user); }
}

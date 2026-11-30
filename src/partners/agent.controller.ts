import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Injectable, NotFoundException, Param, Patch, Post, Query } from "@nestjs/common";
import { ApiBearerAuth, ApiTags } from "@nestjs/swagger";
import type { Prisma } from "@prisma/client";
import { buildBookingDraft } from "@travel/pricing";
import type { BookingQuoteRequest, CreateBookingInput } from "@travel/types";
import { bookingContactSchema, travellerSchema } from "@travel/validations";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { AuditService } from "../admin/support";
import { releaseHeld, withRetry, type Hold } from "../bookings/inventory";
import { BookingsService } from "../bookings/bookings.service";
import { AppError, CurrentUser, ZodPipe, type AuthUser } from "../common/http";
import { searchFlights } from "../content/content.controller";
import { ContentService } from "../content/content.service";
import { CATEGORY, CommissionService } from "../finance/commission.service";
import { moveMoney } from "../finance/wallet";
import { NotificationsService } from "../notifications/notifications.service";
import { SettlementService } from "../payments/settlement.service";
import { PrismaService } from "../prisma/prisma.service";
import { loadAgent, page } from "./common";

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2027-01-15");

/** Agents quote and book packages and stays (flights and custom packages go through the consultants). */
const quoteSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("package"), slug: z.string().max(120), date: isoDate, adults: z.number().int().min(1).max(12), children: z.number().int().min(0).max(8) }),
  z.object({ kind: z.literal("stay"), property: z.string().max(120), room: z.string().max(60), checkIn: isoDate, checkOut: isoDate, rooms: z.number().int().min(1).max(10), adults: z.number().int().min(1).max(40), children: z.number().int().min(0).max(20) }),
]);

const customerSchema = z.object({ name: z.string().trim().min(2).max(80), mobile: z.string().trim().regex(/^[6-9]\d{9}$/, "Enter a valid 10-digit mobile number"), email: z.string().trim().email().optional().or(z.literal("")) });

const quotationSchema = z.object({
  customerId: z.string().uuid(),
  marginPc: z.number().min(0).max(100),
  validUntil: isoDate,
  notes: z.string().trim().max(2000).optional(),
  items: z.array(z.object({ quote: quoteSchema })).min(1, "Add at least one item").max(10),
});

const bookingSchema = z.object({ quote: quoteSchema, travellers: z.array(travellerSchema).min(1).max(40), contact: bookingContactSchema, quotationId: z.string().uuid().optional() });
const topUpSchema = z.object({ amount: z.number().int().min(100, "Minimum top-up is ₹100").max(10_000_000), utr: z.string().trim().min(6, "Enter the bank transfer reference (UTR)").max(40), paidOn: isoDate });

const reference = (prefix: string) => `${prefix}${randomBytes(5).toString("hex").toUpperCase()}`;
const UNPAID = ["DRAFT", "PENDING_PAYMENT", "PAYMENT_FAILED"] as const;

@Injectable()
export class AgentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly content: ContentService,
    private readonly bookings: BookingsService,
    private readonly settlement: SettlementService,
    private readonly commissions: CommissionService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
  ) {}

  /** Prices a request exactly as a booking would be priced, plus the agent's commission and suggested selling price. */
  private async price(agentId: string, quote: BookingQuoteRequest, marginPc: number, rules?: Prisma.CommissionRuleGetPayload<object>[]) {
    const draft = await buildBookingDraft(quote, this.content.bookingCatalog(searchFlights));
    const listing = quote.kind === "stay" ? quote.property : quote.kind === "package" ? quote.slug : undefined;
    const rate = this.commissions.agentRate(rules ?? (await this.prisma.commissionRule.findMany({ where: { active: true } })), agentId, CATEGORY[draft.category.toUpperCase().replace("-", "_")] ?? draft.category, listing);
    // Commission is earned on the selling price before taxes and fees, as CommissionService records it.
    const base = Math.max(0, draft.price.subtotal - (draft.price.discount ?? 0));
    const commission = Math.round((base * rate.percent) / 100) + rate.flat;
    const cost = draft.price.total;
    return { draft, cost, commission, commissionPercent: rate.percent, sell: Math.round(cost * (1 + marginPc / 100)) };
  }

  async dashboard(agentId: string) {
    const agent = await loadAgent(this.prisma, agentId, false);
    const [wallet, byStatus, commissions, quotations, recent] = await Promise.all([
      this.prisma.wallet.findUnique({ where: { userId: agentId }, select: { balance: true } }),
      this.prisma.booking.groupBy({ by: ["status"], where: { agentId }, _count: true, _sum: { totalAmount: true } }),
      this.prisma.commissionTransaction.groupBy({ by: ["settled"], where: { party: "AGENT", partyId: agentId }, _sum: { amount: true } }),
      this.prisma.agentQuotation.groupBy({ by: ["status"], where: { agentId }, _count: true }),
      this.prisma.booking.findMany({ where: { agentId }, orderBy: { createdAt: "desc" }, take: 5, select: { reference: true, title: true, status: true, totalAmount: true, contactName: true, createdAt: true } }),
    ]);
    return {
      kycStatus: agent.kycStatus,
      wallet: wallet?.balance ?? 0,
      bookings: byStatus.map((row) => ({ status: row.status, count: row._count, value: row._sum.totalAmount ?? 0 })),
      commission: { earned: commissions.find((row) => row.settled)?._sum.amount ?? 0, pending: commissions.find((row) => !row.settled)?._sum.amount ?? 0 },
      quotations: quotations.map((row) => ({ status: row.status, count: row._count })),
      recent,
    };
  }

  /** Packages and stays with the agent's commission and a suggested selling price at their default margin. */
  async marketplace(agentId: string, query: { kind?: string; q?: string; destination?: string }) {
    const agent = await loadAgent(this.prisma, agentId, false);
    const rules = await this.prisma.commissionRule.findMany({ where: { active: true } });
    const margin = Number(agent.defaultMarginPc);
    const match = (text: string) => !query.q || text.toLowerCase().includes(query.q.toLowerCase());
    const offer = (category: string, listing: string, from: number) => {
      const rate = this.commissions.agentRate(rules, agentId, category, listing);
      return { from, commissionPercent: rate.percent, commissionFrom: Math.round((from * rate.percent) / 100) + rate.flat, suggestedSell: Math.round(from * (1 + margin / 100)) };
    };
    if (query.kind === "stays") {
      const stays = await this.content.properties({ destination: query.destination });
      return stays.filter((stay) => match(`${stay.name} ${stay.destinationSlug} ${stay.city} ${stay.country}`)).map((stay) => {
        const from = Math.min(...stay.rooms.map((room) => room.pricePerNight));
        return { kind: "stay", slug: stay.slug, path: `/${stay.type.toLowerCase()}s/${stay.slug}`, title: stay.name, subtitle: `${stay.type[0]}${stay.type.slice(1).toLowerCase()} · ${stay.city}`, image: stay.images[0], unit: "per night", rooms: stay.rooms.map((room) => ({ code: room.id, name: room.name, pricePerNight: room.pricePerNight, maxAdults: room.maxAdults, maxChildren: room.maxChildren })), ...offer(stay.type.toLowerCase(), stay.slug, from) };
      });
    }
    const packages = await this.content.packages({ destination: query.destination });
    return packages.filter((item) => match(`${item.title} ${item.destination}`)).map((item) => ({ kind: "package", slug: item.slug, path: `/packages/${item.slug}`, title: item.title, subtitle: `${item.destination} · ${item.nights}N/${item.days}D`, image: item.image, unit: "per person", departures: item.departures, ...offer("package", item.slug, item.startingPrice) }));
  }

  async quote(agentId: string, quote: BookingQuoteRequest, marginPc?: number) {
    const agent = await loadAgent(this.prisma, agentId, false);
    const priced = await this.price(agentId, quote, marginPc ?? Number(agent.defaultMarginPc));
    return { title: priced.draft.title, subtitle: priced.draft.subtitle, price: priced.draft.price, cost: priced.cost, commission: priced.commission, commissionPercent: priced.commissionPercent, sell: priced.sell };
  }

  /* ---------- Customers ---------- */

  async customers(agentId: string, query: Record<string, string | undefined>) {
    await loadAgent(this.prisma, agentId, false);
    const { skip, take, ...meta } = page(query);
    const where: Prisma.AgentCustomerWhereInput = { agentId, ...(query.q ? { OR: [{ name: { contains: query.q, mode: "insensitive" } }, { mobile: { contains: query.q } }, { email: { contains: query.q, mode: "insensitive" } }] } : {}) };
    const [items, total] = await Promise.all([this.prisma.agentCustomer.findMany({ where, orderBy: { createdAt: "desc" }, skip, take, include: { _count: { select: { quotations: true } } } }), this.prisma.agentCustomer.count({ where })]);
    return { items: items.map(({ _count, ...row }) => ({ ...row, quotations: _count.quotations })), total, ...meta };
  }

  async saveCustomer(agentId: string, id: string | null, input: z.infer<typeof customerSchema>) {
    await loadAgent(this.prisma, agentId, false);
    const data = { name: input.name, mobile: input.mobile, email: input.email || null };
    if (!id) return this.prisma.agentCustomer.create({ data: { ...data, agentId } });
    const updated = await this.prisma.agentCustomer.updateMany({ where: { id, agentId }, data });
    if (!updated.count) throw new NotFoundException({ message: "Customer not found", code: "NOT_FOUND" });
    return this.prisma.agentCustomer.findUniqueOrThrow({ where: { id } });
  }

  async removeCustomer(agentId: string, id: string) {
    if (await this.prisma.agentQuotation.count({ where: { customerId: id, agentId } })) throw new AppError("This customer has quotations, so they can't be deleted.", HttpStatus.CONFLICT, "IN_USE");
    const removed = await this.prisma.agentCustomer.deleteMany({ where: { id, agentId } });
    if (!removed.count) throw new NotFoundException({ message: "Customer not found", code: "NOT_FOUND" });
  }

  /* ---------- Quotations ---------- */

  async quotations(agentId: string, query: Record<string, string | undefined>) {
    await loadAgent(this.prisma, agentId, false);
    const { skip, take, ...meta } = page(query);
    const where: Prisma.AgentQuotationWhereInput = { agentId, ...(query.status ? { status: query.status } : {}), ...(query.q ? { OR: [{ reference: { contains: query.q.toUpperCase() } }, { customer: { name: { contains: query.q, mode: "insensitive" } } }] } : {}) };
    const [items, total] = await Promise.all([this.prisma.agentQuotation.findMany({ where, orderBy: { createdAt: "desc" }, skip, take, include: { customer: true, items: { select: { label: true } } } }), this.prisma.agentQuotation.count({ where })]);
    return { items, total, ...meta };
  }

  async quotation(agentId: string, id: string) {
    const row = await this.prisma.agentQuotation.findFirst({ where: { id, agentId }, include: { customer: true, items: true, agent: { include: { user: { select: { email: true, mobile: true } } } } } });
    if (!row) throw new NotFoundException({ message: "Quotation not found", code: "NOT_FOUND" });
    const { agent, ...quotation } = row;
    return { ...quotation, marginPc: Number(quotation.marginPc), expired: quotation.validUntil < new Date(new Date().toISOString().slice(0, 10)), agency: { name: agent.agencyName, logoUrl: agent.logoUrl, address: agent.address, gstin: agent.gstin, email: agent.user.email, mobile: agent.user.mobile } };
  }

  async createQuotation(agentId: string, input: z.infer<typeof quotationSchema>, actor: AuthUser) {
    await loadAgent(this.prisma, agentId);
    const customer = await this.prisma.agentCustomer.findFirst({ where: { id: input.customerId, agentId } });
    if (!customer) throw new AppError("Choose one of your customers.", HttpStatus.BAD_REQUEST, "BAD_CUSTOMER");
    if (input.validUntil < new Date().toISOString().slice(0, 10)) throw new AppError("The quotation must be valid until today or later.", HttpStatus.BAD_REQUEST, "BAD_DATE");
    const rules = await this.prisma.commissionRule.findMany({ where: { active: true } });
    const items = [];
    for (const item of input.items) {
      const priced = await this.price(agentId, item.quote, input.marginPc, rules);
      items.push({ listingId: item.quote.kind === "stay" ? item.quote.property : item.quote.slug, kind: item.quote.kind, label: priced.draft.title, detail: priced.draft.subtitle, netAmount: priced.cost, sellAmount: priced.sell, quote: item.quote as unknown as Prisma.InputJsonValue });
    }
    const row = await this.prisma.agentQuotation.create({
      data: { reference: reference("QT"), agentId, customerId: customer.id, marginPc: input.marginPc, netAmount: items.reduce((sum, item) => sum + item.netAmount, 0), sellAmount: items.reduce((sum, item) => sum + item.sellAmount, 0), validUntil: new Date(`${input.validUntil}T00:00:00Z`), notes: input.notes || null, items: { create: items } },
    });
    await this.audit.log(actor.id, "quotation.create", "agent_quotation", row.id, undefined, { reference: row.reference });
    return this.quotation(agentId, row.id);
  }

  async setQuotationStatus(agentId: string, id: string, status: "DRAFT" | "SENT" | "ACCEPTED" | "DECLINED") {
    const updated = await this.prisma.agentQuotation.updateMany({ where: { id, agentId, status: { not: "BOOKED" } }, data: { status } });
    if (!updated.count) throw new AppError("This quotation can't be changed (it may already be booked).", HttpStatus.CONFLICT, "LOCKED");
    return this.quotation(agentId, id);
  }

  async removeQuotation(agentId: string, id: string) {
    const removed = await this.prisma.agentQuotation.deleteMany({ where: { id, agentId, status: { in: ["DRAFT", "DECLINED"] } } });
    if (!removed.count) throw new AppError("Only draft or declined quotations can be deleted.", HttpStatus.CONFLICT, "LOCKED");
  }

  /* ---------- Bookings ---------- */

  async bookingsList(agentId: string, query: Record<string, string | undefined>) {
    await loadAgent(this.prisma, agentId, false);
    const { skip, take, ...meta } = page(query);
    const where: Prisma.BookingWhereInput = { agentId, ...(query.status ? { status: query.status as "CONFIRMED" } : {}), ...(query.q ? { OR: [{ reference: { contains: query.q.toUpperCase() } }, { contactName: { contains: query.q, mode: "insensitive" } }, { title: { contains: query.q, mode: "insensitive" } }] } : {}) };
    const [items, total] = await Promise.all([
      this.prisma.booking.findMany({ where, orderBy: { createdAt: "desc" }, skip, take, select: { reference: true, title: true, subtitle: true, status: true, totalAmount: true, contactName: true, travelStart: true, createdAt: true, holdExpiresAt: true } }),
      this.prisma.booking.count({ where }),
    ]);
    return { items, total, ...meta };
  }

  async booking(agentId: string, reference: string) {
    const row = await this.prisma.booking.findFirst({ where: { reference, agentId }, include: { payments: { include: { refunds: true } }, cancellations: { orderBy: { createdAt: "desc" } }, commissions: { where: { party: "AGENT" } }, invoices: true } });
    if (!row) throw new NotFoundException({ message: "Booking not found", code: "NOT_FOUND" });
    const booking = await this.bookings.get(reference);
    return {
      ...booking!,
      dbStatus: row.status,
      holdExpiresAt: row.holdExpiresAt,
      payments: row.payments.map((payment) => ({ provider: payment.provider, amount: payment.amount, status: payment.status, createdAt: payment.createdAt, refunds: payment.refunds.map((refund) => ({ amount: refund.amount, status: refund.status })) })),
      cancellations: row.cancellations,
      commission: row.commissions.reduce((sum, item) => sum + item.amount, 0),
      commissionSettled: row.commissions.every((item) => item.settled) && row.commissions.length > 0,
      invoices: row.invoices.map((invoice) => ({ number: invoice.number, kind: invoice.kind, amount: invoice.amount })),
    };
  }

  async createBooking(agentId: string, input: z.infer<typeof bookingSchema>, actor: AuthUser) {
    await loadAgent(this.prisma, agentId);
    const quotation = input.quotationId ? await this.prisma.agentQuotation.findFirst({ where: { id: input.quotationId, agentId } }) : null;
    if (input.quotationId && !quotation) throw new AppError("Quotation not found.", HttpStatus.BAD_REQUEST, "BAD_QUOTATION");
    const booking = await this.bookings.create({ quote: input.quote, travellers: input.travellers, contact: input.contact } as CreateBookingInput, actor, { agentId });
    if (quotation) await this.prisma.agentQuotation.update({ where: { id: quotation.id }, data: { status: "BOOKED", bookingReference: booking.reference } });
    await this.audit.log(actor.id, "agent.booking.create", "booking", booking.id, undefined, { reference: booking.reference, quotation: quotation?.reference });
    return this.booking(agentId, booking.reference);
  }

  /**
   * Pays a booking from the agent's wallet: the debit, the payment record and
   * the booking's move to Supplier Pending happen in one transaction, and the
   * idempotency key means a repeated click can't charge twice.
   */
  async payFromWallet(agentId: string, reference: string, actor: AuthUser) {
    await loadAgent(this.prisma, agentId);
    const booking = await this.prisma.booking.findFirst({ where: { reference, agentId } });
    if (!booking) throw new NotFoundException({ message: "Booking not found", code: "NOT_FOUND" });
    if (!["PENDING_PAYMENT", "PAYMENT_FAILED"].includes(booking.status)) throw new AppError("This booking isn't awaiting payment.", HttpStatus.CONFLICT, "NOT_PAYABLE");
    if (booking.holdExpiresAt && booking.holdExpiresAt < new Date()) throw new AppError("The hold on this booking has expired. Please book again.", HttpStatus.CONFLICT, "HOLD_EXPIRED");
    await withRetry(() => this.prisma.$transaction(async (tx) => {
      const current = await tx.booking.findUniqueOrThrow({ where: { id: booking.id } });
      if (!["PENDING_PAYMENT", "PAYMENT_FAILED"].includes(current.status)) throw new AppError("This booking isn't awaiting payment.", HttpStatus.CONFLICT, "NOT_PAYABLE");
      await moveMoney(tx, { userId: agentId, kind: "DEBIT", amount: booking.totalAmount, reason: "BOOKING", reference, idempotencyKey: `booking:${booking.id}` });
      const payment = await tx.payment.create({ data: { bookingId: booking.id, provider: "wallet", providerOrderId: `wallet:${booking.id}`, providerPaymentId: `wallet:${booking.id}`, amount: booking.totalAmount, status: "CAPTURED" } });
      await this.settlement.settle(tx, booking.id, { id: payment.id, amount: payment.amount, label: "Wallet payment" });
    }));
    await this.audit.log(actor.id, "agent.booking.pay_wallet", "booking", booking.id, undefined, { amount: booking.totalAmount });
    await this.notifications.notify(agentId, { title: "Booking paid", body: `${reference} is paid from your wallet. We're confirming with the supplier.`, href: `/agent/bookings/${reference}` });
    await this.notifications.notifyStaff("payments.read", { title: "Wallet payment received", body: reference, href: `/admin/bookings/${reference}` });
    return this.booking(agentId, reference);
  }

  /** Unpaid bookings cancel straight away; paid ones become a cancellation request for staff (charges and refunds are theirs to decide). */
  async cancelBooking(agentId: string, reference: string, reason: string, actor: AuthUser) {
    const booking = await this.prisma.booking.findFirst({ where: { reference, agentId } });
    if (!booking) throw new NotFoundException({ message: "Booking not found", code: "NOT_FOUND" });
    if ((UNPAID as readonly string[]).includes(booking.status)) {
      await withRetry(() => this.prisma.$transaction(async (tx) => {
        const changed = await tx.booking.updateMany({ where: { id: booking.id, status: { in: [...UNPAID] } }, data: { status: "CANCELLED", holdExpiresAt: null } });
        if (changed.count !== 1) throw new AppError("This booking changed while you were cancelling. Please refresh.", HttpStatus.CONFLICT, "STALE");
        await releaseHeld(tx, (booking.holds as unknown as Hold[] | null) ?? []);
        await tx.bookingStatusHistory.create({ data: { bookingId: booking.id, status: "CANCELLED", note: `Cancelled by agent before payment: ${reason}`, actorId: actor.id } });
      }));
    } else if (["PAID", "SUPPLIER_PENDING", "CONFIRMED"].includes(booking.status)) {
      if (await this.prisma.bookingCancellation.count({ where: { bookingId: booking.id, status: "REQUESTED" } })) throw new AppError("A cancellation request is already open for this booking.", HttpStatus.CONFLICT, "ALREADY_REQUESTED");
      await this.prisma.bookingCancellation.create({ data: { bookingId: booking.id, requestedBy: actor.id, reason } });
      await this.notifications.notifyStaff("bookings.write", { title: "Agent cancellation request", body: `${reference}: ${reason}`, href: `/admin/bookings/${reference}` });
    } else {
      throw new AppError("This booking can't be cancelled.", HttpStatus.CONFLICT, "NOT_CANCELLABLE");
    }
    await this.audit.log(actor.id, "agent.booking.cancel", "booking", booking.id, undefined, { reason });
    return this.booking(agentId, reference);
  }

  /* ---------- Wallet and commissions ---------- */

  async wallet(agentId: string, query: Record<string, string | undefined>) {
    await loadAgent(this.prisma, agentId, false);
    const wallet = (await this.prisma.wallet.findUnique({ where: { userId: agentId } })) ?? (await this.prisma.wallet.create({ data: { userId: agentId } }));
    const { skip, take, ...meta } = page(query);
    const [items, total, topUps] = await Promise.all([
      this.prisma.walletTransaction.findMany({ where: { walletId: wallet.id }, orderBy: { createdAt: "desc" }, skip, take, omit: { idempotencyKey: true } }),
      this.prisma.walletTransaction.count({ where: { walletId: wallet.id } }),
      this.prisma.walletTopUp.findMany({ where: { walletId: wallet.id }, orderBy: { createdAt: "desc" }, take: 20 }),
    ]);
    // Where agents send top-up transfers (Admin → Settings → Partner bank account).
    const bank = (await this.prisma.systemSetting.findUnique({ where: { key: "partner.bank" } }))?.value as { accountName?: string; accountNumber?: string } | null;
    return { balance: wallet.balance, items, total, ...meta, topUps, bank: bank?.accountNumber ? bank : null };
  }

  async requestTopUp(agentId: string, input: z.infer<typeof topUpSchema>, actor: AuthUser) {
    await loadAgent(this.prisma, agentId);
    if (input.paidOn > new Date().toISOString().slice(0, 10)) throw new AppError("The transfer date can't be in the future.", HttpStatus.BAD_REQUEST, "BAD_DATE");
    const wallet = (await this.prisma.wallet.findUnique({ where: { userId: agentId } })) ?? (await this.prisma.wallet.create({ data: { userId: agentId } }));
    const utr = input.utr.toUpperCase();
    if (await this.prisma.walletTopUp.findFirst({ where: { walletId: wallet.id, utr } })) throw new AppError("You've already submitted this transfer reference.", HttpStatus.CONFLICT, "DUPLICATE");
    await this.prisma.walletTopUp.create({ data: { walletId: wallet.id, amount: input.amount, utr, paidOn: new Date(`${input.paidOn}T00:00:00Z`) } });
    await this.audit.log(actor.id, "wallet.topup.request", "wallet", wallet.id, undefined, input);
    await this.notifications.notifyStaff("payments.write", { title: "Wallet top-up to verify", body: `₹${input.amount.toLocaleString("en-IN")} · UTR ${utr}`, href: "/admin/finance?tab=topups" });
    return this.wallet(agentId, {});
  }

  async commissionsList(agentId: string, query: Record<string, string | undefined>) {
    await loadAgent(this.prisma, agentId, false);
    const { skip, take, ...meta } = page(query);
    const where: Prisma.CommissionTransactionWhereInput = { party: "AGENT", partyId: agentId, ...(query.settled ? { settled: query.settled === "true" } : {}) };
    const [items, total, totals] = await Promise.all([
      this.prisma.commissionTransaction.findMany({ where, orderBy: { createdAt: "desc" }, skip, take, include: { booking: { select: { reference: true, title: true, status: true, totalAmount: true } } } }),
      this.prisma.commissionTransaction.count({ where }),
      this.prisma.commissionTransaction.groupBy({ by: ["settled"], where: { party: "AGENT", partyId: agentId }, _sum: { amount: true } }),
    ]);
    return { items, total, ...meta, totals: { earned: totals.find((row) => row.settled)?._sum.amount ?? 0, pending: totals.find((row) => !row.settled)?._sum.amount ?? 0 } };
  }
}

@ApiTags("Agent")
@ApiBearerAuth()
@Controller("agent")
export class AgentController {
  constructor(private readonly agents: AgentService) {}

  @Get("dashboard") dashboard(@CurrentUser() user: AuthUser) { return this.agents.dashboard(user.id); }
  @Get("marketplace") marketplace(@CurrentUser() user: AuthUser, @Query() query: Record<string, string>) { return this.agents.marketplace(user.id, query); }
  @HttpCode(200) @Post("price") price(@CurrentUser() user: AuthUser, @Body(new ZodPipe(z.object({ quote: quoteSchema, marginPc: z.number().min(0).max(100).optional() }))) body: { quote: BookingQuoteRequest; marginPc?: number }) { return this.agents.quote(user.id, body.quote, body.marginPc); }

  @Get("customers") customers(@CurrentUser() user: AuthUser, @Query() query: Record<string, string>) { return this.agents.customers(user.id, query); }
  @Post("customers") createCustomer(@CurrentUser() user: AuthUser, @Body(new ZodPipe(customerSchema)) body: z.infer<typeof customerSchema>) { return this.agents.saveCustomer(user.id, null, body); }
  @Patch("customers/:id") updateCustomer(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodPipe(customerSchema)) body: z.infer<typeof customerSchema>) { return this.agents.saveCustomer(user.id, id, body); }
  @HttpCode(204) @Delete("customers/:id") async removeCustomer(@CurrentUser() user: AuthUser, @Param("id") id: string) { await this.agents.removeCustomer(user.id, id); }

  @Get("quotations") quotations(@CurrentUser() user: AuthUser, @Query() query: Record<string, string>) { return this.agents.quotations(user.id, query); }
  @Post("quotations") createQuotation(@CurrentUser() user: AuthUser, @Body(new ZodPipe(quotationSchema)) body: z.infer<typeof quotationSchema>) { return this.agents.createQuotation(user.id, body, user); }
  @Get("quotations/:id") quotation(@CurrentUser() user: AuthUser, @Param("id") id: string) { return this.agents.quotation(user.id, id); }
  @Patch("quotations/:id") setStatus(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodPipe(z.object({ status: z.enum(["DRAFT", "SENT", "ACCEPTED", "DECLINED"]) }))) body: { status: "SENT" }) { return this.agents.setQuotationStatus(user.id, id, body.status); }
  @HttpCode(204) @Delete("quotations/:id") async removeQuotation(@CurrentUser() user: AuthUser, @Param("id") id: string) { await this.agents.removeQuotation(user.id, id); }

  @Get("bookings") bookings(@CurrentUser() user: AuthUser, @Query() query: Record<string, string>) { return this.agents.bookingsList(user.id, query); }
  @Post("bookings") createBooking(@CurrentUser() user: AuthUser, @Body(new ZodPipe(bookingSchema)) body: z.infer<typeof bookingSchema>) { return this.agents.createBooking(user.id, body, user); }
  @Get("bookings/:reference") booking(@CurrentUser() user: AuthUser, @Param("reference") reference: string) { return this.agents.booking(user.id, reference); }
  @HttpCode(200) @Post("bookings/:reference/pay-wallet") pay(@CurrentUser() user: AuthUser, @Param("reference") reference: string) { return this.agents.payFromWallet(user.id, reference, user); }
  @HttpCode(200) @Post("bookings/:reference/cancel") cancel(@CurrentUser() user: AuthUser, @Param("reference") reference: string, @Body(new ZodPipe(z.object({ reason: z.string().trim().min(3, "Give a reason").max(500) }))) body: { reason: string }) { return this.agents.cancelBooking(user.id, reference, body.reason, user); }

  @Get("wallet") wallet(@CurrentUser() user: AuthUser, @Query() query: Record<string, string>) { return this.agents.wallet(user.id, query); }
  @Post("wallet/top-ups") topUp(@CurrentUser() user: AuthUser, @Body(new ZodPipe(topUpSchema)) body: z.infer<typeof topUpSchema>) { return this.agents.requestTopUp(user.id, body, user); }
  @Get("commissions") commissions(@CurrentUser() user: AuthUser, @Query() query: Record<string, string>) { return this.agents.commissionsList(user.id, query); }
}

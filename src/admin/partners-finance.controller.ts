import { Body, Controller, Get, HttpStatus, Injectable, NotFoundException, Param, Post, Query, Res, StreamableFile } from "@nestjs/common";
import { ApiBearerAuth, ApiTags } from "@nestjs/swagger";
import { Prisma, type KycStatus } from "@prisma/client";
import { createReadStream, existsSync } from "node:fs";
import { join } from "node:path";
import type { Response } from "express";
import { z } from "zod";
import { ConcurrentChange, withRetry } from "../bookings/inventory";
import { moveMoney } from "../finance/wallet";
import { AppError, CurrentUser, RequirePermissions, ZodPipe, type AuthUser } from "../common/http";
import { NotificationsService } from "../notifications/notifications.service";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService, StorageService } from "./support";

const kycDecisionSchema = z.object({ decision: z.enum(["APPROVED", "REJECTED", "RESUBMISSION_REQUIRED", "UNDER_REVIEW"]), note: z.string().trim().max(1000).optional() });
const marginSchema = z.object({ percent: z.coerce.number().min(0).max(100) });
const topUpDecisionSchema = z.object({ decision: z.enum(["APPROVED", "REJECTED"]), note: z.string().trim().max(500).optional() });
const walletAdjustSchema = z.object({ kind: z.enum(["CREDIT", "DEBIT"]), amount: z.coerce.number().int().positive().max(10_000_000), reason: z.enum(["ADJUSTMENT", "REFUND", "TOP_UP", "WITHDRAWAL"]), reference: z.string().trim().min(3).max(120), idempotencyKey: z.string().trim().min(8).max(80) });
const payoutCreateSchema = z.object({ vendorId: z.string().uuid(), periodEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });
const payoutPaidSchema = z.object({ utr: z.string().trim().min(4).max(60) });
const payoutDecisionSchema = z.object({ approve: z.boolean(), note: z.string().trim().max(500).optional() });

const page = (query: Record<string, string | undefined>) => {
  const current = Math.max(1, Number(query.page) || 1);
  const size = Math.min(100, Math.max(1, Number(query.pageSize) || 20));
  return { skip: (current - 1) * size, take: size, page: current, pageSize: size };
};

@Injectable()
export class PartnersService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly notifications: NotificationsService, private readonly storage: StorageService) {}

  async agents(query: Record<string, string | undefined>) {
    const { skip, take, ...meta } = page(query);
    const where: Prisma.AgentProfileWhereInput = { ...(query.kyc ? { kycStatus: query.kyc as KycStatus } : {}), ...(query.q ? { OR: [{ agencyName: { contains: query.q, mode: "insensitive" } }, { ownerName: { contains: query.q, mode: "insensitive" } }, { user: { email: { contains: query.q, mode: "insensitive" } } }] } : {}) };
    const [rows, total] = await Promise.all([this.prisma.agentProfile.findMany({ where, skip, take, orderBy: { createdAt: "desc" }, include: { user: { select: { email: true, mobile: true, status: true, wallet: { select: { balance: true } } } } } }), this.prisma.agentProfile.count({ where })]);
    return { items: rows.map((row) => ({ ...row, defaultMarginPc: Number(row.defaultMarginPc), email: row.user.email, mobile: row.user.mobile, walletBalance: row.user.wallet?.balance ?? 0 })), total, ...meta };
  }

  async agent(id: string) {
    const agent = await this.prisma.agentProfile.findUnique({ where: { userId: id }, include: { user: { select: { email: true, mobile: true, status: true, createdAt: true, wallet: { include: { entries: { orderBy: { createdAt: "desc" }, take: 50 } } } } } } });
    if (!agent) throw new NotFoundException({ message: "Agent not found", code: "NOT_FOUND" });
    const [bookings, performance, commission, kyc, customers, quotations] = await Promise.all([
      this.prisma.booking.findMany({ where: { agentId: id }, orderBy: { createdAt: "desc" }, take: 50, select: { reference: true, title: true, status: true, totalAmount: true, createdAt: true } }),
      this.prisma.booking.groupBy({ by: ["status"], where: { agentId: id }, _count: true, _sum: { totalAmount: true } }),
      this.prisma.commissionTransaction.aggregate({ where: { party: "AGENT", partyId: id }, _sum: { amount: true } }),
      this.kycFor(id),
      this.prisma.agentCustomer.count({ where: { agentId: id } }),
      this.prisma.agentQuotation.count({ where: { agentId: id } }),
    ]);
    return { ...agent, defaultMarginPc: Number(agent.defaultMarginPc), bookings, performance: { byStatus: performance.map((row) => ({ status: row.status, count: row._count, value: Number(row._sum.totalAmount ?? 0) })), commission: Number(commission._sum.amount ?? 0), customers, quotations }, kyc };
  }

  async vendors(query: Record<string, string | undefined>) {
    const { skip, take, ...meta } = page(query);
    const where: Prisma.VendorProfileWhereInput = { ...(query.kyc ? { kycStatus: query.kyc as KycStatus } : {}), ...(query.q ? { OR: [{ businessName: { contains: query.q, mode: "insensitive" } }, { user: { email: { contains: query.q, mode: "insensitive" } } }] } : {}) };
    const [rows, total] = await Promise.all([this.prisma.vendorProfile.findMany({ where, skip, take, orderBy: { createdAt: "desc" }, include: { vendorType: true, user: { select: { email: true, mobile: true, status: true } }, _count: { select: { properties: true, vehicles: true } } } }), this.prisma.vendorProfile.count({ where })]);
    return { items: rows.map((row) => ({ ...row, type: row.vendorType.name, email: row.user.email, listings: row._count.properties + row._count.vehicles })), total, ...meta };
  }

  async vendor(id: string) {
    const vendor = await this.prisma.vendorProfile.findUnique({ where: { userId: id }, include: { vendorType: true, user: { select: { email: true, mobile: true, status: true, createdAt: true } }, properties: { select: { id: true, slug: true, name: true, type: true, status: true } }, vehicles: { select: { id: true, code: true, name: true, status: true } }, payouts: { orderBy: { createdAt: "desc" } } } });
    if (!vendor) throw new NotFoundException({ message: "Vendor not found", code: "NOT_FOUND" });
    const [earned, unsettled, reservations, rule, kyc] = await Promise.all([
      this.prisma.commissionTransaction.aggregate({ where: { party: "VENDOR", partyId: id }, _sum: { amount: true } }),
      this.prisma.commissionTransaction.aggregate({ where: { party: "VENDOR", partyId: id, settled: false }, _sum: { amount: true } }),
      this.prisma.vendorReservation.findMany({ where: { vendorId: id }, orderBy: { createdAt: "desc" }, take: 50, include: { booking: { select: { reference: true, title: true, status: true, totalAmount: true, travelStart: true } } } }),
      this.prisma.commissionRule.findFirst({ where: { scope: "PARTY", partyId: id, party: "PLATFORM", active: true } }),
      this.kycFor(id),
    ]);
    return { ...vendor, earnings: Number(earned._sum.amount ?? 0), unsettled: Number(unsettled._sum.amount ?? 0), reservations, commissionPercent: rule ? Number(rule.percent) : null, kyc };
  }

  private kycFor(userId: string) {
    // Drafts are still being prepared by the partner, so staff only see submitted ones.
    return this.prisma.kycSubmission.findMany({ where: { userId, status: { not: "DRAFT" } }, orderBy: { submittedAt: "desc" }, include: { documents: { select: { id: true, docType: true, mimeType: true, sizeBytes: true, uploadedAt: true } } } });
  }

  /** Streams a private KYC document to staff; these files are never public. */
  async document(documentId: string, response: Response) {
    const document = await this.prisma.kycDocument.findUnique({ where: { id: documentId } });
    if (!document) throw new NotFoundException({ message: "Document not found", code: "NOT_FOUND" });
    const path = join(this.storage.root, document.storageKey);
    if (!document.storageKey.startsWith("private/") || !existsSync(path)) throw new NotFoundException({ message: "File missing", code: "NOT_FOUND" });
    response.setHeader("Content-Type", document.mimeType);
    response.setHeader("Content-Disposition", `inline; filename="${document.docType}"`);
    response.setHeader("Cache-Control", "private, no-store");
    return new StreamableFile(createReadStream(path));
  }

  async decideKyc(kind: "agent" | "vendor", userId: string, input: z.infer<typeof kycDecisionSchema>, actor: AuthUser) {
    const profile = kind === "agent" ? await this.prisma.agentProfile.findUnique({ where: { userId } }) : await this.prisma.vendorProfile.findUnique({ where: { userId } });
    if (!profile) throw new NotFoundException({ message: `${kind === "agent" ? "Agent" : "Vendor"} not found`, code: "NOT_FOUND" });
    const submission = await this.prisma.kycSubmission.findFirst({ where: { userId, kind, status: { not: "DRAFT" } }, orderBy: { submittedAt: "desc" } });
    if (!submission) throw new AppError("There's no KYC submission to review yet.", HttpStatus.CONFLICT, "NO_SUBMISSION");
    if (input.decision !== "UNDER_REVIEW" && input.decision !== "APPROVED" && !input.note) throw new AppError("Add a note explaining what needs to change.", HttpStatus.BAD_REQUEST, "NOTE_REQUIRED");
    await this.prisma.$transaction(async (tx) => {
      await tx.kycSubmission.update({ where: { id: submission.id }, data: { status: input.decision, reviewerId: actor.id, reviewNote: input.note, reviewedAt: new Date() } });
      if (kind === "agent") await tx.agentProfile.update({ where: { userId }, data: { kycStatus: input.decision } });
      else await tx.vendorProfile.update({ where: { userId }, data: { kycStatus: input.decision } });
      if (input.decision === "APPROVED") {
        const role = await tx.role.findUniqueOrThrow({ where: { key: kind } });
        await tx.userRole.upsert({ where: { userId_roleId: { userId, roleId: role.id } }, update: {}, create: { userId, roleId: role.id } });
      }
    });
    const label = { APPROVED: "approved", REJECTED: "rejected", RESUBMISSION_REQUIRED: "needs changes", UNDER_REVIEW: "under review" }[input.decision];
    await this.notifications.notify(userId, { title: `KYC ${label}`, body: input.note ?? `Your ${kind} verification is ${label}.`, href: `/${kind}` });
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
    if (user) await this.notifications.dispatch(`kyc.${input.decision.toLowerCase()}`, "email", user.email, { note: input.note ?? "" });
    await this.audit.log(actor.id, `${kind}.kyc.${input.decision.toLowerCase()}`, kind, userId, { kycStatus: profile.kycStatus }, input);
    return kind === "agent" ? this.agent(userId) : this.vendor(userId);
  }

  async setSuspended(kind: "agent" | "vendor", userId: string, suspended: boolean, actor: AuthUser) {
    if (kind === "agent") await this.prisma.agentProfile.update({ where: { userId }, data: { suspended } });
    else await this.prisma.vendorProfile.update({ where: { userId }, data: { suspended } });
    if (suspended) await this.prisma.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
    await this.audit.log(actor.id, `${kind}.${suspended ? "suspend" : "reactivate"}`, kind, userId);
    return kind === "agent" ? this.agent(userId) : this.vendor(userId);
  }

  async setAgentMargin(userId: string, percent: number, actor: AuthUser) {
    await this.prisma.agentProfile.update({ where: { userId }, data: { defaultMarginPc: percent } });
    await this.audit.log(actor.id, "agent.margin", "agent", userId, undefined, { percent });
    return this.agent(userId);
  }

  /** Vendor-specific platform commission, stored as a PARTY commission rule. */
  async setVendorCommission(userId: string, percent: number, actor: AuthUser) {
    const existing = await this.prisma.commissionRule.findFirst({ where: { scope: "PARTY", partyId: userId, party: "PLATFORM" } });
    if (existing) await this.prisma.commissionRule.update({ where: { id: existing.id }, data: { percent, active: true } });
    else await this.prisma.commissionRule.create({ data: { scope: "PARTY", partyId: userId, party: "PLATFORM", percent, active: true } });
    await this.audit.log(actor.id, "vendor.commission", "vendor", userId, undefined, { percent });
    return this.vendor(userId);
  }
}

@Injectable()
export class FinanceService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly notifications: NotificationsService) {}

  async payments(query: Record<string, string | undefined>) {
    const { skip, take, ...meta } = page(query);
    const where: Prisma.PaymentWhereInput = { ...(query.status ? { status: query.status as "CAPTURED" } : {}), ...(query.provider ? { provider: query.provider } : {}), ...(query.q ? { OR: [{ providerOrderId: { contains: query.q } }, { providerPaymentId: { contains: query.q } }, { booking: { reference: { contains: query.q, mode: "insensitive" } } }] } : {}) };
    const [items, total, summary] = await Promise.all([
      this.prisma.payment.findMany({ where, skip, take, orderBy: { createdAt: "desc" }, include: { booking: { select: { reference: true, contactName: true } } } }),
      this.prisma.payment.count({ where }),
      this.prisma.payment.groupBy({ by: ["status"], _count: true, _sum: { amount: true } }),
    ]);
    return { items, total, ...meta, summary: summary.map((row) => ({ status: row.status, count: row._count, amount: row._sum.amount ?? 0 })) };
  }

  async refunds(query: Record<string, string | undefined>) {
    const { skip, take, ...meta } = page(query);
    const where: Prisma.RefundWhereInput = query.status ? { status: query.status } : {};
    const [items, total] = await Promise.all([this.prisma.refund.findMany({ where, skip, take, orderBy: { createdAt: "desc" }, include: { payment: { select: { provider: true, booking: { select: { reference: true, contactName: true } } } } } }), this.prisma.refund.count({ where })]);
    return { items, total, ...meta };
  }

  async wallets(query: Record<string, string | undefined>) {
    const { skip, take, ...meta } = page(query);
    const where: Prisma.WalletWhereInput = query.q ? { user: { OR: [{ email: { contains: query.q, mode: "insensitive" } }, { profile: { name: { contains: query.q, mode: "insensitive" } } }] } } : {};
    const [items, total] = await Promise.all([this.prisma.wallet.findMany({ where, skip, take, orderBy: { balance: "desc" }, include: { user: { select: { id: true, email: true, profile: { select: { name: true } }, roles: { select: { role: { select: { key: true } } } } } } } }), this.prisma.wallet.count({ where })]);
    return { items: items.map((wallet) => ({ id: wallet.id, balance: wallet.balance, userId: wallet.user.id, email: wallet.user.email, name: wallet.user.profile?.name, roles: wallet.user.roles.map((entry) => entry.role.key) })), total, ...meta };
  }

  async ledger(query: Record<string, string | undefined>) {
    const { skip, take, ...meta } = page(query);
    const where: Prisma.WalletTransactionWhereInput = { ...(query.walletId ? { walletId: query.walletId } : {}), ...(query.reason ? { reason: query.reason } : {}) };
    const [items, total] = await Promise.all([this.prisma.walletTransaction.findMany({ where, skip, take, orderBy: { createdAt: "desc" }, include: { wallet: { select: { user: { select: { email: true } } } } } }), this.prisma.walletTransaction.count({ where })]);
    return { items: items.map((row) => ({ ...row, email: row.wallet.user.email, wallet: undefined })), total, ...meta };
  }

  /**
   * Manual wallet credit/debit. The balance and its ledger row change in one
   * transaction, the idempotency key makes retries safe, and debits can't overdraw.
   */
  async adjustWallet(walletId: string, input: z.infer<typeof walletAdjustSchema>, actor: AuthUser) {
    try {
      // Already applied (a retried request): show the ledger without changing anything.
      if (await this.prisma.walletTransaction.findFirst({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true } })) return this.ledger({ walletId });
      await withRetry(() => this.prisma.$transaction(async (tx) => {
        const wallet = await tx.wallet.findUnique({ where: { id: walletId }, select: { balance: true } });
        if (!wallet) throw new NotFoundException({ message: "Wallet not found", code: "NOT_FOUND" });
        const balance = wallet.balance + (input.kind === "CREDIT" ? input.amount : -input.amount);
        if (balance < 0) throw new AppError("This debit would make the balance negative.", HttpStatus.CONFLICT, "INSUFFICIENT_FUNDS");
        // Compare-and-set: only applies if nobody changed the balance since it was read.
        const updated = await tx.wallet.updateMany({ where: { id: walletId, balance: wallet.balance }, data: { balance } });
        if (updated.count !== 1) throw new ConcurrentChange();
        await tx.walletTransaction.create({ data: { walletId, kind: input.kind, reason: input.reason, amount: input.amount, balanceAfter: balance, reference: `${input.reference} (by staff)`, idempotencyKey: input.idempotencyKey } });
      }));
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return this.ledger({ walletId });
      throw error;
    }
    await this.audit.log(actor.id, "wallet.adjust", "wallet", walletId, undefined, input);
    return this.ledger({ walletId });
  }

  async commissions(query: Record<string, string | undefined>) {
    const { skip, take, ...meta } = page(query);
    const where: Prisma.CommissionTransactionWhereInput = { ...(query.party ? { party: query.party } : {}), ...(query.settled ? { settled: query.settled === "true" } : {}), ...(query.partyId ? { partyId: query.partyId } : {}) };
    const [items, total, totals] = await Promise.all([
      this.prisma.commissionTransaction.findMany({ where, skip, take, orderBy: { createdAt: "desc" }, include: { booking: { select: { reference: true, title: true } } } }),
      this.prisma.commissionTransaction.count({ where }),
      this.prisma.commissionTransaction.groupBy({ by: ["party", "settled"], _sum: { amount: true } }),
    ]);
    return { items, total, ...meta, totals: totals.map((row) => ({ party: row.party, settled: row.settled, amount: row._sum.amount ?? 0 })) };
  }

  async payouts(query: Record<string, string | undefined>) {
    const { skip, take, ...meta } = page(query);
    const where: Prisma.VendorPayoutWhereInput = query.status ? { status: query.status } : {};
    const [items, total] = await Promise.all([this.prisma.vendorPayout.findMany({ where, skip, take, orderBy: { createdAt: "desc" }, include: { vendor: { select: { businessName: true } } } }), this.prisma.vendorPayout.count({ where })]);
    return { items, total, ...meta };
  }

  /** Bundles a vendor's unsettled earnings up to a date into one payout awaiting transfer. */
  async createPayout(input: z.infer<typeof payoutCreateSchema>, actor: AuthUser) {
    const end = new Date(Date.parse(`${input.periodEnd}T00:00:00Z`) + 86_400_000);
    const payout = await this.prisma.$transaction(async (tx) => {
      const due = await tx.commissionTransaction.findMany({ where: { party: "VENDOR", partyId: input.vendorId, settled: false, createdAt: { lt: end } } });
      if (!due.length) throw new AppError("This vendor has no unsettled earnings in that period.", HttpStatus.CONFLICT, "NOTHING_DUE");
      const first = due.reduce((min, row) => (row.createdAt < min ? row.createdAt : min), due[0].createdAt);
      const created = await tx.vendorPayout.create({ data: { vendorId: input.vendorId, amount: due.reduce((sum, row) => sum + row.amount, 0), periodStart: first, periodEnd: new Date(`${input.periodEnd}T00:00:00Z`) } });
      // Earnings are reserved for this payout so they can't be paid twice.
      await tx.commissionTransaction.updateMany({ where: { id: { in: due.map((row) => row.id) } }, data: { settled: true, payoutId: created.id } });
      return created;
    });
    await this.audit.log(actor.id, "payout.create", "vendor_payout", payout.id, undefined, input);
    return payout;
  }

  async markPayoutPaid(id: string, utr: string, actor: AuthUser) {
    const payout = await this.prisma.vendorPayout.findUnique({ where: { id } });
    if (!payout) throw new NotFoundException({ message: "Payout not found", code: "NOT_FOUND" });
    if (payout.status === "PAID") throw new AppError("This payout is already marked paid.", HttpStatus.CONFLICT, "ALREADY_PAID");
    if (payout.status !== "PENDING") throw new AppError(payout.status === "REQUESTED" ? "Approve the withdrawal request before marking it paid." : "This payout can't be marked paid.", HttpStatus.CONFLICT, "NOT_APPROVED");
    const updated = await this.prisma.vendorPayout.update({ where: { id }, data: { status: "PAID", utr, paidAt: new Date() } });
    await this.notifications.notify(payout.vendorId, { title: "Payout sent", body: `₹${payout.amount.toLocaleString("en-IN")} has been transferred (UTR ${utr}).`, href: "/vendor/earnings" });
    await this.audit.log(actor.id, "payout.paid", "vendor_payout", id, undefined, { utr });
    return updated;
  }

  /**
   * Approves a vendor's withdrawal request (it then awaits the bank transfer)
   * or rejects it, releasing the earnings so they can be requested again.
   */
  async decidePayout(id: string, input: z.infer<typeof payoutDecisionSchema>, actor: AuthUser) {
    const payout = await this.prisma.vendorPayout.findUnique({ where: { id } });
    if (!payout) throw new NotFoundException({ message: "Payout not found", code: "NOT_FOUND" });
    if (input.approve) {
      if (payout.status !== "REQUESTED") throw new AppError("Only withdrawal requests can be approved.", HttpStatus.CONFLICT, "NOT_REQUESTED");
    } else {
      if (!["REQUESTED", "PENDING"].includes(payout.status)) throw new AppError("Paid payouts can't be rejected.", HttpStatus.CONFLICT, "NOT_OPEN");
      if (!input.note) throw new AppError("Add a reason for the vendor.", HttpStatus.BAD_REQUEST, "NOTE_REQUIRED");
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      const changed = await tx.vendorPayout.updateMany({ where: { id, status: payout.status }, data: { status: input.approve ? "PENDING" : "REJECTED", decisionNote: input.note ?? null, decidedBy: actor.id, decidedAt: new Date() } });
      if (changed.count !== 1) throw new AppError("This payout changed while you were working on it. Refresh and try again.", HttpStatus.CONFLICT, "STALE");
      if (!input.approve) await tx.commissionTransaction.updateMany({ where: { payoutId: id }, data: { settled: false, payoutId: null } });
      return tx.vendorPayout.findUniqueOrThrow({ where: { id } });
    });
    await this.notifications.notify(payout.vendorId, input.approve
      ? { title: "Withdrawal approved", body: `₹${payout.amount.toLocaleString("en-IN")} will be transferred to your bank account.`, href: "/vendor/earnings" }
      : { title: "Withdrawal not approved", body: input.note!, href: "/vendor/earnings" });
    await this.audit.log(actor.id, input.approve ? "payout.approve" : "payout.reject", "vendor_payout", id, { status: payout.status }, input);
    return updated;
  }

  /* ---------- Agent wallet top-ups (bank transfers) ---------- */

  async topUps(query: Record<string, string | undefined>) {
    const { skip, take, ...meta } = page(query);
    const where: Prisma.WalletTopUpWhereInput = query.status ? { status: query.status } : {};
    const [rows, total] = await Promise.all([
      this.prisma.walletTopUp.findMany({ where, orderBy: { createdAt: "desc" }, skip, take, include: { wallet: { include: { user: { select: { email: true, agentProfile: { select: { agencyName: true } } } } } } } }),
      this.prisma.walletTopUp.count({ where }),
    ]);
    return { items: rows.map(({ wallet, ...row }) => ({ ...row, agentId: wallet.userId, agency: wallet.user.agentProfile?.agencyName ?? wallet.user.email, balance: wallet.balance })), total, ...meta };
  }

  /** Approving credits the wallet exactly once (the top-up id is the idempotency key). */
  async decideTopUp(id: string, input: z.infer<typeof topUpDecisionSchema>, actor: AuthUser) {
    const topUp = await this.prisma.walletTopUp.findUnique({ where: { id }, include: { wallet: true } });
    if (!topUp) throw new NotFoundException({ message: "Top-up not found", code: "NOT_FOUND" });
    if (topUp.status !== "PENDING") throw new AppError("This top-up has already been decided.", HttpStatus.CONFLICT, "ALREADY_DECIDED");
    if (input.decision === "REJECTED" && !input.note) throw new AppError("Add a note explaining why it was rejected.", HttpStatus.BAD_REQUEST, "NOTE_REQUIRED");
    await withRetry(() => this.prisma.$transaction(async (tx) => {
      const changed = await tx.walletTopUp.updateMany({ where: { id, status: "PENDING" }, data: { status: input.decision, note: input.note || null, reviewerId: actor.id, reviewedAt: new Date() } });
      if (changed.count !== 1) throw new AppError("This top-up has already been decided.", HttpStatus.CONFLICT, "ALREADY_DECIDED");
      if (input.decision === "APPROVED") await moveMoney(tx, { userId: topUp.wallet.userId, kind: "CREDIT", amount: topUp.amount, reason: "TOP_UP", reference: `Bank transfer ${topUp.utr}`, idempotencyKey: `topup:${topUp.id}` });
    }));
    await this.audit.log(actor.id, `wallet.topup.${input.decision.toLowerCase()}`, "wallet", topUp.walletId, undefined, { topUp: id, ...input });
    await this.notifications.notify(topUp.wallet.userId, input.decision === "APPROVED"
      ? { title: "Wallet topped up", body: `₹${topUp.amount.toLocaleString("en-IN")} added (UTR ${topUp.utr}).`, href: "/agent/wallet" }
      : { title: "Top-up not approved", body: input.note ?? "", href: "/agent/wallet" });
    return this.topUps({});
  }

  /**
   * Pays agents their commission for confirmed bookings into their wallet and
   * marks those commission rows settled, all in one transaction.
   */
  async settleAgentCommissions(agentId: string, actor: AuthUser) {
    const rows = await this.prisma.commissionTransaction.findMany({ where: { party: "AGENT", partyId: agentId, settled: false, booking: { status: "CONFIRMED" } } });
    const amount = rows.reduce((sum, row) => sum + row.amount, 0);
    if (!rows.length || amount <= 0) throw new AppError("There's no commission on confirmed bookings waiting to be paid.", HttpStatus.CONFLICT, "NOTHING_DUE");
    const key = `commission:${agentId}:${rows.map((row) => row.id).sort().join(",").slice(0, 60)}:${rows.length}`;
    await withRetry(() => this.prisma.$transaction(async (tx) => {
      const marked = await tx.commissionTransaction.updateMany({ where: { id: { in: rows.map((row) => row.id) }, settled: false }, data: { settled: true } });
      if (marked.count !== rows.length) throw new AppError("Some of these commissions were just settled. Refresh and try again.", HttpStatus.CONFLICT, "STALE");
      await moveMoney(tx, { userId: agentId, kind: "CREDIT", amount, reason: "COMMISSION", reference: `Commission for ${rows.length} booking${rows.length === 1 ? "" : "s"}`, idempotencyKey: key });
    }));
    await this.audit.log(actor.id, "agent.commission.settle", "agent", agentId, undefined, { amount, bookings: rows.length });
    await this.notifications.notify(agentId, { title: "Commission paid", body: `₹${amount.toLocaleString("en-IN")} added to your wallet.`, href: "/agent/commissions" });
    return { amount, bookings: rows.length };
  }
}

@ApiTags("Admin · Partners & finance")
@ApiBearerAuth()
@Controller("admin")
export class PartnersFinanceController {
  constructor(private readonly partners: PartnersService, private readonly finance: FinanceService) {}

  @RequirePermissions("agents.read") @Get("agents") agents(@Query() query: Record<string, string>) { return this.partners.agents(query); }
  @RequirePermissions("agents.read") @Get("agents/:id") agent(@Param("id") id: string) { return this.partners.agent(id); }
  @RequirePermissions("agents.write") @Post("agents/:id/kyc") agentKyc(@Param("id") id: string, @Body(new ZodPipe(kycDecisionSchema)) body: z.infer<typeof kycDecisionSchema>, @CurrentUser() user: AuthUser) { return this.partners.decideKyc("agent", id, body, user); }
  @RequirePermissions("agents.write") @Post("agents/:id/suspend") suspendAgent(@Param("id") id: string, @CurrentUser() user: AuthUser) { return this.partners.setSuspended("agent", id, true, user); }
  @RequirePermissions("agents.write") @Post("agents/:id/reactivate") reactivateAgent(@Param("id") id: string, @CurrentUser() user: AuthUser) { return this.partners.setSuspended("agent", id, false, user); }
  @RequirePermissions("agents.write") @Post("agents/:id/margin") margin(@Param("id") id: string, @Body(new ZodPipe(marginSchema)) body: z.infer<typeof marginSchema>, @CurrentUser() user: AuthUser) { return this.partners.setAgentMargin(id, body.percent, user); }

  @RequirePermissions("vendors.read") @Get("vendors") vendors(@Query() query: Record<string, string>) { return this.partners.vendors(query); }
  @RequirePermissions("vendors.read") @Get("vendors/:id") vendor(@Param("id") id: string) { return this.partners.vendor(id); }
  @RequirePermissions("vendors.write") @Post("vendors/:id/kyc") vendorKyc(@Param("id") id: string, @Body(new ZodPipe(kycDecisionSchema)) body: z.infer<typeof kycDecisionSchema>, @CurrentUser() user: AuthUser) { return this.partners.decideKyc("vendor", id, body, user); }
  @RequirePermissions("vendors.write") @Post("vendors/:id/suspend") suspendVendor(@Param("id") id: string, @CurrentUser() user: AuthUser) { return this.partners.setSuspended("vendor", id, true, user); }
  @RequirePermissions("vendors.write") @Post("vendors/:id/reactivate") reactivateVendor(@Param("id") id: string, @CurrentUser() user: AuthUser) { return this.partners.setSuspended("vendor", id, false, user); }
  @RequirePermissions("payments.write") @Post("vendors/:id/commission") vendorCommission(@Param("id") id: string, @Body(new ZodPipe(marginSchema)) body: z.infer<typeof marginSchema>, @CurrentUser() user: AuthUser) { return this.partners.setVendorCommission(id, body.percent, user); }
  @RequirePermissions("agents.read", "vendors.read") @Get("kyc-documents/:id") document(@Param("id") id: string, @Res({ passthrough: true }) response: Response) { return this.partners.document(id, response); }

  @RequirePermissions("payments.read") @Get("finance/payments") payments(@Query() query: Record<string, string>) { return this.finance.payments(query); }
  @RequirePermissions("payments.read") @Get("finance/refunds") refunds(@Query() query: Record<string, string>) { return this.finance.refunds(query); }
  @RequirePermissions("payments.read") @Get("finance/wallets") wallets(@Query() query: Record<string, string>) { return this.finance.wallets(query); }
  @RequirePermissions("payments.read") @Get("finance/ledger") ledger(@Query() query: Record<string, string>) { return this.finance.ledger(query); }
  @RequirePermissions("payments.write") @Post("finance/wallets/:id/adjust") adjust(@Param("id") id: string, @Body(new ZodPipe(walletAdjustSchema)) body: z.infer<typeof walletAdjustSchema>, @CurrentUser() user: AuthUser) { return this.finance.adjustWallet(id, body, user); }
  @RequirePermissions("payments.read") @Get("finance/commissions") commissions(@Query() query: Record<string, string>) { return this.finance.commissions(query); }
  @RequirePermissions("payments.read") @Get("finance/payouts") payouts(@Query() query: Record<string, string>) { return this.finance.payouts(query); }
  @RequirePermissions("payments.write") @Post("finance/payouts") createPayout(@Body(new ZodPipe(payoutCreateSchema)) body: z.infer<typeof payoutCreateSchema>, @CurrentUser() user: AuthUser) { return this.finance.createPayout(body, user); }
  @RequirePermissions("payments.read") @Get("finance/top-ups") topUps(@Query() query: Record<string, string>) { return this.finance.topUps(query); }
  @RequirePermissions("payments.write") @Post("finance/top-ups/:id") decideTopUp(@Param("id") id: string, @Body(new ZodPipe(topUpDecisionSchema)) body: z.infer<typeof topUpDecisionSchema>, @CurrentUser() user: AuthUser) { return this.finance.decideTopUp(id, body, user); }
  @RequirePermissions("payments.write") @Post("agents/:id/settle-commission") settle(@Param("id") id: string, @CurrentUser() user: AuthUser) { return this.finance.settleAgentCommissions(id, user); }
  @RequirePermissions("payments.write") @Post("finance/payouts/:id/decision") decidePayout(@Param("id") id: string, @Body(new ZodPipe(payoutDecisionSchema)) body: z.infer<typeof payoutDecisionSchema>, @CurrentUser() user: AuthUser) { return this.finance.decidePayout(id, body, user); }
  @RequirePermissions("payments.write") @Post("finance/payouts/:id/paid") paid(@Param("id") id: string, @Body(new ZodPipe(payoutPaidSchema)) body: z.infer<typeof payoutPaidSchema>, @CurrentUser() user: AuthUser) { return this.finance.markPayoutPaid(id, body.utr, user); }
}

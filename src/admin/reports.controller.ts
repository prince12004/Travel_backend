import { BadRequestException, Controller, Get, Param, Query, Res } from "@nestjs/common";
import { ApiBearerAuth, ApiTags } from "@nestjs/swagger";
import ExcelJS from "exceljs";
import type { Response } from "express";
import { CurrentUser, RequirePermissions, type AuthUser } from "../common/http";
import { tablePdf } from "../documents/documents.service";
import { PrismaService } from "../prisma/prisma.service";
import { dateRange } from "./dashboard.controller";

export interface Column {
  key: string;
  label: string;
}

const csvCell = (value: unknown) => {
  const text = value === null || value === undefined ? "" : value instanceof Date ? value.toISOString() : String(value);
  // Neutralise spreadsheet formulas (CSV injection) and quote when needed.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** Sends rows as JSON, CSV, XLSX or PDF. */
export async function sendTable(response: Response, format: string | undefined, name: string, columns: Column[], rows: Record<string, unknown>[]) {
  const stamp = new Date().toISOString().slice(0, 10);
  if (format === "csv") {
    response.setHeader("Content-Type", "text/csv; charset=utf-8");
    response.setHeader("Content-Disposition", `attachment; filename="${name}-${stamp}.csv"`);
    response.send([columns.map((column) => csvCell(column.label)).join(","), ...rows.map((row) => columns.map((column) => csvCell(row[column.key])).join(","))].join("\n"));
    return;
  }
  if (format === "xlsx") {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet(name);
    sheet.columns = columns.map((column) => ({ header: column.label, key: column.key, width: Math.min(40, Math.max(12, column.label.length + 4)) }));
    sheet.getRow(1).font = { bold: true };
    for (const row of rows) sheet.addRow(Object.fromEntries(columns.map((column) => [column.key, row[column.key] instanceof Date ? (row[column.key] as Date).toISOString() : row[column.key]])));
    response.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    response.setHeader("Content-Disposition", `attachment; filename="${name}-${stamp}.xlsx"`);
    response.send(Buffer.from(await workbook.xlsx.writeBuffer()));
    return;
  }
  if (format === "pdf") {
    const title = name.replace(/[-_]+/g, " ").replace(/^\w/, (letter) => letter.toUpperCase());
    const pdf = await tablePdf(title, `${rows.length} row${rows.length === 1 ? "" : "s"} · generated ${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}`, columns, rows);
    response.setHeader("Content-Type", "application/pdf");
    response.setHeader("Content-Disposition", `attachment; filename="${name}-${stamp}.pdf"`);
    response.send(pdf);
    return;
  }
  response.json({ columns, rows });
}

const n = (value: unknown) => Number(value ?? 0);

/** Each report reads the database directly for the requested date range. */
@ApiTags("Admin · Reports")
@ApiBearerAuth()
@RequirePermissions("reports.read")
@Controller("admin/reports")
export class ReportsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get(":type")
  async report(@Param("type") type: string, @Query() query: { from?: string; to?: string; format?: string }, @Res() response: Response, @CurrentUser() user: AuthUser) {
    if (query.format && query.format !== "json" && !user.permissions.includes("reports.export")) throw new BadRequestException({ message: "You don't have permission to export reports.", code: "FORBIDDEN" });
    const { from, toExclusive } = dateRange(query, 90);
    const range = { gte: from, lt: toExclusive };
    let columns: Column[];
    let rows: Record<string, unknown>[];

    switch (type) {
      case "bookings": {
        columns = [{ key: "reference", label: "Reference" }, { key: "createdAt", label: "Booked on" }, { key: "category", label: "Category" }, { key: "channel", label: "Channel" }, { key: "status", label: "Status" }, { key: "title", label: "Booking" }, { key: "contactName", label: "Customer" }, { key: "contactEmail", label: "Email" }, { key: "travelStart", label: "Travel from" }, { key: "totalAmount", label: "Total (₹)" }];
        rows = await this.prisma.booking.findMany({ where: { createdAt: range }, orderBy: { createdAt: "desc" }, take: 50_000 });
        break;
      }
      case "revenue": {
        columns = [{ key: "day", label: "Date" }, { key: "payments", label: "Payments" }, { key: "collected", label: "Collected (₹)" }, { key: "refunded", label: "Refunded (₹)" }, { key: "net", label: "Net (₹)" }, { key: "platformCommission", label: "Platform commission (₹)" }];
        const DAY = 86_400_000;
        const days = new Map<string, { day: string; payments: number; collected: number; refunded: number; net: number; platformCommission: number }>();
        for (let cursor = from.getTime(); cursor < toExclusive.getTime(); cursor += DAY) { const day = new Date(cursor).toISOString().slice(0, 10); days.set(day, { day, payments: 0, collected: 0, refunded: 0, net: 0, platformCommission: 0 }); }
        const at = (date: Date) => days.get(date.toISOString().slice(0, 10));
        const [payments, refunds, commissions] = await Promise.all([
          this.prisma.payment.findMany({ where: { status: { in: ["CAPTURED", "REFUNDED"] }, updatedAt: range }, select: { amount: true, updatedAt: true } }),
          this.prisma.refund.findMany({ where: { status: "PROCESSED", createdAt: range }, select: { amount: true, createdAt: true } }),
          this.prisma.commissionTransaction.findMany({ where: { party: "PLATFORM", createdAt: range }, select: { amount: true, createdAt: true } }),
        ]);
        for (const payment of payments) { const row = at(payment.updatedAt); if (row) { row.payments += 1; row.collected += payment.amount; } }
        for (const refund of refunds) { const row = at(refund.createdAt); if (row) row.refunded += refund.amount; }
        for (const commission of commissions) { const row = at(commission.createdAt); if (row) row.platformCommission += commission.amount; }
        rows = [...days.values()].map((row) => ({ ...row, net: row.collected - row.refunded }));
        break;
      }
      case "customers": {
        columns = [{ key: "name", label: "Name" }, { key: "email", label: "Email" }, { key: "mobile", label: "Mobile" }, { key: "status", label: "Status" }, { key: "createdAt", label: "Joined" }, { key: "bookings", label: "Bookings" }, { key: "spend", label: "Paid bookings value (₹)" }];
        const users = await this.prisma.user.findMany({ where: { createdAt: range, roles: { some: { role: { key: "customer" } } } }, include: { profile: true, bookings: { select: { status: true, totalAmount: true } } }, take: 50_000 });
        rows = users.map((row) => ({ name: row.profile?.name, email: row.email, mobile: row.mobile, status: row.status, createdAt: row.createdAt, bookings: row.bookings.length, spend: row.bookings.filter((booking) => ["PAID", "SUPPLIER_PENDING", "CONFIRMED"].includes(booking.status)).reduce((sum, booking) => sum + booking.totalAmount, 0) }));
        break;
      }
      case "agents": {
        columns = [{ key: "agencyName", label: "Agency" }, { key: "ownerName", label: "Owner" }, { key: "kycStatus", label: "KYC" }, { key: "suspended", label: "Suspended" }, { key: "bookings", label: "Bookings" }, { key: "sales", label: "Sales (₹)" }, { key: "commission", label: "Commission (₹)" }];
        const agents = await this.prisma.agentProfile.findMany({ include: { user: { select: { email: true } } } });
        rows = await Promise.all(agents.map(async (agent) => {
          const [sales, commission] = await Promise.all([
            this.prisma.booking.aggregate({ where: { agentId: agent.userId, createdAt: range }, _count: true, _sum: { totalAmount: true } }),
            this.prisma.commissionTransaction.aggregate({ where: { party: "AGENT", partyId: agent.userId, createdAt: range }, _sum: { amount: true } }),
          ]);
          return { agencyName: agent.agencyName, ownerName: agent.ownerName, kycStatus: agent.kycStatus, suspended: agent.suspended, bookings: sales._count, sales: n(sales._sum.totalAmount), commission: n(commission._sum.amount) };
        }));
        break;
      }
      case "vendors": {
        columns = [{ key: "businessName", label: "Vendor" }, { key: "type", label: "Type" }, { key: "kycStatus", label: "KYC" }, { key: "listings", label: "Listings" }, { key: "earnings", label: "Earnings (₹)" }, { key: "unsettled", label: "Unsettled (₹)" }, { key: "paidOut", label: "Paid out (₹)" }];
        const vendors = await this.prisma.vendorProfile.findMany({ include: { vendorType: true, _count: { select: { properties: true, vehicles: true } } } });
        rows = await Promise.all(vendors.map(async (vendor) => {
          const [earned, unsettled, paid] = await Promise.all([
            this.prisma.commissionTransaction.aggregate({ where: { party: "VENDOR", partyId: vendor.userId, createdAt: range }, _sum: { amount: true } }),
            this.prisma.commissionTransaction.aggregate({ where: { party: "VENDOR", partyId: vendor.userId, settled: false }, _sum: { amount: true } }),
            this.prisma.vendorPayout.aggregate({ where: { vendorId: vendor.userId, status: "PAID" }, _sum: { amount: true } }),
          ]);
          return { businessName: vendor.businessName, type: vendor.vendorType.name, kycStatus: vendor.kycStatus, listings: vendor._count.properties + vendor._count.vehicles, earnings: n(earned._sum.amount), unsettled: n(unsettled._sum.amount), paidOut: n(paid._sum.amount) };
        }));
        break;
      }
      case "destinations": {
        columns = [{ key: "name", label: "Destination" }, { key: "bookings", label: "Bookings" }, { key: "value", label: "Booking value (₹)" }, { key: "leads", label: "Enquiries" }];
        const totals = new Map<string, { bookings: number; value: number }>();
        for (const booking of await this.prisma.booking.findMany({ where: { createdAt: range }, select: { destinationSlugs: true, totalAmount: true } })) {
          for (const slug of booking.destinationSlugs) { const current = totals.get(slug) ?? { bookings: 0, value: 0 }; totals.set(slug, { bookings: current.bookings + 1, value: current.value + booking.totalAmount }); }
        }
        const data = [...totals].map(([slug, total]) => ({ slug, ...total }));
        const destinations = await this.prisma.destination.findMany({ select: { slug: true, name: true } });
        const leads = await this.prisma.lead.findMany({ where: { createdAt: range }, select: { topic: true, details: true } });
        rows = destinations.map((destination) => {
          const match = data.find((row) => row.slug === destination.slug);
          const leadCount = leads.filter((lead) => lead.topic === destination.name || (lead.details as Record<string, unknown> | null)?.destination === destination.name).length;
          return { name: destination.name, bookings: n(match?.bookings), value: n(match?.value), leads: leadCount };
        }).sort((a, b) => b.bookings - a.bookings || b.leads - a.leads);
        break;
      }
      case "leads": {
        columns = [{ key: "reference", label: "Reference" }, { key: "createdAt", label: "Created" }, { key: "type", label: "Type" }, { key: "status", label: "Status" }, { key: "source", label: "Source" }, { key: "name", label: "Name" }, { key: "mobile", label: "Mobile" }, { key: "email", label: "Email" }];
        rows = await this.prisma.lead.findMany({ where: { createdAt: range }, orderBy: { createdAt: "desc" }, take: 50_000 });
        break;
      }
      case "payments": {
        columns = [{ key: "createdAt", label: "Created" }, { key: "booking", label: "Booking" }, { key: "provider", label: "Provider" }, { key: "providerOrderId", label: "Order id" }, { key: "providerPaymentId", label: "Payment id" }, { key: "status", label: "Status" }, { key: "amount", label: "Amount (₹)" }, { key: "failureReason", label: "Failure" }];
        const payments = await this.prisma.payment.findMany({ where: { createdAt: range }, include: { booking: { select: { reference: true } } }, orderBy: { createdAt: "desc" }, take: 50_000 });
        rows = payments.map((row) => ({ ...row, booking: row.booking.reference }));
        break;
      }
      case "refunds": {
        columns = [{ key: "createdAt", label: "Created" }, { key: "booking", label: "Booking" }, { key: "amount", label: "Amount (₹)" }, { key: "status", label: "Status" }, { key: "providerRefundId", label: "Refund reference" }];
        const refunds = await this.prisma.refund.findMany({ where: { createdAt: range }, include: { payment: { include: { booking: { select: { reference: true } } } } }, orderBy: { createdAt: "desc" } });
        rows = refunds.map((row) => ({ ...row, booking: row.payment.booking.reference }));
        break;
      }
      case "commissions": {
        columns = [{ key: "createdAt", label: "Created" }, { key: "booking", label: "Booking" }, { key: "party", label: "Party" }, { key: "partyId", label: "Party id" }, { key: "amount", label: "Amount (₹)" }, { key: "settled", label: "Settled" }];
        const commissions = await this.prisma.commissionTransaction.findMany({ where: { createdAt: range }, include: { booking: { select: { reference: true } } }, orderBy: { createdAt: "desc" } });
        rows = commissions.map((row) => ({ ...row, booking: row.booking.reference }));
        break;
      }
      default:
        throw new BadRequestException({ message: "Unknown report", code: "NOT_FOUND" });
    }
    await sendTable(response, query.format, `${type}-report`, columns, rows);
  }
}

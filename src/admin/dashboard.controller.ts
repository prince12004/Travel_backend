import { Controller, Get, Query } from "@nestjs/common";
import { ApiBearerAuth, ApiTags } from "@nestjs/swagger";
import { RequirePermissions } from "../common/http";
import { PrismaService } from "../prisma/prisma.service";

const DAY = 86_400_000;

/** Parses ?from=&to= (inclusive dates). Defaults to the last 30 days. */
export function dateRange(query: { from?: string; to?: string }, defaultDays = 30) {
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  const to = query.to && iso.test(query.to) ? new Date(`${query.to}T00:00:00Z`) : new Date(Math.floor(Date.now() / DAY) * DAY);
  const from = query.from && iso.test(query.from) ? new Date(`${query.from}T00:00:00Z`) : new Date(to.getTime() - (defaultDays - 1) * DAY);
  return { from, toExclusive: new Date(to.getTime() + DAY), label: `${from.toISOString().slice(0, 10)} to ${to.toISOString().slice(0, 10)}` };
}

const toNumber = (value: unknown) => Number(value ?? 0);

@ApiTags("Admin · Dashboard")
@ApiBearerAuth()
@RequirePermissions("dashboard.read")
@Controller("admin/dashboard")
export class DashboardController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async summary(@Query() query: { from?: string; to?: string }) {
    const { from, toExclusive } = dateRange(query);
    const inRange = { gte: from, lt: toExclusive };
    const role = (key: string) => this.prisma.user.count({ where: { roles: { some: { role: { key } } } } });

    const [customers, agents, vendors, pendingKyc, bookingsByStatus, revenue, refunds, pendingPayments, leads, convertedLeads, vendorPayoutsPaid, vendorPayoutsPending, agentCommissions, channelSplit] = await Promise.all([
      role("customer"),
      role("agent"),
      role("vendor"),
      this.prisma.kycSubmission.count({ where: { status: { in: ["SUBMITTED", "UNDER_REVIEW"] } } }),
      this.prisma.booking.groupBy({ by: ["status"], where: { createdAt: inRange }, _count: true, _sum: { totalAmount: true } }),
      this.prisma.payment.aggregate({ where: { status: "CAPTURED", updatedAt: inRange }, _sum: { amount: true } }),
      this.prisma.refund.aggregate({ where: { status: "PROCESSED", createdAt: inRange }, _sum: { amount: true } }),
      this.prisma.booking.aggregate({ where: { status: "PENDING_PAYMENT" }, _sum: { totalAmount: true }, _count: true }),
      this.prisma.lead.count({ where: { createdAt: inRange } }),
      this.prisma.lead.count({ where: { createdAt: inRange, status: "CONVERTED" } }),
      this.prisma.vendorPayout.aggregate({ where: { status: "PAID" }, _sum: { amount: true } }),
      this.prisma.commissionTransaction.aggregate({ where: { party: "VENDOR", settled: false }, _sum: { amount: true } }),
      this.prisma.commissionTransaction.aggregate({ where: { party: "AGENT", createdAt: inRange }, _sum: { amount: true } }),
      this.prisma.booking.groupBy({ by: ["channel"], where: { createdAt: inRange }, _count: true, _sum: { totalAmount: true } }),
    ]);

    const statusCount = (statuses: string[]) => bookingsByStatus.filter((row) => statuses.includes(row.status)).reduce((sum, row) => sum + row._count, 0);
    const totalBookings = bookingsByStatus.reduce((sum, row) => sum + row._count, 0);

    // Series and rankings are grouped here rather than in the database. Only the
    // fields needed are loaded; move to aggregation pipelines if volumes grow large.
    const lastDay = new Date(toExclusive.getTime() - DAY);
    const firstMonth = new Date(Date.UTC(lastDay.getUTCFullYear(), lastDay.getUTCMonth() - 11, 1));
    const afterLastMonth = new Date(Date.UTC(lastDay.getUTCFullYear(), lastDay.getUTCMonth() + 1, 1));
    const [captured, bookingRows] = await Promise.all([
      this.prisma.payment.findMany({ where: { status: "CAPTURED", updatedAt: { gte: firstMonth, lt: afterLastMonth } }, select: { amount: true, updatedAt: true } }),
      this.prisma.booking.findMany({
        where: { createdAt: { gte: firstMonth < from ? firstMonth : from, lt: afterLastMonth > toExclusive ? afterLastMonth : toExclusive } },
        select: { createdAt: true, totalAmount: true, destinationSlugs: true, items: { where: { kind: "package" }, select: { label: true } } },
      }),
    ]);
    const monthKey = (date: Date) => date.toISOString().slice(0, 7);
    const dayKey = (date: Date) => date.toISOString().slice(0, 10);

    // Monthly revenue for the 12 months to the end of the range, from captured payments.
    const monthly = Array.from({ length: 12 }, (_, index) => ({ month: monthKey(new Date(Date.UTC(firstMonth.getUTCFullYear(), firstMonth.getUTCMonth() + index, 1))), revenue: 0, bookings: 0 }));
    const monthIndex = new Map(monthly.map((row, index) => [row.month, index]));
    for (const payment of captured) { const index = monthIndex.get(monthKey(payment.updatedAt)); if (index !== undefined) monthly[index].revenue += payment.amount; }
    for (const booking of bookingRows) { const index = monthIndex.get(monthKey(booking.createdAt)); if (index !== undefined) monthly[index].bookings += 1; }

    const daily: { day: string; bookings: number; value: number }[] = [];
    for (let cursor = from.getTime(); cursor < toExclusive.getTime(); cursor += DAY) daily.push({ day: dayKey(new Date(cursor)), bookings: 0, value: 0 });
    const dayIndex = new Map(daily.map((row, index) => [row.day, index]));
    const inPeriod = bookingRows.filter((booking) => booking.createdAt >= from && booking.createdAt < toExclusive);
    const destinationTotals = new Map<string, { bookings: number; value: number }>();
    const packageTotals = new Map<string, number>();
    for (const booking of inPeriod) {
      const index = dayIndex.get(dayKey(booking.createdAt));
      if (index !== undefined) { daily[index].bookings += 1; daily[index].value += booking.totalAmount; }
      for (const slug of booking.destinationSlugs) {
        const current = destinationTotals.get(slug) ?? { bookings: 0, value: 0 };
        destinationTotals.set(slug, { bookings: current.bookings + 1, value: current.value + booking.totalAmount });
      }
      for (const item of booking.items) packageTotals.set(item.label, (packageTotals.get(item.label) ?? 0) + 1);
    }
    const destinations = [...destinationTotals].map(([slug, totals]) => ({ slug, ...totals })).sort((a, b) => b.bookings - a.bookings).slice(0, 8);
    const packages = [...packageTotals].map(([label, bookings]) => ({ label, bookings })).sort((a, b) => b.bookings - a.bookings).slice(0, 8);

    const [recentBookings, recentLeads, activity, dueFollowUps] = await Promise.all([
      this.prisma.booking.findMany({ orderBy: { createdAt: "desc" }, take: 6, select: { reference: true, title: true, status: true, totalAmount: true, createdAt: true, contactName: true } }),
      this.prisma.lead.findMany({ orderBy: { createdAt: "desc" }, take: 6, select: { id: true, reference: true, name: true, type: true, status: true, createdAt: true } }),
      this.prisma.auditLog.findMany({ orderBy: { createdAt: "desc" }, take: 8, include: { actor: { select: { email: true, profile: { select: { name: true } } } } } }),
      this.prisma.followUpActivity.count({ where: { doneAt: null, dueAt: { lte: new Date() } } }),
    ]);

    const destinationNames = new Map((await this.prisma.destination.findMany({ where: { slug: { in: destinations.map((row) => row.slug) } }, select: { slug: true, name: true } })).map((row) => [row.slug, row.name]));

    return {
      range: { from: from.toISOString().slice(0, 10), to: new Date(toExclusive.getTime() - DAY).toISOString().slice(0, 10) },
      totals: {
        customers, agents, vendors, pendingKyc, bookings: totalBookings,
        pendingBookings: statusCount(["PENDING_PAYMENT", "PAID", "SUPPLIER_PENDING"]),
        confirmedBookings: statusCount(["CONFIRMED"]),
        cancelledBookings: statusCount(["CANCELLED", "REFUND_PENDING", "REFUNDED"]),
        revenue: toNumber(revenue._sum.amount) - toNumber(refunds._sum.amount),
        grossRevenue: toNumber(revenue._sum.amount),
        refunds: toNumber(refunds._sum.amount),
        pendingPayments: toNumber(pendingPayments._sum.totalAmount),
        pendingPaymentCount: pendingPayments._count,
        leads, convertedLeads, leadConversion: leads ? convertedLeads / leads : 0,
        vendorPayoutsPaid: toNumber(vendorPayoutsPaid._sum.amount),
        vendorPayoutsPending: toNumber(vendorPayoutsPending._sum.amount),
        agentCommissions: toNumber(agentCommissions._sum.amount),
        dueFollowUps,
      },
      bookingStatus: bookingsByStatus.map((row) => ({ status: row.status, count: row._count, value: toNumber(row._sum.totalAmount) })),
      channel: channelSplit.map((row) => ({ channel: row.channel, count: row._count, value: toNumber(row._sum.totalAmount) })),
      monthly,
      daily,
      destinations: destinations.map((row) => ({ ...row, name: destinationNames.get(row.slug) ?? row.slug })),
      packages,
      recentBookings,
      recentLeads,
      activity: activity.map((row) => ({ id: row.id, action: row.action, entity: row.entity, entityId: row.entityId, at: row.createdAt, by: row.actor?.profile?.name ?? row.actor?.email ?? "System" })),
    };
  }
}


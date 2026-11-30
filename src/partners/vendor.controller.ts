import { Body, Controller, Get, HttpCode, HttpStatus, Injectable, NotFoundException, Param, Post, Put, Query, Res, UploadedFile, UseInterceptors } from "@nestjs/common";
import type { Response } from "express";
import { tablePdf } from "../documents/documents.service";
import { FileInterceptor } from "@nestjs/platform-express";
import { ApiBearerAuth, ApiTags } from "@nestjs/swagger";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { availabilitySchema, CatalogAdminService, propertySchema } from "../admin/catalog.controller";
import { AuditService, StorageService } from "../admin/support";
import { AppError, CurrentUser, ZodPipe, type AuthUser } from "../common/http";
import { NotificationsService } from "../notifications/notifications.service";
import { PrismaService } from "../prisma/prisma.service";
import { loadVendor, page } from "./common";

const slug = z.string().trim().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Use lowercase letters, numbers and hyphens").max(80);
const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2027-01-15");
const vehicleSchema = z.object({
  name: z.string().trim().min(2).max(120),
  code: slug,
  categoryId: z.string().uuid("Choose a vehicle category"),
  examples: z.string().trim().min(2).max(160),
  seats: z.number().int().min(1).max(80),
  luggage: z.number().int().min(0).max(80),
  features: z.array(z.string().trim().min(1).max(80)).max(20),
  images: z.array(z.string().trim().max(500).refine((value) => value.startsWith("/") || /^https?:\/\//.test(value), "Use an uploaded image")).min(1, "Add at least one photo").max(12),
  pricing: z.object({ perDay: z.number().int().min(0), driverAllowancePerDay: z.number().int().min(0), perKm: z.number().int().min(0), minKmPerDay: z.number().int().min(0) }),
});
const closedSchema = z.object({ from: isoDay, to: isoDay, closed: z.boolean() }).refine((value) => value.to >= value.from, "End date must be after start date");
const day = (value: string) => new Date(`${value}T00:00:00Z`);

/** What a vendor may edit: everything except ownership, ratings and SEO, which stay with the platform. */
const vendorPropertySchema = propertySchema.omit({ vendorId: true, seoTitle: true, seoDescription: true, seoNoindex: true });

@Injectable()
export class VendorService {
  constructor(private readonly prisma: PrismaService, private readonly catalog: CatalogAdminService, private readonly notifications: NotificationsService, private readonly audit: AuditService, private readonly storage: StorageService) {}

  /** Checks the caller is a vendor, then that the listing is theirs (404 otherwise, so ids don't leak). */
  private async ownProperty(vendorId: string, id: string) {
    await loadVendor(this.prisma, vendorId, false);
    const property = await this.prisma.property.findFirst({ where: { id, vendorId } });
    if (!property) throw new NotFoundException({ message: "Listing not found", code: "NOT_FOUND" });
    return property;
  }

  async dashboard(vendorId: string) {
    const vendor = await loadVendor(this.prisma, vendorId, false);
    const [listings, vehicles, reservations, earnings, paid] = await Promise.all([
      this.prisma.property.groupBy({ by: ["status"], where: { vendorId }, _count: true }),
      this.prisma.vehicle.groupBy({ by: ["status"], where: { vendorId }, _count: true }),
      this.prisma.vendorReservation.groupBy({ by: ["status"], where: { vendorId }, _count: true }),
      this.prisma.commissionTransaction.groupBy({ by: ["settled"], where: { party: "VENDOR", partyId: vendorId }, _sum: { amount: true } }),
      this.prisma.vendorPayout.aggregate({ where: { vendorId, status: "PAID" }, _sum: { amount: true } }),
    ]);
    return {
      kycStatus: vendor.kycStatus,
      listings: listings.map((row) => ({ status: row.status, count: row._count })),
      vehicles: vehicles.map((row) => ({ status: row.status, count: row._count })),
      reservations: reservations.map((row) => ({ status: row.status, count: row._count })),
      earnings: { unsettled: earnings.find((row) => !row.settled)?._sum.amount ?? 0, settled: earnings.find((row) => row.settled)?._sum.amount ?? 0, paidOut: paid._sum.amount ?? 0 },
    };
  }

  /** Listing photos. Public files (they're shown on the website); type checked from the bytes. */
  async upload(vendorId: string, file: Express.Multer.File | undefined) {
    await loadVendor(this.prisma, vendorId);
    const saved = await this.storage.saveImage(file?.buffer as Buffer);
    return { url: saved.url };
  }

  /** Choices for the listing form. */
  async options() {
    const [destinations, cities, amenities, categories] = await Promise.all([
      this.prisma.destination.findMany({ where: { status: "PUBLISHED" }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
      this.prisma.city.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } }),
      this.prisma.amenity.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } }),
      this.catalog.categoryOptions("stay"),
    ]);
    const option = (rows: { id: string; name: string }[]) => rows.map((row) => ({ value: row.id, label: row.name }));
    return { destinations: option(destinations), cities: option(cities), amenities: option(amenities), categories: option(categories.filter((row) => row.active)) };
  }

  async properties(vendorId: string) {
    await loadVendor(this.prisma, vendorId, false);
    return (await this.catalog.properties({ vendorId, pageSize: "100" })).items;
  }

  async property(vendorId: string, id: string) {
    await this.ownProperty(vendorId, id);
    const { vendorId: _owner, rating: _rating, reviewCount: _reviews, seoTitle: _title, seoDescription: _description, seoNoindex: _noindex, ...form } = await this.catalog.property(id);
    const decision = await this.prisma.notification.findFirst({ where: { userId: vendorId, href: `/vendor/listings/${id}` }, orderBy: { createdAt: "desc" }, select: { title: true, body: true, createdAt: true } });
    return { ...form, lastDecision: decision };
  }

  /**
   * Creates or updates the vendor's own listing. New listings, and rejected ones
   * the vendor fixes, go to Pending Approval. Live listings stay live and staff
   * are told about the edit.
   */
  async saveProperty(vendorId: string, id: string | null, input: z.infer<typeof vendorPropertySchema>, actor: AuthUser) {
    await loadVendor(this.prisma, vendorId);
    const current = id ? await this.ownProperty(vendorId, id) : null;
    const existing = id ? await this.catalog.property(id) : null;
    const saved = await this.catalog.saveProperty(id, { ...input, vendorId, seoTitle: existing?.seoTitle ?? "", seoDescription: existing?.seoDescription ?? "", seoNoindex: existing?.seoNoindex ?? false }, actor);
    if (current && ["REJECTED", "DRAFT"].includes(current.status)) await this.prisma.property.update({ where: { id: current.id }, data: { status: "PENDING_APPROVAL" } });
    const review = !current || current.status !== "PUBLISHED";
    await this.notifications.notifyStaff("catalog.approve", { title: review ? "Listing to review" : "Live listing edited by vendor", body: input.name, href: `/admin/properties/${saved.id}` });
    return this.property(vendorId, saved.id);
  }

  async availability(vendorId: string, id: string, month: string) {
    await this.ownProperty(vendorId, id);
    return this.catalog.availability(id, month);
  }

  async setAvailability(vendorId: string, id: string, input: z.infer<typeof availabilitySchema>, actor: AuthUser) {
    await loadVendor(this.prisma, vendorId);
    await this.ownProperty(vendorId, id);
    return this.catalog.setAvailability(id, input, actor);
  }

  /* ---------- Vehicles (transport vendors) ---------- */

  private async ownVehicle(vendorId: string, id: string) {
    await loadVendor(this.prisma, vendorId, false);
    const vehicle = await this.prisma.vehicle.findFirst({ where: { id, vendorId }, include: { pricing: true, images: { orderBy: { sortOrder: "asc" } }, category: true } });
    if (!vehicle) throw new NotFoundException({ message: "Vehicle not found", code: "NOT_FOUND" });
    return vehicle;
  }

  private vehicleView(vehicle: Awaited<ReturnType<VendorService["ownVehicle"]>>) {
    return { id: vehicle.id, name: vehicle.name, code: vehicle.code, categoryId: vehicle.categoryId, category: vehicle.category.name, examples: vehicle.examples, seats: vehicle.seats, luggage: vehicle.luggage, features: vehicle.features, status: vehicle.status, images: vehicle.images.map((image) => image.url), pricing: vehicle.pricing ? { perDay: vehicle.pricing.perDay, driverAllowancePerDay: vehicle.pricing.driverAllowancePerDay, perKm: vehicle.pricing.perKm, minKmPerDay: vehicle.pricing.minKmPerDay } : null };
  }

  async vehicleOptions() {
    const categories = await this.prisma.vehicleCategory.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } });
    return { categories: categories.map((category) => ({ value: category.id, label: category.name })) };
  }

  async vehicles(vendorId: string) {
    await loadVendor(this.prisma, vendorId, false);
    const rows = await this.prisma.vehicle.findMany({ where: { vendorId }, include: { pricing: true, category: true, images: { orderBy: { sortOrder: "asc" }, take: 1 } }, orderBy: { name: "asc" } });
    return rows.map((row) => ({ id: row.id, name: row.name, code: row.code, category: row.category.name, seats: row.seats, status: row.status, perDay: row.pricing?.perDay ?? null, image: row.images[0]?.url ?? null }));
  }

  async vehicle(vendorId: string, id: string) {
    const vehicle = await this.ownVehicle(vendorId, id);
    const decision = await this.prisma.notification.findFirst({ where: { userId: vendorId, href: `/vendor/vehicles/${id}` }, orderBy: { createdAt: "desc" }, select: { title: true, body: true, createdAt: true } });
    return { ...this.vehicleView(vehicle), lastDecision: decision };
  }

  /**
   * New vehicles, and rejected ones the vendor fixes, go to Pending Approval;
   * live ones stay live and staff are told about the edit.
   */
  async saveVehicle(vendorId: string, id: string | null, input: z.infer<typeof vehicleSchema>, actor: AuthUser) {
    await loadVendor(this.prisma, vendorId);
    const current = id ? await this.ownVehicle(vendorId, id) : null;
    const data = { name: input.name, code: input.code, categoryId: input.categoryId, examples: input.examples, seats: input.seats, luggage: input.luggage, features: input.features };
    const status = !current || ["REJECTED", "DRAFT"].includes(current.status) ? "PENDING_APPROVAL" : current.status;
    let saved;
    try {
      saved = await this.prisma.$transaction(async (tx) => {
        const row = current
          ? await tx.vehicle.update({ where: { id: current.id }, data: { ...data, status } })
          : await tx.vehicle.create({ data: { ...data, vendorId, status } });
        await tx.vehiclePricing.upsert({ where: { vehicleId: row.id }, update: input.pricing, create: { ...input.pricing, vehicleId: row.id } });
        await tx.vehicleImage.deleteMany({ where: { vehicleId: row.id } });
        await tx.vehicleImage.createMany({ data: input.images.map((url, sortOrder) => ({ vehicleId: row.id, url, sortOrder })) });
        return row;
      });
    } catch (error) {
      if ((error as { code?: string }).code === "P2002") throw new AppError("Another vehicle already uses that code. Choose a different one.", HttpStatus.CONFLICT, "DUPLICATE");
      throw error;
    }
    await this.audit.log(actor.id, current ? "vehicle.update" : "vehicle.create", "vehicle", saved.id, undefined, { name: input.name });
    await this.notifications.notifyStaff("catalog.approve", { title: status === "PENDING_APPROVAL" ? "Vehicle to review" : "Live vehicle edited by vendor", body: input.name, href: `/admin/content/vehicles/${saved.id}` });
    return this.vehicle(vendorId, saved.id);
  }

  /** Days the vehicle can't be booked, for one month. */
  async vehicleCalendar(vendorId: string, id: string, month: string) {
    await this.ownVehicle(vendorId, id);
    if (!/^\d{4}-\d{2}$/.test(month)) throw new AppError("Use a month like 2027-01.", HttpStatus.BAD_REQUEST, "BAD_MONTH");
    const [year, monthIndex] = month.split("-").map(Number);
    const start = new Date(Date.UTC(year, monthIndex - 1, 1));
    const end = new Date(Date.UTC(year, monthIndex, 1));
    const rows = await this.prisma.vehicleAvailability.findMany({ where: { vehicleId: id, date: { gte: start, lt: end }, total: 0 } });
    const dates: string[] = [];
    for (let cursor = start; cursor < end; cursor = new Date(cursor.getTime() + 86_400_000)) dates.push(cursor.toISOString().slice(0, 10));
    return { month, dates, closed: rows.map((row) => row.date.toISOString().slice(0, 10)) };
  }

  async setVehicleClosed(vendorId: string, id: string, input: z.infer<typeof closedSchema>, actor: AuthUser) {
    await loadVendor(this.prisma, vendorId);
    await this.ownVehicle(vendorId, id);
    const days: Date[] = [];
    for (let cursor = day(input.from); cursor <= day(input.to); cursor = new Date(cursor.getTime() + 86_400_000)) days.push(cursor);
    if (days.length > 366) throw new AppError("Choose a range of up to a year.", HttpStatus.BAD_REQUEST, "RANGE_TOO_LONG");
    if (input.closed) {
      for (const date of days) await this.prisma.vehicleAvailability.upsert({ where: { vehicleId_date: { vehicleId: id, date } }, update: { total: 0 }, create: { vehicleId: id, date, total: 0 } });
    } else {
      await this.prisma.vehicleAvailability.deleteMany({ where: { vehicleId: id, date: { gte: days[0], lte: days[days.length - 1] }, total: 0 } });
    }
    await this.audit.log(actor.id, "vehicle.availability", "vehicle", id, undefined, input);
    return this.vehicleCalendar(vendorId, id, input.from.slice(0, 7));
  }

  /* ---------- Reservations ---------- */

  async reservations(vendorId: string, query: Record<string, string | undefined>) {
    await loadVendor(this.prisma, vendorId, false);
    const { skip, take, ...meta } = page(query);
    const where: Prisma.VendorReservationWhereInput = { vendorId, ...(query.status ? { status: query.status } : {}) };
    const [rows, total] = await Promise.all([
      this.prisma.vendorReservation.findMany({ where, orderBy: { createdAt: "desc" }, skip, take, include: { booking: { include: { travellers: true, items: true, commissions: { where: { party: "VENDOR", partyId: vendorId } } } } } }),
      this.prisma.vendorReservation.count({ where }),
    ]);
    // Only this vendor's own stays and vehicles are listed on each reservation.
    const owned = {
      slugs: new Set((await this.prisma.property.findMany({ where: { vendorId }, select: { slug: true } })).map((row) => row.slug)),
      codes: new Set((await this.prisma.vehicle.findMany({ where: { vendorId }, select: { code: true } })).map((row) => row.code)),
    };
    // Vendors see who is travelling and what they booked. The lead guest's phone
    // is shared once the vendor has accepted (for check-in and pick-up); the
    // guest's email stays with the platform.
    const live = ["PAID", "SUPPLIER_PENDING", "CONFIRMED"];
    const items = rows.map((row) => ({
      id: row.id, status: row.status, createdAt: row.createdAt, assigned: !!row.assignedBy, note: row.note,
      booking: {
        reference: row.booking.reference, title: row.booking.title, subtitle: row.booking.subtitle, status: row.booking.status,
        travelStart: row.booking.travelStart, travelEnd: row.booking.travelEnd, leadGuest: row.booking.contactName, guestPhone: row.status === "ACCEPTED" && live.includes(row.booking.status) ? row.booking.contactMobile : null,
        guests: row.booking.travellers.map((traveller) => `${traveller.title} ${traveller.firstName} ${traveller.lastName}`),
        items: row.assignedBy ? row.booking.items.map((item) => ({ label: item.label, detail: item.detail })) : row.booking.items.filter((item) => (item.kind === "stay" && owned.slugs.has(item.ref.split(":")[1])) || (item.kind === "vehicle" && owned.codes.has(item.ref.split(":")[1]))).map((item) => ({ label: item.label, detail: item.detail })),
        earning: row.booking.commissions.reduce((sum, item) => sum + item.amount, 0),
      },
    }));
    return { items, total, ...meta };
  }

  /**
   * Accepting confirms the vendor's part. When every vendor on the booking has
   * accepted, the booking moves from Supplier Pending to Confirmed.
   */
  async decide(vendorId: string, id: string, decision: "ACCEPTED" | "DECLINED", reason: string | undefined, actor: AuthUser) {
    await loadVendor(this.prisma, vendorId);
    if (decision === "DECLINED" && !reason) throw new AppError("Tell us why you can't take this booking.", HttpStatus.BAD_REQUEST, "REASON_REQUIRED");
    const reservation = await this.prisma.vendorReservation.findFirst({ where: { id, vendorId }, include: { booking: true } });
    if (!reservation) throw new NotFoundException({ message: "Reservation not found", code: "NOT_FOUND" });
    if (reservation.status !== "REQUESTED") throw new AppError("You've already responded to this reservation.", HttpStatus.CONFLICT, "ALREADY_DECIDED");
    const booking = reservation.booking;
    const confirmed = await this.prisma.$transaction(async (tx) => {
      const changed = await tx.vendorReservation.updateMany({ where: { id, status: "REQUESTED" }, data: { status: decision } });
      if (changed.count !== 1) throw new AppError("You've already responded to this reservation.", HttpStatus.CONFLICT, "ALREADY_DECIDED");
      if (decision === "DECLINED") {
        await tx.bookingStatusHistory.create({ data: { bookingId: booking.id, status: booking.status, note: `Vendor declined: ${reason}`, actorId: actor.id } });
        return false;
      }
      const waiting = await tx.vendorReservation.count({ where: { bookingId: booking.id, status: { not: "ACCEPTED" } } });
      if (waiting) return false;
      const moved = await tx.booking.updateMany({ where: { id: booking.id, status: "SUPPLIER_PENDING" }, data: { status: "CONFIRMED" } });
      if (moved.count === 1) await tx.bookingStatusHistory.create({ data: { bookingId: booking.id, status: "CONFIRMED", note: "Confirmed by the property.", actorId: actor.id } });
      return moved.count === 1;
    });
    await this.audit.log(actor.id, `reservation.${decision.toLowerCase()}`, "booking", booking.id, undefined, { reason });
    if (decision === "DECLINED") {
      await this.notifications.notifyStaff("bookings.write", { title: "Vendor declined a reservation", body: `${booking.reference}: ${reason}`, href: `/admin/bookings/${booking.reference}` });
    } else if (confirmed) {
      const message = { title: "Booking confirmed", body: `${booking.reference}: ${booking.title} is confirmed.` };
      if (booking.agentId) await this.notifications.notify(booking.agentId, { ...message, href: `/agent/bookings/${booking.reference}` });
      else if (booking.userId) await this.notifications.notify(booking.userId, { ...message, href: `/my-account/bookings/${booking.reference}` });
      await this.notifications.dispatch("booking.confirmed", "email", booking.contactEmail, { reference: booking.reference });
      await this.notifications.notifyStaff("bookings.read", { title: "Booking confirmed by vendor", body: booking.reference, href: `/admin/bookings/${booking.reference}` });
    }
    return (await this.reservations(vendorId, {})).items.find((item) => item.id === id);
  }

  /* ---------- Earnings ---------- */

  /** A PDF statement of earnings and payouts for a period (defaults to the last 90 days). */
  async statement(vendorId: string, query: { from?: string; to?: string }) {
    const vendor = await loadVendor(this.prisma, vendorId, false);
    const iso = /^\d{4}-\d{2}-\d{2}$/;
    const to = iso.test(query.to ?? "") ? new Date(`${query.to}T00:00:00Z`) : new Date(new Date().toISOString().slice(0, 10) + "T00:00:00Z");
    const from = iso.test(query.from ?? "") ? new Date(`${query.from}T00:00:00Z`) : new Date(to.getTime() - 90 * 86_400_000);
    if (from > to) throw new AppError("The start date must be before the end date.", HttpStatus.BAD_REQUEST, "BAD_RANGE");
    const range = { gte: from, lt: new Date(to.getTime() + 86_400_000) };
    const [earnings, payouts] = await Promise.all([
      this.prisma.commissionTransaction.findMany({ where: { party: "VENDOR", partyId: vendorId, createdAt: range }, orderBy: { createdAt: "asc" }, include: { booking: { select: { reference: true, title: true, status: true, travelStart: true } } } }),
      this.prisma.vendorPayout.findMany({ where: { vendorId, status: "PAID", paidAt: range }, orderBy: { paidAt: "asc" } }),
    ]);
    const inr = (amount: number) => `₹${amount.toLocaleString("en-IN")}`;
    const earned = earnings.reduce((sum, row) => sum + row.amount, 0);
    const paid = payouts.reduce((sum, row) => sum + row.amount, 0);
    const rows = [
      ...earnings.map((row) => ({ date: row.createdAt, kind: "Earning", reference: row.booking.reference, detail: `${row.booking.title}${row.booking.travelStart ? ` · travel ${row.booking.travelStart.toISOString().slice(0, 10)}` : ""}`, status: row.booking.status.replace(/_/g, " ").toLowerCase(), amount: inr(row.amount) })),
      ...payouts.map((row) => ({ date: row.paidAt!, kind: "Payout", reference: row.utr ?? "", detail: "Bank transfer", status: "paid", amount: `− ${inr(row.amount)}` })),
    ].sort((a, b) => +a.date - +b.date);
    const day = (value: Date) => value.toISOString().slice(0, 10);
    const pdf = await tablePdf(`Earnings statement · ${vendor.businessName}`, `${day(from)} to ${day(to)} · Earned ${inr(earned)} · Paid out ${inr(paid)} · Bank ${vendor.bankAccountNumber ? `ending ${vendor.bankAccountNumber.slice(-4)}` : "not added"}`,
      [{ key: "date", label: "Date" }, { key: "kind", label: "Type" }, { key: "reference", label: "Booking / UTR" }, { key: "detail", label: "Details" }, { key: "status", label: "Booking status" }, { key: "amount", label: "Amount" }], rows);
    return { pdf, filename: `earnings-${day(from)}-to-${day(to)}.pdf` };
  }

  /**
   * Requests a withdrawal of everything earned and not yet paid out, from
   * bookings that are still on. The earnings are reserved for the request.
   */
  async requestPayout(vendorId: string, note?: string) {
    const vendor = await loadVendor(this.prisma, vendorId);
    if (!vendor.bankAccountNumber || !vendor.bankIfsc || !vendor.bankAccountName) throw new AppError("Add your bank account under KYC & profile first.", HttpStatus.CONFLICT, "NO_BANK");
    const payout = await this.prisma.$transaction(async (tx) => {
      if (await tx.vendorPayout.count({ where: { vendorId, status: { in: ["REQUESTED", "PENDING"] } } })) throw new AppError("You already have a withdrawal in progress.", HttpStatus.CONFLICT, "REQUEST_OPEN");
      const due = await tx.commissionTransaction.findMany({ where: { party: "VENDOR", partyId: vendorId, settled: false, booking: { status: { in: ["PAID", "SUPPLIER_PENDING", "CONFIRMED"] } } } });
      const amount = due.reduce((sum, row) => sum + row.amount, 0);
      if (amount <= 0) throw new AppError("There's nothing to withdraw yet.", HttpStatus.CONFLICT, "NOTHING_DUE");
      const first = due.reduce((min, row) => (row.createdAt < min ? row.createdAt : min), due[0].createdAt);
      const created = await tx.vendorPayout.create({ data: { vendorId, amount, status: "REQUESTED", periodStart: first, periodEnd: new Date(), requestNote: note || null } });
      const reserved = await tx.commissionTransaction.updateMany({ where: { id: { in: due.map((row) => row.id) }, settled: false }, data: { settled: true, payoutId: created.id } });
      if (reserved.count !== due.length) throw new AppError("Your earnings changed just now. Please try again.", HttpStatus.CONFLICT, "STALE");
      return created;
    });
    await this.notifications.notifyStaff("payments.write", { title: "Withdrawal requested", body: `${vendor.businessName}: ₹${payout.amount.toLocaleString("en-IN")}`, href: "/admin/finance?tab=payouts" });
    return payout;
  }

  async earnings(vendorId: string, query: Record<string, string | undefined>) {
    await loadVendor(this.prisma, vendorId, false);
    const { skip, take, ...meta } = page(query);
    const where: Prisma.CommissionTransactionWhereInput = { party: "VENDOR", partyId: vendorId };
    const [items, total, totals, payouts] = await Promise.all([
      this.prisma.commissionTransaction.findMany({ where, orderBy: { createdAt: "desc" }, skip, take, include: { booking: { select: { reference: true, title: true, status: true, travelStart: true } } } }),
      this.prisma.commissionTransaction.count({ where }),
      this.prisma.commissionTransaction.groupBy({ by: ["settled"], where, _sum: { amount: true } }),
      this.prisma.vendorPayout.findMany({ where: { vendorId }, orderBy: { createdAt: "desc" }, take: 50 }),
    ]);
    return { items, total, ...meta, totals: { unsettled: totals.find((row) => !row.settled)?._sum.amount ?? 0, settled: totals.find((row) => row.settled)?._sum.amount ?? 0 }, payouts };
  }
}

@ApiTags("Vendor")
@ApiBearerAuth()
@Controller("vendor")
export class VendorController {
  constructor(private readonly vendors: VendorService) {}

  @Get("dashboard") dashboard(@CurrentUser() user: AuthUser) { return this.vendors.dashboard(user.id); }
  @Get("options") options() { return this.vendors.options(); }
  @Post("media") @UseInterceptors(FileInterceptor("file", { limits: { fileSize: StorageService.MAX_IMAGE_BYTES, files: 1 } })) upload(@CurrentUser() user: AuthUser, @UploadedFile() file: Express.Multer.File | undefined) { return this.vendors.upload(user.id, file); }
  @Get("properties") properties(@CurrentUser() user: AuthUser) { return this.vendors.properties(user.id); }
  @Post("properties") create(@CurrentUser() user: AuthUser, @Body(new ZodPipe(vendorPropertySchema)) body: z.infer<typeof vendorPropertySchema>) { return this.vendors.saveProperty(user.id, null, body, user); }
  @Get("properties/:id") property(@CurrentUser() user: AuthUser, @Param("id") id: string) { return this.vendors.property(user.id, id); }
  @Put("properties/:id") update(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodPipe(vendorPropertySchema)) body: z.infer<typeof vendorPropertySchema>) { return this.vendors.saveProperty(user.id, id, body, user); }
  @Get("properties/:id/availability") availability(@CurrentUser() user: AuthUser, @Param("id") id: string, @Query("month") month: string) { return this.vendors.availability(user.id, id, month ?? ""); }
  @Put("properties/:id/availability") setAvailability(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodPipe(availabilitySchema)) body: z.infer<typeof availabilitySchema>) { return this.vendors.setAvailability(user.id, id, body, user); }

  @Get("vehicle-options") vehicleOptions() { return this.vendors.vehicleOptions(); }
  @Get("vehicles") vehicles(@CurrentUser() user: AuthUser) { return this.vendors.vehicles(user.id); }
  @Post("vehicles") createVehicle(@CurrentUser() user: AuthUser, @Body(new ZodPipe(vehicleSchema)) body: z.infer<typeof vehicleSchema>) { return this.vendors.saveVehicle(user.id, null, body, user); }
  @Get("vehicles/:id") vehicle(@CurrentUser() user: AuthUser, @Param("id") id: string) { return this.vendors.vehicle(user.id, id); }
  @Put("vehicles/:id") updateVehicle(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodPipe(vehicleSchema)) body: z.infer<typeof vehicleSchema>) { return this.vendors.saveVehicle(user.id, id, body, user); }
  @Get("vehicles/:id/availability") vehicleCalendar(@CurrentUser() user: AuthUser, @Param("id") id: string, @Query("month") month: string) { return this.vendors.vehicleCalendar(user.id, id, month ?? ""); }
  @Put("vehicles/:id/availability") setVehicleClosed(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodPipe(closedSchema)) body: z.infer<typeof closedSchema>) { return this.vendors.setVehicleClosed(user.id, id, body, user); }

  @Get("reservations") reservations(@CurrentUser() user: AuthUser, @Query() query: Record<string, string>) { return this.vendors.reservations(user.id, query); }
  @HttpCode(200) @Post("reservations/:id/accept") accept(@CurrentUser() user: AuthUser, @Param("id") id: string) { return this.vendors.decide(user.id, id, "ACCEPTED", undefined, user); }
  @HttpCode(200) @Post("reservations/:id/decline") decline(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodPipe(z.object({ reason: z.string().trim().min(3, "Give a reason").max(500) }))) body: { reason: string }) { return this.vendors.decide(user.id, id, "DECLINED", body.reason, user); }

  @Get("earnings") earnings(@CurrentUser() user: AuthUser, @Query() query: Record<string, string>) { return this.vendors.earnings(user.id, query); }
  @Get("earnings/statement") async statement(@CurrentUser() user: AuthUser, @Query() query: { from?: string; to?: string }, @Res() response: Response) {
    const { pdf, filename } = await this.vendors.statement(user.id, query);
    response.setHeader("Content-Type", "application/pdf");
    response.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    response.send(pdf);
  }
  @Post("payouts/request") requestPayout(@CurrentUser() user: AuthUser, @Body(new ZodPipe(z.object({ note: z.string().trim().max(500).optional() }))) body: { note?: string }) { return this.vendors.requestPayout(user.id, body.note); }
}

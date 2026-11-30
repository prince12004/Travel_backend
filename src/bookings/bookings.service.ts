import { HttpStatus, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { Prisma, type BookingStatus as DbStatus } from "@prisma/client";
import { buildBookingDraft } from "@travel/pricing";
import type { Booking, BookingCategory, BookingStatus, CouponPreview, CreateBookingInput, PriceBreakdown } from "@travel/types";
import { randomBytes } from "node:crypto";
import { AppError, type AuthUser } from "../common/http";
import { config } from "../config";
import { searchFlights } from "../content/content.controller";
import { ContentService } from "../content/content.service";
import { NotificationsService } from "../notifications/notifications.service";
import { PrismaService } from "../prisma/prisma.service";
import { evaluateCoupon, releaseCoupon } from "./coupons";
import { commitHeld, ensureNights, releaseHeld, reserveNights, withRetry, type Hold } from "./inventory";

export const statusLabel: Record<DbStatus, BookingStatus> = {
  DRAFT: "Draft", PENDING_PAYMENT: "Pending Payment", PAYMENT_FAILED: "Payment Failed", PAID: "Paid", SUPPLIER_PENDING: "Supplier Pending",
  CONFIRMED: "Confirmed", CANCELLED: "Cancelled", REFUND_PENDING: "Refund Pending", REFUNDED: "Refunded",
};
const categoryToDb: Record<BookingCategory, Prisma.BookingCreateInput["category"]> = { flight: "FLIGHT", hotel: "HOTEL", villa: "VILLA", resort: "RESORT", package: "PACKAGE", "custom-package": "CUSTOM_PACKAGE", vehicle: "VEHICLE" };
const categoryFromDb = Object.fromEntries(Object.entries(categoryToDb).map(([key, value]) => [value, key])) as Record<string, BookingCategory>;
const CANCELLABLE: DbStatus[] = ["DRAFT", "PENDING_PAYMENT", "PAYMENT_FAILED"];

type Tx = Prisma.TransactionClient;

const bookingInclude = { items: true, travellers: true, history: { orderBy: { createdAt: "asc" } } } satisfies Prisma.BookingInclude;
export type BookingRow = Prisma.BookingGetPayload<{ include: typeof bookingInclude }>;

/** Unguessable public reference, e.g. MT7K2Q9XFA. */
const newReference = () => `MT${randomBytes(6).toString("base64url").replace(/[-_]/g, "").toUpperCase().slice(0, 8).padEnd(8, "X")}`;

@Injectable()
export class BookingsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger("Bookings");
  private sweeper?: ReturnType<typeof setInterval>;

  constructor(private readonly prisma: PrismaService, private readonly content: ContentService, private readonly notifications: NotificationsService) {}

  onModuleInit() {
    this.sweeper = setInterval(() => void this.expireHolds().catch((error) => this.logger.error("Hold sweep failed", error)), 60_000);
  }

  onModuleDestroy() {
    clearInterval(this.sweeper);
  }

  toBooking(row: BookingRow): Booking {
    return {
      id: row.id, reference: row.reference, category: categoryFromDb[row.category], title: row.title, subtitle: row.subtitle, image: row.image ?? undefined,
      status: statusLabel[row.status], travelStart: row.travelStart?.toISOString().slice(0, 10), travelEnd: row.travelEnd?.toISOString().slice(0, 10),
      travellers: row.travellers.map((traveller) => ({ title: traveller.title as Booking["travellers"][number]["title"], firstName: traveller.firstName, lastName: traveller.lastName, type: traveller.type as "adult" })),
      contact: { name: row.contactName, email: row.contactEmail, mobile: row.contactMobile },
      items: row.items.map((item) => ({ ref: item.ref, label: item.label, detail: item.detail })),
      price: row.priceSnapshot as unknown as PriceBreakdown,
      createdAt: row.createdAt.toISOString(),
      history: row.history.map((entry) => ({ status: statusLabel[entry.status], at: entry.createdAt.toISOString(), note: entry.note })),
    };
  }

  /** Reserves room-nights. Fails, holding nothing, if any night is sold out (see inventory.ts). */
  private hold(tx: Tx, holds: Hold[]) {
    return reserveNights(tx, holds);
  }

  release(tx: Tx, holds: Hold[]) {
    return releaseHeld(tx, holds);
  }

  /** Converts holds into confirmed room-nights once payment is received. */
  commit(tx: Tx, holds: Hold[]) {
    return commitHeld(tx, holds);
  }

  /**
   * Creates a booking priced by the server. With `agentId`, it's a B2B booking
   * an agent makes for their customer: linked to the agent, not to a customer account.
   */
  async create(input: CreateBookingInput, user?: AuthUser, options: { agentId?: string } = {}): Promise<Booking> {
    const draft = await buildBookingDraft(input.quote, this.content.bookingCatalog(searchFlights));
    if (input.couponCode && options.agentId) throw new AppError("Coupons are for customer bookings; agent rates already apply.", HttpStatus.UNPROCESSABLE_ENTITY, "COUPON_NOT_APPLICABLE");
    // Checked up front for a clear message, then again inside the transaction.
    if (input.couponCode) await evaluateCoupon(this.prisma, input.couponCode, draft, input.contact.email);
    if (input.quote.kind === "custom-package") {
      const closed = await this.content.vehicleClosedOn(input.quote.draft.vehicleId, input.quote.draft.startDate, input.quote.draft.endDate);
      if (closed) throw new AppError(`The selected vehicle isn't available on ${closed}. Choose another vehicle or dates.`, HttpStatus.CONFLICT, "VEHICLE_UNAVAILABLE");
    }

    // Map public room codes to database ids.
    const holds: Hold[] = [];
    for (const hold of draft.holds) {
      const room = await this.prisma.room.findFirst({ where: { code: hold.roomId, property: { slug: hold.propertySlug } }, select: { id: true } });
      if (!room) throw new AppError("That stay is no longer available.", HttpStatus.CONFLICT, "BOOKING_REJECTED");
      holds.push({ roomId: room.id, date: hold.date, rooms: hold.rooms });
    }

    await ensureNights(this.prisma, holds);
    const row = await withRetry(() => this.prisma.$transaction(async (tx) => {
      await this.hold(tx, holds);
      const coupon = input.couponCode ? await evaluateCoupon(tx, input.couponCode, draft, input.contact.email) : null;
      const price = coupon?.price ?? draft.price;
      const created = await tx.booking.create({
        data: {
          reference: newReference(),
          userId: options.agentId ? undefined : user?.id,
          agentId: options.agentId,
          channel: options.agentId ? "B2B" : "B2C",
          category: categoryToDb[draft.category],
          status: "PENDING_PAYMENT",
          title: draft.title,
          subtitle: draft.subtitle,
          image: draft.image,
          travelStart: draft.travelStart ? new Date(`${draft.travelStart}T00:00:00Z`) : undefined,
          travelEnd: draft.travelEnd ? new Date(`${draft.travelEnd}T00:00:00Z`) : undefined,
          contactName: input.contact.name,
          contactEmail: input.contact.email.toLowerCase(),
          contactMobile: input.contact.mobile,
          priceSnapshot: price as unknown as Prisma.InputJsonValue,
          totalAmount: price.total,
          destinationSlugs: draft.destinationSlugs,
          holds: holds.length ? (holds as unknown as Prisma.InputJsonValue) : undefined,
          holdExpiresAt: holds.length ? new Date(Date.now() + config.bookingHoldMinutes * 60_000) : undefined,
          items: { create: draft.items.map((item) => ({ kind: item.ref.split(":")[0], ref: item.ref, label: item.label, detail: item.detail })) },
          travellers: { create: input.travellers.map((traveller) => ({ title: traveller.title, firstName: traveller.firstName, lastName: traveller.lastName, type: traveller.type })) },
          history: { create: [{ status: "PENDING_PAYMENT", note: `${holds.length ? `Booking created. Rooms held for ${config.bookingHoldMinutes} minutes while awaiting payment.` : "Booking created. Awaiting payment."}${coupon ? ` Coupon ${coupon.code} applied (₹${coupon.discount.toLocaleString("en-IN")} off).` : ""}`, actorId: user?.id }] },
        },
        include: bookingInclude,
      });
      if (coupon) await tx.couponRedemption.create({ data: { couponId: coupon.coupon.id, bookingId: created.id, email: input.contact.email.toLowerCase(), amount: coupon.discount } });
      return created;
    }));

    const message = { title: "Booking created", body: `${row.reference}: ${row.title} is awaiting payment.`, href: `/my-account/bookings/${row.reference}` };
    if (options.agentId) await this.notifications.notify(options.agentId, { ...message, href: `/agent/bookings/${row.reference}` });
    else if (user) await this.notifications.notify(user.id, message);
    else await this.notifications.notifyEmailOwner(row.contactEmail, message);
    await this.notifications.dispatch("booking.created", "email", row.contactEmail, { reference: row.reference });
    await this.notifications.notifyStaff("bookings.read", { title: "New booking", body: `${row.reference}: ${row.title} (₹${row.totalAmount.toLocaleString("en-IN")})`, href: `/admin/bookings/${row.reference}` });
    return this.toBooking(row);
  }

  /** Checks a coupon against a quote and returns the discounted price (nothing is reserved). */
  async previewCoupon(code: string, quote: CreateBookingInput["quote"], email?: string): Promise<CouponPreview> {
    const draft = await buildBookingDraft(quote, this.content.bookingCatalog(searchFlights));
    const result = await evaluateCoupon(this.prisma, code, draft, email ?? null);
    return { code: result.code, description: result.coupon.description, discount: result.discount, price: result.price };
  }

  async get(reference: string) {
    const row = await this.prisma.booking.findUnique({ where: { reference }, include: bookingInclude });
    return row ? this.toBooking(row) : null;
  }

  async mine(user: AuthUser) {
    const rows = await this.prisma.booking.findMany({ where: { OR: [{ userId: user.id }, { contactEmail: user.email }] }, orderBy: { createdAt: "desc" }, include: bookingInclude, take: 200 });
    return rows.map((row) => this.toBooking(row));
  }

  async requestCancellation(reference: string, user: AuthUser) {
    const booking = await this.prisma.booking.findFirst({ where: { reference, OR: [{ userId: user.id }, { contactEmail: user.email }] } });
    if (!booking) throw new AppError("Booking not found.", HttpStatus.NOT_FOUND, "NOT_FOUND");
    if (!CANCELLABLE.includes(booking.status)) {
      await this.prisma.bookingCancellation.create({ data: { bookingId: booking.id, requestedBy: user.id, reason: "Requested by customer" } });
      throw new AppError("This booking needs a consultant to cancel it. We've logged your request and will call you.", HttpStatus.CONFLICT, "NEEDS_CONSULTANT");
    }
    const row = await withRetry(() => this.prisma.$transaction(async (tx) => {
      const changed = await tx.booking.updateMany({ where: { id: booking.id, status: { in: CANCELLABLE } }, data: { status: "CANCELLED", holdExpiresAt: null } });
      if (changed.count !== 1) throw new AppError("This booking changed while you were cancelling. Please refresh.", HttpStatus.CONFLICT, "STALE");
      await this.release(tx, (booking.holds as Hold[] | null) ?? []);
      await releaseCoupon(tx, booking.id);
      await tx.bookingStatusHistory.create({ data: { bookingId: booking.id, status: "CANCELLED", note: "Cancelled by customer before payment.", actorId: user.id } });
      return tx.booking.findUniqueOrThrow({ where: { id: booking.id }, include: bookingInclude });
    }));
    await this.notifications.notify(user.id, { title: "Booking cancelled", body: `${row.reference} has been cancelled.`, href: `/my-account/bookings/${row.reference}` });
    return this.toBooking(row);
  }

  /** Releases inventory for unpaid bookings whose hold has run out. */
  async expireHolds() {
    const expired = await this.prisma.booking.findMany({ where: { status: "PENDING_PAYMENT", holdExpiresAt: { lt: new Date() } }, select: { id: true, holds: true } });
    for (const booking of expired) {
      await withRetry(() => this.prisma.$transaction(async (tx) => {
        const changed = await tx.booking.updateMany({ where: { id: booking.id, status: "PENDING_PAYMENT" }, data: { status: "CANCELLED", holdExpiresAt: null } });
        if (changed.count !== 1) return;
        await this.release(tx, (booking.holds as Hold[] | null) ?? []);
        await releaseCoupon(tx, booking.id);
        await tx.bookingStatusHistory.create({ data: { bookingId: booking.id, status: "CANCELLED", note: "Payment window expired; rooms released." } });
      }));
    }
    if (expired.length) this.logger.log(`Released ${expired.length} expired booking hold(s)`);
  }
}

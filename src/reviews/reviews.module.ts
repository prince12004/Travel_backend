import { Body, Controller, Get, HttpStatus, Injectable, Module, NotFoundException, Param, Post, Query } from "@nestjs/common";
import { ApiBearerAuth, ApiTags } from "@nestjs/swagger";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { AdminModule } from "../admin/admin.module";
import { AuditService, RevalidateService } from "../admin/support";
import { AppError, CurrentUser, RequirePermissions, ZodPipe, type AuthUser } from "../common/http";
import { NotificationsModule } from "../notifications/notifications.module";
import { NotificationsService } from "../notifications/notifications.service";
import { loadVendor } from "../partners/common";
import { PrismaService } from "../prisma/prisma.service";

const REVIEWABLE = ["HOTEL", "VILLA", "RESORT", "PACKAGE"];
const submitSchema = z.object({
  reference: z.string().trim().min(4).max(40),
  rating: z.number().int().min(1).max(5),
  text: z.string().trim().min(20, "Tell us a little more (at least 20 characters)").max(2000),
  city: z.string().trim().max(80).optional().default(""),
});
const moderateSchema = z.object({ decision: z.enum(["APPROVED", "REJECTED"]), note: z.string().trim().max(500).optional() });

const today = () => new Date(new Date().toISOString().slice(0, 10) + "T00:00:00Z");
type Target = { propertyId: string | null; packageId: string | null; name: string };

/**
 * Reviews: customers review a confirmed stay or package after the trip, staff
 * approve or reject, and each listing's rating and review count are
 * recalculated from its approved reviews.
 */
@Injectable()
export class ReviewsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly revalidate: RevalidateService,
    private readonly notifications: NotificationsService,
  ) {}

  /** The stay or package a booking is for. */
  private async target(booking: { items: { ref: string }[] }): Promise<Target | null> {
    const ref = booking.items.map((item) => item.ref).find((value) => value.startsWith("stay:") || value.startsWith("package:"));
    if (!ref) return null;
    const [kind, slug] = ref.split(":");
    if (kind === "stay") {
      const property = await this.prisma.property.findUnique({ where: { slug }, select: { id: true, name: true } });
      return property ? { propertyId: property.id, packageId: null, name: property.name } : null;
    }
    const pkg = await this.prisma.holidayPackage.findUnique({ where: { slug }, select: { id: true, title: true } });
    return pkg ? { propertyId: null, packageId: pkg.id, name: pkg.title } : null;
  }

  private ownBookings(user: AuthUser): Prisma.BookingWhereInput {
    return { OR: [{ userId: user.id }, { contactEmail: user.email.toLowerCase() }] };
  }

  /** The customer's reviews, plus finished trips they can still review. */
  async mine(user: AuthUser) {
    const [reviews, bookings] = await Promise.all([
      this.prisma.review.findMany({ where: { userId: user.id }, orderBy: { createdAt: "desc" }, include: { property: { select: { name: true } }, package: { select: { title: true } } } }),
      this.prisma.booking.findMany({ where: { ...this.ownBookings(user), status: "CONFIRMED", category: { in: REVIEWABLE as never }, travelEnd: { lt: today() } }, orderBy: { travelEnd: "desc" }, take: 50, select: { id: true, reference: true, title: true, travelEnd: true } }),
    ]);
    const reviewed = new Set(reviews.map((review) => review.bookingId));
    const references = new Map((await this.prisma.booking.findMany({ where: { id: { in: [...reviewed].filter((id): id is string => !!id) } }, select: { id: true, reference: true } })).map((row) => [row.id, row.reference]));
    return {
      reviews: reviews.map((review) => ({ id: review.id, reference: review.bookingId ? references.get(review.bookingId) ?? null : null, target: review.property?.name ?? review.package?.title ?? "", rating: review.rating, text: review.text, status: review.status, moderationNote: review.status === "REJECTED" ? review.moderationNote : null, createdAt: review.createdAt })),
      reviewable: bookings.filter((booking) => !reviewed.has(booking.id)).map((booking) => ({ reference: booking.reference, title: booking.title, travelEnd: booking.travelEnd })),
    };
  }

  async submit(user: AuthUser, input: z.infer<typeof submitSchema>) {
    const booking = await this.prisma.booking.findFirst({ where: { reference: input.reference, ...this.ownBookings(user) }, include: { items: true } });
    if (!booking) throw new NotFoundException({ message: "Booking not found", code: "NOT_FOUND" });
    if (booking.status !== "CONFIRMED" || !REVIEWABLE.includes(booking.category)) throw new AppError("Only confirmed stays and holiday packages can be reviewed.", HttpStatus.CONFLICT, "NOT_REVIEWABLE");
    if (!booking.travelEnd || booking.travelEnd >= today()) throw new AppError("You can review this trip once it's over.", HttpStatus.CONFLICT, "TRIP_NOT_OVER");
    if (await this.prisma.review.count({ where: { bookingId: booking.id } })) throw new AppError("You've already reviewed this booking.", HttpStatus.CONFLICT, "ALREADY_REVIEWED");
    const target = await this.target(booking);
    if (!target) throw new AppError("This listing is no longer available to review.", HttpStatus.CONFLICT, "NOT_REVIEWABLE");
    const profile = await this.prisma.userProfile.findUnique({ where: { userId: user.id }, select: { name: true } });
    const review = await this.prisma.review.create({
      data: { propertyId: target.propertyId, packageId: target.packageId, bookingId: booking.id, userId: user.id, name: profile?.name || booking.contactName, city: input.city, rating: input.rating, text: input.text, visitedOn: booking.travelEnd, status: "PENDING" },
    });
    await this.notifications.notifyStaff("catalog.write", { title: "Review to approve", body: `${target.name}: ${input.rating}★`, href: "/admin/reviews?status=PENDING" });
    return { id: review.id, status: review.status };
  }

  /** Recomputes the average rating and count of approved reviews for a listing. */
  async recompute(target: { propertyId?: string | null; packageId?: string | null }) {
    const where = { status: "APPROVED", ...(target.propertyId ? { propertyId: target.propertyId } : { packageId: target.packageId! }) };
    const stats = await this.prisma.review.aggregate({ where, _avg: { rating: true }, _count: true });
    const rating = stats._count ? Math.round((stats._avg.rating ?? 0) * 10) / 10 : 0;
    if (target.propertyId) await this.prisma.property.update({ where: { id: target.propertyId }, data: { rating, reviewCount: stats._count } });
    else if (target.packageId) await this.prisma.holidayPackage.update({ where: { id: target.packageId }, data: { rating: stats._count ? rating : null, reviewCount: stats._count } });
  }

  async list(query: Record<string, string | undefined>) {
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 20));
    const where: Prisma.ReviewWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.q ? { OR: [{ name: { contains: query.q, mode: "insensitive" } }, { text: { contains: query.q, mode: "insensitive" } }] } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.review.findMany({ where, orderBy: { createdAt: "desc" }, skip: (page - 1) * pageSize, take: pageSize, include: { property: { select: { name: true, slug: true, type: true } }, package: { select: { title: true, slug: true } } } }),
      this.prisma.review.count({ where }),
    ]);
    const bookings = await this.prisma.booking.findMany({ where: { id: { in: rows.map((row) => row.bookingId).filter((id): id is string => !!id) } }, select: { id: true, reference: true } });
    return {
      items: rows.map((row) => ({
        id: row.id, name: row.name, city: row.city, rating: row.rating, text: row.text, status: row.status, moderationNote: row.moderationNote, visitedOn: row.visitedOn, createdAt: row.createdAt,
        target: row.property ? { kind: row.property.type.toLowerCase(), name: row.property.name, href: `/${row.property.type.toLowerCase()}s/${row.property.slug}` } : row.package ? { kind: "package", name: row.package.title, href: `/packages/${row.package.slug}` } : null,
        booking: bookings.find((booking) => booking.id === row.bookingId)?.reference ?? null,
      })),
      total, page, pageSize,
    };
  }

  async moderate(id: string, input: z.infer<typeof moderateSchema>, actor: AuthUser) {
    const review = await this.prisma.review.findUnique({ where: { id } });
    if (!review) throw new NotFoundException({ message: "Review not found", code: "NOT_FOUND" });
    if (input.decision === "REJECTED" && !input.note) throw new AppError("Add a short reason for the customer.", HttpStatus.BAD_REQUEST, "NOTE_REQUIRED");
    await this.prisma.review.update({ where: { id }, data: { status: input.decision, moderationNote: input.note ?? null, moderatedBy: actor.id, moderatedAt: new Date() } });
    await this.recompute(review);
    await this.audit.log(actor.id, `review.${input.decision === "APPROVED" ? "approve" : "reject"}`, "review", id, { status: review.status }, input);
    if (review.userId) await this.notifications.notify(review.userId, { title: input.decision === "APPROVED" ? "Your review is live" : "Your review wasn't published", body: input.decision === "APPROVED" ? "Thanks for sharing your trip." : input.note!, href: "/my-account/reviews" });
    this.revalidate.trigger();
    return { id, status: input.decision };
  }

  /** Approved reviews of the vendor's stays, with their ratings. */
  async forVendor(vendorId: string) {
    await loadVendor(this.prisma, vendorId, false);
    const properties = await this.prisma.property.findMany({ where: { vendorId }, select: { id: true, name: true, slug: true, type: true, rating: true, reviewCount: true } });
    const reviews = await this.prisma.review.findMany({ where: { propertyId: { in: properties.map((row) => row.id) }, status: "APPROVED" }, orderBy: { visitedOn: "desc" }, take: 200 });
    return {
      listings: properties.map((row) => ({ name: row.name, href: `/${row.type.toLowerCase()}s/${row.slug}`, rating: Number(row.rating), reviewCount: row.reviewCount })),
      reviews: reviews.map((row) => ({ id: row.id, listing: properties.find((item) => item.id === row.propertyId)?.name ?? "", name: row.name, city: row.city, rating: row.rating, text: row.text, visitedOn: row.visitedOn })),
    };
  }
}

@ApiTags("Reviews")
@ApiBearerAuth()
@Controller()
export class ReviewsController {
  constructor(private readonly reviews: ReviewsService) {}

  @Get("me/reviews") mine(@CurrentUser() user: AuthUser) { return this.reviews.mine(user); }
  @Post("me/reviews") submit(@CurrentUser() user: AuthUser, @Body(new ZodPipe(submitSchema)) body: z.infer<typeof submitSchema>) { return this.reviews.submit(user, body); }

  @RequirePermissions("catalog.read") @Get("admin/reviews") list(@Query() query: Record<string, string>) { return this.reviews.list(query); }
  @RequirePermissions("catalog.write") @Post("admin/reviews/:id/moderate") moderate(@Param("id") id: string, @Body(new ZodPipe(moderateSchema)) body: z.infer<typeof moderateSchema>, @CurrentUser() user: AuthUser) { return this.reviews.moderate(id, body, user); }

  @Get("vendor/reviews") vendor(@CurrentUser() user: AuthUser) { return this.reviews.forVendor(user.id); }
}

@Module({ imports: [AdminModule, NotificationsModule], controllers: [ReviewsController], providers: [ReviewsService] })
export class ReviewsModule {}

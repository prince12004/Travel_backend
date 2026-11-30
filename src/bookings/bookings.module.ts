import { Body, Controller, Get, HttpCode, Module, NotFoundException, Param, Post } from "@nestjs/common";
import { ApiBearerAuth, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import type { CreateBookingInput } from "@travel/types";
import { couponCheckSchema, createBookingRequestSchema } from "@travel/validations";
import { CurrentUser, Public, ZodPipe, type AuthUser } from "../common/http";
import { ContentService } from "../content/content.service";
import { NotificationsModule } from "../notifications/notifications.module";
import { BookingsService } from "./bookings.service";

@ApiTags("Bookings")
@Controller()
export class BookingsController {
  constructor(private readonly bookings: BookingsService) {}

  /** Guests can book; when logged in, the booking is linked to the account. */
  @Public()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post("bookings")
  create(@Body(new ZodPipe(createBookingRequestSchema)) body: CreateBookingInput, @CurrentUser() user?: AuthUser) {
    return this.bookings.create(body, user);
  }

  /** Checks a coupon code against what's being booked; the server prices it. */
  @Public()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(200)
  @Post("coupons/check")
  checkCoupon(@Body(new ZodPipe(couponCheckSchema)) body: { code: string; quote: CreateBookingInput["quote"]; email?: string }) {
    return this.bookings.previewCoupon(body.code, body.quote, body.email);
  }

  /** Looked up by its unguessable reference, so guests can return to pay. */
  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Get("bookings/:reference")
  async get(@Param("reference") reference: string) {
    const booking = await this.bookings.get(reference);
    if (!booking) throw new NotFoundException({ message: "Booking not found", code: "NOT_FOUND" });
    return booking;
  }

  @ApiBearerAuth()
  @Get("me/bookings")
  mine(@CurrentUser() user: AuthUser) {
    return this.bookings.mine(user);
  }

  @ApiBearerAuth()
  @Post("bookings/:reference/cancellation")
  cancel(@Param("reference") reference: string, @CurrentUser() user: AuthUser) {
    return this.bookings.requestCancellation(reference, user);
  }
}

@Module({ imports: [NotificationsModule], controllers: [BookingsController], providers: [BookingsService, ContentService], exports: [BookingsService] })
export class BookingsModule {}

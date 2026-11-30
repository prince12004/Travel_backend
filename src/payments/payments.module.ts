import { Body, Controller, Get, Headers, HttpCode, HttpStatus, Injectable, Logger, Module, Post, Req } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { Prisma } from "@prisma/client";
import type { PaymentConfig, PaymentProvider } from "@travel/types";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { AppError, Public, ZodPipe, type AuthedRequest } from "../common/http";
import { config } from "../config";
import { BookingsModule } from "../bookings/bookings.module";
import { CommissionService } from "../finance/commission.service";
import { SettlementService } from "./settlement.service";
import { BookingsService } from "../bookings/bookings.service";
import { NotificationsModule } from "../notifications/notifications.module";
import { NotificationsService } from "../notifications/notifications.service";
import { PrismaService } from "../prisma/prisma.service";
import { withRetry } from "../bookings/inventory";

const orderSchema = z.object({ reference: z.string().min(4).max(20), provider: z.enum(["razorpay", "payu", "stripe"]) });
const verifySchema = z.object({ orderId: z.string().max(80), paymentId: z.string().max(80), signature: z.string().max(200) });

const hmacHex = (secret: string, payload: string | Buffer) => createHmac("sha256", secret).update(payload).digest("hex");
const safeEqual = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger("Payments");

  constructor(private readonly prisma: PrismaService, private readonly bookings: BookingsService, private readonly notifications: NotificationsService, private readonly settlement: SettlementService) {}

  /** A gateway is offered only when its credentials are configured on the server. */
  paymentConfig(): PaymentConfig {
    const enabledProviders: PaymentProvider[] = [];
    if (config.razorpay.keyId && config.razorpay.keySecret) enabledProviders.push("razorpay");
    return { enabledProviders };
  }

  async createOrder(reference: string, provider: PaymentProvider) {
    if (!this.paymentConfig().enabledProviders.includes(provider)) throw new AppError("That payment method isn't available.", HttpStatus.SERVICE_UNAVAILABLE, "PAYMENTS_DISABLED");
    const booking = await this.prisma.booking.findUnique({ where: { reference } });
    if (!booking) throw new AppError("Booking not found.", HttpStatus.NOT_FOUND, "NOT_FOUND");
    if (booking.status !== "PENDING_PAYMENT") throw new AppError("This booking isn't awaiting payment.", HttpStatus.CONFLICT, "NOT_PAYABLE");
    if (booking.holdExpiresAt && booking.holdExpiresAt < new Date()) throw new AppError("The payment window has closed. Please book again.", HttpStatus.CONFLICT, "HOLD_EXPIRED");

    // Razorpay amounts are in paise. The amount always comes from the stored price snapshot.
    const response = await fetch("https://api.razorpay.com/v1/orders", {
          signal: AbortSignal.timeout(20_000), // a slow provider mustn't hang the request
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Basic ${Buffer.from(`${config.razorpay.keyId}:${config.razorpay.keySecret}`).toString("base64")}` },
      body: JSON.stringify({ amount: booking.totalAmount * 100, currency: "INR", receipt: booking.reference, notes: { booking: booking.reference } }),
    });
    if (!response.ok) {
      this.logger.error(`Razorpay order failed: ${response.status} ${await response.text()}`);
      throw new AppError("We couldn't start the payment. Please try again.", HttpStatus.BAD_GATEWAY, "GATEWAY_ERROR");
    }
    const order = (await response.json()) as { id: string; amount: number; currency: string };
    await this.prisma.payment.create({ data: { bookingId: booking.id, provider, providerOrderId: order.id, amount: booking.totalAmount, currency: "INR" } });
    return { provider, orderId: order.id, amount: booking.totalAmount, currency: "INR" as const, keyId: config.razorpay.keyId };
  }

  /** Checkout callback: Razorpay signs `order_id|payment_id` with the key secret. */
  async verifyCheckout(input: z.infer<typeof verifySchema>) {
    if (!config.razorpay.keySecret) throw new AppError("Payments are not configured.", HttpStatus.SERVICE_UNAVAILABLE, "PAYMENTS_DISABLED");
    const expected = hmacHex(config.razorpay.keySecret, `${input.orderId}|${input.paymentId}`);
    if (!safeEqual(expected, input.signature)) throw new AppError("Payment verification failed.", HttpStatus.BAD_REQUEST, "SIGNATURE_INVALID");
    return { reference: await this.capture(input.orderId, input.paymentId) };
  }

  /** Webhooks are stored first; a repeated event id is acknowledged and ignored. */
  async webhook(rawBody: Buffer | undefined, signature: string | undefined, eventId: string | undefined) {
    if (!rawBody || !config.razorpay.webhookSecret) throw new AppError("Webhook not configured.", HttpStatus.SERVICE_UNAVAILABLE, "WEBHOOK_DISABLED");
    const signatureOk = !!signature && safeEqual(hmacHex(config.razorpay.webhookSecret, rawBody), signature);
    const payload = JSON.parse(rawBody.toString("utf8")) as { event: string; payload?: { payment?: { entity?: { id: string; order_id: string; error_description?: string } } } };
    const id = eventId ?? `${payload.event}:${payload.payload?.payment?.entity?.id ?? randomBytes(8).toString("hex")}`;
    try {
      await this.prisma.paymentWebhook.create({ data: { provider: "razorpay", eventId: id, eventType: payload.event, payload: payload as unknown as Prisma.InputJsonValue, signatureOk } });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return { duplicate: true };
      throw error;
    }
    if (!signatureOk) throw new AppError("Invalid signature.", HttpStatus.BAD_REQUEST, "SIGNATURE_INVALID");
    const entity = payload.payload?.payment?.entity;
    try {
      if (payload.event === "payment.captured" && entity) await this.capture(entity.order_id, entity.id);
      if (payload.event === "payment.failed" && entity) await this.fail(entity.order_id, entity.error_description ?? "Payment failed");
      await this.prisma.paymentWebhook.update({ where: { provider_eventId: { provider: "razorpay", eventId: id } }, data: { processedAt: new Date() } });
    } catch (error) {
      await this.prisma.paymentWebhook.update({ where: { provider_eventId: { provider: "razorpay", eventId: id } }, data: { error: error instanceof Error ? error.message : String(error) } });
      throw error;
    }
    return { ok: true };
  }

  /**
   * Idempotent: a payment already captured is left alone. A booking moves to
   * Supplier Pending, never straight to Confirmed; confirmation needs the supplier.
   */
  private async capture(orderId: string, paymentId: string) {
    const outcome = await withRetry(() => this.prisma.$transaction(async (tx) => {
      const payment = await tx.payment.findUnique({ where: { providerOrderId: orderId }, include: { booking: true } });
      if (!payment) throw new AppError("Unknown payment order.", HttpStatus.NOT_FOUND, "NOT_FOUND");
      if (payment.status === "CAPTURED") return { reference: payment.booking.reference, fresh: false, late: false, email: payment.booking.contactEmail };
      await tx.payment.update({ where: { id: payment.id }, data: { status: "CAPTURED", providerPaymentId: paymentId } });
      const settled = await this.settlement.settle(tx, payment.bookingId, { id: payment.id, amount: payment.amount, label: `Payment ${paymentId}` });
      return { ...settled, fresh: true };
    }));
    if (outcome.fresh) {
      await this.notifications.notifyEmailOwner(outcome.email, outcome.late
        ? { title: "Payment received: refund due", body: `${outcome.reference} had already closed, so we'll refund your payment.`, href: `/my-account/bookings/${outcome.reference}` }
        : { title: "Payment received", body: `${outcome.reference} is paid. We're confirming with the supplier.`, href: `/my-account/bookings/${outcome.reference}` });
      await this.notifications.dispatch("payment.captured", "email", outcome.email, { reference: outcome.reference });
      await this.notifications.notifyStaff("payments.read", { title: outcome.late ? "Late payment: refund due" : "Payment received", body: outcome.reference, href: `/admin/bookings/${outcome.reference}` });
    }
    return outcome.reference;
  }

  private async fail(orderId: string, reason: string) {
    await this.prisma.$transaction(async (tx) => {
      const payment = await tx.payment.findUnique({ where: { providerOrderId: orderId } });
      if (!payment || payment.status === "CAPTURED") return;
      await tx.payment.update({ where: { id: payment.id }, data: { status: "FAILED", failureReason: reason } });
      const changed = await tx.booking.updateMany({ where: { id: payment.bookingId, status: "PENDING_PAYMENT" }, data: { status: "PAYMENT_FAILED" } });
      if (changed.count) await tx.bookingStatusHistory.create({ data: { bookingId: payment.bookingId, status: "PAYMENT_FAILED", note: reason } });
    });
  }
}

@ApiTags("Payments")
@Public()
@Controller("payments")
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Get("config")
  paymentConfig() {
    return this.payments.paymentConfig();
  }

  @Post("orders")
  createOrder(@Body(new ZodPipe(orderSchema)) body: z.infer<typeof orderSchema>) {
    return this.payments.createOrder(body.reference, body.provider);
  }

  @HttpCode(200)
  @Post("razorpay/verify")
  verify(@Body(new ZodPipe(verifySchema)) body: z.infer<typeof verifySchema>) {
    return this.payments.verifyCheckout(body);
  }

  @HttpCode(200)
  @Post("webhooks/razorpay")
  webhook(@Req() request: AuthedRequest, @Headers("x-razorpay-signature") signature?: string, @Headers("x-razorpay-event-id") eventId?: string) {
    return this.payments.webhook(request.rawBody, signature, eventId);
  }
}

@Module({ imports: [BookingsModule, NotificationsModule], controllers: [PaymentsController], providers: [PaymentsService, CommissionService, SettlementService], exports: [PaymentsService, SettlementService, CommissionService] })
export class PaymentsModule {}

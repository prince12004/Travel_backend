import { Injectable } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { markCouponUsed } from "../bookings/coupons";
import { commitHeld, type Hold } from "../bookings/inventory";
import { CommissionService } from "../finance/commission.service";

type Tx = Prisma.TransactionClient;

export interface Settled {
  reference: string;
  email: string;
  /** True when money arrived after the booking had closed (it's flagged for refund instead). */
  late: boolean;
}

/**
 * What happens when a booking is paid, whichever way the money came in
 * (online gateway or agent wallet). Runs inside the caller's transaction.
 *
 * The booking moves to Supplier Pending, never straight to Confirmed; the
 * supplier (or staff) confirms it. Held room-nights become booked, a tax
 * invoice is issued, commissions are recorded, and vendors whose stays are in
 * the booking get a reservation request.
 */
@Injectable()
export class SettlementService {
  constructor(private readonly commissions: CommissionService) {}

  async settle(tx: Tx, bookingId: string, payment: { id: string; amount: number; label: string }): Promise<Settled> {
    const booking = await tx.booking.findUniqueOrThrow({ where: { id: bookingId }, include: { items: true } });
    const paid = await tx.booking.updateMany({ where: { id: bookingId, status: { in: ["PENDING_PAYMENT", "PAYMENT_FAILED"] } }, data: { status: "SUPPLIER_PENDING", holdExpiresAt: null } });
    if (paid.count !== 1) {
      // Money arrived after the booking was cancelled (e.g. the hold expired): flag it for refund.
      await tx.booking.update({ where: { id: bookingId }, data: { status: "REFUND_PENDING" } });
      await tx.bookingStatusHistory.create({ data: { bookingId, status: "REFUND_PENDING", note: `${payment.label} received after the booking closed; refund due.` } });
      return { reference: booking.reference, email: booking.contactEmail, late: true };
    }
    await commitHeld(tx, (booking.holds as unknown as Hold[] | null) ?? []);
    await markCouponUsed(tx, bookingId);
    await tx.bookingStatusHistory.createMany({ data: [
      { bookingId, status: "PAID", note: `${payment.label} received.` },
      { bookingId, status: "SUPPLIER_PENDING", note: "Awaiting supplier confirmation." },
    ] });
    await tx.invoice.upsert({ where: { number: `INV-${booking.reference}` }, update: {}, create: { number: `INV-${booking.reference}`, bookingId, kind: "TAX", amount: payment.amount } });
    await this.commissions.recordForBooking(tx, bookingId);

    // Stays and vehicles owned by a vendor need the vendor to accept the reservation.
    const keys = (kind: string) => booking.items.filter((item) => item.kind === kind).map((item) => item.ref.split(":")[1]).filter(Boolean);
    const vendors = [
      ...(await tx.property.findMany({ where: { slug: { in: keys("stay") }, vendorId: { not: null } }, select: { vendorId: true } })),
      ...(await tx.vehicle.findMany({ where: { code: { in: keys("vehicle") }, vendorId: { not: null } }, select: { vendorId: true } })),
    ];
    if (vendors.length) {
      for (const vendorId of new Set(vendors.map((row) => row.vendorId!))) {
        if (!(await tx.vendorReservation.findFirst({ where: { bookingId, vendorId } }))) await tx.vendorReservation.create({ data: { bookingId, vendorId } });
      }
    }
    return { reference: booking.reference, email: booking.contactEmail, late: false };
  }
}

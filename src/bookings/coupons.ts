import { HttpStatus } from "@nestjs/common";
import type { Prisma, PrismaClient } from "@prisma/client";
import { couponDiscount, withCoupon } from "@travel/pricing";
import type { BookingDraft, PriceBreakdown } from "@travel/types";
import { AppError } from "../common/http";

type Db = PrismaClient | Prisma.TransactionClient;

/** An unpaid booking holds its coupon use for this long; paid uses count for good. */
export const COUPON_HOLD_MINUTES = 30;

const fail = (message: string, code: string) => new AppError(message, HttpStatus.UNPROCESSABLE_ENTITY, code);
const today = () => new Date().toISOString().slice(0, 10);

/** Vendors whose stays or vehicles are in a draft. */
export async function draftVendorIds(db: Db, draft: Pick<BookingDraft, "items">) {
  const keys = (kind: string) => draft.items.filter((item) => item.ref.startsWith(`${kind}:`)).map((item) => item.ref.split(":")[1]).filter(Boolean);
  const rows = [
    ...(await db.property.findMany({ where: { slug: { in: keys("stay") }, vendorId: { not: null } }, select: { vendorId: true } })),
    ...(await db.vehicle.findMany({ where: { code: { in: keys("vehicle") }, vendorId: { not: null } }, select: { vendorId: true } })),
  ];
  return [...new Set(rows.map((row) => row.vendorId!))];
}

/** Uses that count against limits: paid ones, plus unpaid ones still within the hold window. */
function counting(extra: Prisma.CouponRedemptionWhereInput): Prisma.CouponRedemptionWhereInput {
  return { ...extra, OR: [{ status: "USED" }, { status: "RESERVED", createdAt: { gt: new Date(Date.now() - COUPON_HOLD_MINUTES * 60_000) } }] };
}

/**
 * Checks a coupon against a priced draft and returns the new price. Throws a
 * clear message for each reason a coupon can't be used.
 */
export async function evaluateCoupon(db: Db, rawCode: string, draft: Pick<BookingDraft, "category" | "items" | "price">, email: string | null) {
  const code = rawCode.trim().toUpperCase();
  const coupon = await db.coupon.findUnique({ where: { code } });
  if (!coupon || !coupon.active) throw fail("That coupon code isn't valid.", "COUPON_INVALID");
  if (coupon.startsAt && coupon.startsAt.toISOString().slice(0, 10) > today()) throw fail("That coupon isn't active yet.", "COUPON_NOT_STARTED");
  if (coupon.expiresAt && coupon.expiresAt.toISOString().slice(0, 10) < today()) throw fail("That coupon has expired.", "COUPON_EXPIRED");
  if (coupon.categories.length && !coupon.categories.includes(draft.category)) throw fail("That coupon doesn't apply to this kind of booking.", "COUPON_NOT_APPLICABLE");
  if (coupon.vendorId && !(await draftVendorIds(db, draft)).includes(coupon.vendorId)) throw fail("That coupon doesn't apply to this booking.", "COUPON_NOT_APPLICABLE");
  const base = draft.price.subtotal - draft.price.discount;
  if (base < coupon.minOrder) throw fail(`That coupon needs a booking of at least ₹${coupon.minOrder.toLocaleString("en-IN")} before taxes.`, "COUPON_MIN_ORDER");
  if (coupon.usageLimit != null && (await db.couponRedemption.count({ where: counting({ couponId: coupon.id }) })) >= coupon.usageLimit) throw fail("That coupon has been fully used.", "COUPON_USED_UP");
  if (email && coupon.perUserLimit != null && (await db.couponRedemption.count({ where: counting({ couponId: coupon.id, email: email.toLowerCase() }) })) >= coupon.perUserLimit) throw fail("You've already used this coupon.", "COUPON_USER_LIMIT");
  const discount = couponDiscount({ type: coupon.type as "PERCENT" | "FIXED", value: coupon.value, maxDiscount: coupon.maxDiscount }, draft.price);
  if (discount <= 0) throw fail("That coupon doesn't reduce this booking.", "COUPON_NOT_APPLICABLE");
  const price: PriceBreakdown = withCoupon(draft.price, code, discount);
  return { coupon, code, discount, price };
}

/** Paid: the use counts for good. */
export function markCouponUsed(tx: Db, bookingId: string) {
  return tx.couponRedemption.updateMany({ where: { bookingId, status: "RESERVED" }, data: { status: "USED" } });
}

/** Cancelled before payment: the use no longer counts. */
export function releaseCoupon(tx: Db, bookingId: string) {
  return tx.couponRedemption.updateMany({ where: { bookingId, status: "RESERVED" }, data: { status: "RELEASED" } });
}

import { Injectable } from "@nestjs/common";
import type { CommissionRule, Prisma } from "@prisma/client";

type Tx = Prisma.TransactionClient;

export const CATEGORY: Record<string, string> = { FLIGHT: "flight", HOTEL: "hotel", VILLA: "villa", RESORT: "resort", PACKAGE: "package", CUSTOM_PACKAGE: "custom-package", VEHICLE: "vehicle" };

/** Picks the most specific active rule: PARTY, then LISTING, then CATEGORY, then GLOBAL. */
export function pick(rules: CommissionRule[], party: string, category: string, listing?: string, partyId?: string) {
  const candidates = rules.filter((rule) => rule.active && rule.party === party);
  return (
    candidates.find((rule) => rule.scope === "PARTY" && partyId && rule.partyId === partyId) ??
    candidates.find((rule) => rule.scope === "LISTING" && listing && rule.listingRef === listing) ??
    candidates.find((rule) => rule.scope === "CATEGORY" && rule.category === category) ??
    candidates.find((rule) => rule.scope === "GLOBAL")
  );
}

/**
 * Splits a paid booking into ledger rows: the platform's commission, the
 * vendor's earning (stays they own) and the agent's margin. Runs inside the
 * payment-capture transaction so money and records stay consistent.
 */
@Injectable()
export class CommissionService {
  /**
   * The agent's commission rule for a listing, for showing earnings before
   * booking. `category` uses the lower-case names (hotel, package, ...).
   */
  agentRate(rules: CommissionRule[], agentId: string, category: string, listing?: string) {
    const rule = pick(rules, "AGENT", category, listing, agentId);
    return { percent: rule ? Number(rule.percent) : 0, flat: rule?.flatAmount ?? 0 };
  }

  async recordForBooking(tx: Tx, bookingId: string) {
    const booking = await tx.booking.findUniqueOrThrow({ where: { id: bookingId }, include: { items: true } });
    if (await tx.commissionTransaction.count({ where: { bookingId } })) return;
    const rules = await tx.commissionRule.findMany({ where: { active: true } });
    const category = CATEGORY[booking.category];
    const price = booking.priceSnapshot as { subtotal?: number; discount?: number; lines?: { kind: string; amount: number }[] };
    // Commission is earned on the net selling price, before taxes and fees.
    const base = Math.max(0, (price.subtotal ?? booking.totalAmount) - (price.discount ?? 0));
    const amount = (rule: CommissionRule | undefined, on: number) => (rule ? Math.round((on * Number(rule.percent)) / 100) + rule.flatAmount : 0);

    // Work out which part of the price belongs to which vendor's stay or vehicle.
    const parts = await this.vendorParts(tx, booking, price, base);
    const rows: Prisma.CommissionTransactionCreateManyInput[] = [];
    let platform = 0;
    let platformRuleId: string | undefined;
    for (const part of parts) {
      const rule = pick(rules, "PLATFORM", part.category, part.listing, part.vendorId);
      const share = Math.min(part.amount, amount(rule, part.amount));
      platform += share;
      platformRuleId ??= rule?.id;
      rows.push({ bookingId, party: "VENDOR", partyId: part.vendorId, amount: part.amount - share, ruleId: rule?.id });
    }
    // Whatever isn't a vendor's (platform-owned inventory, services) earns the booking's platform rate.
    const own = base - parts.reduce((sum, part) => sum + part.amount, 0);
    if (own > 0) {
      const rule = pick(rules, "PLATFORM", category, parts.length ? undefined : booking.items[0]?.ref.split(":")[1]);
      platform += amount(rule, own);
      platformRuleId = rule?.id ?? platformRuleId;
    }
    rows.unshift({ bookingId, party: "PLATFORM", amount: platform, ruleId: platformRuleId, settled: true });
    if (booking.agentId) {
      const listing = booking.items[0]?.ref.split(":")[1];
      const agentRule = pick(rules, "AGENT", category, listing, booking.agentId);
      rows.push({ bookingId, party: "AGENT", partyId: booking.agentId, amount: amount(agentRule, base), ruleId: agentRule?.id });
    }
    await tx.commissionTransaction.createMany({ data: rows });
  }

  /**
   * Vendor-owned parts of a booking. A single stay is the whole net price; in a
   * custom package each stay and the vehicle has its own price line (in the
   * same order as the booked items), and the long-stay saving is shared across
   * the stays.
   */
  private async vendorParts(tx: Tx, booking: Prisma.BookingGetPayload<{ include: { items: true } }>, price: { lines?: { kind: string; amount: number }[] }, base: number) {
    const parts: { vendorId: string; amount: number; category: string; listing: string }[] = [];
    const owner = async (item: { kind: string; ref: string }) => {
      const key = item.ref.split(":")[1];
      if (item.kind === "stay") {
        const property = await tx.property.findUnique({ where: { slug: key }, select: { vendorId: true, type: true } });
        return property?.vendorId ? { vendorId: property.vendorId, category: property.type.toLowerCase(), listing: key } : null;
      }
      if (item.kind === "vehicle") {
        const vehicle = await tx.vehicle.findUnique({ where: { code: key }, select: { vendorId: true } });
        return vehicle?.vendorId ? { vendorId: vehicle.vendorId, category: "vehicle", listing: key } : null;
      }
      return null;
    };
    if (booking.category !== "CUSTOM_PACKAGE") {
      const item = booking.items.find((entry) => entry.kind === "stay");
      const found = item ? await owner(item) : null;
      if (found) parts.push({ ...found, amount: base });
      return parts;
    }
    const charges = (price.lines ?? []).filter((line) => line.kind === "charge");
    const discount = (price.lines ?? []).filter((line) => line.kind === "discount").reduce((sum, line) => sum + line.amount, 0);
    const stayTotal = booking.items.reduce((sum, item, index) => sum + (item.kind === "stay" ? charges[index]?.amount ?? 0 : 0), 0);
    for (const [index, item] of booking.items.entries()) {
      const found = await owner(item);
      const charge = charges[index]?.amount ?? 0;
      if (!found || !charge) continue;
      const saving = item.kind === "stay" && stayTotal ? Math.round((discount * charge) / stayTotal) : 0;
      parts.push({ ...found, amount: Math.max(0, charge - saving) });
    }
    return parts;
  }
}

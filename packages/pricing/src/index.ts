import type { CustomPackageDraft, PriceBreakdown, PriceLine, PricingRules, Property, Room, Vehicle, AddOnService } from "@travel/types";

/**
 * The single pricing engine. The browser uses it for live estimates; the
 * Phase 2 server runs the same functions with database rates and stores the
 * result as the booking's price snapshot.
 */

const round = (value: number) => Math.round(value);

export function finalise(lines: PriceLine[]): PriceBreakdown {
  const sum = (kind: PriceLine["kind"]) => lines.filter((line) => line.kind === kind).reduce((total, line) => total + line.amount, 0);
  const subtotal = sum("charge");
  const discount = sum("discount");
  const tax = sum("tax");
  const fees = sum("fee");
  return { lines, subtotal, discount, tax, fees, total: subtotal - discount + tax + fees, currency: "INR", calculatedAt: new Date().toISOString() };
}

export function nightsBetween(start: string, end: string) {
  const ms = Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`);
  return Math.max(0, Math.round(ms / 86_400_000));
}

/** Nightly rate on a given date, honouring seasonal prices. */
export function roomRateFor(room: Room, date: string) {
  return room.seasonal?.find((season) => date >= season.start && date <= season.end)?.pricePerNight ?? room.pricePerNight;
}

/** Per-person package price for a departure date, honouring seasonal prices. */
export function packagePriceFor(pkg: { startingPrice: number; seasonalPrices?: { start: string; end: string; perPerson: number }[] }, date?: string) {
  if (!date) return pkg.startingPrice;
  return pkg.seasonalPrices?.find((season) => date >= season.start && date <= season.end)?.perPerson ?? pkg.startingPrice;
}

function stayCost(room: Room, nights: number, rooms: number, checkIn?: string) {
  if (!checkIn || !room.seasonal?.length) return room.pricePerNight * nights * rooms;
  let total = 0;
  for (let index = 0; index < nights; index += 1) {
    const date = new Date(Date.parse(`${checkIn}T00:00:00Z`) + index * 86_400_000).toISOString().slice(0, 10);
    total += roomRateFor(room, date) * rooms;
  }
  return total;
}

export function priceStay(room: Room, nights: number, rooms: number, rules: PricingRules, checkIn?: string): PriceBreakdown {
  const lines: PriceLine[] = [{ label: `${room.name}`, detail: `${rooms} room${rooms > 1 ? "s" : ""} × ${nights} night${nights > 1 ? "s" : ""}`, amount: stayCost(room, nights, rooms, checkIn), kind: "charge" }];
  const subtotal = lines[0].amount;
  if (nights >= rules.longStayDiscount.minNights) {
    lines.push({ label: `Long-stay saving (${rules.longStayDiscount.percent}%)`, amount: round((subtotal * rules.longStayDiscount.percent) / 100), kind: "discount" });
  }
  const discounted = subtotal - (lines[1]?.amount ?? 0);
  lines.push({ label: "Taxes", detail: `${rules.taxRates.stay * 100}%`, amount: round(discounted * rules.taxRates.stay), kind: "tax" });
  if (rules.platformFee.stay) lines.push({ label: "Convenience fee", amount: rules.platformFee.stay, kind: "fee" });
  return finalise(lines);
}

export function pricePackage(perPerson: number, adults: number, children: number, rules: PricingRules): PriceBreakdown {
  const lines: PriceLine[] = [{ label: "Adults", detail: `${adults} × ₹${perPerson.toLocaleString("en-IN")}`, amount: perPerson * adults, kind: "charge" }];
  if (children > 0) {
    const childFare = round(perPerson * rules.childPackageFactor);
    lines.push({ label: "Children", detail: `${children} × ₹${childFare.toLocaleString("en-IN")}`, amount: childFare * children, kind: "charge" });
  }
  const subtotal = lines.reduce((total, line) => total + line.amount, 0);
  lines.push({ label: "Taxes", detail: `${rules.taxRates.package * 100}%`, amount: round(subtotal * rules.taxRates.package), kind: "tax" });
  if (rules.platformFee.package) lines.push({ label: "Convenience fee", amount: rules.platformFee.package, kind: "fee" });
  return finalise(lines);
}

export function priceFlight(baseFare: number, taxes: number, rules: PricingRules): PriceBreakdown {
  const lines: PriceLine[] = [
    { label: "Base fare", amount: baseFare, kind: "charge" },
    { label: "Airline taxes and fees", amount: taxes, kind: "tax" },
  ];
  if (rules.platformFee.flight) lines.push({ label: "Convenience fee", amount: rules.platformFee.flight, kind: "fee" });
  return finalise(lines);
}

export function serviceQuantityLabel(service: AddOnService, quantity: number, days: number, travellers: number) {
  switch (service.unit) {
    case "per-trip": return { units: quantity, detail: `${quantity} × trip` };
    case "per-day": return { units: quantity * days, detail: `${quantity} × ${days} day${days > 1 ? "s" : ""}` };
    case "per-person": return { units: quantity * travellers, detail: `${travellers} traveller${travellers > 1 ? "s" : ""}` };
    case "per-person-per-day": return { units: quantity * travellers * days, detail: `${travellers} × ${days} day${days > 1 ? "s" : ""}` };
  }
}

export interface CustomPackageCatalog {
  properties: Property[];
  vehicles: Vehicle[];
  services: AddOnService[];
  rules: PricingRules;
}

export interface CustomPackageQuote {
  breakdown: PriceBreakdown;
  days: number;
  nights: number;
  warnings: string[];
}

export function priceCustomPackage(draft: CustomPackageDraft, catalog: CustomPackageCatalog): CustomPackageQuote {
  const { rules } = catalog;
  const warnings: string[] = [];
  const nights = draft.startDate && draft.endDate ? nightsBetween(draft.startDate, draft.endDate) : draft.stays.reduce((total, stay) => total + stay.nights, 0);
  const days = nights + 1;
  const travellers = draft.adults + draft.children;
  const lines: PriceLine[] = [];

  let stayNights = 0;
  let stayTotal = 0;
  for (const stay of draft.stays) {
    const property = catalog.properties.find((item) => item.slug === stay.propertySlug);
    const room = property?.rooms.find((item) => item.id === stay.roomId);
    if (!property || !room) {
      warnings.push("A selected stay is no longer available.");
      continue;
    }
    if (stay.rooms > room.inventory) warnings.push(`${property.name} has only ${room.inventory} ${room.name} rooms.`);
    const capacity = (room.maxAdults + room.maxChildren) * stay.rooms;
    if (travellers > capacity && draft.stays.length === 1) warnings.push(`${stay.rooms} × ${room.name} sleeps up to ${capacity}. Add rooms for ${travellers} travellers.`);
    const stayStart = draft.startDate ? new Date(Date.parse(`${draft.startDate}T00:00:00Z`) + stayNights * 86_400_000).toISOString().slice(0, 10) : undefined;
    stayNights += stay.nights;
    const amount = stayCost(room, stay.nights, stay.rooms, stayStart);
    stayTotal += amount;
    lines.push({ label: `${property.name}, ${room.name}`, detail: `${stay.rooms} room${stay.rooms > 1 ? "s" : ""} × ${stay.nights} night${stay.nights > 1 ? "s" : ""}`, amount, kind: "charge" });
  }
  if (nights > 0 && draft.stays.length > 0 && stayNights !== nights) warnings.push(`Your stays cover ${stayNights} of ${nights} nights.`);

  let vehicleTotal = 0;
  const vehicle = catalog.vehicles.find((item) => item.id === draft.vehicleId);
  if (vehicle && days > 0) {
    if (travellers > vehicle.seats) warnings.push(`${vehicle.name} seats ${vehicle.seats}. Choose a larger vehicle for ${travellers} travellers.`);
    vehicleTotal = (vehicle.perDay + vehicle.driverAllowancePerDay) * days;
    lines.push({ label: vehicle.name, detail: `${days} day${days > 1 ? "s" : ""}, incl. driver allowance`, amount: vehicleTotal, kind: "charge" });
  }

  let servicesTotal = 0;
  for (const selection of draft.services) {
    const service = catalog.services.find((item) => item.id === selection.id);
    if (!service || selection.quantity < 1) continue;
    const { units, detail } = serviceQuantityLabel(service, selection.quantity, Math.max(days, 1), Math.max(travellers, 1));
    const amount = service.amount * units;
    servicesTotal += amount;
    lines.push({ label: service.name, detail, amount, kind: "charge" });
  }

  if (stayNights >= rules.longStayDiscount.minNights) {
    lines.push({ label: `Long-stay saving (${rules.longStayDiscount.percent}% on stays)`, amount: round((stayTotal * rules.longStayDiscount.percent) / 100), kind: "discount" });
  }
  const stayDiscount = lines.find((line) => line.kind === "discount")?.amount ?? 0;
  const tax = round((stayTotal - stayDiscount) * rules.taxRates.stay + vehicleTotal * rules.taxRates.vehicle + servicesTotal * rules.taxRates.services);
  if (tax > 0) lines.push({ label: "Taxes", amount: tax, kind: "tax" });
  if (lines.some((line) => line.kind === "charge")) lines.push({ label: "Platform charges", amount: rules.platformFee.custom, kind: "fee" });

  return { breakdown: finalise(lines), days: nights > 0 ? days : 0, nights, warnings };
}
export * from "./booking";
export * from "./schedule";

/* ---------- Coupons ---------- */

export interface CouponRule {
  type: "PERCENT" | "FIXED";
  /** Percent (1-100) or rupees. */
  value: number;
  /** Cap for percentage coupons, in rupees. */
  maxDiscount?: number | null;
}

/** The amount a coupon takes off: computed on the pre-tax amount (charges less other discounts). */
export function couponDiscount(rule: CouponRule, price: PriceBreakdown) {
  const base = Math.max(0, price.subtotal - price.discount);
  const raw = rule.type === "PERCENT" ? round((base * rule.value) / 100) : rule.value;
  return Math.max(0, Math.min(base, rule.maxDiscount ? Math.min(raw, rule.maxDiscount) : raw));
}

/**
 * Adds a coupon line to a price. Tax is charged on the discounted amount, so
 * each tax line is reduced in proportion; fees are unchanged.
 */
export function withCoupon(price: PriceBreakdown, code: string, discount: number): PriceBreakdown {
  if (discount <= 0) return price;
  const base = Math.max(0, price.subtotal - price.discount);
  const factor = base > 0 ? (base - discount) / base : 1;
  const lines: PriceLine[] = [];
  for (const line of price.lines) {
    if (line.kind === "tax") {
      if (!lines.some((item) => item.kind === "discount" && item.label === `Coupon ${code}`)) lines.push({ label: `Coupon ${code}`, amount: discount, kind: "discount" });
      lines.push({ ...line, amount: round(line.amount * factor) });
    } else lines.push(line);
  }
  if (!lines.some((item) => item.label === `Coupon ${code}`)) lines.push({ label: `Coupon ${code}`, amount: discount, kind: "discount" });
  return finalise(lines);
}

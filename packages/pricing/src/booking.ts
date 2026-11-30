import type { BookingDraft, BookingQuoteRequest, CustomPackageDraft, FlightOffer, FlightSearchParams, HolidayPackage, PricingRules, Property, Vehicle, AddOnService } from "@travel/types";
import { nightsBetween, packagePriceFor, priceCustomPackage, priceFlight, pricePackage, priceStay } from "./index";

/** Data the booking engine needs, read from the database by the server. */
export interface BookingCatalog {
  rules(): Promise<PricingRules>;
  property(slug: string): Promise<Property | null>;
  packageBySlug(slug: string): Promise<HolidayPackage | null>;
  flights(search: FlightSearchParams): Promise<FlightOffer[]>;
  customCatalog(): Promise<{ properties: Property[]; vehicles: Vehicle[]; services: AddOnService[] }>;
}

export class BookingRejected extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BookingRejected";
  }
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const DAY = 86_400_000;
const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
const today = () => new Date().toISOString().slice(0, 10);
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

function stayNights(checkIn: string, nights: number) {
  return Array.from({ length: nights }, (_, index) => addDays(checkIn, index));
}

/**
 * Turns what the customer chose into a priced booking. Every price comes from
 * the catalog, so the result can't be tampered with by the client.
 */
export async function buildBookingDraft(quote: BookingQuoteRequest, catalog: BookingCatalog): Promise<BookingDraft> {
  const rules = await catalog.rules();

  if (quote.kind === "stay") {
    const property = await catalog.property(quote.property);
    const room = property?.rooms.find((item) => item.id === quote.room);
    if (!property || !room) throw new BookingRejected("That stay is no longer available.");
    if (!ISO.test(quote.checkIn) || !ISO.test(quote.checkOut) || quote.checkIn < today()) throw new BookingRejected("Choose valid dates from today onwards.");
    const nights = nightsBetween(quote.checkIn, quote.checkOut);
    if (nights < 1 || nights > 30) throw new BookingRejected("Stays must be between 1 and 30 nights.");
    if (quote.rooms < 1 || quote.rooms > room.inventory) throw new BookingRejected(`Choose between 1 and ${room.inventory} rooms.`);
    if (quote.adults > room.maxAdults * quote.rooms || quote.adults + quote.children > (room.maxAdults + room.maxChildren) * quote.rooms) throw new BookingRejected("Not enough room for that many guests.");
    return {
      category: property.type,
      title: property.name,
      subtitle: `${quote.rooms} × ${room.name} · ${plural(nights, "night")} · ${plural(quote.adults, "adult")}${quote.children ? `, ${plural(quote.children, "child")}` : ""}`,
      image: property.images[0],
      travelStart: quote.checkIn,
      travelEnd: quote.checkOut,
      items: [{ ref: `stay:${property.slug}:${room.id}:${quote.checkIn}:${quote.checkOut}:${quote.rooms}`, label: `${property.name}, ${room.name}`, detail: `${plural(nights, "night")}, ${plural(quote.rooms, "room")}. ${property.policies.cancellation}` }],
      price: priceStay(room, nights, quote.rooms, rules, quote.checkIn),
      destinationSlugs: [property.destinationSlug],
      holds: stayNights(quote.checkIn, nights).map((date) => ({ propertySlug: property.slug, roomId: room.id, date, rooms: quote.rooms })),
    };
  }

  if (quote.kind === "package") {
    const item = await catalog.packageBySlug(quote.slug);
    if (!item) throw new BookingRejected("That holiday is no longer available.");
    if (!item.departures.includes(quote.date)) throw new BookingRejected("That departure date isn't available. Choose another date.");
    if (quote.adults < 1 || quote.adults > 12 || quote.children < 0 || quote.children > 8) throw new BookingRejected("Check the number of travellers.");
    return {
      category: "package",
      title: item.title,
      subtitle: `${item.nights}N/${item.days}D · ${plural(quote.adults, "adult")}${quote.children ? `, ${plural(quote.children, "child")}` : ""}`,
      image: item.image,
      travelStart: quote.date,
      travelEnd: addDays(quote.date, item.nights),
      items: [{ ref: `package:${item.slug}:${quote.date}`, label: item.title, detail: item.stays.map((stay) => `${stay.city} (${stay.nights}N)`).join(" → ") }],
      price: pricePackage(packagePriceFor(item, quote.date), quote.adults, quote.children, rules),
      destinationSlugs: item.destinationSlugs,
      holds: [],
    };
  }

  if (quote.kind === "flight") {
    if (quote.offerIds.length !== quote.search.legs.length) throw new BookingRejected("Choose a flight for every leg.");
    const offers = await catalog.flights(quote.search);
    const chosen = quote.offerIds.map((id) => offers.find((offer) => offer.id === id));
    if (chosen.some((offer) => !offer)) throw new BookingRejected("That fare is no longer available. Search again for current fares.");
    const flights = chosen as FlightOffer[];
    const route = flights.map((flight) => flight.from).concat(flights[flights.length - 1].to).join(" → ");
    const travellers = quote.search.adults + quote.search.children + quote.search.infants;
    return {
      category: "flight",
      title: `Flight ${route}`,
      subtitle: `${flights[0].airline} · ${plural(travellers, "traveller")} · ${quote.search.travelClass}${flights[0].source === "sample" ? " · sample fare" : ""}`,
      image: undefined,
      travelStart: flights[0].date,
      travelEnd: flights[flights.length - 1].date,
      items: flights.map((flight) => ({ ref: `flight:${flight.id}`, label: `${flight.airline} ${flight.flightNo}`, detail: `${flight.from} ${flight.departs} → ${flight.to} ${flight.arrives}, ${flight.date}` })),
      price: priceFlight(flights.reduce((sum, flight) => sum + flight.baseFare, 0), flights.reduce((sum, flight) => sum + flight.taxes, 0), rules),
      destinationSlugs: [],
      holds: [],
    };
  }

  const draft: CustomPackageDraft = quote.draft;
  if (!draft.stays.length || !draft.startDate || !draft.endDate) throw new BookingRejected("Add at least one stay and your travel dates.");
  if (draft.startDate < today()) throw new BookingRejected("Travel dates must be from today onwards.");
  const custom = await catalog.customCatalog();
  const quoted = priceCustomPackage(draft, { ...custom, rules });
  if (quoted.warnings.length) throw new BookingRejected(quoted.warnings[0]);
  // Stays run back to back from the start date, in the order they were added.
  let cursor = draft.startDate;
  const holds: BookingDraft["holds"] = [];
  const items: BookingDraft["items"] = [];
  for (const stay of draft.stays) {
    const property = custom.properties.find((item) => item.slug === stay.propertySlug)!;
    const room = property.rooms.find((item) => item.id === stay.roomId)!;
    holds.push(...stayNights(cursor, stay.nights).map((date) => ({ propertySlug: property.slug, roomId: room.id, date, rooms: stay.rooms })));
    items.push({ ref: `stay:${property.slug}:${room.id}:${cursor}:${addDays(cursor, stay.nights)}:${stay.rooms}`, label: `${property.name}, ${room.name}`, detail: `${plural(stay.rooms, "room")} × ${plural(stay.nights, "night")} from ${cursor}` });
    cursor = addDays(cursor, stay.nights);
  }
  const vehicle = custom.vehicles.find((item) => item.id === draft.vehicleId);
  if (vehicle) items.push({ ref: `vehicle:${vehicle.id}`, label: vehicle.name, detail: `${quoted.days} days with driver` });
  for (const service of draft.services) {
    const match = custom.services.find((item) => item.id === service.id);
    if (match) items.push({ ref: `service:${match.id}`, label: match.name, detail: match.description });
  }
  return {
    category: "custom-package",
    title: `Custom holiday: ${draft.destinations.join(", ")}`,
    subtitle: `${quoted.nights}N/${quoted.days}D · ${plural(draft.adults, "adult")}, ${plural(draft.children, "child")} · pickup ${draft.pickup}`,
    image: custom.properties.find((item) => item.slug === draft.stays[0].propertySlug)?.images[0],
    travelStart: draft.startDate,
    travelEnd: draft.endDate,
    items,
    price: quoted.breakdown,
    destinationSlugs: [...new Set(draft.stays.map((stay) => custom.properties.find((item) => item.slug === stay.propertySlug)?.destinationSlug).filter((slug): slug is string => !!slug))],
    holds,
  };
}

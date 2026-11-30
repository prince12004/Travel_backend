import { HttpStatus, Injectable } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { upcomingDepartures, type BookingCatalog } from "@travel/pricing";
import type {
  AddOnService, BlogPost, Category, Destination, EditorialCollection, Faq, FooterColumn, HolidayPackage, IndiaHighlight, NavItem, Offer,
  PricingRules, Property, PropertyType, Region, Review, SiteSettings, StaticPage, Testimonial, Vehicle,
} from "@travel/types";
import { AppError } from "../common/http";
import { BANNER_PLACEMENT_KEYS } from "./placements";
import { seoView } from "../common/seo";
import { PrismaService } from "../prisma/prisma.service";

const iso = (date: Date) => date.toISOString().slice(0, 10);
const regionLabel = (region: string): Region => (region === "INTERNATIONAL" ? "International" : "Domestic");
const reviewOf = (row: { name: string; city: string; rating: number; text: string; visitedOn: Date }): Review => ({ name: row.name, city: row.city, rating: row.rating, text: row.text, date: iso(row.visitedOn) });

const propertyInclude = {
  images: { orderBy: { sortOrder: "asc" } },
  amenities: { include: { amenity: true } },
  rooms: { where: { active: true }, include: { images: { orderBy: { sortOrder: "asc" } }, seasonal: { where: { endDate: { gte: new Date(Date.now() - 86_400_000) } }, orderBy: { startDate: "asc" } } }, orderBy: { pricePerNight: "asc" } },
  policy: true,
  city: { include: { country: true } },
  destination: { select: { slug: true } },
  reviews: { where: { status: "APPROVED" }, orderBy: { visitedOn: "desc" }, take: 6 },
  seo: true,
} satisfies Prisma.PropertyInclude;

const packageInclude = {
  destinations: { include: { destination: { select: { slug: true, region: true } } }, orderBy: { sortOrder: "asc" } },
  itinerary: { orderBy: { day: "asc" } },
  inclusions: { orderBy: { sortOrder: "asc" } },
  exclusions: { orderBy: { sortOrder: "asc" } },
  images: { orderBy: { sortOrder: "asc" } },
  prices: true,
  reviews: { where: { status: "APPROVED" }, orderBy: { visitedOn: "desc" }, take: 6 },
  seo: true,
} satisfies Prisma.HolidayPackageInclude;

type PropertyRow = Prisma.PropertyGetPayload<{ include: typeof propertyInclude }>;
type PackageRow = Prisma.HolidayPackageGetPayload<{ include: typeof packageInclude }>;

/**
 * Reads published content from the database and returns it in the same shapes
 * the website used in Phase 1, so pages didn't need to change.
 */
/** Homepage section slots, in page order. The design is fixed; staff fill each slot and switch it on. */
export const HOMEPAGE_SLOTS: { key: string; label: string; content: Record<string, unknown> }[] = [
  { key: "trust", label: "Trust bar (under the hero)", content: { items: [] } },
  { key: "offers", label: "Offers", content: {} },
  { key: "destinations", label: "Destinations", content: {} },
  { key: "packages", label: "Holiday packages", content: {} },
  { key: "collections", label: "International collections", content: { items: [], regions: {} } },
  { key: "india", label: "India highlights", content: { items: [] } },
  { key: "why", label: "Why choose us", content: { items: [] } },
  { key: "blog", label: "Blog", content: {} },
  { key: "testimonials", label: "Testimonials", content: {} },
  { key: "newsletter", label: "Newsletter sign-up", content: { subtitle: "" } },
];

/** Icons staff can pick for trust and "why choose us" items (drawn by the website). */
export const SECTION_ICONS = ["experts", "price", "secure", "support", "custom", "planning", "assistance", "map", "calendar", "star", "heart", "globe"] as const;

@Injectable()
export class ContentService {
  constructor(private readonly prisma: PrismaService) {}

  async setting<T>(key: string, fallback: T): Promise<T> {
    const row = await this.prisma.systemSetting.findUnique({ where: { key } });
    return (row?.value as T) ?? fallback;
  }

  /* ----- CMS ----- */

  site() {
    return this.setting<SiteSettings | null>("site", null);
  }

  async navigation(): Promise<NavItem[]> {
    const rows = await this.prisma.navigationItem.findMany({ where: { menu: "header", parentId: null, active: true }, orderBy: { sortOrder: "asc" }, include: { children: { where: { active: true }, orderBy: { sortOrder: "asc" } } } });
    return rows.map((row) => ({ label: row.label, href: row.href, secondary: row.secondary || undefined, highlight: row.highlight || undefined, children: row.children.length ? row.children.map((child) => ({ label: child.label, href: child.href })) : undefined }));
  }

  async footer(): Promise<FooterColumn[]> {
    const rows = await this.prisma.navigationItem.findMany({ where: { menu: "footer", active: true }, orderBy: { sortOrder: "asc" } });
    const columns = new Map<string, FooterColumn>();
    for (const row of rows) {
      const title = row.group ?? "Links";
      if (!columns.has(title)) columns.set(title, { title, links: [] });
      columns.get(title)!.links.push({ label: row.label, href: row.href });
    }
    return [...columns.values()];
  }

  async offers(): Promise<Offer[]> {
    const rows = await this.prisma.offer.findMany({ where: { active: true }, orderBy: { sortOrder: "asc" } });
    return rows.map((row) => ({
      id: row.id, slug: row.slug, title: row.title, description: row.description, startingPrice: row.startingPrice, priceUnit: row.priceUnit, image: row.image,
      badge: row.badge, category: row.category as Offer["category"], code: row.code ?? undefined, validUntil: iso(row.validUntil), terms: row.terms, href: row.href,
      action: { tab: row.searchTab as Offer["action"]["tab"] },
    }));
  }

  async testimonials(): Promise<Testimonial[]> {
    const rows = await this.prisma.testimonial.findMany({ where: { active: true }, orderBy: { sortOrder: "asc" } });
    return rows.map((row) => ({ id: row.id, name: row.name, city: row.city, image: row.image, rating: row.rating, destination: row.destination, review: row.review }));
  }

  async faqs(): Promise<Faq[]> {
    const rows = await this.prisma.faq.findMany({ where: { active: true }, orderBy: { sortOrder: "asc" } });
    return rows.map((row) => ({ category: row.category, question: row.question, answer: row.answer }));
  }

  async page(slug: string): Promise<StaticPage | null> {
    const row = await this.prisma.page.findFirst({ where: { slug, status: "PUBLISHED" }, include: { seo: true } });
    if (!row) return null;
    return { slug: row.slug, title: row.title, summary: row.summary, updatedAt: iso(row.updatedAt), sections: row.sections as unknown as StaticPage["sections"], seo: seoView(row.seo) };
  }

  private async section<T>(key: string) {
    const row = await this.prisma.homepageSection.findUnique({ where: { key } });
    return row?.enabled ? (row.content as T) : null;
  }

  /** The first active banner of a placement (see placements.ts), for a page hero. */
  async banner(placement: string) {
    if (!BANNER_PLACEMENT_KEYS.includes(placement)) return null;
    const row = await this.prisma.banner.findFirst({ where: { placement, active: true }, orderBy: { sortOrder: "asc" } });
    return row ? { heading: row.heading, subtitle: row.subtitle ?? null, image: row.image } : null;
  }

  async homepage() {
    const [offers, testimonials, collections, india, packageCategories, newsletter, sections, banner, trust, why] = await Promise.all([
      this.offers(),
      this.testimonials(),
      this.section<{ items: EditorialCollection[] }>("collections"),
      this.section<{ items: IndiaHighlight[] }>("india"),
      this.categories("package"),
      this.section<{ subtitle: string; image?: string | null }>("newsletter"),
      this.prisma.homepageSection.findMany({ select: { key: true, enabled: true, title: true, content: true } }),
      this.prisma.banner.findFirst({ where: { placement: "home.hero", active: true }, orderBy: { sortOrder: "asc" } }),
      this.section<{ items: { icon: string; title: string; description: string }[] }>("trust"),
      this.section<{ items: { icon: string; title: string; description: string }[]; image?: string | null }>("why"),
    ]);
    return {
      // Comes only from Admin → Banners; with no active banner the hero shows just the search panel.
      hero: banner ? { heading: banner.heading, subtitle: banner.subtitle ?? "", image: banner.image, ctaText: banner.ctaText ?? undefined, ctaHref: banner.ctaHref ?? undefined } : null,
      // A section shows only once staff have switched it on in Admin → Homepage.
      hidden: HOMEPAGE_SLOTS.map((slot) => slot.key).filter((key) => !sections.some((section) => section.key === key && section.enabled)),
      // Heading and intro of each section, as entered in Admin → Homepage.
      headings: Object.fromEntries(sections.map((section) => [section.key, { title: section.title, description: String((section.content as { description?: string } | null)?.description ?? "") }])),
      trust: trust?.items ?? [],
      why: { items: why?.items ?? [], image: why?.image ?? null },
      newsletterSubtitle: newsletter?.subtitle ?? "",
      newsletterImage: newsletter?.image ?? null,
      offers, testimonials, collections: collections?.items ?? [], indiaHighlights: india?.items ?? [], packageFilters: packageCategories.map((category) => ({ slug: category.slug, name: category.name })),
    };
  }

  async collectionRegion(key: string) {
    const content = await this.section<{ regions: Record<string, { title: string; slugs: string[] }> }>("collections");
    return content?.regions?.[key] ?? null;
  }

  /* ----- Destinations ----- */

  async destinations(query: { region?: string; featured?: string }): Promise<Destination[]> {
    const rows = await this.prisma.destination.findMany({
      where: { status: "PUBLISHED", ...(query.region ? { region: query.region === "International" ? "INTERNATIONAL" : "DOMESTIC" } : {}), ...(query.featured ? { featured: query.featured === "true" } : {}) },
      orderBy: { sortOrder: "asc" },
      include: { seo: true },
    });
    return rows.map((row) => this.toDestination(row));
  }

  async destination(slug: string) {
    const row = await this.prisma.destination.findFirst({ where: { slug, status: "PUBLISHED" }, include: { seo: true } });
    return row ? this.toDestination(row) : null;
  }

  private toDestination(row: Prisma.DestinationGetPayload<{ include: { seo: true } }>): Destination {
    return {
      slug: row.slug, name: row.name, region: regionLabel(row.region), country: row.countryLabel, tagline: row.tagline, description: row.description, bestTime: row.bestTime,
      idealDuration: row.idealDuration, highlights: row.highlights, image: row.image, gallery: row.gallery, startingPrice: row.startingPrice, featured: row.featured,
      coordinates: { lat: row.latitude, lng: row.longitude }, seo: seoView(row.seo),
    };
  }

  /* ----- Categories ----- */

  /** Active categories of a scope, as main categories with their active subcategories, in display order. */
  async categories(scope: "package" | "stay"): Promise<Category[]> {
    const rows = await this.prisma.category.findMany({ where: { scope, active: true }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }], include: { seo: true } });
    const view = (row: (typeof rows)[number], parentSlug: string | null): Category => ({
      slug: row.slug, name: row.name, description: row.description ?? null, image: row.image ?? null, parentSlug,
      seoTitle: row.seo?.title ?? null, seoDescription: row.seo?.description ?? null, seoNoindex: row.seo?.noindex ?? false, seo: seoView(row.seo), children: [],
    });
    return rows.filter((row) => !row.parentId).map((main) => ({ ...view(main, null), children: rows.filter((row) => row.parentId === main.id).map((child) => view(child, main.slug)) }));
  }

  /** id -> name and slugs (own plus parent's) for active categories of a scope. */
  private async categoryIndex(scope: "package" | "stay") {
    const rows = await this.prisma.category.findMany({ where: { scope, active: true }, select: { id: true, name: true, slug: true, parentId: true } });
    const byId = new Map(rows.map((row) => [row.id, row]));
    return new Map(rows
      // A subcategory under a switched-off parent is hidden too.
      .filter((row) => !row.parentId || byId.has(row.parentId))
      .map((row) => [row.id, { name: row.name, slugs: [row.slug, ...(row.parentId ? [byId.get(row.parentId)!.slug] : [])] }]));
  }

  /** Ids a category slug filter matches: the category and its subcategories. */
  private async categoryIds(scope: "package" | "stay", slug: string) {
    const category = await this.prisma.category.findUnique({ where: { scope_slug: { scope, slug } } });
    if (!category || !category.active) return [];
    const children = await this.prisma.category.findMany({ where: { parentId: category.id, active: true }, select: { id: true } });
    return [category.id, ...children.map((child) => child.id)];
  }

  /* ----- Packages ----- */

  async packages(query: { region?: string; category?: string; destination?: string; destinations?: string }): Promise<HolidayPackage[]> {
    const slugs = query.destinations?.split(",").filter(Boolean);
    const categoryIds = query.category ? await this.categoryIds("package", query.category) : null;
    if (categoryIds && !categoryIds.length) return [];
    const region = query.region === "International" ? "INTERNATIONAL" : query.region === "Domestic" ? "DOMESTIC" : null;
    const [rows, index] = await Promise.all([this.prisma.holidayPackage.findMany({
      where: {
        status: "PUBLISHED",
        AND: [
          // International if any destination is abroad; Domestic only if all are in India.
          ...(region === "INTERNATIONAL" ? [{ destinations: { some: { destination: { region: "INTERNATIONAL" as const } } } }] : []),
          ...(region === "DOMESTIC" ? [{ destinations: { none: { destination: { region: "INTERNATIONAL" as const } } } }] : []),
          ...(categoryIds ? [{ categoryIds: { hasSome: categoryIds } }] : []),
          ...(query.destination ? [{ destinations: { some: { destination: { slug: query.destination } } } }] : []),
          ...(slugs?.length ? [{ destinations: { some: { destination: { slug: { in: slugs } } } } }] : []),
        ],
      },
      orderBy: { sortOrder: "asc" },
      include: packageInclude,
    }), this.categoryIndex("package")]);
    return rows.map((row) => this.toPackage(row, index));
  }

  async packageBySlug(slug: string) {
    const [row, index] = await Promise.all([this.prisma.holidayPackage.findFirst({ where: { slug, status: "PUBLISHED" }, include: packageInclude }), this.categoryIndex("package")]);
    return row ? this.toPackage(row, index) : null;
  }

  private toPackage(row: PackageRow, index: Map<string, { name: string; slugs: string[] }>): HolidayPackage {
    const categories = row.categoryIds.map((id) => index.get(id)).filter((item) => !!item);
    // The undated price row is the standard price; seasonal rows override it inside their dates.
    const base = row.prices.find((price) => !price.startDate) ?? row.prices[0];
    return {
      id: row.slug, slug: row.slug, title: row.title, destination: row.destinationLabel, destinationSlugs: row.destinations.map((link) => link.destination.slug),
      nights: row.nights, days: row.days, highlights: row.highlights, description: row.description, overview: row.overview, startingPrice: base?.b2cPerPerson ?? 0,
      image: row.image, gallery: row.images.map((image) => image.url),
      categories: categories.map((item) => item.name), categorySlugs: [...new Set(categories.flatMap((item) => item.slugs))],
      region: row.destinations.some((link) => link.destination.region === "INTERNATIONAL") ? "International" : "Domestic",
      itinerary: row.itinerary.map((day) => ({ title: day.title, details: day.details, meals: day.meals ?? undefined })),
      stays: row.stays as unknown as HolidayPackage["stays"], activities: row.activities, transport: row.transport,
      inclusions: row.inclusions.map((item) => item.text), exclusions: row.exclusions.map((item) => item.text),
      departures: upcomingDepartures(6, row.departureEveryDays, row.departurePhase),
      faqs: row.faqs as unknown as Faq[], reviews: row.reviews.map(reviewOf), rating: row.rating ? Number(row.rating) : undefined, reviewCount: row.reviewCount, seo: seoView(row.seo),
      seasonalPrices: row.prices.filter((price) => price.startDate && price.endDate).map((price) => ({ start: iso(price.startDate!), end: iso(price.endDate!), perPerson: price.b2cPerPerson, label: price.label })),
    };
  }

  /* ----- Properties ----- */

  async properties(query: { type?: string; destination?: string }): Promise<Property[]> {
    const rows = await this.prisma.property.findMany({
      where: { status: "PUBLISHED", ...(query.type ? { type: query.type.toUpperCase() as "HOTEL" } : {}), ...(query.destination ? { destination: { slug: query.destination } } : {}) },
      orderBy: { createdAt: "asc" },
      include: propertyInclude,
    });
    const index = await this.categoryIndex("stay");
    return rows.map((row) => this.toProperty(row, index));
  }

  async property(slug: string) {
    const [row, index] = await Promise.all([this.prisma.property.findFirst({ where: { slug, status: "PUBLISHED" }, include: propertyInclude }), this.categoryIndex("stay")]);
    return row ? this.toProperty(row, index) : null;
  }

  private toProperty(row: PropertyRow, index: Map<string, { name: string; slugs: string[] }>): Property {
    const category = row.categoryId ? index.get(row.categoryId) : undefined;
    return {
      slug: row.slug, type: row.type.toLowerCase() as PropertyType, name: row.name, city: row.city.name, country: row.city.country.name, destinationSlug: row.destination.slug,
      address: row.address, coordinates: { lat: row.latitude, lng: row.longitude }, starRating: row.starRating ?? undefined,
      category: category?.name, categorySlugs: category?.slugs ?? [],
      villa: row.bedrooms != null ? { bedrooms: row.bedrooms, bathrooms: row.bathrooms ?? row.bedrooms, maxGuests: row.maxGuests ?? 0, privatePool: !!row.privatePool } : undefined,
      description: row.description, highlights: row.highlights, amenities: row.amenities.map((link) => link.amenity.name), images: row.images.map((image) => image.url),
      rooms: row.rooms.map((room) => ({ id: room.code, name: room.name, description: room.description, maxAdults: room.maxAdults, maxChildren: room.maxChildren, bed: room.bed, sizeSqFt: room.sizeSqFt, pricePerNight: room.pricePerNight, inventory: room.inventory, image: room.images[0]?.url ?? row.images[0]?.url ?? "", features: room.features, seasonal: room.seasonal.length ? room.seasonal.map((season) => ({ start: iso(season.startDate), end: iso(season.endDate), pricePerNight: season.pricePerNight, label: season.label ?? undefined })) : undefined })),
      policies: row.policy ?? { checkIn: "", checkOut: "", cancellation: "", children: "", pets: "", idProof: "" },
      reviews: row.reviews.map(reviewOf), rating: Number(row.rating), reviewCount: row.reviewCount, seo: seoView(row.seo),
    };
  }

  /** Rooms left per room type per date, after confirmed bookings and active holds. */
  async availability(slug: string, month: string) {
    if (!/^\d{4}-\d{2}$/.test(month)) return {};
    const property = await this.prisma.property.findFirst({ where: { slug, status: "PUBLISHED" }, include: { rooms: { where: { active: true } } } });
    if (!property) return {};
    const [year, monthIndex] = month.split("-").map(Number);
    const start = new Date(Date.UTC(year, monthIndex - 1, 1));
    const end = new Date(Date.UTC(year, monthIndex, 1));
    const rows = await this.prisma.roomInventory.findMany({ where: { roomId: { in: property.rooms.map((room) => room.id) }, date: { gte: start, lt: end } } });
    const byKey = new Map(rows.map((row) => [`${row.roomId}:${iso(row.date)}`, row]));
    const result: Record<string, Record<string, number>> = {};
    for (let day = new Date(start); day < end; day = new Date(day.getTime() + 86_400_000)) {
      const date = iso(day);
      result[date] = Object.fromEntries(
        property.rooms.map((room) => {
          const row = byKey.get(`${room.id}:${date}`);
          return [room.code, row ? (row.closed ? 0 : Math.max(0, row.total - row.booked - row.held)) : room.inventory];
        }),
      );
    }
    return result;
  }

  /* ----- Catalog ----- */

  async vehicles(): Promise<Vehicle[]> {
    const rows = await this.prisma.vehicle.findMany({ where: { status: "PUBLISHED" }, include: { pricing: true }, orderBy: { seats: "asc" } });
    return rows.filter((row) => row.pricing).map((row) => ({ id: row.code, name: row.name, examples: row.examples, seats: row.seats, luggage: row.luggage, features: row.features, perDay: row.pricing!.perDay, driverAllowancePerDay: row.pricing!.driverAllowancePerDay, perKm: row.pricing!.perKm, minKmPerDay: row.pricing!.minKmPerDay }));
  }

  async services(): Promise<AddOnService[]> {
    const rows = await this.prisma.addOnService.findMany({ where: { active: true } });
    return rows.map((row) => ({ id: row.code, name: row.name, description: row.description, unit: row.unit as AddOnService["unit"], amount: row.amount }));
  }

  /** Taxes and fees from Admin → Settings. There are no built-in defaults: prices aren't quoted until they're set. */
  pricingRules() {
    return this.setting<PricingRules | null>("pricing.rules", null);
  }

  async requirePricingRules(): Promise<PricingRules> {
    const rules = await this.pricingRules();
    if (!rules) throw new AppError("Online prices aren't available yet. Please contact us for a quote.", HttpStatus.SERVICE_UNAVAILABLE, "PRICING_NOT_CONFIGURED");
    return rules;
  }

  /** What the public site needs before it can open (shown to staff as a checklist). */
  async readiness() {
    const [site, rules] = await Promise.all([this.site(), this.pricingRules()]);
    return { ready: !!site && !!rules, site: !!site, pricing: !!rules };
  }

  /* ----- Blogs ----- */

  async blogs(category?: string): Promise<BlogPost[]> {
    const rows = await this.prisma.blog.findMany({ where: { status: "PUBLISHED", ...(category ? { category: { slug: category } } : {}) }, orderBy: { publishedAt: "desc" }, include: { category: true, seo: true } });
    return rows.map((row) => this.toBlog(row));
  }

  async blog(slug: string) {
    const row = await this.prisma.blog.findFirst({ where: { slug, status: "PUBLISHED" }, include: { category: true, seo: true } });
    return row ? this.toBlog(row) : null;
  }

  async blogCategories() {
    const rows = await this.prisma.blogCategory.findMany({ orderBy: { name: "asc" } });
    return rows.map((row) => ({ slug: row.slug, name: row.name, description: row.description }));
  }

  private toBlog(row: Prisma.BlogGetPayload<{ include: { category: true; seo: true } }>): BlogPost {
    return {
      id: row.slug, slug: row.slug, category: row.category.name, categorySlug: row.category.slug, title: row.title, excerpt: row.excerpt, image: row.image,
      readingTime: row.readingTime, author: row.author, publishedAt: iso(row.publishedAt), body: row.body as unknown as BlogPost["body"], relatedDestinationSlugs: row.relatedDestinationSlugs, seo: seoView(row.seo),
    };
  }

  /** Database-backed catalog for the shared booking engine. */
  /** The first day in [start, end] the vehicle's owner has closed, if any. */
  async vehicleClosedOn(code: string | undefined, start: string | undefined, end: string | undefined) {
    if (!code || !start || !end) return null;
    const vehicle = await this.prisma.vehicle.findUnique({ where: { code }, select: { id: true } });
    if (!vehicle) return null;
    const closed = await this.prisma.vehicleAvailability.findFirst({ where: { vehicleId: vehicle.id, total: 0, date: { gte: new Date(`${start}T00:00:00Z`), lte: new Date(`${end}T00:00:00Z`) } }, orderBy: { date: "asc" } });
    return closed ? closed.date.toISOString().slice(0, 10) : null;
  }

  bookingCatalog(flights: BookingCatalog["flights"]): BookingCatalog {
    return {
      rules: () => this.requirePricingRules(),
      property: (slug) => this.property(slug),
      packageBySlug: (slug) => this.packageBySlug(slug),
      flights,
      customCatalog: async () => ({ properties: await this.properties({}), vehicles: await this.vehicles(), services: await this.services() }),
    };
  }
}

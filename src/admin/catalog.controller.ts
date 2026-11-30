import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Injectable, NotFoundException, Param, Patch, Post, Put, Query, UploadedFile, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { ApiBearerAuth, ApiTags } from "@nestjs/swagger";
import { Prisma, type PublishStatus } from "@prisma/client";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { AppError, CurrentUser, RequirePermissions, ZodPipe, type AuthUser } from "../common/http";
import { PrismaService } from "../prisma/prisma.service";
import { HOMEPAGE_SLOTS, SECTION_ICONS } from "../content/content.service";
import { seoData, seoFields, seoForm, type SeoInput } from "../common/seo";
import { AuditService, RevalidateService, StorageService } from "./support";

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const slug = z.string().trim().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Use lowercase letters, numbers and hyphens").max(120);
const image = z.string().trim().max(500).refine((value) => value.startsWith("/") || /^https?:\/\//.test(value), "Use an uploaded image");
const text = (max = 500) => z.string().trim().min(1).max(max);
const list = (max = 60) => z.array(z.string().trim().min(1).max(500)).max(max);
const STATUSES = ["DRAFT", "PENDING_APPROVAL", "PUBLISHED", "REJECTED", "ARCHIVED"] as const;
const seo = seoFields;

const packageSchema = z.object({
  title: text(160), slug, destinationLabel: text(80), destinationIds: z.array(z.string().uuid()).min(1, "Link at least one destination"),
  nights: z.number().int().min(1).max(60), days: z.number().int().min(1).max(61), categoryIds: z.array(z.string().uuid()).max(12).default([]),
  highlights: list(12), description: text(400), overview: text(4000), image, gallery: z.array(image).max(20), activities: list(), transport: text(400),
  stays: z.array(z.object({ city: text(80), nights: z.number().int().min(1).max(30), hotel: text(160) })).max(20),
  faqs: z.array(z.object({ question: text(300), answer: text(2000) })).max(30),
  itinerary: z.array(z.object({ title: text(160), details: text(2000), meals: z.string().trim().max(120).optional().nullable() })).min(1, "Add the day-wise itinerary"),
  inclusions: list(), exclusions: list(), departureEveryDays: z.number().int().min(1).max(90), departurePhase: z.number().int().min(0).max(365),
  featured: z.boolean(), sortOrder: z.number().int(), status: z.enum(STATUSES),
  basePrice: z.object({ b2cPerPerson: z.number().int().min(0), b2bPerPerson: z.number().int().min(0).nullable().optional() }),
  seasonalPrices: z.array(z.object({ label: text(60), start: z.string().regex(ISO), end: z.string().regex(ISO), b2cPerPerson: z.number().int().min(0), b2bPerPerson: z.number().int().min(0).nullable().optional() }).refine((season) => season.end >= season.start, "Season end must be after its start")).max(20),
  ...seo,
}).refine((value) => value.days === value.nights + 1 || value.days === value.nights, { message: "Days should be nights + 1", path: ["days"] });

const roomSchema = z.object({
  code: slug, name: text(120), description: text(1000), maxAdults: z.number().int().min(1).max(30), maxChildren: z.number().int().min(0).max(10), bed: text(80),
  sizeSqFt: z.number().int().min(0).max(50000), pricePerNight: z.number().int().min(0), inventory: z.number().int().min(0).max(500), features: list(20), image: image.optional().nullable(), active: z.boolean(),
  seasonal: z.array(z.object({ label: z.string().trim().max(60).optional().nullable(), start: z.string().regex(ISO), end: z.string().regex(ISO), pricePerNight: z.number().int().min(0) }).refine((season) => season.end >= season.start, "Season end must be after its start")).max(30),
});

export const propertySchema = z.object({
  name: text(160), slug, type: z.enum(["HOTEL", "VILLA", "RESORT"]), destinationId: z.string().uuid(), cityId: z.string().uuid(), vendorId: z.string().uuid().nullable().optional(),
  address: text(300), latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180), starRating: z.number().int().min(1).max(5).nullable().optional(),
  categoryId: z.string().uuid().nullable().optional(), bedrooms: z.number().int().min(0).max(50).nullable().optional(), bathrooms: z.number().int().min(0).max(50).nullable().optional(),
  maxGuests: z.number().int().min(0).max(200).nullable().optional(), privatePool: z.boolean().nullable().optional(), description: text(4000), highlights: list(12), images: z.array(image).min(1, "Add at least one photo").max(30),
  amenityIds: z.array(z.string().uuid()).max(80),
  policy: z.object({ checkIn: text(60), checkOut: text(60), cancellation: text(600), children: text(300), pets: text(300), idProof: text(300) }),
  rooms: z.array(roomSchema).min(1, "Add at least one room type"),
  ...seo,
});

export const availabilitySchema = z.object({ roomCode: slug, from: z.string().regex(ISO), to: z.string().regex(ISO), total: z.number().int().min(0).max(500).optional(), closed: z.boolean().optional() }).refine((value) => value.to >= value.from, "End date must be after start date");
const approvalSchema = z.object({ decision: z.enum(["PUBLISHED", "REJECTED", "PENDING_APPROVAL"]), note: z.string().trim().max(500).optional() });
const navLink = z.object({ label: text(60), href: z.string().trim().min(1).max(300) });
const headerSchema = z.object({ items: z.array(navLink.extend({ secondary: z.boolean().default(false), highlight: z.boolean().default(false), children: z.array(navLink).max(20).default([]) })).max(20) });
const footerSchema = z.object({ columns: z.array(z.object({ title: text(60), links: z.array(navLink).max(20) })).max(6) });
const editorialItem = z.object({ title: text(100), description: text(300), places: text(150), image, startingPrice: z.number().int().min(0), destination: text(80), href: z.string().trim().min(1).max(300) });
const intro = { description: z.string().trim().max(400).optional() };
const iconItem = z.object({ icon: z.enum(SECTION_ICONS), title: text(80), description: text(200) });
const sectionContent: Record<string, z.ZodType> = {
  collections: z.object({ ...intro, items: z.array(editorialItem).max(8), regions: z.record(z.string(), z.object({ title: text(80), slugs: z.array(slug) })).default({}) }),
  india: z.object({ ...intro, items: z.array(z.object({ name: text(80), slug, image, description: text(300), bestTime: text(40), startingPrice: z.number().int().min(0) })).max(12) }),
  packages: z.object(intro),
  newsletter: z.object({ ...intro, subtitle: z.string().trim().max(300), image: image.optional().nullable() }),
  trust: z.object({ ...intro, items: z.array(iconItem).max(8) }),
  why: z.object({ ...intro, image: image.optional().nullable(), items: z.array(iconItem).max(12) }),
  offers: z.object(intro).passthrough(),
  destinations: z.object(intro).passthrough(),
  blog: z.object(intro).passthrough(),
  testimonials: z.object(intro).passthrough(),
};
const sectionSchema = z.object({ enabled: z.boolean(), title: z.string().trim().max(120), sortOrder: z.number().int(), content: z.unknown() });
const mediaAltSchema = z.object({ alt: z.string().trim().max(200) });

const iso = (date: Date) => date.toISOString().slice(0, 10);
const day = (value: string) => new Date(`${value}T00:00:00Z`);

function seoNested(input: SeoInput) {
  const data = seoData(input);
  return { upsert: { create: data, update: data } };
}

@Injectable()
export class CatalogAdminService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly revalidate: RevalidateService, private readonly storage: StorageService) {}

  private paging(query: Record<string, string | undefined>) {
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 20));
    return { page, pageSize, skip: (page - 1) * pageSize, take: pageSize };
  }

  private unique(error: unknown): never {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw new AppError("That URL slug is already used. Choose another.", HttpStatus.CONFLICT, "DUPLICATE");
    throw error;
  }

  /* ---------- Categories ---------- */

  private async categoryNames() {
    return new Map((await this.prisma.category.findMany({ select: { id: true, name: true } })).map((row) => [row.id, row.name]));
  }

  /** Every category of a scope (including switched-off ones) for editor pickers, main categories first. */
  async categoryOptions(scope: string) {
    const rows = await this.prisma.category.findMany({ where: { scope }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] });
    return rows.filter((row) => !row.parentId).flatMap((main) => [main, ...rows.filter((row) => row.parentId === main.id)]).map((row) => ({ id: row.id, name: row.name, parentId: row.parentId, active: row.active }));
  }

  /** Checks that category ids exist and belong to the scope. */
  async requireCategories(scope: string, ids: string[]) {
    if (!ids.length) return;
    const found = await this.prisma.category.count({ where: { id: { in: [...new Set(ids)] }, scope } });
    if (found !== new Set(ids).size) throw new AppError(`Choose ${scope === "package" ? "package" : "stay"} categories from the list.`, HttpStatus.BAD_REQUEST, "BAD_CATEGORY");
  }

  /* ---------- Packages ---------- */

  async packages(query: Record<string, string | undefined>) {
    const { page, pageSize, skip, take } = this.paging(query);
    const where: Prisma.HolidayPackageWhereInput = { ...(query.status ? { status: query.status as PublishStatus } : {}), ...(query.category ? { categoryIds: { has: query.category } } : {}), ...(query.q ? { OR: [{ title: { contains: query.q, mode: "insensitive" } }, { slug: { contains: query.q } }, { destinationLabel: { contains: query.q, mode: "insensitive" } }] } : {}) };
    const [rows, total, names] = await Promise.all([this.prisma.holidayPackage.findMany({ where, skip, take, orderBy: { [query.sort === "title" ? "title" : "sortOrder"]: query.dir === "desc" ? "desc" : "asc" }, include: { prices: true } }), this.prisma.holidayPackage.count({ where }), this.categoryNames()]);
    return { items: rows.map((row) => ({ id: row.id, slug: row.slug, title: row.title, destination: row.destinationLabel, nights: row.nights, categories: row.categoryIds.map((categoryId) => names.get(categoryId) ?? "?"), status: row.status, featured: row.featured, price: row.prices.find((price) => !price.startDate)?.b2cPerPerson ?? null, updatedAt: row.updatedAt })), total, page, pageSize };
  }

  async package(id: string) {
    const row = await this.prisma.holidayPackage.findUnique({ where: { id }, include: { destinations: { orderBy: { sortOrder: "asc" } }, itinerary: { orderBy: { day: "asc" } }, inclusions: { orderBy: { sortOrder: "asc" } }, exclusions: { orderBy: { sortOrder: "asc" } }, images: { orderBy: { sortOrder: "asc" } }, prices: true, seo: true } });
    if (!row) throw new NotFoundException({ message: "Package not found", code: "NOT_FOUND" });
    const base = row.prices.find((price) => !price.startDate);
    return {
      id: row.id, title: row.title, slug: row.slug, destinationLabel: row.destinationLabel, destinationIds: row.destinations.map((link) => link.destinationId), nights: row.nights, days: row.days, categoryIds: row.categoryIds,
      highlights: row.highlights, description: row.description, overview: row.overview, image: row.image, gallery: row.images.map((item) => item.url), activities: row.activities, transport: row.transport,
      stays: row.stays, faqs: row.faqs, itinerary: row.itinerary.map((item) => ({ title: item.title, details: item.details, meals: item.meals })), inclusions: row.inclusions.map((item) => item.text), exclusions: row.exclusions.map((item) => item.text),
      departureEveryDays: row.departureEveryDays, departurePhase: row.departurePhase, rating: row.rating ? Number(row.rating) : null, reviewCount: row.reviewCount, featured: row.featured, sortOrder: row.sortOrder, status: row.status,
      basePrice: { b2cPerPerson: base?.b2cPerPerson ?? 0, b2bPerPerson: base?.b2bPerPerson ?? null },
      seasonalPrices: row.prices.filter((price) => price.startDate).map((price) => ({ label: price.label, start: iso(price.startDate!), end: iso(price.endDate!), b2cPerPerson: price.b2cPerPerson, b2bPerPerson: price.b2bPerPerson })),
      ...seoForm(row.seo),
    };
  }

  /** Saves the package and replaces its child rows in one transaction. */
  async savePackage(id: string | null, input: z.infer<typeof packageSchema>, user: AuthUser) {
    await this.requireCategories("package", input.categoryIds);
    const core = {
      title: input.title, slug: input.slug, destinationLabel: input.destinationLabel, nights: input.nights, days: input.days, categoryIds: [...new Set(input.categoryIds)], highlights: input.highlights,
      description: input.description, overview: input.overview, image: input.image, activities: input.activities, transport: input.transport, stays: input.stays, faqs: input.faqs,
      departureEveryDays: input.departureEveryDays, departurePhase: input.departurePhase, featured: input.featured, sortOrder: input.sortOrder, status: input.status,
    };
    const saved = await this.prisma.$transaction(async (tx) => {
      const row = id ? await tx.holidayPackage.update({ where: { id }, data: { ...core, seo: seoNested(input) } }) : await tx.holidayPackage.create({ data: { ...core, seo: { create: seoData(input) } } });
      await Promise.all([tx.packageDestination.deleteMany({ where: { packageId: row.id } }), tx.packageItinerary.deleteMany({ where: { packageId: row.id } }), tx.packageInclusion.deleteMany({ where: { packageId: row.id } }), tx.packageExclusion.deleteMany({ where: { packageId: row.id } }), tx.packageImage.deleteMany({ where: { packageId: row.id } }), tx.packagePrice.deleteMany({ where: { packageId: row.id } })]);
      await tx.packageDestination.createMany({ data: input.destinationIds.map((destinationId, sortOrder) => ({ packageId: row.id, destinationId, sortOrder })) });
      if (input.itinerary.length) await tx.packageItinerary.createMany({ data: input.itinerary.map((item, index) => ({ packageId: row.id, day: index + 1, title: item.title, details: item.details, meals: item.meals || null })) });
      if (input.inclusions.length) await tx.packageInclusion.createMany({ data: input.inclusions.map((text, sortOrder) => ({ packageId: row.id, text, sortOrder })) });
      if (input.exclusions.length) await tx.packageExclusion.createMany({ data: input.exclusions.map((text, sortOrder) => ({ packageId: row.id, text, sortOrder })) });
      await tx.packageImage.createMany({ data: (input.gallery.length ? input.gallery : [input.image]).map((url, sortOrder) => ({ packageId: row.id, url, sortOrder })) });
      await tx.packagePrice.createMany({ data: [{ packageId: row.id, label: "Standard", b2cPerPerson: input.basePrice.b2cPerPerson, b2bPerPerson: input.basePrice.b2bPerPerson ?? null }, ...input.seasonalPrices.map((season) => ({ packageId: row.id, label: season.label, b2cPerPerson: season.b2cPerPerson, b2bPerPerson: season.b2bPerPerson ?? null, startDate: day(season.start), endDate: day(season.end) }))] });
      return row;
    }).catch((error) => this.unique(error));
    await this.audit.log(user.id, id ? "package.update" : "package.create", "package", saved.id, undefined, { title: input.title, status: input.status });
    this.revalidate.trigger();
    return this.package(saved.id);
  }

  async archivePackage(id: string, user: AuthUser) {
    await this.prisma.holidayPackage.update({ where: { id }, data: { status: "ARCHIVED" } });
    await this.audit.log(user.id, "package.archive", "package", id);
    this.revalidate.trigger();
  }

  /* ---------- Properties ---------- */

  async properties(query: Record<string, string | undefined>) {
    const { page, pageSize, skip, take } = this.paging(query);
    const where: Prisma.PropertyWhereInput = { ...(query.type ? { type: query.type as "HOTEL" } : {}), ...(query.status ? { status: query.status as PublishStatus } : {}), ...(query.vendorId ? { vendorId: query.vendorId } : {}), ...(query.q ? { OR: [{ name: { contains: query.q, mode: "insensitive" } }, { slug: { contains: query.q } }, { address: { contains: query.q, mode: "insensitive" } }] } : {}) };
    const [rows, total] = await Promise.all([this.prisma.property.findMany({ where, skip, take, orderBy: { [query.sort === "name" ? "name" : "updatedAt"]: query.dir === "asc" ? "asc" : "desc" }, include: { city: true, vendor: { select: { businessName: true } }, rooms: { select: { pricePerNight: true } } } }), this.prisma.property.count({ where })]);
    return { items: rows.map((row) => ({ id: row.id, slug: row.slug, name: row.name, type: row.type, city: row.city.name, vendor: row.vendor?.businessName ?? null, status: row.status, rooms: row.rooms.length, fromPrice: row.rooms.length ? Math.min(...row.rooms.map((room) => room.pricePerNight)) : null, updatedAt: row.updatedAt })), total, page, pageSize };
  }

  async property(id: string) {
    const row = await this.prisma.property.findUnique({ where: { id }, include: { images: { orderBy: { sortOrder: "asc" } }, amenities: true, policy: true, seo: true, rooms: { orderBy: { pricePerNight: "asc" }, include: { images: { orderBy: { sortOrder: "asc" } }, seasonal: { orderBy: { startDate: "asc" } } } } } });
    if (!row) throw new NotFoundException({ message: "Property not found", code: "NOT_FOUND" });
    return {
      id: row.id, name: row.name, slug: row.slug, type: row.type, destinationId: row.destinationId, cityId: row.cityId, vendorId: row.vendorId, address: row.address, latitude: row.latitude, longitude: row.longitude,
      starRating: row.starRating, categoryId: row.categoryId, bedrooms: row.bedrooms, bathrooms: row.bathrooms, maxGuests: row.maxGuests, privatePool: row.privatePool, description: row.description,
      highlights: row.highlights, images: row.images.map((item) => item.url), amenityIds: row.amenities.map((link) => link.amenityId), rating: Number(row.rating), reviewCount: row.reviewCount, status: row.status,
      policy: row.policy ?? { checkIn: "", checkOut: "", cancellation: "", children: "", pets: "", idProof: "" },
      rooms: row.rooms.map((room) => ({ code: room.code, name: room.name, description: room.description, maxAdults: room.maxAdults, maxChildren: room.maxChildren, bed: room.bed, sizeSqFt: room.sizeSqFt, pricePerNight: room.pricePerNight, inventory: room.inventory, features: room.features, image: room.images[0]?.url ?? null, active: room.active, seasonal: room.seasonal.map((season) => ({ label: season.label, start: iso(season.startDate), end: iso(season.endDate), pricePerNight: season.pricePerNight })) })),
      ...seoForm(row.seo),
    };
  }

  /**
   * Saves a property. Rooms are matched by code; rooms dropped from the form are
   * deactivated rather than deleted so past bookings keep their references.
   * New properties start as Pending Approval.
   */
  async saveProperty(id: string | null, input: z.infer<typeof propertySchema>, user: AuthUser) {
    const codes = input.rooms.map((room) => room.code);
    if (new Set(codes).size !== codes.length) throw new AppError("Each room type needs a unique code.", HttpStatus.BAD_REQUEST, "DUPLICATE_ROOM");
    if (input.categoryId) await this.requireCategories("stay", [input.categoryId]);
    const core = {
      name: input.name, slug: input.slug, type: input.type, destinationId: input.destinationId, cityId: input.cityId, vendorId: input.vendorId ?? null, address: input.address, latitude: input.latitude, longitude: input.longitude,
      starRating: input.starRating ?? null, categoryId: input.categoryId ?? null, bedrooms: input.bedrooms ?? null, bathrooms: input.bathrooms ?? null, maxGuests: input.maxGuests ?? null, privatePool: input.privatePool ?? null,
      description: input.description, highlights: input.highlights,
    };
    const saved = await this.prisma.$transaction(async (tx) => {
      const row = id
        ? await tx.property.update({ where: { id }, data: { ...core, policy: { upsert: { create: input.policy, update: input.policy } } } })
        : await tx.property.create({ data: { ...core, status: "PENDING_APPROVAL", policy: { create: input.policy } } });
      // SEO lives in its own table, linked from the property.
      const seo = seoData(input);
      if (row.seoId) await tx.seoMetadata.update({ where: { id: row.seoId }, data: seo });
      else await tx.property.update({ where: { id: row.id }, data: { seoId: (await tx.seoMetadata.create({ data: seo })).id } });
      await tx.propertyImage.deleteMany({ where: { propertyId: row.id } });
      if (input.images.length) await tx.propertyImage.createMany({ data: input.images.map((url, sortOrder) => ({ propertyId: row.id, url, sortOrder })) });
      await tx.propertyAmenity.deleteMany({ where: { propertyId: row.id } });
      if (input.amenityIds.length) await tx.propertyAmenity.createMany({ data: input.amenityIds.map((amenityId) => ({ propertyId: row.id, amenityId })) });
      await tx.room.updateMany({ where: { propertyId: row.id, code: { notIn: codes } }, data: { active: false } });
      for (const room of input.rooms) {
        const data = { name: room.name, description: room.description, maxAdults: room.maxAdults, maxChildren: room.maxChildren, bed: room.bed, sizeSqFt: room.sizeSqFt, pricePerNight: room.pricePerNight, inventory: room.inventory, features: room.features, active: room.active };
        const saved = await tx.room.upsert({ where: { propertyId_code: { propertyId: row.id, code: room.code } }, update: data, create: { ...data, propertyId: row.id, code: room.code } });
        await tx.roomImage.deleteMany({ where: { roomId: saved.id } });
        if (room.image) await tx.roomImage.create({ data: { roomId: saved.id, url: room.image } });
        await tx.seasonalPrice.deleteMany({ where: { roomId: saved.id } });
        if (room.seasonal.length) await tx.seasonalPrice.createMany({ data: room.seasonal.map((season) => ({ roomId: saved.id, label: season.label || null, startDate: day(season.start), endDate: day(season.end), pricePerNight: season.pricePerNight })) });
      }
      return row;
    }).catch((error) => this.unique(error));
    await this.audit.log(user.id, id ? "property.update" : "property.create", "property", saved.id, undefined, { name: input.name });
    this.revalidate.trigger();
    return this.property(saved.id);
  }

  async approveProperty(id: string, input: z.infer<typeof approvalSchema>, user: AuthUser) {
    const before = await this.prisma.property.findUnique({ where: { id }, select: { status: true, name: true, vendorId: true } });
    if (!before) throw new NotFoundException({ message: "Property not found", code: "NOT_FOUND" });
    if (input.decision === "REJECTED" && !input.note) throw new AppError("Add a note explaining why it was rejected.", HttpStatus.BAD_REQUEST, "NOTE_REQUIRED");
    await this.prisma.property.update({ where: { id }, data: { status: input.decision } });
    if (before.vendorId) await this.prisma.notification.create({ data: { userId: before.vendorId, title: `${before.name}: ${input.decision === "PUBLISHED" ? "approved and live" : input.decision === "REJECTED" ? "not approved" : "back in review"}`, body: input.note ?? "", href: `/vendor/listings/${id}` } });
    await this.audit.log(user.id, `property.${input.decision.toLowerCase()}`, "property", id, { status: before.status }, input);
    this.revalidate.trigger();
    return this.property(id);
  }

  async archiveProperty(id: string, user: AuthUser) {
    await this.prisma.property.update({ where: { id }, data: { status: "ARCHIVED" } });
    await this.audit.log(user.id, "property.archive", "property", id);
    this.revalidate.trigger();
  }

  /** Per room, per night: total, booked, held and closed for a month. */
  async availability(id: string, month: string) {
    if (!/^\d{4}-\d{2}$/.test(month)) throw new AppError("Use a month like 2027-01.", HttpStatus.BAD_REQUEST, "BAD_MONTH");
    const rooms = await this.prisma.room.findMany({ where: { propertyId: id, active: true }, orderBy: { pricePerNight: "asc" } });
    const [year, monthIndex] = month.split("-").map(Number);
    const start = new Date(Date.UTC(year, monthIndex - 1, 1));
    const end = new Date(Date.UTC(year, monthIndex, 1));
    const rows = await this.prisma.roomInventory.findMany({ where: { roomId: { in: rooms.map((room) => room.id) }, date: { gte: start, lt: end } } });
    const byKey = new Map(rows.map((row) => [`${row.roomId}:${iso(row.date)}`, row]));
    const dates: string[] = [];
    for (let cursor = start; cursor < end; cursor = new Date(cursor.getTime() + 86_400_000)) dates.push(iso(cursor));
    return {
      month, dates,
      rooms: rooms.map((room) => ({ code: room.code, name: room.name, nights: Object.fromEntries(dates.map((date) => { const row = byKey.get(`${room.id}:${date}`); return [date, row ? { total: row.total, booked: row.booked, held: row.held, closed: row.closed } : { total: room.inventory, booked: 0, held: 0, closed: false }]; })) })),
    };
  }

  /** Sets rooms-for-sale or closes dates. Never below what's already booked or held. */
  async setAvailability(id: string, input: z.infer<typeof availabilitySchema>, user: AuthUser) {
    const room = await this.prisma.room.findFirst({ where: { propertyId: id, code: input.roomCode } });
    if (!room) throw new NotFoundException({ message: "Room not found", code: "NOT_FOUND" });
    const days = Math.round((day(input.to).getTime() - day(input.from).getTime()) / 86_400_000) + 1;
    if (days > 366) throw new AppError("Update at most one year at a time.", HttpStatus.BAD_REQUEST, "RANGE_TOO_LONG");
    await this.prisma.$transaction(async (tx) => {
      for (let index = 0; index < days; index += 1) {
        const date = new Date(day(input.from).getTime() + index * 86_400_000);
        const current = await tx.roomInventory.findUnique({ where: { roomId_date: { roomId: room.id, date } } });
        const total = input.total ?? current?.total ?? room.inventory;
        if (current && total < current.booked + current.held) throw new AppError(`${iso(date)} already has ${current.booked + current.held} rooms booked or held.`, HttpStatus.CONFLICT, "BELOW_BOOKED");
        await tx.roomInventory.upsert({ where: { roomId_date: { roomId: room.id, date } }, update: { total, ...(input.closed !== undefined ? { closed: input.closed } : {}) }, create: { roomId: room.id, date, total, closed: input.closed ?? false } });
      }
    });
    await this.audit.log(user.id, "property.availability", "property", id, undefined, input);
    this.revalidate.trigger();
    return this.availability(id, input.from.slice(0, 7));
  }

  /* ---------- Navigation and homepage ---------- */

  async navigation() {
    const rows = await this.prisma.navigationItem.findMany({ orderBy: { sortOrder: "asc" } });
    const header = rows.filter((row) => row.menu === "header" && !row.parentId).map((row) => ({ label: row.label, href: row.href, secondary: row.secondary, highlight: row.highlight, children: rows.filter((child) => child.parentId === row.id).map((child) => ({ label: child.label, href: child.href })) }));
    const columns = new Map<string, { title: string; links: { label: string; href: string }[] }>();
    for (const row of rows.filter((item) => item.menu === "footer")) {
      const title = row.group ?? "Links";
      if (!columns.has(title)) columns.set(title, { title, links: [] });
      columns.get(title)!.links.push({ label: row.label, href: row.href });
    }
    return { header, footer: [...columns.values()] };
  }

  async saveHeader(input: z.infer<typeof headerSchema>, user: AuthUser) {
    await this.prisma.$transaction(async (tx) => {
      // Children first: the menu tree is a self-relation, which MongoDB can't cascade.
      await tx.navigationItem.deleteMany({ where: { menu: "header", parentId: { not: null } } });
      await tx.navigationItem.deleteMany({ where: { menu: "header" } });
      for (const [index, item] of input.items.entries()) {
        await tx.navigationItem.create({ data: { menu: "header", label: item.label, href: item.href, secondary: item.secondary, highlight: item.highlight, sortOrder: index, children: { create: item.children.map((child, childIndex) => ({ menu: "header", label: child.label, href: child.href, sortOrder: childIndex })) } } });
      }
    });
    await this.audit.log(user.id, "navigation.header", "navigation", "header", undefined, input);
    this.revalidate.trigger();
    return this.navigation();
  }

  async saveFooter(input: z.infer<typeof footerSchema>, user: AuthUser) {
    await this.prisma.$transaction(async (tx) => {
      await tx.navigationItem.deleteMany({ where: { menu: "footer" } });
      if (input.columns.some((column) => column.links.length)) await tx.navigationItem.createMany({ data: input.columns.flatMap((column, columnIndex) => column.links.map((link, index) => ({ menu: "footer", group: column.title, label: link.label, href: link.href, sortOrder: columnIndex * 100 + index }))) });
    });
    await this.audit.log(user.id, "navigation.footer", "navigation", "footer", undefined, input);
    this.revalidate.trigger();
    return this.navigation();
  }

  async homepageSections() {
    // The homepage has a fixed set of section slots (the design); staff fill and switch them on.
    // Missing slots are created empty and hidden, never with default content.
    for (const [index, slot] of HOMEPAGE_SLOTS.entries()) {
      await this.prisma.homepageSection.upsert({ where: { key: slot.key }, update: {}, create: { key: slot.key, title: "", sortOrder: index + 1, enabled: false, content: slot.content as Prisma.InputJsonValue } });
    }
    const order = new Map(HOMEPAGE_SLOTS.map((slot, index) => [slot.key, index]));
    const rows = await this.prisma.homepageSection.findMany({ where: { key: { in: HOMEPAGE_SLOTS.map((slot) => slot.key) } } });
    return rows.sort((a, b) => (order.get(a.key) ?? 99) - (order.get(b.key) ?? 99)).map((row) => ({ ...row, label: HOMEPAGE_SLOTS.find((slot) => slot.key === row.key)?.label ?? row.key }));
  }

  async saveSection(key: string, input: z.infer<typeof sectionSchema>, user: AuthUser) {
    const section = await this.prisma.homepageSection.findUnique({ where: { key } });
    if (!section) throw new NotFoundException({ message: "Section not found", code: "NOT_FOUND" });
    const parsed = (sectionContent[key] ?? z.object({}).passthrough()).safeParse(input.content ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new AppError(`${issue.path.join(".") || "content"}: ${issue.message}`, HttpStatus.BAD_REQUEST, "VALIDATION_FAILED");
    }
    await this.prisma.homepageSection.update({ where: { key }, data: { enabled: input.enabled, title: input.title, sortOrder: input.sortOrder, content: parsed.data as Prisma.InputJsonValue } });
    await this.audit.log(user.id, "homepage.section", "homepage_section", key, section, input);
    this.revalidate.trigger();
    return this.homepageSections();
  }

  /* ---------- Media ---------- */

  async media(query: Record<string, string | undefined>) {
    const { page, pageSize, skip, take } = this.paging({ ...query, pageSize: query.pageSize ?? "40" });
    const where: Prisma.MediaAssetWhereInput = query.q ? { OR: [{ fileName: { contains: query.q, mode: "insensitive" } }, { alt: { contains: query.q, mode: "insensitive" } }] } : {};
    const [items, total] = await Promise.all([this.prisma.mediaAsset.findMany({ where, skip, take, orderBy: { createdAt: "desc" } }), this.prisma.mediaAsset.count({ where })]);
    return { items, total, page, pageSize };
  }

  async upload(file: Express.Multer.File | undefined, user: AuthUser) {
    if (!file) throw new AppError("Choose a file to upload.", HttpStatus.BAD_REQUEST, "NO_FILE");
    const stored = await this.storage.saveImage(file.buffer);
    const asset = await this.prisma.mediaAsset.create({ data: { url: stored.url, storageKey: stored.key, fileName: file.originalname.slice(0, 200), mimeType: stored.mime, sizeBytes: file.size, uploadedBy: user.id } });
    await this.audit.log(user.id, "media.upload", "media", asset.id, undefined, { fileName: asset.fileName });
    return asset;
  }

  async updateMedia(id: string, alt: string, user: AuthUser) {
    const asset = await this.prisma.mediaAsset.update({ where: { id }, data: { alt } });
    await this.audit.log(user.id, "media.update", "media", id, undefined, { alt });
    return asset;
  }

  async deleteMedia(id: string, user: AuthUser) {
    const asset = await this.prisma.mediaAsset.findUnique({ where: { id } });
    if (!asset) throw new NotFoundException({ message: "File not found", code: "NOT_FOUND" });
    await this.prisma.mediaAsset.delete({ where: { id } });
    await unlink(join(this.storage.root, asset.storageKey)).catch(() => undefined);
    await this.audit.log(user.id, "media.delete", "media", id, asset);
  }
}

@ApiTags("Admin · Catalog & CMS")
@ApiBearerAuth()
@Controller("admin")
export class CatalogAdminController {
  constructor(private readonly catalog: CatalogAdminService) {}

  @RequirePermissions("catalog.read") @Get("category-options") categoryOptions(@Query("scope") scope: string) { return this.catalog.categoryOptions(scope === "stay" ? "stay" : "package"); }
  @RequirePermissions("catalog.read") @Get("packages") packages(@Query() query: Record<string, string>) { return this.catalog.packages(query); }
  @RequirePermissions("catalog.read") @Get("packages/:id") package(@Param("id") id: string) { return this.catalog.package(id); }
  @RequirePermissions("catalog.write") @Post("packages") createPackage(@Body(new ZodPipe(packageSchema)) body: z.infer<typeof packageSchema>, @CurrentUser() user: AuthUser) { return this.catalog.savePackage(null, body, user); }
  @RequirePermissions("catalog.write") @Put("packages/:id") updatePackage(@Param("id") id: string, @Body(new ZodPipe(packageSchema)) body: z.infer<typeof packageSchema>, @CurrentUser() user: AuthUser) { return this.catalog.savePackage(id, body, user); }
  @RequirePermissions("catalog.write") @HttpCode(204) @Delete("packages/:id") async archivePackage(@Param("id") id: string, @CurrentUser() user: AuthUser) { await this.catalog.archivePackage(id, user); }

  @RequirePermissions("catalog.read") @Get("properties") properties(@Query() query: Record<string, string>) { return this.catalog.properties(query); }
  @RequirePermissions("catalog.read") @Get("properties/:id") property(@Param("id") id: string) { return this.catalog.property(id); }
  @RequirePermissions("catalog.write") @Post("properties") createProperty(@Body(new ZodPipe(propertySchema)) body: z.infer<typeof propertySchema>, @CurrentUser() user: AuthUser) { return this.catalog.saveProperty(null, body, user); }
  @RequirePermissions("catalog.write") @Put("properties/:id") updateProperty(@Param("id") id: string, @Body(new ZodPipe(propertySchema)) body: z.infer<typeof propertySchema>, @CurrentUser() user: AuthUser) { return this.catalog.saveProperty(id, body, user); }
  @RequirePermissions("catalog.approve") @Post("properties/:id/approval") approve(@Param("id") id: string, @Body(new ZodPipe(approvalSchema)) body: z.infer<typeof approvalSchema>, @CurrentUser() user: AuthUser) { return this.catalog.approveProperty(id, body, user); }
  @RequirePermissions("catalog.write") @HttpCode(204) @Delete("properties/:id") async archiveProperty(@Param("id") id: string, @CurrentUser() user: AuthUser) { await this.catalog.archiveProperty(id, user); }
  @RequirePermissions("catalog.read") @Get("properties/:id/availability") availability(@Param("id") id: string, @Query("month") month: string) { return this.catalog.availability(id, month ?? ""); }
  @RequirePermissions("catalog.write") @Put("properties/:id/availability") setAvailability(@Param("id") id: string, @Body(new ZodPipe(availabilitySchema)) body: z.infer<typeof availabilitySchema>, @CurrentUser() user: AuthUser) { return this.catalog.setAvailability(id, body, user); }

  @RequirePermissions("cms.read") @Get("navigation") navigation() { return this.catalog.navigation(); }
  @RequirePermissions("cms.write") @Put("navigation/header") header(@Body(new ZodPipe(headerSchema)) body: z.infer<typeof headerSchema>, @CurrentUser() user: AuthUser) { return this.catalog.saveHeader(body, user); }
  @RequirePermissions("cms.write") @Put("navigation/footer") footer(@Body(new ZodPipe(footerSchema)) body: z.infer<typeof footerSchema>, @CurrentUser() user: AuthUser) { return this.catalog.saveFooter(body, user); }
  @RequirePermissions("cms.read") @Get("homepage") homepage() { return this.catalog.homepageSections(); }
  @RequirePermissions("cms.write") @Put("homepage/:key") section(@Param("key") key: string, @Body(new ZodPipe(sectionSchema)) body: z.infer<typeof sectionSchema>, @CurrentUser() user: AuthUser) { return this.catalog.saveSection(key, body, user); }

  @RequirePermissions("cms.read") @Get("media") media(@Query() query: Record<string, string>) { return this.catalog.media(query); }
  @RequirePermissions("media.write") @Post("media") @UseInterceptors(FileInterceptor("file", { limits: { fileSize: StorageService.MAX_IMAGE_BYTES, files: 1 } })) upload(@UploadedFile() file: Express.Multer.File | undefined, @CurrentUser() user: AuthUser) { return this.catalog.upload(file, user); }
  @RequirePermissions("media.write") @Patch("media/:id") updateMedia(@Param("id") id: string, @Body(new ZodPipe(mediaAltSchema)) body: z.infer<typeof mediaAltSchema>, @CurrentUser() user: AuthUser) { return this.catalog.updateMedia(id, body.alt, user); }
  @RequirePermissions("media.write") @HttpCode(204) @Delete("media/:id") async deleteMedia(@Param("id") id: string, @CurrentUser() user: AuthUser) { await this.catalog.deleteMedia(id, user); }
}

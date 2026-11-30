import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Injectable, NotFoundException, Param, Post, Put, Query } from "@nestjs/common";
import { ApiBearerAuth, ApiTags } from "@nestjs/swagger";
import { Prisma, type SeoMetadata } from "@prisma/client";
import { seoData, seoForm, seoSchema as seoInputSchema, type SeoInput } from "../common/seo";
import { z, type ZodType } from "zod";
import { AppError, CurrentUser, type AuthUser } from "../common/http";
import { NotificationsService } from "../notifications/notifications.service";
import { PrismaService } from "../prisma/prisma.service";
import { resourceByKey, resources, type FieldDef, type ResourceDef } from "./resources";
import { AuditService, RevalidateService } from "./support";

type Delegate = {
  findMany(args: object): Promise<Record<string, unknown>[]>;
  count(args: object): Promise<number>;
  findUnique(args: object): Promise<Record<string, unknown> | null>;
  create(args: object): Promise<Record<string, unknown>>;
  update(args: object): Promise<Record<string, unknown>>;
  delete(args: object): Promise<Record<string, unknown>>;
};

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const imageRef = z.string().trim().max(500).refine((value) => value.startsWith("/") || /^https?:\/\//.test(value), "Use an uploaded image or a path starting with /");

function fieldSchema(field: FieldDef): ZodType {
  const optional = <T extends ZodType>(schema: T) => (field.required ? schema : schema.optional().nullable());
  switch (field.type) {
    case "text":
      return field.required ? z.string().trim().min(1, `${field.label} is required`).max(field.max ?? 500) : z.string().trim().max(field.max ?? 500).optional().nullable().transform((value) => value || null);
    case "slug":
      return z.string().trim().min(1, `${field.label} is required`).max(120).regex(/^[a-z0-9]+(?:[-.][a-z0-9]+)*$/, `${field.label}: use lowercase letters, numbers and hyphens`);
    case "textarea":
      return field.required ? z.string().trim().min(1, `${field.label} is required`).max(20_000) : z.string().trim().max(20_000).optional().nullable().transform((value) => value || null);
    case "number": {
      let schema = z.coerce.number({ message: `${field.label} must be a number` });
      if (field.integer) schema = schema.int(`${field.label} must be a whole number`);
      if (field.min !== undefined) schema = schema.min(field.min, `${field.label} must be at least ${field.min}`);
      if (field.max !== undefined) schema = schema.max(field.max, `${field.label} must be at most ${field.max}`);
      return field.required ? schema : z.union([schema, z.literal("").transform(() => null), z.null()]).optional();
    }
    case "boolean":
      return z.boolean().optional().default(false);
    case "select":
      return optional(z.enum(field.options as [string, ...string[]], { message: `Choose a valid ${field.label.toLowerCase()}` }));
    case "date":
      return optional(z.string().regex(ISO, `${field.label} must be a date`).transform((value) => new Date(`${value}T00:00:00Z`)));
    case "image":
      return field.required ? imageRef : imageRef.optional().nullable().or(z.literal("").transform(() => null));
    case "images":
      return z.array(imageRef).max(30).optional().default([]);
    case "tags":
      return field.options ? z.array(z.enum(field.options as [string, ...string[]])).max(field.options.length).optional().default([]) : z.array(z.string().trim().min(1).max(300)).max(60).optional().default([]);
    case "json":
      return z.record(z.string(), z.unknown()).optional().default({});
    case "sections":
      return z.array(z.object({ heading: z.string().trim().max(200).optional(), paragraphs: z.array(z.string().trim().min(1).max(5000)).min(1) })).max(50).optional().default([]);
    case "relation":
      return field.required ? z.string().uuid(`Choose a ${field.label.toLowerCase()}`) : z.string().uuid().optional().nullable().or(z.literal("").transform(() => null));
  }
}

/** Names the field behind a unique-constraint error. MongoDB reports the index name (e.g. "vendor_types_key_key"), SQL a list of fields. */
function duplicateField(target: unknown, def: ResourceDef) {
  const names = Array.isArray(target) ? target.map(String) : typeof target === "string" ? [target] : [];
  const fields = def.fields.filter((field) => names.some((name) => name === field.name || name.includes(`_${field.name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)}_`)));
  return fields.length ? fields.map((field) => field.label.toLowerCase()).join(", ") : "value";
}

/** Whether the resource's model has a column, from Prisma's schema metadata. */
function hasColumn(def: ResourceDef, column: string) {
  const model = Prisma.dmmf.datamodel.models.find((item) => item.name.toLowerCase() === def.model.toLowerCase());
  return !!model?.fields.some((field) => field.name === column);
}

const seoSchema = seoInputSchema;

function formSchema(def: ResourceDef, creating: boolean) {
  const shape: Record<string, ZodType> = {};
  for (const field of def.fields) if (!field.readOnly && (creating || !field.createOnly)) shape[field.name] = fieldSchema(field);
  for (const field of def.nested?.fields ?? []) shape[field.name] = fieldSchema(field);
  let schema = z.object(shape);
  if (def.seo) schema = schema.extend(seoSchema.shape);
  return schema;
}

const serialize = (value: unknown): unknown => {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (value instanceof Prisma.Decimal) return Number(value);
  return value;
};

@Injectable()
export class ResourceService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly revalidate: RevalidateService, private readonly notifications: NotificationsService) {}

  def(key: string, user: AuthUser, action: "read" | "write") {
    const def = resourceByKey.get(key);
    if (!def) throw new NotFoundException({ message: "Unknown module", code: "NOT_FOUND" });
    if (!user.permissions.includes(def.permissions[action])) throw new AppError("You don't have permission to do that.", HttpStatus.FORBIDDEN, "FORBIDDEN");
    return def;
  }

  private delegate(def: ResourceDef) {
    return (this.prisma as unknown as Record<string, Delegate>)[def.model];
  }

  private idField(def: ResourceDef) {
    return def.idField ?? "id";
  }

  private include(def: ResourceDef) {
    const include: Record<string, boolean> = {};
    if (def.seo) include.seo = true;
    if (def.nested) include[def.nested.relation] = true;
    return Object.keys(include).length ? include : undefined;
  }

  /** Flattens SEO and nested one-to-one data into the form shape. */
  private toForm(def: ResourceDef, row: Record<string, unknown>) {
    const form: Record<string, unknown> = { id: row[this.idField(def)] };
    for (const field of def.fields) form[field.name] = serialize(row[field.name]);
    const nested = def.nested ? (row[def.nested.relation] as Record<string, unknown> | null) : null;
    for (const field of def.nested?.fields ?? []) form[field.name] = nested ? serialize(nested[field.name]) : null;
    if (def.seo) {
      Object.assign(form, seoForm(row.seo as SeoMetadata | null));
    }
    return form;
  }

  private toData(def: ResourceDef, values: Record<string, unknown>, creating: boolean) {
    const data: Record<string, unknown> = {};
    for (const field of def.fields) if (!field.readOnly && field.name in values) data[field.name] = values[field.name];
    if (def.nested) {
      const nested = Object.fromEntries(def.nested.fields.map((field) => [field.name, values[field.name]]));
      data[def.nested.relation] = creating ? { create: nested } : { upsert: { create: nested, update: nested } };
    }
    return data;
  }

  /**
   * Saves SEO fields in their own row. Linking by seoId (rather than a nested
   * write) lets records that also set foreign-key ids, like a destination's
   * countryId, be saved in one call.
   */
  private async saveSeo(def: ResourceDef, values: Record<string, unknown>, existingSeoId: string | null | undefined) {
    if (!def.seo) return undefined;
    const seo = seoData(values as SeoInput);
    if (existingSeoId) {
      await this.prisma.seoMetadata.update({ where: { id: existingSeoId }, data: seo });
      return existingSeoId;
    }
    return (await this.prisma.seoMetadata.create({ data: seo })).id;
  }

  /** Fills computed (read-only) fields. */
  private async computed(def: ResourceDef, forms: Record<string, unknown>[]) {
    if (def.key === "coupons" && forms.length) {
      const counts = await this.prisma.couponRedemption.groupBy({ by: ["couponId"], where: { couponId: { in: forms.map((form) => form.id as string) }, status: "USED" }, _count: true });
      for (const form of forms) form.uses = counts.find((row) => row.couponId === form.id)?._count ?? 0;
    }
    return forms;
  }

  async list(def: ResourceDef, query: Record<string, string | undefined>) {
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 20));
    const sortField = def.fields.some((field) => field.name === query.sort) || (query.sort === "createdAt" && hasColumn(def, "createdAt")) ? query.sort! : def.defaultSort.field;
    const dir = query.dir === "asc" || query.dir === "desc" ? query.dir : def.defaultSort.dir;
    const where: Record<string, unknown> = {};
    if (query.q) where.OR = def.searchFields.map((field) => ({ [field]: { contains: query.q, mode: "insensitive" } }));
    for (const field of def.fields) {
      const value = query[`filter.${field.name}`];
      if (!value) continue;
      if (field.type === "boolean") where[field.name] = value === "true";
      else if (field.type === "select" || field.type === "relation") where[field.name] = value;
    }
    const [rows, total] = await Promise.all([
      this.delegate(def).findMany({ where, orderBy: { [sortField]: dir }, skip: (page - 1) * pageSize, take: pageSize, include: this.include(def) }),
      this.delegate(def).count({ where }),
    ]);
    return { items: await this.computed(def, rows.map((row) => this.toForm(def, row))), total, page, pageSize };
  }

  async options(def: ResourceDef) {
    if (def.key === "categories") {
      // Parent picker: main categories only, labelled with what they're for.
      const rows = await this.prisma.category.findMany({ where: { parentId: null }, orderBy: [{ scope: "asc" }, { sortOrder: "asc" }, { name: "asc" }], take: 1000 });
      return rows.map((row) => ({ value: row.id, label: `${row.name} (${row.scope === "package" ? "packages" : "stays"})` }));
    }
    const rows = await this.delegate(def).findMany({ orderBy: { [def.labelField]: "asc" }, take: 1000, select: { [this.idField(def)]: true, [def.labelField]: true } });
    return rows.map((row) => ({ value: row[this.idField(def)] as string, label: String(row[def.labelField]) }));
  }

  async get(def: ResourceDef, id: string) {
    const row = await this.delegate(def).findUnique({ where: { [this.idField(def)]: id }, include: this.include(def) });
    if (!row) throw new NotFoundException({ message: `${def.singular} not found`, code: "NOT_FOUND" });
    return (await this.computed(def, [this.toForm(def, row)]))[0];
  }

  private friendly(error: unknown, def: ResourceDef): never {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2002") throw new AppError(`Another ${def.singular.toLowerCase()} already uses that ${duplicateField(error.meta?.target, def)}.`, HttpStatus.CONFLICT, "DUPLICATE");
      if (error.code === "P2003") throw new AppError(`This ${def.singular.toLowerCase()} is still used elsewhere, so it can't be deleted.`, HttpStatus.CONFLICT, "IN_USE");
      if (error.code === "P2025") throw new NotFoundException({ message: `${def.singular} not found`, code: "NOT_FOUND" });
    }
    throw error;
  }

  /** Rules a generic form can't express. */
  private async check(def: ResourceDef, values: Record<string, unknown>, id: string | null) {
    if (def.key === "coupons") return this.checkCoupon(values);
    if (def.key !== "categories") return;
    const self = id ? await this.prisma.category.findUnique({ where: { id } }) : null;
    const scope = (self?.scope ?? values.scope) as string;
    const parentId = values.parentId as string | null | undefined;
    if (!parentId) return;
    const parent = await this.prisma.category.findUnique({ where: { id: parentId } });
    if (!parent || parent.id === id) throw new AppError("Choose another parent category.", HttpStatus.BAD_REQUEST, "BAD_PARENT");
    if (parent.scope !== scope) throw new AppError(`The parent must also be a ${scope} category.`, HttpStatus.BAD_REQUEST, "BAD_PARENT");
    if (parent.parentId) throw new AppError("Subcategories go one level deep: pick a main category as the parent.", HttpStatus.BAD_REQUEST, "BAD_PARENT");
    if (id && (await this.prisma.category.count({ where: { parentId: id } }))) throw new AppError("This category has subcategories, so it can't become a subcategory itself.", HttpStatus.CONFLICT, "HAS_CHILDREN");
  }

  private async checkCoupon(values: Record<string, unknown>) {
    const bad = (message: string) => { throw new AppError(message, HttpStatus.BAD_REQUEST, "VALIDATION_FAILED"); };
    values.code = String(values.code ?? "").trim().toUpperCase();
    if (!/^[A-Z0-9-]{3,30}$/.test(values.code as string)) bad("Code: use 3–30 letters, numbers or dashes.");
    if (values.type === "PERCENT" && Number(values.value) > 100) bad("A percentage discount can't be more than 100.");
    if (values.type === "FIXED" && values.maxDiscount) values.maxDiscount = null;
    const starts = values.startsAt as Date | null | undefined, ends = values.expiresAt as Date | null | undefined;
    if (starts && ends && ends < starts) bad("Valid until must be on or after Valid from.");
    if (values.vendorId && !(await this.prisma.vendorProfile.findUnique({ where: { userId: values.vendorId as string } }))) bad("Choose a vendor from the list.");
  }

  /** Why a record can't be deleted, if it's still in use. */
  private async inUse(def: ResourceDef, id: string) {
    if (def.key === "coupons") return (await this.prisma.couponRedemption.count({ where: { couponId: id } })) ? "bookings have used it. Switch it off instead" : null;
    if (def.key !== "categories") return null;
    if (await this.prisma.category.count({ where: { parentId: id } })) return "it has subcategories";
    const packages = await this.prisma.holidayPackage.count({ where: { categoryIds: { has: id } } });
    const stays = await this.prisma.property.count({ where: { categoryId: id } });
    return packages || stays ? `it's used by ${[packages && `${packages} package(s)`, stays && `${stays} stay(s)`].filter(Boolean).join(" and ")}. Switch it off instead, or move them first` : null;
  }

  async create(def: ResourceDef, body: unknown, user: AuthUser) {
    const values = formSchema(def, true).parse(body) as Record<string, unknown>;
    await this.check(def, values, null);
    const seoId = await this.saveSeo(def, values, null);
    const row = await this.delegate(def).create({ data: { ...this.toData(def, values, true), ...(seoId ? { seoId } : {}) }, include: this.include(def) }).catch(async (error) => {
      if (seoId) await this.prisma.seoMetadata.delete({ where: { id: seoId } }).catch(() => undefined);
      return this.friendly(error, def);
    });
    await this.audit.log(user.id, `${def.key}.create`, def.key, String(row[this.idField(def)]), undefined, values);
    if (def.public) this.revalidate.trigger();
    return this.toForm(def, row);
  }

  async update(def: ResourceDef, id: string, body: unknown, user: AuthUser) {
    const before = await this.get(def, id);
    const values = formSchema(def, false).parse(body) as Record<string, unknown>;
    await this.check(def, values, id);
    const current = def.seo ? await this.delegate(def).findUnique({ where: { [this.idField(def)]: id }, select: { seoId: true } }) : null;
    const seoId = await this.saveSeo(def, values, current?.seoId as string | null | undefined);
    const row = await this.delegate(def).update({ where: { [this.idField(def)]: id }, data: { ...this.toData(def, values, false), ...(seoId ? { seoId } : {}) }, include: this.include(def) }).catch((error) => this.friendly(error, def));
    await this.audit.log(user.id, `${def.key}.update`, def.key, id, before, values);
    // A vendor's vehicle being approved or rejected is news to the vendor.
    const vendorId = (row as { vendorId?: string | null }).vendorId;
    if (def.key === "vehicles" && vendorId && before.status !== values.status) {
      const label = { PUBLISHED: "approved and live", REJECTED: "not approved", PENDING_APPROVAL: "back in review", ARCHIVED: "archived", DRAFT: "moved to draft" }[String(values.status)] ?? String(values.status).toLowerCase();
      await this.notifications.notify(vendorId, { title: `${String(values.name)}: ${label}`, body: values.status === "REJECTED" ? "Our team didn't approve this vehicle. Contact support for details, update it and save to send it for review again." : "", href: `/vendor/vehicles/${id}` });
    }
    if (def.public) this.revalidate.trigger();
    return this.toForm(def, row);
  }

  async remove(def: ResourceDef, id: string, user: AuthUser) {
    const before = await this.get(def, id);
    const blocked = await this.inUse(def, id);
    if (blocked) throw new AppError(`This ${def.singular.toLowerCase()} can't be deleted: ${blocked}.`, HttpStatus.CONFLICT, "IN_USE");
    if (def.archive) {
      await this.delegate(def).update({ where: { [this.idField(def)]: id }, data: { [def.archive.field]: def.archive.value } }).catch((error) => this.friendly(error, def));
    } else {
      await this.delegate(def).delete({ where: { [this.idField(def)]: id } }).catch((error) => this.friendly(error, def));
    }
    await this.audit.log(user.id, `${def.key}.${def.archive ? "archive" : "delete"}`, def.key, id, before);
    if (def.public) this.revalidate.trigger();
    return { archived: !!def.archive };
  }
}

@ApiTags("Admin · Resources")
@ApiBearerAuth()
@Controller("admin/resources")
export class ResourceController {
  constructor(private readonly resources: ResourceService, private readonly prisma: PrismaService) {}

  /** The modules this user can see, with field definitions for the admin forms. */
  @Get()
  meta(@CurrentUser() user: AuthUser) {
    return resources
      .filter((def) => user.permissions.includes(def.permissions.read))
      .map((def) => ({ ...def, model: undefined, canWrite: user.permissions.includes(def.permissions.write) }));
  }

  @Get(":key")
  list(@Param("key") key: string, @Query() query: Record<string, string>, @CurrentUser() user: AuthUser) {
    return this.resources.list(this.resources.def(key, user, "read"), query);
  }

  @Get(":key/options")
  async options(@Param("key") key: string, @CurrentUser() user: AuthUser) {
    // Vendors aren't a generic resource, but other forms pick them (e.g. vendor-only coupons).
    if (key === "vendors") {
      if (!user.permissions.includes("vendors.read") && !user.permissions.includes("payments.read")) throw new AppError("You don't have permission to do that.", HttpStatus.FORBIDDEN, "FORBIDDEN");
      const rows = await this.prisma.vendorProfile.findMany({ orderBy: { businessName: "asc" }, take: 1000, select: { userId: true, businessName: true } });
      return rows.map((row) => ({ value: row.userId, label: row.businessName }));
    }
    return this.resources.options(this.resources.def(key, user, "read"));
  }

  @Get(":key/:id")
  get(@Param("key") key: string, @Param("id") id: string, @CurrentUser() user: AuthUser) {
    return this.resources.get(this.resources.def(key, user, "read"), id);
  }

  @Post(":key")
  create(@Param("key") key: string, @Body() body: unknown, @CurrentUser() user: AuthUser) {
    return this.resources.create(this.resources.def(key, user, "write"), body, user);
  }

  @Put(":key/:id")
  update(@Param("key") key: string, @Param("id") id: string, @Body() body: unknown, @CurrentUser() user: AuthUser) {
    return this.resources.update(this.resources.def(key, user, "write"), id, body, user);
  }

  @HttpCode(200)
  @Delete(":key/:id")
  remove(@Param("key") key: string, @Param("id") id: string, @CurrentUser() user: AuthUser) {
    return this.resources.remove(this.resources.def(key, user, "write"), id, user);
  }
}

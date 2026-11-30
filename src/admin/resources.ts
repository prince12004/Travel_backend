import { BANNER_PLACEMENT_KEYS, BANNER_PLACEMENTS } from "../content/placements";
/**
 * Declarative admin resources. Each entry drives the generic list/create/edit/
 * delete API and the matching admin screens, so simple modules don't need
 * hand-written controllers. Complex modules (packages, properties, bookings,
 * leads, partners, finance) have their own controllers.
 */

export type FieldType = "text" | "slug" | "textarea" | "number" | "boolean" | "select" | "date" | "image" | "images" | "tags" | "json" | "sections" | "relation";

export interface FieldDef {
  name: string;
  label: string;
  type: FieldType;
  required?: boolean;
  options?: string[];
  relation?: { resource: string };
  min?: number;
  max?: number;
  integer?: boolean;
  help?: string;
  /** Shown as a column in lists. */
  list?: boolean;
  /** Editable only when creating. */
  createOnly?: boolean;
  /** Shown but never written (computed by the server). */
  readOnly?: boolean;
}

export interface ResourceDef {
  key: string;
  label: string;
  singular: string;
  group: "Website" | "Inventory" | "Geography" | "Finance" | "System" | "Partners";
  model: string;
  permissions: { read: string; write: string };
  fields: FieldDef[];
  /** Field used as the human label in relation dropdowns. */
  labelField: string;
  searchFields: string[];
  defaultSort: { field: string; dir: "asc" | "desc" };
  /** Primary key field when it isn't `id`. */
  idField?: string;
  /** Instead of deleting, set this field (keeps references intact). */
  archive?: { field: string; value: string | boolean };
  /** Adds SEO title/description/noindex fields stored in seo_metadata. */
  seo?: boolean;
  /** Changing this resource refreshes the public website. */
  public?: boolean;
  /** Extra one-to-one data kept in another table (vehicle pricing). */
  nested?: { relation: string; fields: FieldDef[] };
}

const PUBLISH = ["DRAFT", "PENDING_APPROVAL", "PUBLISHED", "REJECTED", "ARCHIVED"];
const cms = { read: "cms.read", write: "cms.write" };
const catalog = { read: "catalog.read", write: "catalog.write" };

export const resources: ResourceDef[] = [
  {
    key: "countries", label: "Countries", singular: "Country", group: "Geography", model: "country", permissions: catalog, labelField: "name",
    searchFields: ["name", "code"], defaultSort: { field: "name", dir: "asc" },
    fields: [
      { name: "code", label: "Code", type: "text", required: true, max: 3, list: true, help: "ISO country code, e.g. IN, AE. EU for multi-country." },
      { name: "name", label: "Name", type: "text", required: true, list: true },
    ],
  },
  {
    key: "states", label: "States", singular: "State", group: "Geography", model: "state", permissions: catalog, labelField: "name",
    searchFields: ["name"], defaultSort: { field: "name", dir: "asc" },
    fields: [
      { name: "countryId", label: "Country", type: "relation", relation: { resource: "countries" }, required: true, list: true },
      { name: "name", label: "Name", type: "text", required: true, list: true },
    ],
  },
  {
    key: "cities", label: "Cities", singular: "City", group: "Geography", model: "city", permissions: catalog, labelField: "name",
    searchFields: ["name"], defaultSort: { field: "name", dir: "asc" },
    fields: [
      { name: "countryId", label: "Country", type: "relation", relation: { resource: "countries" }, required: true, list: true },
      { name: "stateId", label: "State", type: "relation", relation: { resource: "states" } },
      { name: "name", label: "Name", type: "text", required: true, list: true },
      { name: "latitude", label: "Latitude", type: "number", min: -90, max: 90 },
      { name: "longitude", label: "Longitude", type: "number", min: -180, max: 180 },
    ],
  },
  {
    key: "destinations", label: "Destinations", singular: "Destination", group: "Inventory", model: "destination", permissions: catalog, labelField: "name",
    searchFields: ["name", "slug", "tagline"], defaultSort: { field: "sortOrder", dir: "asc" }, archive: { field: "status", value: "ARCHIVED" }, seo: true, public: true,
    fields: [
      { name: "name", label: "Name", type: "text", required: true, list: true },
      { name: "slug", label: "URL slug", type: "slug", required: true, list: true, help: "Used in /destinations/<slug>." },
      { name: "region", label: "Region", type: "select", options: ["INTERNATIONAL", "DOMESTIC"], required: true, list: true },
      { name: "countryId", label: "Country", type: "relation", relation: { resource: "countries" }, required: true },
      { name: "countryLabel", label: "Country label", type: "text", required: true, help: "Shown on the site, e.g. 'Multiple countries'." },
      { name: "tagline", label: "Tagline", type: "text", required: true },
      { name: "description", label: "Description", type: "textarea", required: true },
      { name: "bestTime", label: "Best time to visit", type: "text", required: true },
      { name: "idealDuration", label: "Ideal duration", type: "text", required: true },
      { name: "highlights", label: "Highlights", type: "tags" },
      { name: "image", label: "Cover image", type: "image", required: true },
      { name: "gallery", label: "Gallery", type: "images" },
      { name: "startingPrice", label: "Holidays from (₹)", type: "number", integer: true, min: 0, required: true, list: true, help: "Shown as \"From ₹…\" on the site. Enter 0 to hide it until you have a price." },
      { name: "latitude", label: "Latitude", type: "number", min: -90, max: 90, required: true },
      { name: "longitude", label: "Longitude", type: "number", min: -180, max: 180, required: true },
      { name: "featured", label: "Feature on homepage", type: "boolean", list: true },
      { name: "sortOrder", label: "Sort order", type: "number", integer: true },
      { name: "status", label: "Status", type: "select", options: PUBLISH, required: true, list: true },
    ],
  },
  {
    key: "amenities", label: "Amenities", singular: "Amenity", group: "Inventory", model: "amenity", permissions: catalog, labelField: "name",
    searchFields: ["name"], defaultSort: { field: "name", dir: "asc" }, public: true,
    fields: [{ name: "name", label: "Name", type: "text", required: true, list: true }],
  },
  {
    key: "vendor-types", label: "Vendor types", singular: "Vendor type", group: "Partners", model: "vendorType", permissions: { read: "vendors.read", write: "vendors.write" }, labelField: "name",
    searchFields: ["name", "key"], defaultSort: { field: "name", dir: "asc" },
    fields: [
      { name: "key", label: "Key", type: "slug", required: true, list: true, createOnly: true, help: "Used by the vendor sign-up form, e.g. hotel" },
      { name: "name", label: "Name", type: "text", required: true, list: true },
    ],
  },
  {
    key: "vehicle-categories", label: "Vehicle categories", singular: "Vehicle category", group: "Inventory", model: "vehicleCategory", permissions: catalog, labelField: "name",
    searchFields: ["name", "key"], defaultSort: { field: "name", dir: "asc" },
    fields: [
      { name: "key", label: "Key", type: "slug", required: true, list: true },
      { name: "name", label: "Name", type: "text", required: true, list: true },
    ],
  },
  {
    key: "vehicles", label: "Vehicles", singular: "Vehicle", group: "Inventory", model: "vehicle", permissions: catalog, labelField: "name",
    searchFields: ["name", "code", "examples"], defaultSort: { field: "seats", dir: "asc" }, archive: { field: "status", value: "ARCHIVED" }, public: true,
    fields: [
      { name: "name", label: "Name", type: "text", required: true, list: true },
      { name: "code", label: "Code", type: "slug", required: true, list: true, help: "Public id used by the package builder." },
      { name: "categoryId", label: "Category", type: "relation", relation: { resource: "vehicle-categories" }, required: true, list: true },
      { name: "examples", label: "Examples", type: "text", required: true },
      { name: "seats", label: "Seats", type: "number", integer: true, min: 1, max: 80, required: true, list: true },
      { name: "luggage", label: "Luggage (bags)", type: "number", integer: true, min: 0, max: 80, required: true },
      { name: "features", label: "Features", type: "tags" },
      { name: "status", label: "Status", type: "select", options: PUBLISH, required: true, list: true },
    ],
    nested: {
      relation: "pricing",
      fields: [
        { name: "perDay", label: "Rental per day (₹)", type: "number", integer: true, min: 0, required: true },
        { name: "driverAllowancePerDay", label: "Driver allowance per day (₹)", type: "number", integer: true, min: 0, required: true },
        { name: "perKm", label: "Extra per km (₹)", type: "number", integer: true, min: 0, required: true },
        { name: "minKmPerDay", label: "Minimum km per day", type: "number", integer: true, min: 0, required: true },
      ],
    },
  },
  {
    key: "add-on-services", label: "Add-on services", singular: "Add-on service", group: "Inventory", model: "addOnService", permissions: catalog, labelField: "name",
    searchFields: ["name", "code"], defaultSort: { field: "name", dir: "asc" }, archive: { field: "active", value: false }, public: true,
    fields: [
      { name: "name", label: "Name", type: "text", required: true, list: true },
      { name: "code", label: "Code", type: "slug", required: true },
      { name: "description", label: "Description", type: "textarea", required: true },
      { name: "unit", label: "Charged", type: "select", options: ["per-trip", "per-day", "per-person", "per-person-per-day"], required: true, list: true },
      { name: "amount", label: "Amount (₹)", type: "number", integer: true, min: 0, required: true, list: true },
      { name: "active", label: "Active", type: "boolean", list: true },
    ],
  },
  {
    key: "offers", label: "Offers", singular: "Offer", group: "Website", model: "offer", permissions: cms, labelField: "title",
    searchFields: ["title", "code", "slug"], defaultSort: { field: "sortOrder", dir: "asc" }, archive: { field: "active", value: false }, public: true,
    fields: [
      { name: "title", label: "Title", type: "text", required: true, list: true },
      { name: "slug", label: "Slug", type: "slug", required: true },
      { name: "description", label: "Description", type: "textarea", required: true },
      { name: "category", label: "Category", type: "select", options: ["Flights", "Hotels", "Holidays", "Honeymoon"], required: true, list: true },
      { name: "badge", label: "Badge", type: "text", required: true },
      { name: "image", label: "Image", type: "image", required: true },
      { name: "startingPrice", label: "Starting price (₹)", type: "number", integer: true, min: 0, required: true, list: true },
      { name: "priceUnit", label: "Price unit", type: "text", required: true, help: "e.g. per person, per night" },
      { name: "code", label: "Promo code", type: "text", list: true },
      { name: "validUntil", label: "Valid until", type: "date", required: true, list: true },
      { name: "terms", label: "Terms", type: "tags" },
      { name: "href", label: "Link", type: "text", required: true, help: "Page the Explore button opens, e.g. /holidays" },
      { name: "searchTab", label: "Search tab", type: "select", options: ["flights", "hotels", "holidays", "visa", "forex"], required: true },
      { name: "sortOrder", label: "Sort order", type: "number", integer: true },
      { name: "active", label: "Active", type: "boolean", list: true },
    ],
  },
  {
    key: "banners", label: "Banners", singular: "Banner", group: "Website", model: "banner", permissions: cms, labelField: "heading",
    searchFields: ["heading"], defaultSort: { field: "sortOrder", dir: "asc" }, public: true,
    fields: [
      { name: "placement", label: "Placement", type: "select", options: BANNER_PLACEMENT_KEYS, required: true, list: true, help: `Where it appears; the first active banner of a placement is used. Other pages use only the photo. ${BANNER_PLACEMENTS.map(([key, label]) => `${key} = ${label}`).join("; ")}.` },
      { name: "heading", label: "Heading", type: "text", required: true, list: true },
      { name: "subtitle", label: "Subtitle", type: "textarea" },
      { name: "image", label: "Image", type: "image", required: true },
      { name: "ctaText", label: "Button text", type: "text" },
      { name: "ctaHref", label: "Button link", type: "text" },
      { name: "active", label: "Active", type: "boolean", list: true },
      { name: "sortOrder", label: "Sort order", type: "number", integer: true },
    ],
  },
  {
    key: "testimonials", label: "Testimonials", singular: "Testimonial", group: "Website", model: "testimonial", permissions: cms, labelField: "name",
    searchFields: ["name", "destination", "review"], defaultSort: { field: "sortOrder", dir: "asc" }, archive: { field: "active", value: false }, public: true,
    fields: [
      { name: "name", label: "Customer name", type: "text", required: true, list: true },
      { name: "city", label: "City", type: "text", required: true, list: true },
      { name: "image", label: "Photo", type: "image", required: true },
      { name: "rating", label: "Rating", type: "number", integer: true, min: 1, max: 5, required: true, list: true },
      { name: "destination", label: "Destination", type: "text", required: true, list: true },
      { name: "review", label: "Review", type: "textarea", required: true },
      { name: "sortOrder", label: "Sort order", type: "number", integer: true },
      { name: "active", label: "Active", type: "boolean", list: true },
    ],
  },
  {
    key: "faqs", label: "FAQs", singular: "FAQ", group: "Website", model: "faq", permissions: cms, labelField: "question",
    searchFields: ["question", "answer", "category"], defaultSort: { field: "sortOrder", dir: "asc" }, archive: { field: "active", value: false }, public: true,
    fields: [
      { name: "category", label: "Category", type: "text", required: true, list: true },
      { name: "question", label: "Question", type: "text", required: true, list: true },
      { name: "answer", label: "Answer", type: "textarea", required: true },
      { name: "sortOrder", label: "Sort order", type: "number", integer: true },
      { name: "active", label: "Active", type: "boolean", list: true },
    ],
  },
  {
    key: "pages", label: "Pages", singular: "Page", group: "Website", model: "page", permissions: cms, labelField: "title",
    searchFields: ["title", "slug"], defaultSort: { field: "title", dir: "asc" }, archive: { field: "status", value: "ARCHIVED" }, seo: true, public: true,
    fields: [
      { name: "title", label: "Title", type: "text", required: true, list: true },
      { name: "slug", label: "Slug", type: "slug", required: true, list: true, help: "About Us, Contact Us and the policies use fixed slugs (about-us, privacy-policy, ...)." },
      { name: "summary", label: "Summary", type: "textarea", required: true },
      { name: "sections", label: "Content", type: "sections" },
      { name: "status", label: "Status", type: "select", options: PUBLISH, required: true, list: true },
    ],
  },
  {
    key: "categories", label: "Categories", singular: "Category", group: "Inventory", model: "category", permissions: catalog, labelField: "name",
    searchFields: ["name", "slug"], defaultSort: { field: "sortOrder", dir: "asc" }, seo: true, public: true,
    fields: [
      { name: "name", label: "Name", type: "text", required: true, list: true },
      { name: "slug", label: "Slug", type: "slug", required: true, list: true, help: "Used in page addresses: package categories get a page at /holidays/category/{slug}. The Honeymoon and Group Tours pages show the package categories with slugs honeymoon and group-tours." },
      { name: "scope", label: "Used for", type: "select", options: ["package", "stay"], required: true, list: true, createOnly: true, help: "package = holiday packages; stay = hotels, villas and resorts" },
      { name: "parentId", label: "Parent category", type: "relation", relation: { resource: "categories" }, list: true, help: "Leave empty for a main category. Pick a main category of the same type to make this a subcategory." },
      { name: "description", label: "Description", type: "textarea" },
      { name: "image", label: "Image", type: "image" },
      { name: "sortOrder", label: "Display order", type: "number", integer: true, list: true },
      { name: "active", label: "Active", type: "boolean", list: true },
    ],
  },
  {
    key: "coupons", label: "Coupons", singular: "Coupon", group: "Finance", model: "coupon", permissions: { read: "payments.read", write: "payments.write" }, labelField: "code",
    searchFields: ["code", "description"], defaultSort: { field: "createdAt", dir: "desc" },
    fields: [
      { name: "code", label: "Code", type: "text", required: true, max: 30, list: true, help: "Letters, numbers and dashes; customers type it at checkout (not case-sensitive)." },
      { name: "description", label: "Description", type: "text", required: true, list: true, help: "Shown to the customer when the code is applied, e.g. 10% off stays." },
      { name: "type", label: "Discount type", type: "select", options: ["PERCENT", "FIXED"], required: true, list: true },
      { name: "value", label: "Discount", type: "number", integer: true, min: 1, required: true, list: true, help: "Percent (1–100) for PERCENT, rupees for FIXED." },
      { name: "maxDiscount", label: "Maximum discount (₹)", type: "number", integer: true, min: 1, help: "Cap for percentage coupons." },
      { name: "minOrder", label: "Minimum booking value (₹)", type: "number", integer: true, min: 0, help: "Before taxes." },
      { name: "usageLimit", label: "Total uses allowed", type: "number", integer: true, min: 1, help: "Empty = unlimited. Unpaid bookings hold a use for 30 minutes." },
      { name: "perUserLimit", label: "Uses per customer", type: "number", integer: true, min: 1, help: "Counted by the booking email. Empty = unlimited." },
      { name: "startsAt", label: "Valid from", type: "date" },
      { name: "expiresAt", label: "Valid until (inclusive)", type: "date", list: true },
      { name: "categories", label: "Applies to", type: "tags", options: ["hotel", "villa", "resort", "package", "custom-package", "vehicle"], help: "Leave all unticked for every kind of booking." },
      { name: "vendorId", label: "Only for this vendor", type: "relation", relation: { resource: "vendors" }, help: "The booking must include this vendor's stay or vehicle." },
      { name: "active", label: "Active", type: "boolean", list: true },
      { name: "uses", label: "Times used (paid)", type: "number", readOnly: true, list: true },
    ],
  },
  {
    key: "blog-categories", label: "Blog categories", singular: "Blog category", group: "Website", model: "blogCategory", permissions: cms, labelField: "name",
    searchFields: ["name", "slug"], defaultSort: { field: "name", dir: "asc" }, public: true,
    fields: [
      { name: "name", label: "Name", type: "text", required: true, list: true },
      { name: "slug", label: "Slug", type: "slug", required: true, list: true },
      { name: "description", label: "Description", type: "textarea", required: true },
    ],
  },
  {
    key: "blogs", label: "Blog posts", singular: "Blog post", group: "Website", model: "blog", permissions: cms, labelField: "title",
    searchFields: ["title", "slug", "excerpt"], defaultSort: { field: "publishedAt", dir: "desc" }, archive: { field: "status", value: "ARCHIVED" }, seo: true, public: true,
    fields: [
      { name: "title", label: "Title", type: "text", required: true, list: true },
      { name: "slug", label: "Slug", type: "slug", required: true },
      { name: "categoryId", label: "Category", type: "relation", relation: { resource: "blog-categories" }, required: true, list: true },
      { name: "excerpt", label: "Excerpt", type: "textarea", required: true },
      { name: "image", label: "Cover image", type: "image", required: true },
      { name: "readingTime", label: "Reading time", type: "text", required: true, help: "e.g. 6 min read" },
      { name: "author", label: "Author", type: "text", required: true },
      { name: "body", label: "Article", type: "sections", required: true },
      { name: "relatedDestinationSlugs", label: "Related destination slugs", type: "tags" },
      { name: "publishedAt", label: "Published on", type: "date", required: true, list: true },
      { name: "status", label: "Status", type: "select", options: PUBLISH, required: true, list: true },
    ],
  },
  {
    key: "commission-rules", label: "Commission rules", singular: "Commission rule", group: "Finance", model: "commissionRule", permissions: { read: "payments.read", write: "payments.write" }, labelField: "party",
    searchFields: ["category", "listingRef"], defaultSort: { field: "createdAt", dir: "desc" }, archive: { field: "active", value: false },
    fields: [
      { name: "party", label: "Earned by", type: "select", options: ["PLATFORM", "AGENT", "VENDOR"], required: true, list: true },
      { name: "scope", label: "Applies to", type: "select", options: ["GLOBAL", "CATEGORY", "LISTING", "PARTY"], required: true, list: true, help: "The most specific matching rule wins: PARTY, then LISTING, then CATEGORY, then GLOBAL." },
      { name: "category", label: "Category", type: "select", options: ["hotel", "villa", "resort", "package", "custom-package", "flight", "vehicle"], list: true },
      { name: "listingRef", label: "Listing slug", type: "text" },
      { name: "partyId", label: "Agent/vendor user id", type: "text" },
      { name: "percent", label: "Percent", type: "number", min: 0, max: 100, required: true, list: true },
      { name: "flatAmount", label: "Flat amount (₹)", type: "number", integer: true, min: 0 },
      { name: "active", label: "Active", type: "boolean", list: true },
    ],
  },
  {
    key: "notification-templates", label: "Message templates", singular: "Message template", group: "System", model: "notificationTemplate", permissions: { read: "notifications.read", write: "notifications.write" }, labelField: "event",
    searchFields: ["event", "subject", "body"], defaultSort: { field: "event", dir: "asc" }, archive: { field: "active", value: false },
    fields: [
      { name: "event", label: "Event", type: "text", required: true, list: true, help: "e.g. booking.created, payment.captured, otp" },
      { name: "channel", label: "Channel", type: "select", options: ["email", "sms", "whatsapp"], required: true, list: true },
      { name: "subject", label: "Email subject", type: "text" },
      { name: "body", label: "Message", type: "textarea", required: true, help: "Use {{reference}}, {{code}}, {{link}}, {{amount}}." },
      { name: "providerTemplate", label: "Provider template id", type: "text", help: "Approved WhatsApp template name, or DLT template id for SMS." },
      { name: "active", label: "Active", type: "boolean", list: true },
    ],
  },
  {
    key: "feature-flags", label: "Feature flags", singular: "Feature flag", group: "System", model: "featureFlag", permissions: { read: "settings.read", write: "settings.write" }, labelField: "key", idField: "key",
    searchFields: ["key", "note"], defaultSort: { field: "key", dir: "asc" },
    fields: [
      { name: "key", label: "Key", type: "slug", required: true, list: true, createOnly: true },
      { name: "enabled", label: "Enabled", type: "boolean", list: true },
      { name: "note", label: "Note", type: "text", list: true },
    ],
  },
];

export const resourceByKey = new Map(resources.map((resource) => [resource.key, resource]));

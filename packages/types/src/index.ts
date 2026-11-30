/**
 * Domain models shared by the web app, the API client and (in Phase 2) the
 * NestJS server. Field names follow the planned database tables.
 */

export type Region = "International" | "Domestic";
export type SearchTab = "flights" | "hotels" | "holidays" | "visa" | "forex";
export type TripType = "one-way" | "round-trip" | "multi-city";
export type TravelClass = "Economy" | "Premium Economy" | "Business" | "First Class";

/** "All Packages" or a package category slug. */
export type PackageFilter = string;

/** A category or subcategory from Admin → Categories (active ones only on the site). */
export interface Category {
  slug: string;
  name: string;
  description: string | null;
  image: string | null;
  seoTitle: string | null;
  seoDescription: string | null;
  seoNoindex: boolean;
  /** Set on a subcategory. */
  parentSlug: string | null;
  seo?: SeoMeta;
  children: Category[];
}

/** SEO settings from Admin (any field may be empty; pages fall back to their own title and text). */
export interface SeoMeta {
  title?: string;
  description?: string;
  /** Social sharing image (Open Graph / Twitter). */
  image?: string;
  noindex?: boolean;
  nofollow?: boolean;
  keywords?: string[];
  canonical?: string;
  /** Extra JSON-LD, as JSON text. */
  structuredData?: string;
}

export interface Coordinates {
  lat: number;
  lng: number;
}

export interface Faq {
  question: string;
  answer: string;
  category?: string;
}

export interface Review {
  name: string;
  city: string;
  rating: number;
  date: string;
  text: string;
}

/* ---------- Search ---------- */

export interface Airport {
  code: string;
  city: string;
  name: string;
  country: string;
}

export interface Travellers {
  adults: number;
  children: number;
  infants: number;
}

export interface FlightSearchLeg {
  from: string;
  to: string;
  date: string;
}

export interface FlightSearchParams {
  trip: TripType;
  legs: FlightSearchLeg[];
  adults: number;
  children: number;
  infants: number;
  travelClass: TravelClass;
}

export interface FlightOffer {
  id: string;
  legIndex: number;
  airline: string;
  airlineCode: string;
  flightNo: string;
  from: string;
  to: string;
  date: string;
  departs: string;
  arrives: string;
  arrivesNextDay: boolean;
  durationMinutes: number;
  stops: number;
  via?: string;
  baggage: { cabin: string; checkIn: string };
  baseFare: number;
  taxes: number;
  total: number;
  refundable: boolean;
  cancellation: string;
  travelClass: TravelClass;
  /** "sample" until a real flight supplier is configured; never shown as live inventory. */
  source: "sample" | "live";
}

/* ---------- Content ---------- */

export interface Destination {
  slug: string;
  name: string;
  region: Region;
  country: string;
  tagline: string;
  description: string;
  bestTime: string;
  idealDuration: string;
  highlights: string[];
  image: string;
  gallery: string[];
  startingPrice: number;
  featured: boolean;
  coordinates: Coordinates;
  seo?: SeoMeta;
}

export interface ItineraryDay {
  title: string;
  details: string;
  meals?: string;
}

export interface PackageStay {
  city: string;
  nights: number;
  hotel: string;
}

export interface HolidayPackage {
  id: string;
  slug: string;
  title: string;
  destination: string;
  destinationSlugs: string[];
  nights: number;
  days: number;
  highlights: string[];
  description: string;
  overview: string;
  startingPrice: number;
  image: string;
  gallery: string[];
  /** Category names, for display. */
  categories: string[];
  /** Category slugs, including the parents of subcategories, for filtering. */
  categorySlugs: string[];
  /** From the package's destinations: International if any is abroad. */
  region: Region;
  itinerary: ItineraryDay[];
  stays: PackageStay[];
  activities: string[];
  transport: string;
  inclusions: string[];
  exclusions: string[];
  departures: string[];
  faqs: Faq[];
  reviews: Review[];
  rating?: number;
  /** Approved reviews (the list above holds the latest few). */
  reviewCount: number;
  /** Per-person prices for departures inside a date range; otherwise `startingPrice`. */
  seasonalPrices?: { start: string; end: string; perPerson: number; label?: string }[];
  seo?: SeoMeta;
}

export type PropertyType = "hotel" | "villa" | "resort";

export interface Room {
  id: string;
  name: string;
  description: string;
  maxAdults: number;
  maxChildren: number;
  bed: string;
  sizeSqFt: number;
  pricePerNight: number;
  inventory: number;
  image: string;
  features: string[];
  /** Seasonal nightly rates; outside these ranges `pricePerNight` applies. */
  seasonal?: { start: string; end: string; pricePerNight: number; label?: string }[];
}

export interface PropertyPolicies {
  checkIn: string;
  checkOut: string;
  cancellation: string;
  children: string;
  pets: string;
  idProof: string;
}

export interface Property {
  slug: string;
  type: PropertyType;
  name: string;
  city: string;
  country: string;
  destinationSlug: string;
  address: string;
  coordinates: Coordinates;
  starRating?: number;
  /** Stay category name (Admin → Categories), for display. */
  category?: string;
  /** The category slug and its parent's, for filtering. */
  categorySlugs: string[];
  villa?: { bedrooms: number; bathrooms: number; maxGuests: number; privatePool: boolean };
  description: string;
  highlights: string[];
  amenities: string[];
  images: string[];
  rooms: Room[];
  policies: PropertyPolicies;
  reviews: Review[];
  rating: number;
  reviewCount: number;
  seo?: SeoMeta;
}

export interface Vehicle {
  id: string;
  name: string;
  examples: string;
  seats: number;
  luggage: number;
  features: string[];
  perDay: number;
  driverAllowancePerDay: number;
  perKm: number;
  minKmPerDay: number;
}

export type ServiceUnit = "per-trip" | "per-day" | "per-person" | "per-person-per-day";

export interface AddOnService {
  id: string;
  name: string;
  description: string;
  unit: ServiceUnit;
  amount: number;
}

export interface Offer {
  id: string;
  slug: string;
  title: string;
  description: string;
  startingPrice: number;
  priceUnit: string;
  image: string;
  badge: string;
  category: "Flights" | "Hotels" | "Holidays" | "Honeymoon";
  code?: string;
  validUntil: string;
  terms: string[];
  href: string;
  action: { tab: SearchTab; destination?: string };
}

export interface EditorialCollection {
  title: string;
  description: string;
  places: string;
  image: string;
  startingPrice: number;
  destination: string;
  href: string;
}

export interface IndiaHighlight {
  name: string;
  slug: string;
  image: string;
  description: string;
  bestTime: string;
  startingPrice: number;
}

export interface BlogCategory {
  slug: string;
  name: string;
  description: string;
}

export interface BlogSection {
  heading?: string;
  paragraphs: string[];
}

export interface BlogPost {
  id: string;
  slug: string;
  category: string;
  categorySlug: string;
  title: string;
  excerpt: string;
  image: string;
  readingTime: string;
  author: string;
  publishedAt: string;
  body: BlogSection[];
  relatedDestinationSlugs: string[];
  seo?: SeoMeta;
}

export interface Testimonial {
  id: string;
  name: string;
  city: string;
  image: string;
  rating: number;
  destination: string;
  review: string;
}

export interface StaticPage {
  slug: string;
  title: string;
  summary: string;
  updatedAt: string;
  sections: BlogSection[];
  seo?: SeoMeta;
}

export interface VisaCountry {
  country: string;
  slug: string;
  types: string[];
  processing: string;
  fee: number;
  documents: string[];
}

export interface ForexRate {
  code: string;
  name: string;
  rate: number;
}

export interface InsurancePlan {
  id: string;
  name: string;
  summary: string;
  covers: string[];
  indicativePremium: string;
}

/* ---------- CMS chrome ---------- */

export interface NavItem {
  label: string;
  href: string;
  children?: NavItem[];
  /** Collapsed into "More" on narrower desktops. */
  secondary?: boolean;
  highlight?: boolean;
}

export interface FooterColumn {
  title: string;
  links: { label: string; href: string }[];
}

export interface SocialLink {
  network: "facebook" | "instagram" | "x" | "youtube" | "linkedin";
  href: string;
}

export interface SiteSettings {
  name: string;
  suffix: string;
  description: string;
  phone: string;
  phoneHref: string;
  whatsapp?: string;
  email: string;
  address: string;
  hours: string;
  social: SocialLink[];
  announcement: { offerText: string; offerHref: string; secondaryText: string };
  copyright: string;
}

/* ---------- Leads ---------- */

export type LeadType = "general" | "holiday-package" | "custom-package" | "group-tour" | "visa" | "forex" | "travel-insurance" | "flight" | "callback" | "chat";
export type LeadStatus = "New" | "Contacted" | "Qualified" | "Quoted" | "Converted" | "Lost";

export interface LeadInput {
  type: LeadType;
  name: string;
  mobile: string;
  email?: string;
  message?: string;
  topic?: string;
  details?: Record<string, string | number | undefined>;
  source: string;
}

export interface Lead extends LeadInput {
  id: string;
  reference: string;
  status: LeadStatus;
  createdAt: string;
}

/* ---------- Accounts ---------- */

export type UserRole = "customer" | "agent" | "vendor" | "admin";

export interface User {
  id: string;
  name: string;
  email: string;
  mobile: string;
  role: UserRole;
  emailVerified: boolean;
  mobileVerified: boolean;
  createdAt: string;
  /** Profile photo, when one has been uploaded. */
  avatarUrl?: string;
}

export interface AuthSession {
  user: User;
  accessToken: string;
  expiresAt: string;
}

export interface AppNotification {
  id: string;
  title: string;
  body: string;
  href?: string;
  createdAt: string;
  read: boolean;
}

/* ---------- Pricing ---------- */

export type PriceLineKind = "charge" | "discount" | "tax" | "fee";

export interface PriceLine {
  label: string;
  amount: number;
  kind: PriceLineKind;
  detail?: string;
}

export interface PriceBreakdown {
  lines: PriceLine[];
  subtotal: number;
  discount: number;
  tax: number;
  fees: number;
  total: number;
  currency: "INR";
  calculatedAt: string;
}

export interface PricingRules {
  /** Tax rates are configuration; the business sets the real GST rules in Admin. */
  taxRates: { stay: number; package: number; vehicle: number; services: number };
  platformFee: { custom: number; stay: number; package: number; flight: number };
  longStayDiscount: { minNights: number; percent: number };
  childPackageFactor: number;
}

/* ---------- Custom packages ---------- */

export interface CustomStaySelection {
  propertySlug: string;
  roomId: string;
  rooms: number;
  nights: number;
}

export interface CustomServiceSelection {
  id: string;
  quantity: number;
}

export interface CustomPackageDraft {
  id: string;
  destinations: string[];
  stays: CustomStaySelection[];
  vehicleId?: string;
  startDate?: string;
  endDate?: string;
  adults: number;
  children: number;
  pickup: string;
  drop: string;
  services: CustomServiceSelection[];
  updatedAt: string;
}

/* ---------- Bookings ---------- */

export type BookingCategory = "flight" | "hotel" | "villa" | "resort" | "package" | "custom-package" | "vehicle";
export type BookingStatus = "Draft" | "Pending Payment" | "Payment Failed" | "Paid" | "Supplier Pending" | "Confirmed" | "Cancelled" | "Refund Pending" | "Refunded";

export interface Traveller {
  title: "Mr" | "Ms" | "Mrs" | "Mstr" | "Miss";
  firstName: string;
  lastName: string;
  type: "adult" | "child" | "infant";
  dateOfBirth?: string;
}

export interface BookingContact {
  name: string;
  email: string;
  mobile: string;
}

export interface BookingItem {
  label: string;
  detail: string;
  /** Opaque reference the server uses to re-check availability and price. */
  ref: string;
}

export interface BookingStatusChange {
  status: BookingStatus;
  at: string;
  note: string;
}

export interface Booking {
  id: string;
  reference: string;
  category: BookingCategory;
  title: string;
  subtitle: string;
  image?: string;
  status: BookingStatus;
  travelStart?: string;
  travelEnd?: string;
  travellers: Traveller[];
  contact: BookingContact;
  items: BookingItem[];
  price: PriceBreakdown;
  createdAt: string;
  history: BookingStatusChange[];
}

/** What the customer chose. The server prices it; a client-sent price is never trusted. */
export type BookingQuoteRequest =
  | { kind: "flight"; search: FlightSearchParams; offerIds: string[] }
  | { kind: "stay"; property: string; room: string; checkIn: string; checkOut: string; rooms: number; adults: number; children: number }
  | { kind: "package"; slug: string; date: string; adults: number; children: number }
  | { kind: "custom-package"; draft: CustomPackageDraft };

export interface CreateBookingInput {
  quote: BookingQuoteRequest;
  travellers: Traveller[];
  contact: BookingContact;
  /** Checked and applied by the server; appears as a discount line on the price. */
  couponCode?: string;
}

/* ---------- Support ---------- */

export type TicketCategory = "booking" | "payment" | "listing" | "payout" | "account" | "other";
export type TicketStatus = "OPEN" | "AWAITING_REPLY" | "RESOLVED" | "CLOSED";
export interface TicketSummary { reference: string; subject: string; category: TicketCategory; status: TicketStatus; lastMessageAt: string; createdAt: string }
export interface TicketDetail {
  reference: string; subject: string; category: TicketCategory; bookingReference: string | null; status: TicketStatus; priority: "LOW" | "NORMAL" | "HIGH";
  requester: { id: string; role: "customer" | "vendor" | "agent"; name: string };
  assignee: { id: string; name: string } | null;
  createdAt: string; lastMessageAt: string;
  messages: { id: string; body: string; fromStaff: boolean; internal: boolean; author: string; createdAt: string }[];
}
export interface NewTicket { subject: string; category: TicketCategory; bookingReference?: string; message: string }

/** A customer's own reviews and the finished trips they can still review. */
export interface MyReviews {
  reviews: { id: string; reference: string | null; target: string; rating: number; text: string; status: "PENDING" | "APPROVED" | "REJECTED"; moderationNote: string | null; createdAt: string }[];
  reviewable: { reference: string; title: string; travelEnd: string }[];
}

/** Result of checking a coupon against a quote. */
export interface CouponPreview {
  code: string;
  description: string;
  discount: number;
  price: PriceBreakdown;
}

/** A priced booking, ready to save. Built by the shared booking engine from a quote request. */
export interface BookingDraft {
  category: BookingCategory;
  title: string;
  subtitle: string;
  image?: string;
  travelStart?: string;
  travelEnd?: string;
  items: BookingItem[];
  price: PriceBreakdown;
  /** Destination slugs, for reporting. */
  destinationSlugs: string[];
  /** Room-nights to hold, for stays and custom packages. */
  holds: { propertySlug: string; roomId: string; date: string; rooms: number }[];
}

export type PaymentProvider = "razorpay" | "payu" | "stripe";

export interface PaymentConfig {
  /** Empty until a gateway's credentials are configured on the server. */
  enabledProviders: PaymentProvider[];
}

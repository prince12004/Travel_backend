import type {
  AddOnService, AppNotification, AuthSession, BlogCategory, BlogPost, Booking, Category, CouponPreview, MyReviews, NewTicket, TicketDetail, TicketSummary, CreateBookingInput, CustomPackageDraft, Destination,
  EditorialCollection, Faq, FlightOffer, FlightSearchParams, FooterColumn, ForexRate, HolidayPackage, IndiaHighlight, InsurancePlan, Lead,
  LeadInput, NavItem, Offer, PaymentConfig, PaymentProvider, PricingRules, Property, PropertyType, Region,
  SiteSettings, StaticPage, Testimonial, User, Vehicle, VisaCountry,
} from "@travel/types";
import type { CustomPackageQuote } from "@travel/pricing";

export interface PackageQuery {
  region?: Region;
  /** Category slug; a main category also matches its subcategories. */
  category?: string;
  destination?: string;
  destinations?: string[];
}

export interface PropertyQuery {
  type?: PropertyType;
  destination?: string;
}

export interface IconItem { icon: string; title: string; description: string }

export interface HomepageContent {
  /** From Admin → Banners (placement home.hero); null when no banner is active. */
  hero: { heading: string; subtitle: string; image: string; ctaText?: string; ctaHref?: string } | null;
  /** Sections not switched on in Admin → Homepage are left out of the page. */
  hidden: string[];
  /** Heading and intro text per section key, from Admin → Homepage. */
  headings: Record<string, { title: string; description: string }>;
  trust: IconItem[];
  why: { items: IconItem[]; image: string | null };
  newsletterSubtitle: string;
  newsletterImage: string | null;
  offers: Offer[];
  collections: EditorialCollection[];
  indiaHighlights: IndiaHighlight[];
  testimonials: Testimonial[];
  /** Main package categories, for the homepage filter chips. */
  packageFilters: { slug: string; name: string }[];
}

export interface RegisterInput {
  name: string;
  email: string;
  mobile: string;
  password: string;
}

export interface OtpChallenge {
  sentTo: string;
  /** Only returned in sample-data mode, so the demo can be completed without SMS. */
  demoCode?: string;
}

export interface ResetChallenge {
  /** Only returned in sample-data mode, standing in for the emailed link. */
  demoResetPath?: string;
}

export interface PaymentOrder {
  provider: PaymentProvider;
  orderId: string;
  amount: number;
  currency: "INR";
  /** Public key for the gateway's checkout script. */
  keyId: string;
}

/**
 * Everything the web app needs from the backend. Phase 1 runs on the
 * sample-data implementation; Phase 2 swaps in the HTTP one against /api/v1.
 */
export interface TravelApi {
  mode: "sample" | "http";
  cms: {
    /** Null until the company details are saved in Admin → Settings. */
    site(): Promise<SiteSettings | null>;
    /** Whether the public site has what it needs to open. */
    readiness(): Promise<{ ready: boolean; site: boolean; pricing: boolean }>;
    /** Hero photo for a page (Admin → Banners); null shows a plain heading. */
    banner(placement: string): Promise<{ heading: string; subtitle: string | null; image: string } | null>;
    navigation(): Promise<NavItem[]>;
    footer(): Promise<FooterColumn[]>;
    homepage(): Promise<HomepageContent>;
    page(slug: string): Promise<StaticPage | null>;
    faqs(): Promise<Faq[]>;
    offers(): Promise<Offer[]>;
    testimonials(): Promise<Testimonial[]>;
    collectionRegion(key: string): Promise<{ title: string; slugs: string[] } | null>;
  };
  destinations: {
    list(query?: { region?: Region; featured?: boolean }): Promise<Destination[]>;
    get(slug: string): Promise<Destination | null>;
  };
  packages: {
    list(query?: PackageQuery): Promise<HolidayPackage[]>;
    get(slug: string): Promise<HolidayPackage | null>;
  };
  properties: {
    list(query?: PropertyQuery): Promise<Property[]>;
    get(slug: string): Promise<Property | null>;
    /** Rooms left per room type for each date in the month (YYYY-MM). */
    availability(slug: string, month: string): Promise<Record<string, Record<string, number>>>;
  };
  catalog: {
    /** Active categories of a scope as a tree (main categories with their subcategories), in display order. */
    categories(scope: "package" | "stay"): Promise<Category[]>;
    vehicles(): Promise<Vehicle[]>;
    services(): Promise<AddOnService[]>;
    visaCountries(): Promise<VisaCountry[]>;
    forexRates(): Promise<ForexRate[]>;
    forexServices(): Promise<string[]>;
    insurancePlans(): Promise<InsurancePlan[]>;
    /** Null until Admin → Settings → Taxes and fees is saved. */
    pricingRules(): Promise<PricingRules | null>;
  };
  blogs: {
    list(query?: { category?: string }): Promise<BlogPost[]>;
    get(slug: string): Promise<BlogPost | null>;
    categories(): Promise<BlogCategory[]>;
  };
  flights: {
    search(params: FlightSearchParams): Promise<FlightOffer[]>;
  };
  pricing: {
    customPackage(draft: CustomPackageDraft): Promise<CustomPackageQuote>;
  };
  leads: {
    create(input: LeadInput): Promise<Lead>;
    mine(): Promise<Lead[]>;
  };
  newsletter: {
    subscribe(email: string): Promise<{ subscribed: true }>;
  };
  auth: {
    register(input: RegisterInput): Promise<AuthSession>;
    login(email: string, password: string): Promise<AuthSession>;
    requestOtp(channel: "email" | "mobile"): Promise<OtpChallenge>;
    verifyOtp(channel: "email" | "mobile", code: string): Promise<User>;
    forgotPassword(email: string): Promise<ResetChallenge>;
    resetPassword(token: string, password: string): Promise<void>;
    updateProfile(input: { name: string; email: string; mobile: string }): Promise<User>;
    changePassword(currentPassword: string, password: string): Promise<void>;
    logout(): Promise<void>;
  };
  bookings: {
    create(input: CreateBookingInput): Promise<Booking>;
    /** Throws ApiError with a COUPON_* code and a readable message when the coupon can't be used. */
    checkCoupon(input: { code: string; quote: CreateBookingInput["quote"]; email?: string }): Promise<CouponPreview>;
    get(reference: string): Promise<Booking | null>;
    mine(): Promise<Booking[]>;
    requestCancellation(reference: string): Promise<Booking>;
  };
  support: {
    list(): Promise<TicketSummary[]>;
    open(input: NewTicket): Promise<TicketDetail>;
    get(reference: string): Promise<TicketDetail | null>;
    reply(reference: string, message: string): Promise<TicketDetail>;
    close(reference: string): Promise<TicketDetail>;
  };
  reviews: {
    mine(): Promise<MyReviews>;
    submit(input: { reference: string; rating: number; text: string; city?: string }): Promise<{ id: string; status: string }>;
  };
  notifications: {
    list(): Promise<AppNotification[]>;
    markAllRead(): Promise<void>;
  };
  payments: {
    config(): Promise<PaymentConfig>;
    createOrder(reference: string, provider: PaymentProvider): Promise<PaymentOrder>;
    /** Confirms a completed gateway checkout (the server checks the signature). */
    verify(input: { orderId: string; paymentId: string; signature: string }): Promise<{ reference: string }>;
  };
  /** Kept on the customer's account (not just this browser). Requires a signed-in customer. */
  account: {
    favourites(): Promise<FavouriteRecord[]>;
    saveFavourite(item: FavouriteRecord): Promise<FavouriteRecord[]>;
    removeFavourite(kind: FavouriteRecord["kind"], slug: string): Promise<FavouriteRecord[]>;
    mergeFavourites(items: FavouriteRecord[]): Promise<FavouriteRecord[]>;
    savedPackages(): Promise<CustomPackageDraft[]>;
    savePackage(draft: CustomPackageDraft): Promise<CustomPackageDraft[]>;
    removePackage(id: string): Promise<CustomPackageDraft[]>;
    uploadAvatar(file: Blob): Promise<{ avatarUrl: string }>;
    removeAvatar(): Promise<void>;
  };
}

export interface FavouriteRecord {
  kind: "package" | "property" | "destination";
  slug: string;
  title: string;
  image: string;
  href: string;
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
    this.name = "ApiError";
  }
}

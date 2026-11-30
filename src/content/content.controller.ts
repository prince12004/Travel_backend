import { Body, Controller, Get, HttpCode, HttpStatus, NotFoundException, Param, Post, Query } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { priceCustomPackage } from "@travel/pricing";
import type { CustomPackageDraft, FlightOffer, FlightSearchParams, ForexRate, InsurancePlan, VisaCountry } from "@travel/types";
import { customDraftSchema, flightSearchRequestSchema } from "@travel/validations";
import { AppError, Public, ZodPipe } from "../common/http";
import { ContentService } from "./content.service";

const found = <T>(value: T | null) => {
  if (value === null || value === undefined) throw new NotFoundException({ message: "Not found", code: "NOT_FOUND" });
  return value;
};

/**
 * Flight supplier. Until a real supplier's credentials are configured this
 * returns sample fares, each marked `source: "sample"` so the site labels them.
 */
/**
 * Flight search needs a flight supplier (e.g. TBO, Amadeus), which isn't
 * connected. No sample fares are shown; the site offers a flight enquiry instead.
 */
export const searchFlights = async (_search: FlightSearchParams): Promise<FlightOffer[]> => {
  throw new AppError("Online flight booking isn't available yet. Send us your trip details and we'll quote fares.", HttpStatus.SERVICE_UNAVAILABLE, "FLIGHTS_UNAVAILABLE");
};

@ApiTags("Content")
@Public()
@Controller()
export class ContentController {
  constructor(private readonly content: ContentService) {}

  @Get("cms/site") site() { return this.content.site(); }
  @Get("cms/navigation") navigation() { return this.content.navigation(); }
  @Get("cms/footer") footer() { return this.content.footer(); }
  @Get("cms/homepage") homepage() { return this.content.homepage(); }
  @Get("cms/pages/:slug") async page(@Param("slug") slug: string) { return found(await this.content.page(slug)); }
  @Get("cms/faqs") faqs() { return this.content.faqs(); }
  @Get("cms/testimonials") testimonials() { return this.content.testimonials(); }
  @Get("cms/collections/:key") async collection(@Param("key") key: string) { return found(await this.content.collectionRegion(key)); }
  @Get("offers") offers() { return this.content.offers(); }

  @Get("destinations") destinations(@Query() query: { region?: string; featured?: string }) { return this.content.destinations(query); }
  @Get("destinations/:slug") async destination(@Param("slug") slug: string) { return found(await this.content.destination(slug)); }

  @Get("packages") packages(@Query() query: { region?: string; category?: string; destination?: string; destinations?: string }) { return this.content.packages(query); }
  @Get("packages/:slug") async package(@Param("slug") slug: string) { return found(await this.content.packageBySlug(slug)); }

  @Get("properties") properties(@Query() query: { type?: string; destination?: string }) { return this.content.properties(query); }
  @Get("properties/:slug") async property(@Param("slug") slug: string) { return found(await this.content.property(slug)); }
  @Get("properties/:slug/availability") availability(@Param("slug") slug: string, @Query("month") month: string) { return this.content.availability(slug, month ?? ""); }

  @Get("categories") catalogCategories(@Query("scope") scope?: string) { return this.content.categories(scope === "stay" ? "stay" : "package"); }
  @Get("vehicles") vehicles() { return this.content.vehicles(); }
  @Get("add-on-services") services() { return this.content.services(); }
  @Get("visa/countries") visa() { return this.content.setting<VisaCountry[]>("visa.countries", []); }
  @Get("forex/rates") forexRates() { return this.content.setting<ForexRate[]>("forex.rates", []); }
  @Get("forex/services") forexServices() { return this.content.setting<string[]>("forex.services", []); }
  @Get("insurance/plans") insurance() { return this.content.setting<InsurancePlan[]>("insurance.plans", []); }
  @Get("pricing/rules") rules() { return this.content.pricingRules(); }
  @Get("cms/banners/:placement") banner(@Param("placement") placement: string) { return this.content.banner(placement); }
  /** Whether the public site has what it needs to open (company details and taxes). */
  @Get("cms/readiness") readiness() { return this.content.readiness(); }

  @Get("blogs") blogs(@Query("category") category?: string) { return this.content.blogs(category); }
  @Get("blogs/:slug") async blog(@Param("slug") slug: string) { return found(await this.content.blog(slug)); }
  @Get("blog-categories") categories() { return this.content.blogCategories(); }

  @HttpCode(200)
  @Post("flights/search")
  flights(@Body(new ZodPipe(flightSearchRequestSchema)) search: FlightSearchParams) {
    return searchFlights(search);
  }

  @HttpCode(200)
  @Post("pricing/custom-package")
  async customQuote(@Body(new ZodPipe(customDraftSchema)) draft: CustomPackageDraft) {
    const [properties, vehicles, services, rules] = await Promise.all([this.content.properties({}), this.content.vehicles(), this.content.services(), this.content.requirePricingRules()]);
    const quote = priceCustomPackage(draft, { properties, vehicles, services, rules });
    const closed = await this.content.vehicleClosedOn(draft.vehicleId, draft.startDate, draft.endDate);
    if (closed) quote.warnings.push(`The selected vehicle isn't available on ${closed}. Choose another vehicle or dates.`);
    return quote;
  }
}

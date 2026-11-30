import { z } from "zod";

const INDIAN_MOBILE = /^(?:\+?91[\s-]?)?[6-9]\d{9}$/;

export const nameField = z.string().trim().min(2, "Enter your full name").max(80, "Name is too long");
export const mobileField = z.string().trim().regex(INDIAN_MOBILE, "Enter a valid 10-digit mobile number");
export const emailField = z.string().trim().email("Enter a valid email address");
const optionalText = (max = 1000) => z.string().trim().max(max, `Keep this under ${max} characters`).optional().or(z.literal(""));

export const newsletterSchema = z.object({ email: emailField });

/* ---------- Leads ---------- */

const leadContact = {
  name: nameField,
  mobile: mobileField,
  email: emailField.optional().or(z.literal("")),
  message: optionalText(),
};

export const generalLeadSchema = z.object({ ...leadContact, topic: z.string().optional() });
export const callbackLeadSchema = z.object({ name: nameField, mobile: mobileField, topic: z.string().optional(), message: optionalText(500) });

export const holidayLeadSchema = z.object({
  ...leadContact,
  email: emailField,
  destination: z.string().min(1, "Choose a destination"),
  travelDate: z.string().min(1, "Choose a travel month or date"),
  adults: z.coerce.number().int().min(1, "At least 1 adult").max(30),
  children: z.coerce.number().int().min(0).max(20),
});

export const groupLeadSchema = holidayLeadSchema.extend({
  adults: z.coerce.number().int().min(10, "Group tours start at 10 travellers").max(200),
  organisation: optionalText(120),
});

export const visaLeadSchema = z.object({
  ...leadContact,
  email: emailField,
  country: z.string().min(1, "Choose a destination country"),
  visaType: z.string().min(1, "Choose a visa type"),
  travelDate: z.string().min(1, "Choose your travel date"),
  applicants: z.coerce.number().int().min(1).max(20),
});

export const forexLeadSchema = z.object({
  ...leadContact,
  service: z.string().min(1),
  currency: z.string().length(3),
  amount: z.coerce.number().positive("Enter an amount").max(10_000_000),
  city: z.string().min(2, "Enter your city"),
});

export const insuranceLeadSchema = z.object({
  ...leadContact,
  email: emailField,
  destination: z.string().min(2, "Enter your destination"),
  startDate: z.string().min(1, "Choose a start date"),
  endDate: z.string().min(1, "Choose an end date"),
  travellers: z.coerce.number().int().min(1).max(20),
}).refine((value) => value.endDate >= value.startDate, { message: "End date must be after the start date", path: ["endDate"] });

/* ---------- Auth ---------- */

export const passwordField = z
  .string()
  .min(8, "Use at least 8 characters")
  .max(72, "Use at most 72 characters")
  .regex(/[A-Za-z]/, "Include at least one letter")
  .regex(/\d/, "Include at least one number");

export const loginSchema = z.object({ email: emailField, password: z.string().min(1, "Enter your password") });

export const registerSchema = z
  .object({ name: nameField, email: emailField, mobile: mobileField, password: passwordField, confirmPassword: z.string(), acceptTerms: z.literal(true, { message: "Accept the terms to continue" }) })
  .refine((value) => value.password === value.confirmPassword, { message: "Passwords don't match", path: ["confirmPassword"] });

export const forgotPasswordSchema = z.object({ email: emailField });

export const resetPasswordSchema = z
  .object({ token: z.string().min(1), password: passwordField, confirmPassword: z.string() })
  .refine((value) => value.password === value.confirmPassword, { message: "Passwords don't match", path: ["confirmPassword"] });

export const otpSchema = z.object({ code: z.string().regex(/^\d{6}$/, "Enter the 6-digit code") });

export const profileSchema = z.object({ name: nameField, email: emailField, mobile: mobileField });

export const changePasswordSchema = z
  .object({ currentPassword: z.string().min(1, "Enter your current password"), password: passwordField, confirmPassword: z.string() })
  .refine((value) => value.password === value.confirmPassword, { message: "Passwords don't match", path: ["confirmPassword"] });

/* ---------- Bookings ---------- */

export const travellerSchema = z.object({
  title: z.enum(["Mr", "Ms", "Mrs", "Mstr", "Miss"]),
  firstName: z.string().trim().min(1, "Enter first name").max(40).regex(/^[A-Za-z .'-]+$/, "Use letters as on the passport"),
  lastName: z.string().trim().min(1, "Enter last name").max(40).regex(/^[A-Za-z .'-]+$/, "Use letters as on the passport"),
  type: z.enum(["adult", "child", "infant"]),
});

export const bookingContactSchema = z.object({ name: nameField, email: emailField, mobile: mobileField });

export const bookingFormSchema = z.object({
  travellers: z.array(travellerSchema).min(1),
  contact: bookingContactSchema,
  acceptTerms: z.literal(true, { message: "Accept the booking terms to continue" }),
});

export type LoginInput = z.infer<typeof loginSchema>;
export type RegisterInput = z.infer<typeof registerSchema>;
export type ProfileInput = z.infer<typeof profileSchema>;
export type BookingFormInput = z.infer<typeof bookingFormSchema>;

/** Flight enquiry, used until a flight supplier is connected. */
export const flightLeadSchema = z.object({
  ...leadContact,
  from: z.string().trim().min(2, "Enter the departure city").max(80),
  to: z.string().trim().min(2, "Enter the destination city").max(80),
  departDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose a departure date"),
  returnDate: z.union([z.literal(""), z.string().regex(/^\d{4}-\d{2}-\d{2}$/)]).optional(),
  adults: z.coerce.number().int().min(1, "At least one adult").max(9),
  children: z.coerce.number().int().min(0).max(8),
  travelClass: z.enum(["Economy", "Premium Economy", "Business", "First Class"]),
  message: optionalText(2000),
}).refine((value) => !value.returnDate || value.returnDate >= value.departDate, { message: "Return must be on or after departure", path: ["returnDate"] });

export const customPackageLeadSchema = z.object({ name: nameField, mobile: mobileField, email: emailField, message: optionalText(2000) });

/** Lets server pages pick a lead schema by name; schema objects can't cross into client components. */
export const leadSchemas = {
  general: generalLeadSchema,
  callback: callbackLeadSchema,
  holiday: holidayLeadSchema,
  group: groupLeadSchema,
  visa: visaLeadSchema,
  forex: forexLeadSchema,
  insurance: insuranceLeadSchema,
  flight: flightLeadSchema,
  customPackage: customPackageLeadSchema,
} as const;

export type LeadSchemaKey = keyof typeof leadSchemas;

/* ---------- API request bodies (server side) ---------- */

export const registerRequestSchema = z.object({ name: nameField, email: emailField, mobile: mobileField, password: passwordField });

const leadTypes = ["general", "holiday-package", "custom-package", "group-tour", "visa", "forex", "travel-insurance", "flight", "callback", "chat"] as const;

export const leadInputSchema = z.object({
  type: z.enum(leadTypes),
  name: nameField,
  mobile: mobileField,
  email: emailField.optional(),
  message: z.string().trim().max(2000).optional(),
  topic: z.string().trim().max(200).optional(),
  details: z.record(z.string(), z.union([z.string().max(500), z.number()]).optional()).optional(),
  source: z.string().trim().min(1).max(200),
});

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const flightSearchSchema = z.object({
  trip: z.enum(["one-way", "round-trip", "multi-city"]),
  legs: z.array(z.object({ from: z.string().regex(/^[A-Z]{3}$/), to: z.string().regex(/^[A-Z]{3}$/), date: isoDate })).min(1).max(4),
  adults: z.number().int().min(1).max(9),
  children: z.number().int().min(0).max(8),
  infants: z.number().int().min(0).max(9),
  travelClass: z.enum(["Economy", "Premium Economy", "Business", "First Class"]),
});

export const flightSearchRequestSchema = flightSearchSchema;

export const customDraftSchema = z.object({
  id: z.string().max(64),
  destinations: z.array(z.string().max(80)).max(10),
  stays: z.array(z.object({ propertySlug: z.string().max(120), roomId: z.string().max(60), rooms: z.number().int().min(1).max(10), nights: z.number().int().min(1).max(30) })).max(10),
  vehicleId: z.string().max(60).optional(),
  startDate: isoDate.optional(),
  endDate: isoDate.optional(),
  adults: z.number().int().min(1).max(40),
  children: z.number().int().min(0).max(20),
  pickup: z.string().max(200),
  drop: z.string().max(200),
  services: z.array(z.object({ id: z.string().max(60), quantity: z.number().int().min(1).max(20) })).max(20),
  updatedAt: z.string().max(40),
});

export const couponCodeSchema = z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{3,30}$/, "Enter a valid coupon code");

export const bookingQuoteSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("flight"), search: flightSearchSchema, offerIds: z.array(z.string().max(80)).min(1).max(4) }),
    z.object({ kind: z.literal("stay"), property: z.string().max(120), room: z.string().max(60), checkIn: isoDate, checkOut: isoDate, rooms: z.number().int().min(1).max(10), adults: z.number().int().min(1).max(40), children: z.number().int().min(0).max(20) }),
    z.object({ kind: z.literal("package"), slug: z.string().max(120), date: isoDate, adults: z.number().int().min(1).max(12), children: z.number().int().min(0).max(8) }),
    z.object({ kind: z.literal("custom-package"), draft: customDraftSchema }),
]);

export const createBookingRequestSchema = z.object({
  quote: bookingQuoteSchema,
  travellers: z.array(travellerSchema).min(1).max(40),
  contact: bookingContactSchema,
  couponCode: couponCodeSchema.optional(),
});

export const couponCheckSchema = z.object({ code: couponCodeSchema, quote: bookingQuoteSchema, email: z.string().trim().email().optional() });

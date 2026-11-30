/** Typed environment. Missing secrets fail fast in production. */
const env = process.env;

function required(name: string, devDefault: string) {
  const value = env[name];
  if (value) return value;
  if (env.NODE_ENV === "production") throw new Error(`${name} must be set in production`);
  return devDefault;
}

export const config = {
  port: Number(env.PORT ?? 4000),
  webOrigins: (env.WEB_ORIGIN ?? "http://localhost:3000").split(",").map((origin) => origin.trim()),
  jwtAccessSecret: required("JWT_ACCESS_SECRET", "dev-access-secret"),
  jwtRefreshSecret: required("JWT_REFRESH_SECRET", "dev-refresh-secret"),
  accessTokenTtl: env.ACCESS_TOKEN_TTL ?? "15m",
  refreshTokenDays: Number(env.REFRESH_TOKEN_DAYS ?? 7),
  /** Only for local development: returns OTP codes and reset links in API responses. */
  exposeCodes: env.NODE_ENV !== "production" && env.DEV_EXPOSE_CODES === "true",
  bookingHoldMinutes: Number(env.BOOKING_HOLD_MINUTES ?? 30),
  razorpay: { keyId: env.RAZORPAY_KEY_ID ?? "", keySecret: env.RAZORPAY_KEY_SECRET ?? "", webhookSecret: env.RAZORPAY_WEBHOOK_SECRET ?? "" },
  secureCookies: env.NODE_ENV === "production",
  /** Swagger docs at /api/docs: on in development, opt-in (API_DOCS=true) in production. */
  apiDocs: env.NODE_ENV !== "production" || env.API_DOCS === "true",
  /** Proxy hops to trust for the client IP (nginx in front = 1). Used by rate limiting and logs. */
  trustProxy: Number(env.TRUST_PROXY ?? (env.NODE_ENV === "production" ? 1 : 0)),
  publicApiUrl: (env.PUBLIC_API_URL ?? `http://localhost:${env.PORT ?? 4000}`).replace(/\/$/, ""),
  adminUrl: (env.ADMIN_URL ?? "http://localhost:3000/admin").replace(/\/$/, ""),
  webRevalidateUrl: env.WEB_REVALIDATE_URL ?? "http://localhost:3000/api/revalidate",
  revalidateSecret: required("REVALIDATE_SECRET", "dev-revalidate-secret"),
  smtp: { host: env.SMTP_HOST ?? "", port: Number(env.SMTP_PORT ?? 587), user: env.SMTP_USER ?? "", pass: env.SMTP_PASS ?? "", from: env.SMTP_FROM ?? "" },
  /** Message queue. Without it, messages send immediately and failed ones are retried from the database. */
  redisUrl: env.REDIS_URL ?? "",
  /** Delivery receipts: WhatsApp webhook verification and signature, MSG91 delivery-report token. */
  whatsappVerifyToken: env.WHATSAPP_VERIFY_TOKEN ?? "",
  whatsappAppSecret: env.WHATSAPP_APP_SECRET ?? "",
  msg91WebhookToken: env.MSG91_WEBHOOK_TOKEN ?? "",
};

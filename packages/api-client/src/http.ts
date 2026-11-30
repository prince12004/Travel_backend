import type { AuthSession } from "@travel/types";
import { ApiError, type TravelApi } from "./contract";

interface HttpOptions {
  baseUrl: string;
  getSession?: () => AuthSession | null;
  /** Called with a refreshed session (or null when the refresh token is no longer valid). */
  onSession?: (session: AuthSession | null) => void;
}

/** Talks to the Phase 2 NestJS server. Every route lives under /api/v1. */
export function createHttpApi({ baseUrl, getSession, onSession }: HttpOptions): TravelApi {
  let refreshing: Promise<AuthSession | null> | null = null;

  /** One refresh at a time; the refresh token travels in an httpOnly cookie. */
  function refresh() {
    refreshing ??= fetch(new URL("/api/v1/auth/refresh", baseUrl), { method: "POST", credentials: "include" })
      .then(async (response) => (response.ok ? ((await response.json()) as AuthSession) : null))
      .catch(() => null)
      .then((session) => {
        onSession?.(session);
        refreshing = null;
        return session;
      });
    return refreshing;
  }

  async function request<T>(method: string, path: string, body?: unknown, query?: Record<string, string | number | boolean | undefined | string[]>, retried = false): Promise<T> {
    const url = new URL(`/api/v1${path}`, baseUrl);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined) continue;
      url.searchParams.set(key, Array.isArray(value) ? value.join(",") : String(value));
    }
    const token = getSession?.()?.accessToken;
    const response = await fetch(url, {
      method,
      headers: { Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      credentials: "include",
      next: method === "GET" ? { revalidate: 300 } : undefined,
    } as RequestInit);
    if (response.status === 401 && token && !retried && !path.startsWith("/auth/")) {
      if (await refresh()) return request<T>(method, path, body, query, true);
    }
    if (response.status === 404 && method === "GET") return null as T;
    if (!response.ok) {
      const problem = (await response.json().catch(() => ({}))) as { message?: string; code?: string };
      throw new ApiError(problem.message ?? `Request failed (${response.status})`, response.status, problem.code);
    }
    // An empty body (204, or a handler that returned null) reads as null.
    const text = response.status === 204 ? "" : await response.text();
    return (text ? JSON.parse(text) : null) as T;
  }

  const get = <T>(path: string, query?: Parameters<typeof request>[3]) => request<T>("GET", path, undefined, query);
  const post = <T>(path: string, body?: unknown) => request<T>("POST", path, body ?? {});
  const put = <T>(path: string, body: unknown) => request<T>("PUT", path, body);
  const del = <T>(path: string) => request<T>("DELETE", path);

  /** File upload with the same session handling as request(). */
  async function upload<T>(path: string, file: Blob, retried = false): Promise<T> {
    const form = new FormData();
    form.append("file", file);
    const token = getSession?.()?.accessToken;
    const response = await fetch(new URL(`/api/v1${path}`, baseUrl), { method: "POST", body: form, credentials: "include", headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (response.status === 401 && token && !retried && (await refresh())) return upload<T>(path, file, true);
    if (!response.ok) {
      const problem = (await response.json().catch(() => ({}))) as { message?: string; code?: string };
      throw new ApiError(problem.message ?? `Upload failed (${response.status})`, response.status, problem.code);
    }
    return (await response.json()) as T;
  }

  return {
    mode: "http",
    cms: {
      site: () => get("/cms/site"),
      readiness: () => request("GET", "/cms/readiness"),
      banner: (placement: string) => get(`/cms/banners/${encodeURIComponent(placement)}`),
      navigation: () => get("/cms/navigation"),
      footer: () => get("/cms/footer"),
      homepage: () => get("/cms/homepage"),
      page: (slug) => get(`/cms/pages/${encodeURIComponent(slug)}`),
      faqs: () => get("/cms/faqs"),
      offers: () => get("/offers"),
      testimonials: () => get("/cms/testimonials"),
      collectionRegion: (key) => get(`/cms/collections/${encodeURIComponent(key)}`),
    },
    destinations: {
      list: (query) => get("/destinations", query),
      get: (slug) => get(`/destinations/${encodeURIComponent(slug)}`),
    },
    packages: {
      list: (query) => get("/packages", query as Record<string, string | string[] | undefined>),
      get: (slug) => get(`/packages/${encodeURIComponent(slug)}`),
    },
    properties: {
      list: (query) => get("/properties", query as Record<string, string | undefined>),
      get: (slug) => get(`/properties/${encodeURIComponent(slug)}`),
      availability: (slug, month) => get(`/properties/${encodeURIComponent(slug)}/availability`, { month }),
    },
    catalog: {
      categories: (scope: "package" | "stay") => get("/categories", { scope }),
      vehicles: () => get("/vehicles"),
      services: () => get("/add-on-services"),
      visaCountries: () => get("/visa/countries"),
      forexRates: () => get("/forex/rates"),
      forexServices: () => get("/forex/services"),
      insurancePlans: () => get("/insurance/plans"),
      pricingRules: () => get("/pricing/rules"),
    },
    blogs: {
      list: (query) => get("/blogs", query),
      get: (slug) => get(`/blogs/${encodeURIComponent(slug)}`),
      categories: () => get("/blog-categories"),
    },
    flights: { search: (params) => post("/flights/search", params) },
    pricing: { customPackage: (draft) => post("/pricing/custom-package", draft) },
    leads: { create: (input) => post("/leads", input), mine: () => get("/me/leads") },
    newsletter: { subscribe: (email) => post("/newsletter", { email }) },
    auth: {
      register: (input) => post("/auth/register", input),
      login: (email, password) => post("/auth/login", { email, password }),
      requestOtp: (channel) => post("/auth/otp", { channel }),
      verifyOtp: (channel, code) => post("/auth/otp/verify", { channel, code }),
      forgotPassword: (email) => post("/auth/password/forgot", { email }),
      resetPassword: (token, password) => post("/auth/password/reset", { token, password }),
      updateProfile: (input) => request("PATCH", "/me", input),
      changePassword: (currentPassword, password) => post("/me/password", { currentPassword, password }),
      logout: () => post("/auth/logout"),
    },
    bookings: {
      create: (input) => post("/bookings", input),
      checkCoupon: (input) => post("/coupons/check", input),
      get: (reference) => get(`/bookings/${encodeURIComponent(reference)}`),
      mine: () => get("/me/bookings"),
      requestCancellation: (reference) => post(`/bookings/${encodeURIComponent(reference)}/cancellation`),
    },
    support: {
      list: () => get("/me/tickets"),
      open: (input) => post("/me/tickets", input),
      get: (reference) => get(`/me/tickets/${encodeURIComponent(reference)}`),
      reply: (reference, message) => post(`/me/tickets/${encodeURIComponent(reference)}/messages`, { message }),
      close: (reference) => post(`/me/tickets/${encodeURIComponent(reference)}/close`),
    },
    reviews: {
      mine: () => get("/me/reviews"),
      submit: (input) => post("/me/reviews", input),
    },
    notifications: {
      list: () => get("/me/notifications"),
      markAllRead: () => post("/me/notifications/read-all"),
    },
    payments: {
      config: () => get("/payments/config"),
      createOrder: (reference, provider) => post("/payments/orders", { reference, provider }),
      verify: (input) => post("/payments/razorpay/verify", input),
    },
    account: {
      favourites: () => request("GET", "/me/favourites"),
      saveFavourite: (item) => put("/me/favourites", item),
      removeFavourite: (kind, slug) => del(`/me/favourites/${encodeURIComponent(kind)}/${encodeURIComponent(slug)}`),
      mergeFavourites: (items) => post("/me/favourites/merge", { items }),
      savedPackages: () => request("GET", "/me/custom-packages"),
      savePackage: (draft) => put(`/me/custom-packages/${encodeURIComponent(draft.id)}`, { draft }),
      removePackage: (id) => del(`/me/custom-packages/${encodeURIComponent(id)}`),
      uploadAvatar: (file) => upload("/me/avatar", file),
      removeAvatar: () => del("/me/avatar"),
    },
  };
}

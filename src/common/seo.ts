import type { SeoMetadata } from "@prisma/client";
import type { SeoMeta } from "@travel/types";
import { z } from "zod";

const optionalText = (max: number) => z.string().trim().max(max).optional().nullable();
const isJson = (value: string) => { try { const parsed = JSON.parse(value); return typeof parsed === "object" && parsed !== null; } catch { return false; } };

/** SEO fields every editor sends (flat, prefixed with "seo"). */
export const seoFields = {
  seoTitle: optionalText(120),
  seoDescription: optionalText(320),
  seoNoindex: z.boolean().optional(),
  seoNofollow: z.boolean().optional(),
  seoKeywords: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  seoImage: z.string().trim().max(500).refine((value) => !value || value.startsWith("/") || /^https?:\/\//.test(value), "Use an uploaded image").optional().nullable(),
  seoCanonical: z.string().trim().max(500).refine((value) => !value || /^https?:\/\//.test(value), "Use a full URL starting with https://").optional().nullable(),
  seoSchema: z.string().trim().max(10_000).refine((value) => !value || isJson(value), "Structured data must be valid JSON (a JSON-LD object or list)").optional().nullable(),
};
export const seoSchema = z.object(seoFields);
export type SeoInput = z.infer<typeof seoSchema>;

/** Form values to the seo_metadata row. */
export function seoData(input: SeoInput) {
  return {
    title: input.seoTitle || null, description: input.seoDescription || null, noindex: !!input.seoNoindex, nofollow: !!input.seoNofollow,
    keywords: input.seoKeywords ?? [], image: input.seoImage || null, canonical: input.seoCanonical || null, structuredData: input.seoSchema || null,
  };
}

/** The seo_metadata row as editor form values. */
export function seoForm(seo: SeoMetadata | null | undefined) {
  return {
    seoTitle: seo?.title ?? "", seoDescription: seo?.description ?? "", seoNoindex: seo?.noindex ?? false, seoNofollow: seo?.nofollow ?? false,
    seoKeywords: seo?.keywords ?? [], seoImage: seo?.image ?? null, seoCanonical: seo?.canonical ?? "", seoSchema: seo?.structuredData ?? "",
  };
}

/** What the website needs for <head>. */
export function seoView(seo: SeoMetadata | null | undefined): SeoMeta | undefined {
  if (!seo) return undefined;
  return {
    title: seo.title ?? undefined, description: seo.description ?? undefined, image: seo.image ?? undefined, noindex: seo.noindex, nofollow: seo.nofollow,
    keywords: seo.keywords.length ? seo.keywords : undefined, canonical: seo.canonical ?? undefined, structuredData: seo.structuredData ?? undefined,
  };
}

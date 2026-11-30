/**
 * Where a banner from Admin → Banners can appear. The first active banner of a
 * placement is used. On the homepage it supplies the photo, heading and
 * subtitle; on other pages only the photo (the page keeps its own heading).
 * Without one, a page shows a plain heading.
 */
export const BANNER_PLACEMENTS: [key: string, label: string][] = [
  ["home.hero", "Homepage hero"],
  ["page.holidays", "Holiday packages"],
  ["page.international", "International holidays"],
  ["page.domestic", "Domestic holidays"],
  ["page.honeymoon", "Honeymoon packages"],
  ["page.group-tours", "Group tours"],
  ["page.custom-package", "Make your own package"],
  ["page.destinations", "Destinations"],
  ["page.hotels", "Hotels"],
  ["page.villas", "Villas"],
  ["page.resorts", "Resorts"],
  ["page.offers", "Offers"],
  ["page.blogs", "Blog"],
  ["page.visa", "Visa"],
  ["page.forex", "Forex"],
  ["page.insurance", "Travel insurance"],
  ["page.info", "Information pages (About us and similar)"],
];
export const BANNER_PLACEMENT_KEYS = BANNER_PLACEMENTS.map(([key]) => key);

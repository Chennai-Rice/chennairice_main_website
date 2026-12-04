// The Kitchidi Ponni online offer card (Dec 2026): 5 kg at ₹599 with delivery included, and an extra 10% off two bags.
//
// DESIGN PREVIEW ONLY: `show` is true only on the local dev server. Checkout still charges the catalogue price plus
// delivery, so the card must not reach the live site until the sales backend prices the offer the same way.
export const CARD_OFFER = {
  show: import.meta.env.DEV,
  productId: "kitchidi-ponni-rice",
  kg: 5,
  price: 599,
  was: 720,
  bundleQty: 2,
  bundlePercent: 10,
  ribbon: "Special Online Offer",
  tag: "1 Year Aged",
  title: "Kitchidi Ponni",
  line: "Traditional Ponni rice with rich taste and aroma.",
};

/** What the bundle costs, in rupees: 2 × 599 less 10% = 1078.2. */
export const bundleTotal = (o = CARD_OFFER) => Math.round(o.price * o.bundleQty * (100 - o.bundlePercent)) / 100;

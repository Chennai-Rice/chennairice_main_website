// Multi-bag deals (owner, 2 Dec 2026): "Buy 2 bags, save ₹50" on Kitchidi Ponni 5 kg.
//
// A deal takes a fixed amount off every full set of `qty` bags of one pack on the same order line:
// 2 bags at ₹599 = ₹1,198 − ₹50 = ₹1,148; 3 bags = ₹1,747; 4 bags = ₹2,396 − ₹100 = ₹2,296.
// The saving comes off the line total (so GST, the invoice, emails and reports all see the real amount);
// the unit price stays the pack's price list price. Keyed by SKU, so a renamed product keeps its deal.
export const PACK_DEALS = {
  'CR-KITCHIDI-PONNI-RICE-5KG': { qty: 2, offPaise: 5000 },
}

/** The deal on this pack, or null. */
export function dealFor(sku) {
  return PACK_DEALS[String(sku || '').toUpperCase()] || null
}

/** Paise off a line of `quantity` bags of this pack. */
export function dealSavingPaise(sku, quantity) {
  const d = dealFor(sku)
  return d ? Math.floor(Number(quantity) / d.qty) * d.offPaise : 0
}

/** The deal as the shop shows it: { qty: 2, save: 50 } (rupees), or null. */
export function publicDeal(sku) {
  const d = dealFor(sku)
  return d ? { qty: d.qty, save: d.offPaise / 100 } : null
}

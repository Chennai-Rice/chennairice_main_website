// Multi-bag deals, as the server prices them (backend/lib/sales/deals.js): a fixed amount off every full set of
// `qty` bags of one pack. Kitchidi Ponni 5 kg (Dec 2026): ₹599 a bag, 2 bags ₹1,198 − ₹50 = ₹1,148.
// The checkout quote is still the price the customer pays; this keeps the card, product page and cart in step.

/** Rupees off `qty` bags under this deal ({ qty: 2, save: 50 }), or 0. */
export function dealSaving(deal, qty) {
  if (!deal || !(deal.qty > 0)) return 0;
  return Math.floor(Number(qty) / deal.qty) * Number(deal.save || 0);
}

/** What `qty` bags cost, the deal taken off. */
export function linePrice(price, qty, deal) {
  return Number(price) * Number(qty) - dealSaving(deal, qty);
}

/** True when this pack has no delivery charge anywhere ({ TN: 0, SOUTH: 0, … }). */
export function hasFreeDelivery(size) {
  const d = size?.delivery;
  return Boolean(d) && Object.values(d).length > 0 && Object.values(d).every((v) => Number(v) === 0);
}

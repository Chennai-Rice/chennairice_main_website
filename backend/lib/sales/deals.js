// Multi-bag deals (owner, 2 Dec 2026): "Buy 2 bags, save ₹50" on Kitchidi Ponni 5 kg.
//
// A deal takes a fixed amount off every full set of `qty` bags of one pack on the same order line:
// 2 bags at ₹599 = ₹1,198 − ₹50 = ₹1,148; 3 bags = ₹1,747; 4 bags = ₹2,396 − ₹100 = ₹2,296.
// The saving comes off the line total (so GST, the invoice, emails and reports all see the real amount);
// the unit price stays the pack's price list price; an order stores it as rows (orderItemRows, below).
// Keyed by SKU, so a renamed product keeps its deal.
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

/**
 * The order_items rows for a priced line (4 Dec 2026 fix). The table insists line total = unit price × quantity,
 * which a deal line (2 × ₹599 − ₹50) breaks, so every 2-bag order failed at Pay. A deal line is stored as:
 * the bags in full sets at the deal's per-bag price (2 × ₹574 = ₹1,148), plus any extra bags at the pack's price
 * (3 bags: 2 × ₹574 + 1 × ₹599). If the deal per bag is not whole paise, the set's bags are split ±1 paise.
 * GST: each row gets its own split; the last row takes what is left of the line's split, so the rows add up to
 * the line exactly (and each row's taxable + GST = its total).
 * line: { sku, unitPricePaise, quantity, lineTotalPaise, taxable, cgst, sgst, igst }; split(totalPaise) → GST split.
 */
export function orderItemRows(line, split) {
  const qty = Number(line.quantity)
  const unit = Number(line.unitPricePaise)
  const total = Number(line.lineTotalPaise)
  const rows = []
  if (total === unit * qty) rows.push({ quantity: qty, unitPricePaise: unit })
  else {
    const d = dealFor(line.sku)
    const setBags = d ? Math.floor(qty / d.qty) * d.qty : qty
    const extra = qty - setBags
    const setTotal = total - extra * unit
    const base = Math.floor(setTotal / setBags)
    const over = setTotal - base * setBags // bags at base + 1 paise
    if (setBags - over > 0) rows.push({ quantity: setBags - over, unitPricePaise: base })
    if (over > 0) rows.push({ quantity: over, unitPricePaise: base + 1 })
    if (extra > 0) rows.push({ quantity: extra, unitPricePaise: unit })
  }
  const left = { taxable: Number(line.taxable), cgst: Number(line.cgst), sgst: Number(line.sgst), igst: Number(line.igst) }
  return rows.map((r, i) => {
    const lineTotalPaise = r.quantity * r.unitPricePaise
    const s = i === rows.length - 1 ? { ...left } : split(lineTotalPaise)
    if (i < rows.length - 1) for (const k of ['taxable', 'cgst', 'sgst', 'igst']) left[k] -= s[k]
    return { ...r, lineTotalPaise, taxable: s.taxable, cgst: s.cgst, sgst: s.sgst, igst: s.igst }
  })
}

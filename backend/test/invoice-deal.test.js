// The GST invoice shows the Buy 2, save ₹50 deal as its own offer line (owner, 5 Dec 2026).
import test from 'node:test'
import assert from 'node:assert/strict'
import { invoiceModel } from '../lib/sales/invoice-model.js'
import { orderItemRows } from '../lib/sales/deals.js'
import { splitInclusive } from '../lib/sales/tax.js'

const SKU = 'CR-KITCHIDI-PONNI-RICE-5KG'
const RATE = 500

// order_items rows exactly as checkout stores them for a Kitchidi 5 kg line of `qty` bags.
function rowsFor(qty, { deal = true } = {}) {
  const total = 59900 * qty - (deal ? Math.floor(qty / 2) * 5000 : 0)
  const s = splitInclusive(total, RATE, true)
  return orderItemRows({ sku: SKU, unitPricePaise: 59900, quantity: qty, lineTotalPaise: total, ...s },
    (p) => splitInclusive(p, RATE, true)).map((r) => ({
    product_name: 'Kitchidi Ponni Rice', pack_kg: 5, sku: SKU, hsn_code: '10063010', tax_rate_bp: RATE,
    quantity: r.quantity, unit_price_paise: r.unitPricePaise, line_total_paise: r.lineTotalPaise,
    taxable_paise: r.taxable, cgst_paise: r.cgst, sgst_paise: r.sgst, igst_paise: r.igst,
  }))
}
function model(qty, opts = {}) {
  const items = rowsFor(qty, opts)
  const total = items.reduce((t, i) => t + i.line_total_paise, 0)
  return invoiceModel({
    order: { order_number: 'CR-T', placed_at: opts.placedAt || '2026-12-05T05:00:00Z', ship_state: 'Tamil Nadu', total_paise: total,
      shipping_paise: 0, discount_paise: 0, shipping_address: { state: 'Tamil Nadu', city: 'Chennai' } },
    items, invoice: { invoice_number: 'CRI/T/1', issued_at: '2026-12-05T05:00:00Z', seller: {} },
  })
}
const sum = (m, k) => m.lines.reduce((t, l) => t + l[k], 0)

test('2 bags: one line at the normal rate, then the offer line; GST on the price after the offer', () => {
  const m = model(2)
  assert.equal(m.lines.length, 2)
  const [rice, offer] = m.lines
  assert.equal(rice.bags, 2)
  assert.equal(rice.amount, splitInclusive(119800, RATE, true).taxable) // ₹1,198 before GST
  assert.equal(offer.offer, true)
  assert.match(offer.description, /Offer - Buy 2, save Rs 50 \(Rs 50\.00 incl\. GST\)/)
  assert.equal(m.taxable, splitInclusive(114800, RATE, true).taxable) // after the offer
  assert.equal(m.taxable + m.tax, 114800)
  assert.equal(m.total, 114800)
  assert.equal(m.roundOff, 0)
  assert.equal(m.bags, 2)
  assert.equal(m.hsnRows.length, 1)
  assert.equal(m.hsnRows[0].taxable, m.taxable)
})

test('3 bags: one line of 3 at ₹599, offer ₹50 off', () => {
  const m = model(3)
  assert.equal(m.lines.length, 2)
  assert.equal(m.lines[0].bags, 3)
  assert.equal(m.lines[0].amount, splitInclusive(179700, RATE, true).taxable)
  assert.equal(m.taxable + m.tax, 174700)
  assert.equal(m.roundOff, 0)
})

test('4 bags: offer says save Rs 100 in all', () => {
  const m = model(4)
  assert.match(m.lines[1].description, /\(Rs 100\.00 incl\. GST\)/)
  assert.equal(m.taxable + m.tax, 229600)
})

test('1 bag, and an order before the deal existed: printed as stored, no offer line', () => {
  assert.equal(model(1).lines.length, 1)
  const old = model(2, { deal: false, placedAt: '2026-11-30T05:00:00Z' })
  assert.equal(old.lines.length, 1)
  assert.equal(old.lines[0].amount, splitInclusive(119800, RATE, true).taxable)
  assert.equal(sum(old, 'amount') + old.tax, 119800)
})

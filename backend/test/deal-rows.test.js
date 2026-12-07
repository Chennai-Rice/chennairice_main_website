// order_items rows for deal lines (4 Dec 2026): every 2-bag Kitchidi order failed at Pay because the table insists
// line_total = unit_price × quantity. orderItemRows must keep that, and taxable + GST = row total, and add up.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { orderItemRows, dealSavingPaise, PACK_DEALS } from '../lib/sales/deals.js'
import { splitInclusive } from '../lib/sales/tax.js'

const SKU = 'CR-KITCHIDI-PONNI-RICE-5KG'
function line(qty, intra, sku = SKU, unit = 59900, rate = 500) {
  const total = unit * qty - dealSavingPaise(sku, qty)
  return { sku, unitPricePaise: unit, quantity: qty, lineTotalPaise: total, ...splitInclusive(total, rate, intra) }
}
function check(l, intra, rate = 500) {
  const rows = orderItemRows(l, (p) => splitInclusive(p, rate, intra))
  for (const r of rows) {
    assert.equal(r.lineTotalPaise, r.unitPricePaise * r.quantity, 'line total = unit × qty')
    assert.equal(r.taxable + r.cgst + r.sgst + r.igst, r.lineTotalPaise, 'taxable + GST = total')
    assert.ok(r.quantity > 0 && r.unitPricePaise > 0)
  }
  const sum = (k) => rows.reduce((t, r) => t + r[k], 0)
  assert.equal(sum('quantity'), l.quantity)
  assert.equal(sum('lineTotalPaise'), l.lineTotalPaise)
  for (const k of ['taxable', 'cgst', 'sgst', 'igst']) assert.equal(sum(k), l[k], k + ' adds up')
  return rows
}

test('2 bags: one row of 2 at ₹574 (₹1,148)', () => {
  for (const intra of [true, false]) {
    const rows = check(line(2, intra), intra)
    assert.deepEqual(rows.map((r) => [r.quantity, r.unitPricePaise]), [[2, 57400]])
  }
})
test('1 bag: unchanged, ₹599', () => {
  assert.deepEqual(check(line(1, true), true).map((r) => [r.quantity, r.unitPricePaise]), [[1, 59900]])
})
test('3 bags: 2 at ₹574 and 1 at ₹599', () => {
  assert.deepEqual(check(line(3, true), true).map((r) => [r.quantity, r.unitPricePaise]), [[2, 57400], [1, 59900]])
})
test('4 bags: 4 at ₹574 (₹2,296)', () => {
  assert.deepEqual(check(line(4, false), false).map((r) => [r.quantity, r.unitPricePaise]), [[4, 57400]])
})
test('a pack with no deal: one row as before', () => {
  assert.deepEqual(check(line(3, true, 'CR-OTHER-10KG', 75000), true).map((r) => [r.quantity, r.unitPricePaise]), [[3, 75000]])
})
test('an odd deal (₹50.01 off 2) splits the pair by a paisa', () => {
  const was = PACK_DEALS[SKU]
  PACK_DEALS[SKU] = { qty: 2, offPaise: 5001 }
  try {
    const rows = check(line(5, true), true)
    assert.deepEqual(rows.map((r) => [r.quantity, r.unitPricePaise]), [[2, 57399], [2, 57400], [1, 59900]])
  } finally { PACK_DEALS[SKU] = was }
})

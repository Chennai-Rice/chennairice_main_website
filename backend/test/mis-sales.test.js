import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSales } from '../lib/sales/mis-sales.js'

// The owner's new B2B / B2C sheet (18 Dec 2026). Names and numbers below are made up.
test('B2C tab: telecaller name, conversion value, bags and kg are read; no ASM is credited', () => {
  const b2c = buildSales([
    ['S. No', 'Date', 'Brand', 'Lead Source', 'Telecaller Name', 'Customer Name', 'Contact Number', 'Location', 'Requirements', 'Order Status', 'Count Sold (bags)', 'Quantity Sold (kg)', 'Conversion Value'],
    ['1', '28-09-2026', 'CFF', 'Inbound', 'Mansoor', 'Test One', '9000000001', 'Hosur', 'Sapadu rice', 'Sale Completed', '250', '26', '375,000'],
    ['2', '04-12-2026', 'CRI', 'Meta', 'Indhujaa', 'Test Two', '9000000002', '', 'Pink bag', 'Sale Completed', '2', '5', '1,148'],
  ], { type: 'B2C' })
  assert.equal(b2c.rows.length, 2)
  assert.deepEqual(b2c.missing.filter((f) => f !== 'asm' && f !== 'type' && f !== 'remark'), []) // only the columns this tab does not have
  const [a, b] = b2c.rows
  assert.deepEqual([a.telesales, a.asm, a.bill, a.qty, a.kg, a.source, a.brand, a.sale], ['Mansoor', '', 375000, 250, '26', 'INBOUND', 'CFF', true])
  assert.deepEqual([b.telesales, b.bill, b.qty, b.date, b.product], ['Indhujaa', 1148, 2, '2026-12-04', 'Pink bag'])
})

test('B2B tab: the ASM is credited, no telecaller; unsold leads are leads without a sale', () => {
  const b2b = buildSales([
    ['S.no', 'Date', 'source', 'NAME', 'Mob No', 'ASM', 'STATUS', 'ORDERED PRODUCT', 'KG', 'QUANTITY', 'BILL VALUE', 'REMARK'],
    ['1', '20-11-2026', 'WHATSAPP CAMPAIGN', 'Shop A', '9000000003', 'MAHENDRAN C', 'Negotiation', 'nei kitchadi', '26', '1', '2500', 'Partner Discussion'],
    ['2', '25-11-2026', 'META', 'Shop B', '9000000004', 'Murali M', 'Yet to call', '', '', '', '', 'Not interested'],
  ], { type: 'B2B' })
  assert.equal(b2b.rows.length, 2)
  const [a, b] = b2b.rows
  assert.deepEqual([a.asm, a.telesales, a.bill, a.sale, a.source, a.phone], ['Mahendran C', '', 2500, true, 'WHATSAPP CAMPAIGN', '9000000003'])
  assert.deepEqual([b.asm, b.sale, b.bill], ['Murali M', false, 0])
})

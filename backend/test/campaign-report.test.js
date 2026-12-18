import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dueSlot, campaignRows, campaignReportEmail } from '../lib/sales/campaign-report.js'

const at = (hhmm) => new Date(`2026-12-08T${hhmm}:00+05:30`)

test('campaign report: due at 10:30 and 17:00 India time, for two hours', () => {
  assert.equal(dueSlot(at('10:29')), null)
  assert.equal(dueSlot(at('10:30')).label, '10:30 am')
  assert.equal(dueSlot(at('12:29')).label, '10:30 am')
  assert.equal(dueSlot(at('12:30')), null)
  assert.equal(dueSlot(at('17:05')).label, '5:00 pm')
  assert.equal(dueSlot(at('19:00')), null)
})

test('campaign report: rows merge by campaign name, Meta lead counts win, total adds up', () => {
  const data = {
    from: '2026-12-01', to: '2026-12-08',
    signups: [{ campaign: 'Sales campaign 3/12/26', n: 136 }, { campaign: '111', n: 5 }],
    formLeads: [{ campaign: 'Leads campaign 03/12/26', n: 250 }],
    buyers: [{ campaign: 'sales campaign 3/12/26', orders: 24, paise: 1807000 }, { campaign: 'No campaign recorded', orders: 2, paise: 119800 }],
    meta: [{ id: '111', name: 'Test Copy', leads: 0 }, { id: '222', name: 'Leads campaign 03/12/26', leads: 280 }],
  }
  const { rows, total } = campaignRows(data)
  assert.deepEqual(rows.map((r) => r.campaign), ['Leads campaign 03/12/26', 'Sales campaign 3/12/26', 'Test Copy', 'No campaign recorded'])
  assert.equal(rows[0].leads, 280) // Meta's count, not Sales Daddy's 250
  assert.equal(rows[1].purchases, 24)
  assert.deepEqual([total.signups, total.leads, total.purchases, total.paise], [141, 280, 26, 1926800])

  const mail = campaignReportEmail(data, { slotLabel: '10:30 am' })
  assert.match(mail.subject, /1 Dec – 8 Dec/)
  assert.match(mail.html, /₹18,070/)
  assert.match(mail.html, /₹19,268/)
  assert.match(mail.text, /counted by Meta/)
})

test('campaign report: add to cart is its own column, merged into the campaign row', () => {
  const data = {
    from: '2026-12-01', to: '2026-12-17',
    signups: [{ campaign: 'Sales campaign 3/12/26', n: 10 }], formLeads: [], meta: null,
    carts: [{ campaign: 'sales campaign 3/12/26', n: 178 }, { campaign: 'Only carts', n: 4 }],
    buyers: [{ campaign: 'Sales campaign 3/12/26', orders: 2, paise: 119800 }],
  }
  const { rows, total } = campaignRows(data)
  assert.equal(rows.find((r) => r.campaign === 'Sales campaign 3/12/26').carts, 178)
  assert.equal(rows.find((r) => r.campaign === 'Only carts').carts, 4)
  assert.equal(total.carts, 182)
  const mail = campaignReportEmail(data)
  assert.match(mail.html, />Add to cart<\/th>/)
  assert.match(mail.text, /Add to cart 178/)
})

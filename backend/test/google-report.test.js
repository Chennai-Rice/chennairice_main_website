import { test } from 'node:test'
import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import { dueSlot, reportPeriod, GOOGLE_REPORT_SLOTS, reportRows, googleReportEmail, googleReportWorkbook, sendGoogleReport, campaignName, MERCHANT, NO_CAMPAIGN, cartRows, cartCampaign, CART_UNKNOWN } from '../lib/sales/google-report.js'

const at = (s) => new Date(`${s}+05:30`)

const data = {
  from: '2026-12-01', to: '2026-12-13',
  visits: [{ day: '2026-12-13', source: 'google_ads', campaign: 'cri_kitchidi_ponni_pmax_dec26', n: 50 }],
  signups: [
    { day: '2026-12-13', source: 'google_ads', campaign: 'cri_kitchidi_ponni_pmax_dec26', n: 3 },
    { day: '2026-12-05', source: 'google_ads', campaign: '24600780145', n: 33 },
    { day: '2026-12-10', source: 'google_ads', campaign: 'search', n: 7 },
    { day: '2026-12-13', source: 'google_shopping', campaign: '', n: 4 },
  ],
  orders: [
    { day: '2026-12-13', source: 'google_ads', campaign: 'cri_kitchidi_ponni_pmax_dec26', n: 1, paise: 112200 },
    { day: '2026-12-06', source: 'google_ads', campaign: '24600780145', n: 5, paise: 560800 },
    { day: '2026-12-08', source: 'google_ads', campaign: '{campaignid}', n: 1, paise: 202800 },
    { day: '2026-12-09', source: 'google_ads', campaign: 'search', n: 1, paise: 59900 },
    { day: '2026-12-13', source: 'google_shopping', campaign: 'x', n: 21, paise: 1812700 },
  ],
}

test('google report: due at 10:30 and 17:00 India time, for two hours; month so far plus yesterday / today', () => {
  assert.equal(dueSlot(at('2026-12-15T10:29:00')), null)
  assert.equal(dueSlot(at('2026-12-15T10:30:00')).label, '10:30 am')
  assert.equal(dueSlot(at('2026-12-15T12:29:00')).label, '10:30 am')
  assert.equal(dueSlot(at('2026-12-15T12:30:00')), null)
  assert.equal(dueSlot(at('2026-12-15T17:05:00')).label, '5:00 pm')
  assert.equal(dueSlot(at('2026-12-15T19:00:00')), null)
  const [am, pm] = GOOGLE_REPORT_SLOTS
  assert.deepEqual(reportPeriod(at('2026-12-15T10:30:00'), am), { from: '2026-12-01', to: '2026-12-15', focus: '2026-12-14', focusLabel: 'Yesterday', slotLabel: '10:30 am' })
  assert.deepEqual(reportPeriod(at('2026-12-15T17:00:00'), pm), { from: '2026-12-01', to: '2026-12-15', focus: '2026-12-15', focusLabel: 'Today so far', slotLabel: '5:00 pm' })
  // On the 1st the morning mail's "yesterday" is the last day of the month before.
  assert.equal(reportPeriod(at('2027-01-01T10:30:00'), am).focus, '2026-12-31')
})

test('google report: the month table leaves out the day before the month; the focus day can be that day', () => {
  const d = { ...data, from: '2026-12-05', to: '2026-12-13', focus: '2026-12-04', focusLabel: 'Yesterday', slotLabel: '10:30 am' }
  d.signups = [...data.signups, { day: '2026-12-04', source: 'google_ads', campaign: 'search', n: 100 }]
  assert.equal(reportRows(d).total.signups, 47) // 5–13 Dec only: the 100 on 4 Dec are not this period
  assert.equal(reportRows(d, { day: '2026-12-04' }).total.signups, 100)
  const mail = googleReportEmail(d)
  assert.match(mail.subject, /\(10:30 am\)$/)
  assert.match(mail.html, /Yesterday, 4 Dec 2026/)
  assert.match(mail.html, /month so far, till 10:30 am/)
})

test('google report: campaign names, paid first by revenue, Merchant Center last, totals add up', () => {
  assert.equal(campaignName('google_shopping', 'anything'), MERCHANT)
  assert.equal(campaignName('google_ads', '{campaignid}'), NO_CAMPAIGN)
  assert.equal(campaignName('google_ads', 'CRI | New'), 'CRI · New')
  const t = reportRows(data)
  assert.deepEqual(t.paid.map((r) => r.name), ["CRI · PMax · Kitchidi Ponni · Sales · 4 Dec'26", NO_CAMPAIGN, 'CRI · Search · Kitchidi Ponni · Sales'])
  assert.deepEqual([t.paid[0].signups, t.paid[0].purchases, t.paid[0].paise], [36, 6, 673000])
  assert.deepEqual([t.paidTotal.signups, t.paidTotal.purchases, t.paidTotal.paise], [43, 8, 935700])
  assert.deepEqual([t.total.signups, t.total.purchases, t.total.paise], [47, 29, 2748400])
  const y = reportRows(data, { day: '2026-12-13' })
  assert.deepEqual([y.total.signups, y.total.purchases], [7, 22])

  const mail = googleReportEmail(data)
  assert.match(mail.subject, /Google campaigns report: 1 Dec – 13 Dec 2026/)
  assert.match(mail.html, /₹9,357/)
  assert.match(mail.html, /₹27,484/)
  assert.match(mail.html, /Yesterday, 13 Dec 2026/)
  assert.match(mail.text, /Merchant Center \(free listings\): sign-ups 4 · purchases 21/)
})

const journeys = [
  // PMax order, paid
  { stage: 'purchased', steps: { cart: 1, checkout: 1, details: 1, payment: 1 }, value_paise: 112200, utm_source: 'google', order_source: 'google_ads', order_campaign: 'cri_kitchidi_ponni_pmax_dec26', payment_status: 'paid', total_paise: 112200, order_status: 'delivered', started_at: '2026-12-13T05:00:00Z', items: [{ id: 'x', name: 'Kitchidi Ponni 5 kg', qty: 2 }] },
  // signed up from Search, filled details, no order
  { stage: 'details', steps: { cart: 1, checkout: 1, details: 1 }, value_paise: 59900, utm_source: 'google', lead_source: 'google_ads', lead_campaign: 'search', started_at: '2026-12-12T05:00:00Z' },
  // Google link, cart only, nobody known
  { stage: 'cart', steps: { cart: 1 }, value_paise: 129900, utm_source: 'google', started_at: '2026-12-12T06:00:00Z' },
  // signed up from PMax but the order came from WhatsApp: not a Google purchase
  { stage: 'purchased', steps: { cart: 1 }, value_paise: 59900, utm_source: 'whatsapp', order_source: 'whatsapp', lead_source: 'google_ads', lead_campaign: 'cri_kitchidi_ponni_pmax_dec26', payment_status: 'paid', total_paise: 59900, order_status: 'placed', started_at: '2026-12-11T06:00:00Z' },
  // Merchant Center, payment failed
  { stage: 'failed', steps: { cart: 1, checkout: 1, details: 1, payment: 1 }, value_paise: 49900, utm_source: 'google_shopping', order_source: 'google_shopping', payment_status: 'failed', started_at: '2026-12-10T06:00:00Z' },
]

test('google report: add to cart by campaign; an order from elsewhere is not a Google purchase', () => {
  assert.equal(cartCampaign(journeys[3]), null)
  assert.equal(cartCampaign(journeys[2]), CART_UNKNOWN)
  const c = cartRows(journeys)
  assert.deepEqual(c.rows.map((r) => r.name), ["CRI · PMax · Kitchidi Ponni · Sales · 4 Dec'26", 'CRI · Search · Kitchidi Ponni · Sales', CART_UNKNOWN, MERCHANT])
  assert.deepEqual([c.rows[0].carts, c.rows[0].bought, c.rows[0].paise], [1, 1, 112200])
  assert.deepEqual([c.rows[1].details, c.rows[1].payment, c.rows[1].bought], [1, 0, 0])
  assert.deepEqual([c.rows[3].payment, c.rows[3].bought], [1, 0]) // failed payment: reached payment, not bought
  assert.deepEqual([c.total.carts, c.total.checkout, c.total.details, c.total.payment, c.total.bought, c.total.cartPaise], [4, 3, 3, 2, 1, 351900])
  const mail = googleReportEmail({ ...data, carts: c })
  assert.match(mail.html, /Add to cart from Google, 1 Dec – 13 Dec 2026/)
  assert.match(mail.html, /₹3,519/)
  assert.match(mail.text, /Total: carts 4 · checkout 3 · details 3 · payment 2 · bought 1 \(25%\)/)
})

/** A stand-in database: answers by the table the SQL reads. */
function fakeDb(outbox = new Set()) {
  const calls = []
  const query = async (sql, params = []) => {
    calls.push({ sql, params })
    if (/from email_outbox where dedupe_key/.test(sql)) return { rows: outbox.has(params[0]) ? [{ '?column?': 1 }] : [] }
    if (/insert into email_outbox/.test(sql)) { outbox.add(params[6]); return { rows: [] } }
    if (/from traffic_visits/.test(sql)) return { rows: data.visits }
    if (/from orders o\b/.test(sql) && /order_number/.test(sql)) {
      return { rows: [{ order_number: 'CR-20261213-ABCDE', placed_at: '2026-12-13T05:00:00Z', traffic_source: 'google_ads', campaign: 'search', ad: 'kw', total_paise: 59900, status: 'delivered', city: 'Chennai', pincode: '600001', items: '1 × Kitchidi Ponni 5 kg', repeat: false }] }
    }
    if (/from checkout_journeys/.test(sql)) return { rows: journeys }
    if (/from contest_leads l/.test(sql)) return { rows: [{ created_at: '2026-12-12T05:00:00Z', source: 'google_shopping', campaign: '', ad: '', landing: '/shop', phone_verified: true, bought_at: '2026-12-13T05:00:00Z' }] }
    if (/from contest_leads/.test(sql)) return { rows: data.signups }
    if (/from orders/.test(sql)) return { rows: data.orders }
    throw new Error('unexpected SQL: ' + sql.slice(0, 60))
  }
  return { query, calls, outbox }
}

test('google report: the Excel file has the summary, every day, every order and sign-up, without customer details', async () => {
  const { query } = fakeDb()
  const buf = await googleReportWorkbook({ from: '2026-12-01', to: '2026-12-13' }, { query })
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buf)
  assert.deepEqual(wb.worksheets.map((w) => w.name), ['Summary', 'By day', 'Orders', 'Sign-ups', 'Add to cart', 'Carts', 'Website visits'])
  const summary = wb.getWorksheet('Summary')
  const last = [...Array(summary.rowCount).keys()].map((i) => summary.getRow(i + 1).getCell(1).value).indexOf('Total') + 1
  assert.equal(summary.getRow(last).getCell(5).value, 27484)
  assert.equal(wb.getWorksheet('Orders').getRow(2).getCell(1).value, 'CR-20261213-ABCDE')
  assert.equal(wb.getWorksheet('Sign-ups').getRow(2).getCell(4).value, 'Yes')
  assert.equal(wb.getWorksheet('Carts').rowCount, 5) // header + the 4 Google carts
  assert.equal(wb.getWorksheet('Add to cart').getRow(6).getCell(2).value, 4) // total carts
  const headers = wb.worksheets.flatMap((w) => w.getRow(1).values).join(' ')
  assert.doesNotMatch(headers, /phone|mobile number|email|name\b/i)
})

test('google report: queued once per slot with the Excel attachment', async () => {
  const db = fakeDb()
  assert.deepEqual(await sendGoogleReport({ query: db.query, now: at('2026-12-15T09:40:00') }), { sent: false, reason: 'no slot due' })
  const r = await sendGoogleReport({ query: db.query, now: at('2026-12-15T10:40:00') })
  assert.deepEqual(r, { sent: true, slot: '10:30 am', from: '2026-12-01', to: '2026-12-15' })
  const insert = db.calls.find((c) => /insert into email_outbox/.test(c.sql))
  assert.equal(insert.params[0], 'performance@chennairiceindustries.com')
  assert.deepEqual(JSON.parse(insert.params[7]), [{ kind: 'google_report', from: '2026-12-01', to: '2026-12-15' }])
  assert.equal(insert.params[6], 'google-report:2026-12-15:1030')
  assert.match(insert.params[1], /\(10:30 am\)$/)
  assert.match(insert.params[3], /Add to cart from Google/) // the HTML has the cart table
  assert.deepEqual(await sendGoogleReport({ query: db.query, now: at('2026-12-15T11:50:00') }), { sent: false, reason: 'already queued' })
  const pm = await sendGoogleReport({ query: db.query, now: at('2026-12-15T17:10:00') })
  assert.equal(pm.slot, '5:00 pm')
  assert.equal(db.calls.filter((c) => /insert into email_outbox/.test(c.sql)).at(-1).params[6], 'google-report:2026-12-15:1700')
})

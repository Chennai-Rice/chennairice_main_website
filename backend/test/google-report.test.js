import { test } from 'node:test'
import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import { reportDue, reportPeriod, reportRows, googleReportEmail, googleReportWorkbook, sendGoogleReport, campaignName, MERCHANT, NO_CAMPAIGN } from '../lib/sales/google-report.js'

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

test('google report: due once a day from 9:30 India time, for two hours; covers the month up to yesterday', () => {
  assert.equal(reportDue(at('2026-12-15T09:29:00')), false)
  assert.equal(reportDue(at('2026-12-15T09:30:00')), true)
  assert.equal(reportDue(at('2026-12-15T11:29:00')), true)
  assert.equal(reportDue(at('2026-12-15T11:30:00')), false)
  assert.deepEqual(reportPeriod(at('2026-12-15T09:30:00')), { from: '2026-12-01', to: '2026-12-14' })
  assert.deepEqual(reportPeriod(at('2027-01-01T09:30:00')), { from: '2026-12-01', to: '2026-12-31' }) // the 1st: all of last month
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
  assert.deepEqual(wb.worksheets.map((w) => w.name), ['Summary', 'By day', 'Orders', 'Sign-ups', 'Website visits'])
  const summary = wb.getWorksheet('Summary')
  const last = [...Array(summary.rowCount).keys()].map((i) => summary.getRow(i + 1).getCell(1).value).indexOf('Total') + 1
  assert.equal(summary.getRow(last).getCell(5).value, 27484)
  assert.equal(wb.getWorksheet('Orders').getRow(2).getCell(1).value, 'CR-20261213-ABCDE')
  assert.equal(wb.getWorksheet('Sign-ups').getRow(2).getCell(4).value, 'Yes')
  const headers = wb.worksheets.flatMap((w) => w.getRow(1).values).join(' ')
  assert.doesNotMatch(headers, /phone|mobile number|email|name\b/i)
})

test('google report: queued once a day with the Excel attachment, not before 9:30', async () => {
  const db = fakeDb()
  assert.deepEqual(await sendGoogleReport({ query: db.query, now: at('2026-12-15T08:00:00') }), { sent: false, reason: 'not due' })
  const r = await sendGoogleReport({ query: db.query, now: at('2026-12-15T09:40:00') })
  assert.deepEqual(r, { sent: true, from: '2026-12-01', to: '2026-12-14' })
  const insert = db.calls.find((c) => /insert into email_outbox/.test(c.sql))
  assert.equal(insert.params[0], 'performance@chennairiceindustries.com')
  assert.deepEqual(JSON.parse(insert.params[7]), [{ kind: 'google_report', from: '2026-12-01', to: '2026-12-14' }])
  assert.equal(insert.params[6], 'google-report:2026-12-15')
  assert.deepEqual(await sendGoogleReport({ query: db.query, now: at('2026-12-15T09:50:00') }), { sent: false, reason: 'already queued' })
})

// The Google campaigns report, emailed twice a day, at 10:30 and 17:00 India time, to the performance
// team (owner, 14 Dec 2026). The same table as db/google-campaign-table.js:
//
//   Campaign | Website sign-ups | Purchases | Revenue
//
// for the month so far (today up to the time it is sent), plus the same table for one day: yesterday
// in the 10:30 mail (a whole day), today so far in the 17:00 mail. From what the website itself recorded: the ad link's
// utm_campaign (traffic source google_ads) and Merchant Center free listings (google_shopping).
// Purchases are paid orders, not cancelled or returned.
//
// The attachment is an Excel file built when the mail goes out (email.js, kind 'google_report'):
// Summary, By day, Orders, Sign-ups and Website visits. No customer names, phones or emails.
//
// The 10-minute job (jobs.js) calls sendGoogleReport(); each slot goes out once, within two hours of
// its time. The recipient is GOOGLE_REPORT_EMAIL, else CAMPAIGN_REPORT_EMAIL, else
// performance@chennairiceindustries.com.
import { query as defaultQuery } from '../db.js'
import { queueEmail } from './email.js'

export const GOOGLE_REPORT_SLOTS = [
  { h: 10, m: 30, label: '10:30 am', focus: 'yesterday' },
  { h: 17, m: 0, label: '5:00 pm', focus: 'today' },
]
const WINDOW_MIN = 120
const recipient = () => process.env.GOOGLE_REPORT_EMAIL || process.env.CAMPAIGN_REPORT_EMAIL || 'performance@chennairiceindustries.com'

// The Google Ads names of the campaign tags and ids the ad links carry (as on the Reports page, SourcesReport.jsx).
const GOOGLE_NAMES = {
  cri_kitchidi_ponni_pmax_dec26: "CRI · PMax · Kitchidi Ponni · Sales · 4 Dec'26",
  '24600780145': "CRI · PMax · Kitchidi Ponni · Sales · 4 Dec'26",
  '24561135585': 'Sales · Shopping · Google merchant',
  '24419754411': 'Performance Max-3-11-26',
  search: 'CRI · Search · Kitchidi Ponni · Sales',
  cri_kitchidi_ponni_search: 'CRI · Search · Kitchidi Ponni · Sales',
  search_ai_max: 'CRI – Kitchidi Ponni – Search AI Max',
  demand_gen: 'CRI – Kitchidi Ponni – Demand Gen – Website Traffic',
}
export const MERCHANT = 'Merchant Center (free listings)'
export const NO_CAMPAIGN = 'Google Ads · campaign not in the link'

/** The report's name for a source + campaign tag. Pure. */
export function campaignName(source, campaign) {
  if (source === 'google_shopping') return MERCHANT
  const c = String(campaign || '').trim()
  const known = GOOGLE_NAMES[c.toLowerCase()] || GOOGLE_NAMES[c]
  if (known) return known
  if (!c || /^\{.*\}$/.test(c)) return NO_CAMPAIGN
  return c.replaceAll(' | ', ' · ')
}

const istDay = (d) => new Date(d.getTime() + 330 * 60000).toISOString().slice(0, 10)

/**
 * The period for a report sent at `now`: the 1st of this month → today, and the one day shown on its own
 * (yesterday for the morning slot, today for the evening one). Pure.
 */
export function reportPeriod(now = new Date(), slot = GOOGLE_REPORT_SLOTS[0]) {
  const today = istDay(now)
  const yesterday = istDay(new Date(now.getTime() - 864e5))
  const focus = slot.focus === 'today' ? today : yesterday
  return { from: today.slice(0, 8) + '01', to: today, focus, focusLabel: slot.focus === 'today' ? 'Today so far' : 'Yesterday', slotLabel: slot.label }
}

/** The slot due now, if any: its time has passed today, by no more than two hours. */
export function dueSlot(now = new Date()) {
  const d = new Date(now.getTime() + 330 * 60000)
  const min = d.getUTCHours() * 60 + d.getUTCMinutes()
  return GOOGLE_REPORT_SLOTS.find((s) => min >= s.h * 60 + s.m && min < s.h * 60 + s.m + WINDOW_MIN) || null
}

const SOURCES = `('google_ads', 'google_shopping')`
const PAID_ORDER = `payment_status in ('paid', 'partially_refunded') and status not in ('cancelled', 'returned') and placed_at is not null`

/** Per-day counts by source + campaign tag for the period (and the focus day, when it is before it). */
export async function googleReportData({ query = defaultQuery, from, to, focus = null, focusLabel = '', slotLabel = '' }) {
  const start = focus && focus < from ? focus : from
  const [visits, signups, orders] = await Promise.all([
    query(`select day::text as day, source, coalesce(campaign, '') as campaign, sum(visits)::int as n from traffic_visits
            where source in ${SOURCES} and day between $1::date and $2::date group by 1, 2, 3`, [start, to]),
    query(`select (created_at at time zone 'Asia/Kolkata')::date::text as day, source, coalesce(campaign, '') as campaign, count(*)::int as n
             from contest_leads
            where source in ${SOURCES} and (created_at at time zone 'Asia/Kolkata')::date between $1::date and $2::date
            group by 1, 2, 3`, [start, to]),
    query(`select (placed_at at time zone 'Asia/Kolkata')::date::text as day, traffic_source as source, coalesce(traffic_campaign, '') as campaign,
                  count(*)::int as n, coalesce(sum(total_paise), 0)::bigint as paise
             from orders
            where traffic_source in ${SOURCES} and ${PAID_ORDER}
              and (placed_at at time zone 'Asia/Kolkata')::date between $1::date and $2::date
            group by 1, 2, 3`, [start, to]),
  ])
  return { from, to, focus, focusLabel, slotLabel, visits: visits.rows, signups: signups.rows, orders: orders.rows }
}

const blank = (name) => ({ name, free: name === MERCHANT, visits: 0, signups: 0, purchases: 0, paise: 0 })
const add = (t, r) => ({ ...t, visits: t.visits + r.visits, signups: t.signups + r.signups, purchases: t.purchases + r.purchases, paise: t.paise + r.paise })

/** The table: paid campaigns (by revenue), their total, Merchant Center, grand total. Optionally one day only. Pure. */
export function reportRows(data, { day = null } = {}) {
  const rows = new Map()
  const row = (r) => { const name = campaignName(r.source, r.campaign); if (!rows.has(name)) rows.set(name, blank(name)); return rows.get(name) }
  const keep = (r) => (day ? r.day === day : r.day >= data.from && r.day <= data.to)
  for (const r of data.visits.filter(keep)) row(r).visits += Number(r.n)
  for (const r of data.signups.filter(keep)) row(r).signups += Number(r.n)
  for (const r of data.orders.filter(keep)) { const x = row(r); x.purchases += Number(r.n); x.paise += Number(r.paise) }
  const list = [...rows.values()].filter((r) => r.signups || r.purchases)
    .sort((a, b) => a.free - b.free || b.paise - a.paise || b.purchases - a.purchases || b.signups - a.signups)
  const paid = list.filter((r) => !r.free)
  const free = list.filter((r) => r.free)
  return {
    paid, free,
    paidTotal: paid.reduce(add, blank('Google Ads (paid) total')),
    total: list.reduce(add, blank('Total')),
  }
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
const n = (v) => Number(v).toLocaleString('en-IN')
const inr = (paise) => '₹' + Math.round(Number(paise) / 100).toLocaleString('en-IN')
const dayLabel = (iso) => new Date(iso + 'T00:00:00Z').toLocaleDateString('en-IN', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' })
const shortDay = (iso) => new Date(iso + 'T00:00:00Z').toLocaleDateString('en-IN', { timeZone: 'UTC', day: 'numeric', month: 'short' })

/** Subject, plain text and HTML for the email. Pure. */
export function googleReportEmail(data) {
  const period = data.from === data.to ? dayLabel(data.to) : `${shortDay(data.from)} – ${dayLabel(data.to)}`
  const month = reportRows(data)
  const focus = data.focus || data.to
  const focusLabel = data.focusLabel || 'Yesterday'
  const yday = reportRows(data, { day: focus })
  const subject = `Google campaigns report: ${period}${data.slotLabel ? ' (' + data.slotLabel + ')' : ''}`
  const sofar = data.slotLabel ? ` (month so far, till ${data.slotLabel})` : ' (month so far)'

  const lines = (t) => [...t.paid, ...(t.paid.length ? [t.paidTotal] : []), ...t.free, t.total]
  const textRow = (r) => `${r.name}: sign-ups ${n(r.signups)} · purchases ${n(r.purchases)} · revenue ${inr(r.paise)}`
  const text = `Google campaigns, ${period}\n\n${lines(month).map(textRow).join('\n')}\n\n` +
    `${focusLabel} (${shortDay(focus)})\n\n${lines(yday).map(textRow).join('\n')}\n\n` +
    'Purchases: paid orders, not cancelled or returned. Details in the attached Excel file.'

  const th = 'padding:8px 10px;border:1px solid #d9d2c5;background:#6e1420;color:#fff;font-size:13px;'
  const td = 'padding:7px 10px;border:1px solid #e4ddd0;font-size:13px;color:#2b211b;'
  const num = td + 'text-align:right;white-space:nowrap;'
  const tr = (r, bold = false) => {
    const b = bold ? 'font-weight:bold;background:#f6f0e6;' : ''
    return `<tr><td style="${td}${b}">${esc(r.name)}</td><td style="${num}${b}">${n(r.signups)}</td>` +
      `<td style="${num}${b}">${n(r.purchases)}</td><td style="${num}${b}">${esc(inr(r.paise))}</td></tr>`
  }
  const table = (t, title) => `<h3 style="margin:18px 0 8px;color:#6e1420;font-size:16px;">${esc(title)}</h3>
<table style="border-collapse:collapse;width:100%;">
<tr><th style="${th}text-align:left;">Campaign</th><th style="${th}text-align:right;">Website sign-ups</th>` +
`<th style="${th}text-align:right;">Purchases</th><th style="${th}text-align:right;">Revenue</th></tr>
${t.paid.map((r) => tr(r)).join('\n')}
${t.paid.length ? tr(t.paidTotal, true) : ''}
${t.free.map((r) => tr(r)).join('\n')}
${tr(t.total, true)}
</table>`
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:20px;background:#faf7f2;font-family:Arial,Helvetica,sans-serif;">
<div style="max-width:760px;margin:0 auto;background:#fff;border:1px solid #e4ddd0;border-radius:8px;padding:20px;">
<h2 style="margin:0 0 4px;color:#6e1420;font-size:20px;">Google campaigns report</h2>
<p style="margin:0;color:#6b5d52;font-size:13px;">${esc(period)}${esc(sofar)}</p>
${table(month, `Google campaigns, ${period}`)}
${table(yday, `${focusLabel}, ${dayLabel(focus)}`)}
<p style="margin:14px 0 0;color:#6b5d52;font-size:12px;line-height:1.5;">Purchases: paid orders, not cancelled or returned.
Sign-ups and orders are counted from the ad link's campaign tag; Merchant Center is the free product listings.<br>
The attached Excel file has every day, every order and every sign-up.</p>
</div></body></html>`
  return { subject, text, html, template: 'google_report' }
}

/** The Excel attachment for a period: Summary, By day, Orders, Sign-ups, Website visits. */
export async function googleReportWorkbook({ from, to }, { query = defaultQuery } = {}) {
  const data = await googleReportData({ query, from, to })
  const [{ rows: orders }, { rows: signups }] = await Promise.all([
    query(`select o.order_number, o.placed_at, o.traffic_source, coalesce(o.traffic_campaign, '') as campaign, coalesce(o.traffic_ad, '') as ad,
                  o.total_paise, o.status, o.shipping_address->>'city' as city, o.shipping_address->>'pincode' as pincode,
                  (select string_agg(i.quantity || ' × ' || i.product_name, ', ') from order_items i where i.order_id = o.id) as items,
                  exists (select 1 from orders p where p.customer_id = o.customer_id and p.id <> o.id and p.placed_at < o.placed_at
                          and p.payment_status in ('paid', 'partially_refunded', 'refunded')) as repeat
             from orders o
            where o.traffic_source in ${SOURCES} and o.placed_at is not null
              and o.payment_status in ('paid', 'partially_refunded') and o.status not in ('cancelled', 'returned')
              and (o.placed_at at time zone 'Asia/Kolkata')::date between $1::date and $2::date
            order by o.placed_at`, [from, to]),
    query(`select l.created_at, l.source, coalesce(l.campaign, '') as campaign, coalesce(l.ad, '') as ad, l.landing, l.phone_verified,
                  (select min(o.placed_at) from orders o
                    where right(regexp_replace(coalesce(o.contact_phone, ''), '[^0-9]', '', 'g'), 10) = right(regexp_replace(l.phone, '[^0-9]', '', 'g'), 10)
                      and o.payment_status in ('paid', 'partially_refunded') and o.status not in ('cancelled', 'returned')) as bought_at
             from contest_leads l
            where l.source in ${SOURCES} and (l.created_at at time zone 'Asia/Kolkata')::date between $1::date and $2::date
            order by l.created_at`, [from, to]),
  ])
  const when = (d) => (d ? new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '')

  const { default: ExcelJS } = await import('exceljs')
  const wb = new ExcelJS.Workbook()
  wb.creator = 'Chennai Rice'
  const sheet = (name, columns, rows) => {
    const ws = wb.addWorksheet(name)
    ws.columns = columns
    for (const r of rows) ws.addRow(r)
    for (const c of columns) if (c.money) ws.getColumn(c.key).numFmt = '"₹"#,##0'
    const h = ws.getRow(1)
    h.font = { bold: true, color: { argb: 'FFFFFFFF' } }
    h.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF7A1F2B' } }
    ws.views = [{ state: 'frozen', ySplit: 1 }]
    if (ws.rowCount > 1) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } }
    return ws
  }
  const cols = [
    { header: 'Campaign', key: 'name', width: 46 }, { header: 'Website visits', key: 'visits', width: 14 },
    { header: 'Website sign-ups', key: 'signups', width: 16 }, { header: 'Purchases', key: 'purchases', width: 11 },
    { header: 'Revenue', key: 'revenue', width: 12, money: true }, { header: 'Sign-ups per 100 visits', key: 'rate', width: 20 },
  ]
  const shape = (r) => ({ ...r, revenue: r.paise / 100, rate: r.visits ? Math.round((r.signups * 1000) / r.visits) / 10 : '' })
  const t = reportRows(data)
  const ws = sheet('Summary', cols, [...t.paid, ...(t.paid.length ? [t.paidTotal] : []), ...t.free, t.total].map(shape))
  ws.eachRow((row, i) => { if (i > 1 && /total$/i.test(String(row.getCell(1).value))) row.font = { bold: true } })
  ws.addRow([])
  ws.addRow([`Period: ${from} to ${to}. Purchases are paid orders, not cancelled or returned.`])

  const days = []
  for (let d = new Date(to + 'T00:00:00Z'); d >= new Date(from + 'T00:00:00Z'); d = new Date(d.getTime() - 864e5)) days.push(d.toISOString().slice(0, 10))
  const byDay = []
  for (const day of days) {
    const dt = reportRows(data, { day })
    for (const r of [...dt.paid, ...dt.free]) byDay.push(shape({ day, ...r }))
  }
  sheet('By day', [{ header: 'Date', key: 'day', width: 12 }, ...cols], byDay)

  sheet('Orders', [
    { header: 'Order', key: 'order', width: 22 }, { header: 'Placed', key: 'placed', width: 18 },
    { header: 'Campaign', key: 'campaign', width: 44 }, { header: 'Ad / keyword tag', key: 'ad', width: 22 },
    { header: 'Amount', key: 'amount', width: 11, money: true }, { header: 'New or repeat', key: 'repeat', width: 13 },
    { header: 'Status', key: 'status', width: 12 }, { header: 'Items', key: 'items', width: 44 },
    { header: 'City', key: 'city', width: 18 }, { header: 'Pincode', key: 'pincode', width: 10 },
  ], orders.map((o) => ({
    order: o.order_number, placed: when(o.placed_at), campaign: campaignName(o.traffic_source, o.campaign), ad: o.ad,
    amount: Number(o.total_paise) / 100, repeat: o.repeat ? 'Repeat' : 'New', status: o.status, items: o.items || '',
    city: o.city || '', pincode: o.pincode || '',
  })))

  sheet('Sign-ups', [
    { header: 'Signed up', key: 'at', width: 18 }, { header: 'Campaign', key: 'campaign', width: 44 },
    { header: 'Ad / keyword tag', key: 'ad', width: 22 }, { header: 'Mobile verified (OTP)', key: 'otp', width: 20 },
    { header: 'Bought since', key: 'bought', width: 18 }, { header: 'Landing page', key: 'landing', width: 40 },
  ], signups.map((l) => ({
    at: when(l.created_at), campaign: campaignName(l.source, l.campaign), ad: l.ad, otp: l.phone_verified ? 'Yes' : 'No',
    bought: l.bought_at && new Date(l.bought_at) >= new Date(l.created_at) ? when(l.bought_at) : 'Not yet', landing: l.landing || '',
  })))

  const visits = new Map()
  for (const v of data.visits) { const k = v.day + '|' + campaignName(v.source, v.campaign); visits.set(k, (visits.get(k) || 0) + Number(v.n)) }
  sheet('Website visits', [{ header: 'Date', key: 'day', width: 12 }, { header: 'Campaign', key: 'campaign', width: 46 }, { header: 'Visits', key: 'n', width: 10 }],
    [...visits].map(([k, v]) => { const [day, campaign] = k.split('|'); return { day, campaign, n: v } }).sort((a, b) => b.day.localeCompare(a.day) || b.n - a.n))

  return Buffer.from(await wb.xlsx.writeBuffer())
}

/** Called every 10 minutes: queue the report for the slot that is due (10:30, 17:00 India time), once. */
export async function sendGoogleReport({ query = defaultQuery, now = new Date() } = {}) {
  const slot = dueSlot(now)
  if (!slot) return { sent: false, reason: 'no slot due' }
  const key = `google-report:${istDay(now)}:${slot.h}${String(slot.m).padStart(2, '0')}`
  const { rows: [done] } = await query('select 1 from email_outbox where dedupe_key = $1', [key])
  if (done) return { sent: false, reason: 'already queued' }
  const period = reportPeriod(now, slot)
  const { from, to } = period
  const data = await googleReportData({ query, ...period })
  await queueEmail({ query }, {
    to: recipient(), ...googleReportEmail(data), dedupeKey: key,
    attachments: [{ kind: 'google_report', from, to }],
  })
  return { sent: true, slot: slot.label, from, to }
}

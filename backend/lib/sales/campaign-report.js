// The Meta campaigns report, emailed twice a day (10:30 and 17:00 India time) to the
// performance team (owner, 8 Dec 2026). One row per Meta campaign, for the month so far:
//
//   Website sign-ups  people who signed up on the website from that campaign's ad (contest_leads,
//                     source meta_ads*), counted once per mobile number
//   Lead-form leads   Meta Instant Form leads: Meta's own count when META_ADS_TOKEN is set, otherwise
//                     the leads copied here from Sales Daddy (lead_forms), once per mobile number
//   Add to cart       people who added to cart on the website in a visit that came from that campaign's ad
//                     link (visitor_events + the visit's utm_campaign), bought or not (owner, 17 Dec 2026)
//   Purchases/Revenue paid orders this month from buyers the Customers page counts as Meta: the
//                     buyer's sign-up source, else their first tagged order; the campaign is the
//                     sign-up's campaign, else the order's
//
// The 10-minute job (jobs.js) calls sendCampaignReports(); each slot goes out once, within two hours
// of its time (so a deploy late in the day does not send the morning one). The recipient is
// CAMPAIGN_REPORT_EMAIL, default performance@chennairiceindustries.com.
import { query as defaultQuery } from '../db.js'
import { queueEmail } from './email.js'
import { isWaCampaign } from './wa-campaign.js'

export const REPORT_SLOTS = [{ h: 10, m: 30, label: '10:30 am' }, { h: 17, m: 0, label: '5:00 pm' }]
const WINDOW_MIN = 120
const recipient = () => process.env.CAMPAIGN_REPORT_EMAIL || 'performance@chennairiceindustries.com'

const R = (c) => `right(regexp_replace(coalesce(${c}, ''), '[^0-9]', '', 'g'), 10)`
const PAID = `('paid', 'partially_refunded')`
const NO_CAMPAIGN = 'No campaign recorded'
const norm = (s) => String(s || '').trim().toLowerCase()

/** India time pieces for a moment. */
function ist(now) {
  const d = new Date(now.getTime() + 330 * 60000)
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth(), day: d.getUTCDate(), min: d.getUTCHours() * 60 + d.getUTCMinutes() }
}
const isoDay = (y, mo, d) => `${y}-${String(mo + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`

/** The slot due now, if any: its time has passed today, by no more than two hours. */
export function dueSlot(now = new Date()) {
  const t = ist(now)
  return REPORT_SLOTS.find((s) => t.min >= s.h * 60 + s.m && t.min < s.h * 60 + s.m + WINDOW_MIN) || null
}

/** Meta's lead count per campaign (name → leads, and campaign id → name), or null without a token or on error. */
async function metaLeads(from, to) {
  if (!process.env.META_ADS_TOKEN) return null
  const account = String(process.env.META_AD_ACCOUNT_ID || '1204684567608575').replace(/^act_/, '')
  const base = process.env.META_GRAPH_BASE || `https://graph.facebook.com/${process.env.META_GRAPH_VERSION || 'v23.0'}`
  try {
    const out = []
    let url = `${base}/act_${account}/insights?${new URLSearchParams({
      level: 'campaign', fields: 'campaign_id,campaign_name,actions', time_range: JSON.stringify({ since: from, until: to }),
      limit: '500', access_token: process.env.META_ADS_TOKEN,
    })}`
    for (let page = 0; url && page < 10; page++) {
      const res = await fetch(url, { signal: AbortSignal.timeout(15000) })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) return null
      out.push(...(body.data || []))
      url = body.paging?.next || null
    }
    return out.map((r) => ({
      id: String(r.campaign_id), name: r.campaign_name,
      // Instant Form leads only ('lead' also counts the website's own Lead events, already under sign-ups).
      leads: Number((r.actions || []).find((a) => a.action_type === 'onsite_conversion.lead_grouped')?.value || 0),
    }))
  } catch {
    return null
  }
}

/** The month-so-far figures from the database (and Meta for form leads). */
export async function campaignReportData({ query = defaultQuery, now = new Date() } = {}) {
  const t = ist(now)
  const fromDay = isoDay(t.y, t.mo, 1)
  const toDay = isoDay(t.y, t.mo, t.day)
  const FROM = `'${fromDay}'::date::timestamp at time zone 'Asia/Kolkata'`
  const TO = `('${toDay}'::date + 1)::timestamp at time zone 'Asia/Kolkata'`

  const [signups, formLeads, carts, buyers, meta] = await Promise.all([
    query(`select coalesce(nullif(campaign, ''), '${NO_CAMPAIGN}') as campaign, count(distinct ${R('phone')})::int as n
             from contest_leads where source ~ '^meta_ads' and created_at >= ${FROM} and created_at < ${TO} group by 1`),
    query(`select coalesce(nullif(campaign_name, ''), 'Lead forms (campaign not known)') as campaign, count(distinct ${R('mobile')})::int as n
             from lead_forms where created_at_sd >= ${FROM} and created_at_sd < ${TO} group by 1`),
    query(`select s.utm_campaign as campaign, count(distinct e.visitor_id)::int as n
             from visitor_events e join visitor_sessions s on s.session_id = e.session_id
            where e.event_type = 'add_to_cart' and e.occurred_at >= ${FROM} and e.occurred_at < ${TO}
              and lower(s.utm_source) ~ '^(fb|ig|facebook|instagram|meta|meta_ads.*)$' and btrim(coalesce(s.utm_campaign, '')) <> ''
            group by 1`),
    // Same buyer rules as the Customers page (one buyer per mobile number).
    query(`
      with bo as (
        select c.phone, o.id as order_id, o.placed_at, o.traffic_source, o.traffic_campaign, o.payment_status, o.total_paise, ${isWaCampaign()} as wa,
               coalesce(nullif(${R('c.phone')}, ''), 'id:' || c.id::text) as pkey
          from customers c join orders o on o.customer_id = c.id
         where o.status <> 'pending_payment' and exists (select 1 from order_items i where i.order_id = o.id)
      ), b as (
        select pkey,
               coalesce(nullif((select l.source from contest_leads l where ${R('l.phone')} = bo.pkey order by l.created_at limit 1), 'direct'),
                  (array_agg(traffic_source order by (traffic_source is not null and traffic_source <> 'direct') desc, placed_at asc nulls last))[1]) as source,
               (array_agg(traffic_campaign order by (traffic_campaign is not null and traffic_campaign <> '') desc, placed_at asc nulls last))[1] as order_campaign,
               count(distinct order_id) filter (where not wa and payment_status in ${PAID} and placed_at >= ${FROM} and placed_at < ${TO})::int as orders,
               coalesce(sum(total_paise) filter (where not wa and payment_status in ${PAID} and placed_at >= ${FROM} and placed_at < ${TO}), 0)::bigint as paise
          from bo group by pkey
      )
      select coalesce(nullif((select l.campaign from contest_leads l where ${R('l.phone')} = b.pkey and coalesce(l.campaign, '') <> ''
                               order by l.created_at limit 1), ''), nullif(b.order_campaign, ''), '${NO_CAMPAIGN}') as campaign,
             sum(orders)::int as orders, sum(paise)::bigint as paise
        from b
       where b.orders > 0 and (b.source ~ '^meta_ads' or b.source in ('facebook', 'instagram'))
       group by 1`),
    metaLeads(fromDay, toDay),
  ])
  return { from: fromDay, to: toDay, signups: signups.rows, formLeads: formLeads.rows, carts: carts.rows, buyers: buyers.rows, meta }
}

/** One row per campaign, biggest first, with a total. Pure. */
export function campaignRows({ signups, formLeads, carts = [], buyers, meta }) {
  const idToName = new Map((meta || []).map((m) => [m.id, m.name]))
  const rows = new Map()
  const row = (campaign) => {
    const name = idToName.get(String(campaign).trim()) || String(campaign).trim() || NO_CAMPAIGN
    const key = norm(name)
    if (!rows.has(key)) rows.set(key, { campaign: name, signups: 0, leads: 0, carts: 0, purchases: 0, paise: 0 })
    return rows.get(key)
  }
  for (const r of signups) row(r.campaign).signups += Number(r.n)
  if (meta) for (const m of meta) { if (m.leads) row(m.name).leads += m.leads }
  else for (const r of formLeads) row(r.campaign).leads += Number(r.n)
  for (const r of carts) row(r.campaign).carts += Number(r.n)
  for (const r of buyers) { const x = row(r.campaign); x.purchases += Number(r.orders); x.paise += Number(r.paise) }

  const list = [...rows.values()]
    .filter((r) => r.signups || r.leads || r.carts || r.purchases)
    .sort((a, b) => (a.campaign === NO_CAMPAIGN) - (b.campaign === NO_CAMPAIGN) || (b.signups + b.leads) - (a.signups + a.leads) || b.paise - a.paise)
  const total = list.reduce((t, r) => ({ campaign: 'Total', signups: t.signups + r.signups, leads: t.leads + r.leads, carts: t.carts + r.carts, purchases: t.purchases + r.purchases, paise: t.paise + r.paise }),
    { campaign: 'Total', signups: 0, leads: 0, carts: 0, purchases: 0, paise: 0 })
  return { rows: list, total }
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
const n = (v) => Number(v).toLocaleString('en-IN')
const formatInr = (paise) => '₹' + Math.round(Number(paise) / 100).toLocaleString('en-IN')
const dayLabel = (iso) => new Date(iso + 'T00:00:00Z').toLocaleDateString('en-IN', { timeZone: 'UTC', day: 'numeric', month: 'short' })

/** Subject, plain text and HTML for the email. Pure. */
export function campaignReportEmail(data, { slotLabel = '' } = {}) {
  const { rows, total } = campaignRows(data)
  const period = data.from === data.to ? dayLabel(data.to) : `${dayLabel(data.from)} – ${dayLabel(data.to)}`
  const leadNote = data.meta ? 'Lead-form leads as counted by Meta.' : 'Lead-form leads as received in Sales Daddy (Meta was not reachable).'
  const subject = `Meta campaigns report: ${period}${slotLabel ? ' (' + slotLabel + ')' : ''}`

  const textRow = (r) => `${r.campaign}\n  Sign-ups ${n(r.signups)} · Leads ${n(r.leads)} · Add to cart ${n(r.carts)} · Purchases ${n(r.purchases)} · Revenue ${formatInr(r.paise)}`
  const text = `Meta campaigns, ${period} (month so far)\n\n${rows.map(textRow).join('\n')}\n\n${textRow(total)}\n\n${leadNote}\n` +
    'Purchases: paid orders this month from buyers who came from Meta (their sign-up, else their first tagged order).'

  const th = 'padding:8px 10px;border:1px solid #d9d2c5;background:#6e1420;color:#fff;font-size:13px;'
  const td = 'padding:7px 10px;border:1px solid #e4ddd0;font-size:13px;color:#2b211b;'
  const num = td + 'text-align:right;white-space:nowrap;'
  const tr = (r, bold = false) => {
    const b = bold ? 'font-weight:bold;background:#f6f0e6;' : ''
    return `<tr><td style="${td}${b}">${esc(r.campaign)}</td><td style="${num}${b}">${n(r.signups)}</td><td style="${num}${b}">${n(r.leads)}</td><td style="${num}${b}">${n(r.carts)}</td>` +
      `<td style="${num}${b}">${n(r.purchases)}</td><td style="${num}${b}">${esc(formatInr(r.paise))}</td></tr>`
  }
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:20px;background:#faf7f2;font-family:Arial,Helvetica,sans-serif;">
<div style="max-width:760px;margin:0 auto;background:#fff;border:1px solid #e4ddd0;border-radius:8px;padding:20px;">
<h2 style="margin:0 0 4px;color:#6e1420;font-size:20px;">Meta campaigns report</h2>
<p style="margin:0 0 16px;color:#6b5d52;font-size:13px;">${esc(period)} (month so far)${slotLabel ? ' · sent ' + esc(slotLabel) : ''}</p>
<table style="border-collapse:collapse;width:100%;">
<tr><th style="${th}text-align:left;">Campaign</th><th style="${th}text-align:right;">Website sign-ups</th><th style="${th}text-align:right;">Lead-form leads</th>` +
`<th style="${th}text-align:right;">Add to cart</th><th style="${th}text-align:right;">Purchases</th><th style="${th}text-align:right;">Revenue</th></tr>
${rows.map((r) => tr(r)).join('\n')}
${tr(total, true)}
</table>
<p style="margin:14px 0 0;color:#6b5d52;font-size:12px;line-height:1.5;">${esc(leadNote)}<br>
Add to cart: people who clicked that campaign's ad and added rice to the cart in that visit, whether they bought or not.<br>
Purchases: paid orders this month from buyers who came from Meta (their sign-up, else their first tagged order), under the campaign they signed up from.</p>
</div></body></html>`
  return { subject, text, html, template: 'campaign_report' }
}

/** Called every 10 minutes: queue the report for the slot that is due, once. */
export async function sendCampaignReports({ query = defaultQuery, now = new Date() } = {}) {
  const slot = dueSlot(now)
  if (!slot) return { sent: false, reason: 'no slot due' }
  const t = ist(now)
  const key = `campaign-report:${isoDay(t.y, t.mo, t.day)}:${slot.h}${String(slot.m).padStart(2, '0')}`
  const { rows: [done] } = await query('select 1 from email_outbox where dedupe_key = $1', [key])
  if (done) return { sent: false, reason: 'already queued' }
  const data = await campaignReportData({ query, now })
  await queueEmail({ query }, { to: recipient(), ...campaignReportEmail(data, { slotLabel: slot.label }), dedupeKey: key })
  return { sent: true, slot: slot.label }
}

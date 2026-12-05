// Analyst → Campaigns → "Google Ads — live": each Google Ads campaign (type, status, daily budget, spend,
// impressions, clicks, Google-counted conversions) next to what the website itself recorded from Google
// Ads: visits (traffic_visits), sign-ups (contest_leads) and paid orders, with cost per order and ROAS.
//
// Google's figures come through the Sales Daddy CRM, which is linked to the Google Ads account: its MCP
// server (https://api.salesdaddy.in/mcp, JSON-RPC over HTTP) answers the google_ads_campaigns tool for
// the last N days up to today. The website's records carry the campaign from the ad link's utm_campaign
// (Final URL suffix), matched to a campaign by ID or name; Google Ads visits without one are listed
// separately, as "campaign not in the link".
//
// Settings: SALESDADDY_MCP_TOKEN (secret: Sales Daddy → Settings → Integrations → AI Assistants → Create
// token, read-only, Marketing & ads); SALESDADDY_WORKSPACE_ID (default the Chennai Rice workspace).
// With no token the panel says how to connect. Answers are kept 5 minutes per period.
import { query as defaultQuery } from '../db.js'
import { httpError } from './util.js'

const MCP_URL = () => process.env.SALESDADDY_MCP_URL || 'https://api.salesdaddy.in/mcp'
const WORKSPACE = () => process.env.SALESDADDY_WORKSPACE_ID || '55e68042-1618-486e-bf58-e948aa0d6ff0'
const CACHE_MS = 5 * 60000
const cache = new Map()
const IST = 330 * 60000

export const googleAdsEnabled = () => Boolean(process.env.SALESDADDY_MCP_TOKEN)

const TYPE = { PERFORMANCE_MAX: 'Performance Max', SEARCH: 'Search', DISPLAY: 'Display', VIDEO: 'Video', SHOPPING: 'Shopping', DEMAND_GEN: 'Demand Gen', MULTI_CHANNEL: 'App' }
const STATUS = { ENABLED: 'Active', PAUSED: 'Paused', REMOVED: 'Removed' }
const num = (v) => Number(v || 0)
const round2 = (n) => Math.round(n * 100) / 100
/** Names compared loosely: "Performance Max-3-11-26" = "performance_max-3-11-26" = "Performance Max 3 11 26". */
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '')

/** One MCP response body, JSON or a server-sent event stream, as its JSON-RPC message. */
async function rpcBody(res) {
  const text = await res.text()
  if (/^\s*\{/.test(text)) return JSON.parse(text)
  const data = text.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean)
  for (const d of data.reverse()) { try { const m = JSON.parse(d); if (m.result || m.error) return m } catch { /* next line */ } }
  throw new Error('No answer from Sales Daddy')
}

/** Calls one Sales Daddy MCP tool: initialize, then tools/call (with the session ID when the server gives one). */
async function callTool(name, args) {
  const headers = {
    'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${process.env.SALESDADDY_MCP_TOKEN}`,
  }
  const post = (body, extra = {}) => fetch(MCP_URL(), { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) })
  const fail = (msg, status = 502) => httpError('Sales Daddy: ' + msg, { status, publicMessage: 'Google Ads (through Sales Daddy) did not answer: ' + String(msg).slice(0, 200) })

  const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'chennairice-website', version: '1' } } })
  if (!init.ok) throw fail(init.status === 401 ? 'the token was refused (401)' : `HTTP ${init.status}`)
  const initMsg = await rpcBody(init)
  if (initMsg.error) throw fail(initMsg.error.message || 'could not start')
  const session = init.headers.get('mcp-session-id')
  const extra = session ? { 'mcp-session-id': session } : {}
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, extra).catch(() => {})

  const res = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }, extra)
  if (!res.ok) throw fail(`HTTP ${res.status}`)
  const msg = await rpcBody(res)
  if (msg.error) throw fail(msg.error.message || 'tool error')
  const content = msg.result?.content || []
  const text = content.find((c) => c.type === 'text')?.text
  let out
  try { out = msg.result?.structuredContent || JSON.parse(text || '{}') } catch { throw fail(text || 'unreadable answer') }
  if (msg.result?.isError || out?.error) throw fail(out?.error?.message || out?.error || text || 'tool error')
  return out
}

/** Days from `from` to today (India time), inclusive: the tool reports the last N days up to today. */
export function daysUpToToday(from, now = Date.now()) {
  const today = new Date(now + IST).toISOString().slice(0, 10)
  return Math.min(365, Math.max(1, Math.round((Date.parse(today) - Date.parse(from)) / 86400000) + 1))
}

/** The website's own records from Google Ads for a period: visits per day and ad, and each sign-up and paid order (for
 *  the Details of a row, owner 5 Dec 2026). No names, phone numbers or addresses: order numbers, products and pages. */
async function siteRecords(from, to, query) {
  const [visits, leads, orders] = await Promise.all([
    query(`select source, campaign, to_char(day, 'YYYY-MM-DD') as day, ad, sum(visits)::int as n from traffic_visits
            where day between $1::date and $2::date and source in ('google_ads', 'google_shopping') group by 1, 2, 3, 4`, [from, to]),
    query(`select source, coalesce(campaign, '') as campaign, 1 as n, to_char(created_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as day,
                   coalesce(ad, '') as ad, coalesce(landing, '') as landing, phone_verified as verified
              from contest_leads
            where source in ('google_ads', 'google_shopping') and (created_at at time zone 'Asia/Kolkata')::date between $1::date and $2::date`, [from, to]),
    query(`select o.traffic_source as source, coalesce(o.traffic_campaign, '') as campaign, 1 as n, o.total_paise as paise,
                   o.order_number as number, o.placed_at as at, o.status, coalesce(o.traffic_ad, '') as ad,
                   coalesce(o.attribution->>'landing', '') as landing, coalesce(o.attribution->>'utm_term', '') as term,
                   (select string_agg(i.product_name || ' ' || (i.pack_kg::float8)::text || ' kg × ' || i.quantity, ', ' order by i.product_name)
                      from order_items i where i.order_id = o.id) as items
             from orders o
            where o.traffic_source in ('google_ads', 'google_shopping') and o.placed_at is not null and o.payment_status in ('paid', 'partially_refunded')
              and o.status not in ('cancelled', 'returned') and (o.placed_at at time zone 'Asia/Kolkata')::date between $1::date and $2::date
            order by o.placed_at desc`, [from, to]),
  ])
  return { visits: visits.rows, leads: leads.rows, orders: orders.rows }
}

/** A row's Details, filled as the website's records are added to it. */
const newDetail = () => ({ days: new Map(), ads: new Map(), pages: new Map(), orders: [], leads: [] })
function addDetail(d, kind, r) {
  const day = r.day || (r.at ? new Date(new Date(r.at).getTime() + IST).toISOString().slice(0, 10) : '')
  if (day) {
    const x = d.days.get(day) || { day, visits: 0, leads: 0, orders: 0, revenue: 0 }
    x[kind] += num(r.n)
    if (kind === 'orders') x.revenue = round2(x.revenue + num(r.paise) / 100)
    d.days.set(day, x)
  }
  if (kind === 'visits' && r.ad) d.ads.set(r.ad, (d.ads.get(r.ad) || 0) + num(r.n))
  if (kind !== 'visits' && r.landing) {
    const page = String(r.landing).split('?')[0] || '/'
    const x = d.pages.get(page) || { page, leads: 0, orders: 0 }
    x[kind] += 1
    d.pages.set(page, x)
  }
  if (kind === 'leads' && r.day) d.leads.push({ day: r.day, landing: r.landing || '', ad: r.ad || '', verified: Boolean(r.verified) })
  if (kind === 'orders' && r.number) {
    d.orders.push({ number: r.number, at: r.at ? new Date(r.at).toISOString() : null, amount: round2(num(r.paise) / 100), items: r.items || '',
      status: r.status || '', landing: r.landing || '', term: r.term || '', ad: r.ad || '', tag: r.campaign || '' })
  }
}
const finishDetail = (d) => ({
  days: [...d.days.values()].sort((a, b) => (a.day < b.day ? 1 : -1)),
  ads: [...d.ads].map(([ad, visits]) => ({ ad, visits })).sort((a, b) => b.visits - a.visits).slice(0, 20),
  pages: [...d.pages.values()].sort((a, b) => b.orders - a.orders || b.leads - a.leads).slice(0, 20),
  orders: d.orders.slice(0, 100),
  leads: d.leads.sort((a, b) => (a.day < b.day ? 1 : -1)).slice(0, 100),
})

/** Google's campaigns joined to the website's records (pure). */
export function buildGoogleReport(google, site) {
  const campaigns = (google.campaigns || [])
    .filter((c) => c.status === 'ENABLED' || num(c.spendInr) > 0)
    .map((c) => {
      const spend = round2(num(c.spendInr))
      const impressions = num(c.impressions)
      const clicks = num(c.clicks)
      const conversions = round2(num(c.conversions))
      return {
        id: String(c.id), name: c.name, type: TYPE[c.channelType] || c.channelType || '—', status: STATUS[c.status] || c.status,
        active: c.status === 'ENABLED', dailyBudget: c.dailyBudgetInr == null ? null : num(c.dailyBudgetInr),
        spend, impressions, clicks, conversions,
        ctr: impressions ? round2((clicks / impressions) * 100) : null,
        cpc: clicks ? round2(spend / clicks) : null,
        costPerConversion: conversions ? round2(spend / conversions) : null,
        site: { visits: 0, leads: 0, orders: 0, revenue: 0 },
      }
    })
  const byKey = new Map()
  for (const c of campaigns) { byKey.set(norm(c.id), c); byKey.set(norm(c.name), c) }
  // The link's tag is often a short form of the campaign's name (owner, 5 Dec 2026): "cri kitchidi ponni pmax
  // dec26" for "CRI | PMax | Kitchidi Ponni | Sales | 4 Dec'26". Every word of the tag in the name, and only one
  // campaign like that, is a match.
  const words = (s) => String(s || '').toLowerCase().replace(/['’]/g, '').split(/[^a-z0-9]+/).filter(Boolean)
  const named = campaigns.map((c) => ({ c, w: new Set(words(c.name)) }))
  const find = (tag) => {
    const hit = byKey.get(norm(tag))
    if (hit) return hit
    const w = words(tag)
    if (w.length < 2) return null
    const m = named.filter((x) => w.every((t) => x.w.has(t)))
    return m.length === 1 ? m[0].c : null
  }
  // Google Ads traffic whose link did not name a campaign (or named one not in the account).
  const untagged = { id: '', name: 'Google Ads — campaign not in the link', untagged: true, site: { visits: 0, leads: 0, orders: 0, revenue: 0 } }
  // Merchant Center free listings (Shopping tab, product results): Google sends these visits without an ad, so
  // no campaign paid for them (attribution.js: srsltid with no ad click → 'Merchant Center').
  const free = { id: '', name: 'Merchant Center — free listings (no ad spend)', untagged: true, free: true, site: { visits: 0, leads: 0, orders: 0, revenue: 0 } }
  const bucket = (r) => {
    const hit = find(r.campaign)
    if (hit) return hit
    return r.source === 'google_shopping' && (!r.campaign || r.campaign === 'Merchant Center') ? free : untagged
  }
  const details = new Map()
  const add = (rows, key, value = (r) => r.n) => {
    for (const r of rows) {
      const b = bucket(r)
      b.site[key] += value(r)
      if (key !== 'revenue') { if (!details.has(b)) details.set(b, newDetail()); addDetail(details.get(b), key, r) }
    }
  }
  add(site.visits, 'visits')
  add(site.leads, 'leads')
  add(site.orders, 'orders')
  add(site.orders, 'revenue', (r) => num(r.paise) / 100)
  for (const b of [...campaigns, untagged, free]) b.detail = finishDetail(details.get(b) || newDetail())
  for (const c of campaigns) {
    c.site.revenue = round2(c.site.revenue)
    c.costPerOrder = c.site.orders ? round2(c.spend / c.site.orders) : null
    c.roas = c.spend ? round2(c.site.revenue / c.spend) : null
  }
  untagged.site.revenue = round2(untagged.site.revenue)
  free.site.revenue = round2(free.site.revenue)
  campaigns.sort((a, b) => b.spend - a.spend || Number(b.active) - Number(a.active))
  const sum = (k) => round2(campaigns.reduce((t, c) => t + c[k], 0))
  const siteSum = (k) => round2([...campaigns, untagged].reduce((t, c) => t + c.site[k], 0))
  const totals = {
    spend: sum('spend'), impressions: sum('impressions'), clicks: sum('clicks'), conversions: sum('conversions'),
    visits: siteSum('visits'), leads: siteSum('leads'), orders: siteSum('orders'), revenue: siteSum('revenue'),
  }
  totals.cpc = totals.clicks ? round2(totals.spend / totals.clicks) : null
  totals.costPerOrder = totals.orders ? round2(totals.spend / totals.orders) : null
  totals.roas = totals.spend ? round2(totals.revenue / totals.spend) : null
  const hasUntagged = untagged.site.visits || untagged.site.leads || untagged.site.orders
  const hasFree = free.site.visits || free.site.leads || free.site.orders
  // Totals, cost per order and ROAS are for the paid ads only; the free listings are shown on their own row.
  return { campaigns, untagged: hasUntagged ? untagged : null, free: hasFree ? free : null, totals }
}

/** The panel's data for { from, to } (India dates). `refresh` skips the 5-minute cache. */
export async function googleAdsReport({ from, to, refresh = false } = {}, { query = defaultQuery, now = Date.now() } = {}) {
  if (!googleAdsEnabled()) return { connected: false }
  const days = daysUpToToday(from, now)
  const key = String(days)
  const hit = cache.get(key)
  let google = hit && !refresh && now - hit.at < CACHE_MS ? hit.google : null
  let fetchedAt = hit?.at
  if (!google) {
    google = await callTool('google_ads_campaigns', { days, workspaceId: WORKSPACE() })
    if (google?.status && google.status.connected === false) {
      throw httpError('Google Ads not linked in Sales Daddy', { status: 502, publicMessage: 'Google Ads is not linked in Sales Daddy.' })
    }
    fetchedAt = now
    cache.set(key, { at: fetchedAt, google })
    if (cache.size > 30) cache.delete(cache.keys().next().value)
  }
  const site = await siteRecords(from, to, query)
  return {
    connected: true, account: google.customerId || null, days, from, to,
    fetchedAt: new Date(fetchedAt).toISOString(), ...buildGoogleReport(google, site),
  }
}

/** For tests: forget cached answers. */
export function clearGoogleAdsCache() { cache.clear() }

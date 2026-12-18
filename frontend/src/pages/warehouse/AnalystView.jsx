import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import ScrollX from './ScrollX.jsx'
import ChannelTable from './ChannelTable.jsx'
import { staffJson } from '../../services/staffAuth.js'
import { Confirm, Icon } from './shared.jsx'
import AnalystOverview from './AnalystOverview.jsx'
import './analyst.css'
import './analyst-overview.css'

// The Analyst page (owner and IT team): the KPIs of "Sales Dashboard KPIs"
// (Oct 2026) — sales, leads and conversion, campaigns, delivery and location,
// and the CEO / MD daily numbers — from GET /api/admin/analyst.

const BAR = '#a3364a' // the panel's chart maroon (validated in OtherViews.jsx)
const RICE = { raw: 'Raw', idli: 'Idli', boiled: 'Boiled' }
// Order sources as the Reports page names them (attribution.js SOURCES).
const SOURCE = {
  meta_ads_facebook: 'Meta ad · Facebook', meta_ads_instagram: 'Meta ad · Instagram', meta_ads: 'Meta ad', google_ads: 'Google Ads',
  google_shopping: 'Merchant Center (free listings)', facebook: 'Facebook (not an ad)', instagram: 'Instagram (not an ad)', google_search: 'Google search', whatsapp: 'WhatsApp', whatsapp_campaign: 'WhatsApp campaign',
  expo: 'Expo QR', other_website: 'Other website', direct: 'Direct / typed the address',
}
const TABS = [
  { key: 'overview', label: 'Overview' },
  { key: 'ceo', label: 'CEO / MD report' },
  { key: 'sales', label: 'Sales' },
  { key: 'leads', label: 'Leads & conversion' },
  { key: 'campaigns', label: 'Campaigns' },
  { key: 'delivery', label: 'Delivery & location' },
  { key: 'contest', label: 'Slogan Contest' },
  { key: 'settings', label: 'Settings' },
]

const IST = 330 * 60000
const today = () => new Date(Date.now() + IST).toISOString().slice(0, 10)
const addDays = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10)
function preset(key) {
  const t = today()
  if (key === 'today') return { from: t, to: t }
  if (key === 'yesterday') return { from: addDays(t, -1), to: addDays(t, -1) }
  if (key === 'week') {
    const dow = (new Date(Date.parse(t + 'T00:00:00Z')).getUTCDay() + 6) % 7 // Monday = 0
    return { from: addDays(t, -dow), to: t }
  }
  if (key === '30') return { from: addDays(t, -29), to: t }
  return { from: t.slice(0, 8) + '01', to: t }
}

const inr = (n, dp = 0) => (n == null ? '—' : '₹' + Number(n).toLocaleString('en-IN', { minimumFractionDigits: dp, maximumFractionDigits: dp }))
const kg = (n) => (n == null ? '—' : n >= 1000 ? `${(n / 1000).toLocaleString('en-IN', { maximumFractionDigits: 2 })} t` : `${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 1 })} kg`)
const pct = (n) => (n == null ? '—' : `${n}%`)
const count = (n) => (n == null ? '—' : Number(n).toLocaleString('en-IN'))
const dayFmt = (d) => new Date(d + 'T00:00:00').toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })
function greeting() {
  const h = new Date(Date.now() + IST).getUTCHours()
  return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening'
}
const when = (iso) => new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' })

/** A stat card: label and icon on top, the number, then a change badge and a note. */
function Tile({ label, value, note, icon = 'reports', alert = false, hero = false, delta, goodWhenDown = false }) {
  const dir = delta == null ? null : delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat'
  const good = dir === 'flat' ? null : (dir === 'up') !== goodWhenDown
  return (
    <div className={`an-stat${hero ? ' is-hero' : ''}${alert ? ' is-alert' : ''}`}>
      <div className="an-stat-top">
        <span className="an-stat-label">{label}</span>
        <span className="an-stat-icon" aria-hidden="true"><Icon name={icon} size={18} /></span>
      </div>
      <strong className="an-stat-value">{value}</strong>
      <div className="an-stat-foot">
        {dir && (
          <span className={`an-delta ${good === null ? '' : good ? 'is-good' : 'is-bad'}`} title="Against the same number of days just before">
            {dir === 'up' ? '↑' : dir === 'down' ? '↓' : '→'} {Math.abs(delta)}%
          </span>
        )}
        {note && <span className="an-stat-note">{note}</span>}
      </div>
    </div>
  )
}

/** Horizontal bars, one hue, each labelled (identity is the label, never the colour). */
function Bars({ rows, value, format = count, label, sub, empty = 'Nothing in this period.' }) {
  const max = Math.max(1, ...rows.map(value))
  if (!rows.length) return <p className="wh-empty">{empty}</p>
  return (
    <ul className="wh-hbars an-bars">
      {rows.map((r, i) => (
        <li key={label(r) + i} title={`${label(r)}: ${format(value(r))}`}>
          <span className="wh-hbar-label">{label(r)}{sub && <span className="wh-muted"> {sub(r)}</span>}</span>
          <span className="wh-hbar-track"><span className="wh-hbar" style={{ width: `${(value(r) / max) * 100}%`, background: BAR }} /></span>
          <span className="wh-hbar-value">{format(value(r))}</span>
        </li>
      ))}
    </ul>
  )
}

/** Revenue (or orders) per day: one bar per day, hover / focus for the day's numbers. */
function Trend({ days, measure }) {
  const [hover, setHover] = useState(null)
  const get = (d) => (measure === 'orders' ? d.orders : measure === 'kg' ? d.kg : d.revenue)
  const fmt = measure === 'orders' ? count : measure === 'kg' ? kg : inr
  const max = Math.max(1, ...days.map(get))
  const ticks = [0, max / 2, max]
  return (
    <figure className="wh-chart an-trend">
      <div className="wh-chart-plot" onMouseLeave={() => setHover(null)}>
        <div className="wh-chart-axis" aria-hidden="true">{ticks.slice().reverse().map((t) => <span key={t}>{fmt(Math.round(t))}</span>)}</div>
        <div className="wh-chart-bars" style={{ '--n': days.length }}>
          {ticks.map((t) => <span key={'g' + t} className="wh-chart-grid" style={{ bottom: `${(t / max) * 100}%` }} />)}
          {days.map((d, i) => (
            <button key={d.day} type="button" className="wh-chart-hit" onMouseEnter={() => setHover(i)} onFocus={() => setHover(i)}
              aria-label={`${dayFmt(d.day)}: ${inr(d.revenue)}, ${d.orders} orders, ${kg(d.kg)}`}>
              <span className="wh-chart-bar" style={{ height: `${(get(d) / max) * 100}%`, background: BAR, opacity: hover === null || hover === i ? 1 : 0.55 }} />
            </button>
          ))}
          {hover !== null && (
            <div className="wh-chart-tip" style={{ left: `${((hover + 0.5) / days.length) * 100}%` }} role="status">
              <strong>{dayFmt(days[hover].day)}</strong>
              <span>{inr(days[hover].revenue)} · {days[hover].orders} orders · {kg(days[hover].kg)}</span>
            </div>
          )}
        </div>
      </div>
      {days.length > 1 && (
        <figcaption className="an-trend-x"><span>{dayFmt(days[0].day)}</span><span>{dayFmt(days[days.length - 1].day)}</span></figcaption>
      )}
    </figure>
  )
}

function Table({ cols, rows, empty = 'Nothing in this period.', rowClass }) {
  if (!rows.length) return <p className="wh-empty">{empty}</p>
  return (
    <div className="an-table-wrap">
      <table className="an-table">
        <thead><tr>{cols.map((c) => <th key={c.label} className={c.num ? 'is-num' : ''}>{c.label}</th>)}</tr></thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className={rowClass?.(r) || ''}>
              {cols.map((c) => <td key={c.label} className={c.num ? 'is-num' : ''} data-label={c.label}>{c.value(r)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function Panel({ title, note, children, wide }) {
  return (
    <section className={`an-card an-panel${wide ? ' an-panel--wide' : ''}`}>
      <h2 className="an-card-title">{title}</h2>
      {note && <p className="wh-muted wh-small an-note">{note}</p>}
      {children}
    </section>
  )
}

/* ------------------------------------------------------------------ tabs */

function CeoReport({ ceo }) {
  const y = ceo.yesterday
  const m = ceo.monthToDate
  const target = ceo.target
  const rows = [
    ['Revenue', inr(y.revenue), inr(m.revenue)],
    ['Orders', count(y.orders), count(m.orders)],
    ['Kg / tonnes sold', kg(y.kg), `${kg(m.kg)}${target ? ` of ${kg(target)} target (${Math.round((m.kg / target) * 100)}%)` : ' — set a monthly target in Settings'}`],
    ['New leads', count(y.newLeads), count(m.newLeads)],
    ['Conversion rate (orders ÷ new leads)', pct(y.conversion), pct(m.conversion)],
    ['Overdue follow-ups (now)', count(ceo.overdueFollowUps), count(ceo.overdueFollowUps)],
    ['Cost per order', y.costPerOrder == null ? '—' : inr(y.costPerOrder), m.costPerOrder == null ? (m.adSpend ? 'No orders yet' : 'Enter ad spend') : inr(m.costPerOrder)],
    ['Orders pending dispatch (now)', count(ceo.pendingDispatch), count(ceo.pendingDispatch)],
  ]
  // The 8 numbers as cards: this month so far, with yesterday under it.
  const cards = [
    { label: 'Revenue', value: inr(m.revenue), note: `Yesterday ${inr(y.revenue)}`, icon: 'reports', hero: true },
    { label: 'Orders', value: count(m.orders), note: `Yesterday ${count(y.orders)}`, icon: 'orders' },
    { label: 'Kg sold', value: kg(m.kg), note: target ? `${Math.round((m.kg / target) * 100)}% of ${kg(target)} target · yesterday ${kg(y.kg)}` : `Yesterday ${kg(y.kg)} · set a target in Settings`, icon: 'box' },
    { label: 'New leads', value: count(m.newLeads), note: `Yesterday ${count(y.newLeads)}`, icon: 'users' },
    { label: 'Conversion rate', value: pct(m.conversion), note: `Yesterday ${pct(y.conversion)} · orders ÷ new leads`, icon: 'check' },
    { label: 'Overdue follow-ups', value: count(ceo.overdueFollowUps), note: 'Right now · target 0', icon: 'returns', alert: ceo.overdueFollowUps > 0 },
    { label: 'Cost per order', value: m.costPerOrder == null ? '—' : inr(m.costPerOrder), note: m.costPerOrder == null ? (m.adSpend ? 'No campaign orders yet' : 'Enter ad spend in Settings') : `Yesterday ${y.costPerOrder == null ? '—' : inr(y.costPerOrder)}`, icon: 'print' },
    { label: 'Pending dispatch', value: count(ceo.pendingDispatch), note: 'Paid, not yet shipped · right now', icon: 'truck', alert: ceo.pendingDispatch > 0 },
  ]
  return (
    <>
      <section className="an-stats an-stats--4">
        {cards.map((c) => <Tile key={c.label} {...c} />)}
      </section>
    <Panel title="Daily CEO / MD report" note={`Yesterday (${dayFmt(y.day)}) and this month so far (${dayFmt(m.from)} – ${dayFmt(m.to)}). The same 8 numbers every morning.`} wide>
      <div className="an-table-wrap">
        <table className="an-table an-ceo">
          <thead><tr><th>#</th><th>Number</th><th className="is-num">Yesterday</th><th className="is-num">Month to date</th></tr></thead>
          <tbody>
            {rows.map(([label, a, b], i) => (
              <tr key={label} className={i === 5 && ceo.overdueFollowUps ? 'is-alert' : ''}>
                <td>{i + 1}</td><td>{label}</td><td className="is-num" data-label="Yesterday">{a}</td><td className="is-num" data-label="Month to date">{b}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
    </>
  )
}

function SalesTab({ data, rice }) {
  const s = data.sales
  const [measure, setMeasure] = useState('revenue')
  const t = data.target
  return (
    <>
      <section className="an-stats">
        <Tile hero label="Total revenue" value={inr(s.revenue)} delta={data.previous?.revenue} note={rice ? 'Item value, no delivery' : 'Paid orders, with delivery'} icon="reports" />
        <Tile label="Total orders" value={count(s.orders)} delta={data.previous?.orders} note="Paid, not cancelled" icon="orders" />
        <Tile label="Revenue per day" value={inr(s.revenuePerDay)} note={`Over ${data.period.days} day${data.period.days === 1 ? '' : 's'}`} icon="calendar" />
        <Tile label="Orders per day" value={s.ordersPerDay} note={`Over ${data.period.days} day${data.period.days === 1 ? '' : 's'}`} icon="calendar" />
        <Tile label="Average order value" value={inr(s.aov)} delta={data.previous?.aov} note="Revenue ÷ orders" icon="print" />
        <Tile label="Kg sold" value={kg(s.kg)} delta={data.previous?.kg} note={t.kgPerMonth ? `This month ${kg(t.kgThisMonth)} of ${kg(t.kgPerMonth)} (${t.percent}%)` : 'Set a monthly target in Settings'} icon="box" />
        <Tile label="Repeat customers" value={pct(s.repeat.percent)} note={`${s.repeat.repeat} of ${s.repeat.customers} buyers have 2+ orders`} icon="users" />
      </section>
      {t.kgPerMonth ? (
        <div className="an-target" title={`${kg(t.kgThisMonth)} of ${kg(t.kgPerMonth)}`}>
          <span className="an-target-label">Kg this month vs target</span>
          <span className="an-target-track"><span style={{ width: `${Math.min(100, t.percent || 0)}%`, background: BAR }} /></span>
          <span className="an-target-value">{kg(t.kgThisMonth)} / {kg(t.kgPerMonth)}</span>
        </div>
      ) : null}

      <div className="an-grid">
        <Panel title="Sales per day" wide>
          <div className="an-seg" role="group" aria-label="Measure">
            {[['revenue', 'Revenue'], ['orders', 'Orders'], ['kg', 'Kg']].map(([k, l]) => (
              <button key={k} type="button" className={`wh-tab${measure === k ? ' is-active' : ''}`} aria-pressed={measure === k} onClick={() => setMeasure(k)}>{l}</button>
            ))}
          </div>
          <Trend days={s.perDay} measure={measure} />
        </Panel>
        <Panel title="By rice type" note="Item value, without delivery.">
          <Bars rows={s.byRice} value={(r) => r.revenue} format={inr} label={(r) => RICE[r.riceType]} sub={(r) => `· ${r.orders} orders · ${kg(r.kg)}`} />
        </Panel>
        <Panel title="Average order value by source">
          <Table cols={[
            { label: 'Source', value: (r) => SOURCE[r.source] || r.source.replace(/_/g, ' ') },
            { label: 'Orders', value: (r) => count(r.orders), num: true },
            { label: 'Revenue', value: (r) => inr(r.revenue), num: true },
            { label: 'Avg order', value: (r) => inr(r.aov), num: true },
          ]} rows={s.bySource} />
        </Panel>
        <Panel title="Product-wise revenue" wide>
          <Table cols={[
            { label: 'Product', value: (r) => <strong>{r.name}</strong> },
            { label: 'Rice type', value: (r) => RICE[r.riceType] },
            { label: 'Revenue', value: (r) => inr(r.revenue), num: true },
            { label: 'Share', value: (r) => <span className="an-share"><span style={{ width: `${Math.max(2, (r.share || 0) * 0.7)}px`, background: BAR }} />{pct(r.share)}</span>, num: true },
            { label: 'Kg', value: (r) => kg(r.kg), num: true },
            { label: 'Packs', value: (r) => count(r.packs), num: true },
            { label: 'Orders', value: (r) => count(r.orders), num: true },
          ]} rows={s.byProduct} />
        </Panel>
      </div>
    </>
  )
}

/** Every new lead of the period, one row each: sign-ups, expo QR leads and WhatsApp chats. */
const KIND = { signup: 'Sign-up', expo: 'Expo QR', whatsapp: 'WhatsApp chat' }
const LEAD_STATUS = { new: ['Not called yet', 'grey'], called: ['Called', 'blue'], qualified: ['Qualified', 'amber'], not_qualified: ['Not qualified', 'red'], bought: ['Bought', 'green'] }
// Lead source as a channel (the same channels as the All-in-one report).
const LEAD_SOURCES = [['meta', 'Meta ads'], ['google_ads', 'Google Ads'], ['google_search', 'Google search'], ['whatsapp', 'WhatsApp'], ['expo', 'Expo QR'], ['direct', 'Direct'], ['other', 'Other']]
function leadChannel(l) {
  const s = String(l.source || '')
  if (l.kind === 'whatsapp' || s === 'whatsapp') return 'whatsapp'
  if (l.kind === 'expo' || s === 'expo') return 'expo'
  if (s.startsWith('meta_ads') || ((s === 'facebook' || s === 'instagram') && String(l.campaign || '').trim())) return 'meta'
  if (s === 'google_ads' || s === 'google_shopping') return 'google_ads'
  if (s === 'google_search') return 'google_search'
  if (!s || s === 'direct') return 'direct'
  return 'other'
}

// The lead's checkout journey (Nov 2026): the furthest step they reached on the website checkout.
const JOURNEY = {
  cart: ['Cart only', 'grey'], checkout: ['Opened checkout', 'blue'], details: ['Filled details, did not pay', 'amber'],
  payment: ['Went to payment, did not finish', 'amber'], cancelled: ['Cancelled the payment', 'red'], failed: ['Payment failed', 'red'], purchased: ['Paid', 'green'],
}
const JOURNEY_FILTERS = [['any', 'Reached checkout'], ['unpaid', 'Checkout, not paid'], ['paid', 'Checkout, paid'], ['none', 'No checkout']]
const journeyMatch = (l, f) => !f || (f === 'none' ? !l.journey : f === 'any' ? !!l.journey
  : f === 'paid' ? l.journey?.stage === 'purchased' : !!l.journey && l.journey.stage !== 'purchased')

function LeadList({ list }) {
  const [kind, setKind] = useState('')
  const [q, setQ] = useState('')
  const [src, setSrc] = useState('')
  const [status, setStatus] = useState('')
  const [jf, setJf] = useState('')
  const [page, setPage] = useState(0)
  const LEAD_PAGE = 50
  useEffect(() => { setPage(0) }, [kind, q, src, status, jf, list])
  const counts = list.reduce((a, l) => ({ ...a, [l.kind]: (a[l.kind] || 0) + 1 }), {})
  // Counts for each dropdown follow the other filters, so each option shows how many it would list.
  const byType = list.filter((l) => !kind || l.kind === kind)
  const srcCount = (k) => byType.filter((l) => leadChannel(l) === k && (!status || l.status === status)).length
  const statusCount = (k) => byType.filter((l) => l.status === k && (!src || leadChannel(l) === src)).length
  const journeyCount = (f) => byType.filter((l) => journeyMatch(l, f) && (!src || leadChannel(l) === src) && (!status || l.status === status)).length
  const rows = list.filter((l) => (!kind || l.kind === kind) && (!src || leadChannel(l) === src) && (!status || l.status === status) && journeyMatch(l, jf)
    && (!q || `${l.name} ${l.phone} ${l.email || ''} ${l.campaign || ''} ${l.detail || ''} ${l.remark || ''}`.toLowerCase().includes(q.trim().toLowerCase())))
  function download() {
    const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`
    const csv = [['Type', 'Name', 'Mobile', 'Email', 'Came from', 'Campaign', 'Ad', 'Details', 'Date', 'Status', 'Calls', 'Last call result', 'Caller', 'Remarks', 'Last called',
      'Checkout journey', 'Journey date', 'Basket', 'Basket value (Rs)', 'Payment problem', 'Order'],
      ...rows.map((l) => [KIND[l.kind], l.name, l.phone, l.email, SOURCE[l.source] || l.source, l.campaign, l.ad, l.detail, when(l.at), LEAD_STATUS[l.status][0], l.calls, l.result, l.caller, l.remark, l.calledAt ? when(l.calledAt) : '',
        l.journey ? JOURNEY[l.journey.stage]?.[0] || l.journey.stage : 'No checkout', l.journey ? when(l.journey.at) : '', l.journey?.items || '',
        l.journey?.value ?? '', l.journey?.error || '', l.journey?.order || ''])]
      .map((r) => r.map(cell).join(',')).join('\r\n')
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv' }))
    a.download = `leads-${[kind || 'all', src, status].filter(Boolean).join('-')}.csv`
    document.body.appendChild(a); a.click(); a.remove()
  }
  return (
    <Panel title="New leads — one by one" note="Everyone counted in New leads: website sign-ups, expo QR leads and new WhatsApp chats, with what happened next." wide>
      <p className="an-lead-sum">
        <strong>{count(list.length)} new leads</strong> = {count(counts.signup || 0)} sign-ups + {count(counts.whatsapp || 0)} WhatsApp chats + {count(counts.expo || 0)} expo QR
        {(src || status || jf) && <> · showing <strong>{count(rows.length)}</strong>{src ? ' from ' + LEAD_SOURCES.find(([k]) => k === src)[1] : ''}{status ? ' · ' + LEAD_STATUS[status][0] : ''}{jf ? ' · ' + JOURNEY_FILTERS.find(([k]) => k === jf)[1] : ''} <button type="button" className="wh-link-btn" onClick={() => { setSrc(''); setStatus(''); setJf('') }}>clear</button></>}
      </p>
      <div className="an-leadbar">
        <div className="an-seg" role="group" aria-label="Lead type">
          {[['', 'All', list.length], ['signup', 'Sign-ups', counts.signup || 0], ['expo', 'Expo QR', counts.expo || 0], ['whatsapp', 'WhatsApp chats', counts.whatsapp || 0]].map(([k, l, n]) => (
            <button key={k || 'all'} type="button" className={`wh-tab${kind === k ? ' is-active' : ''}`} aria-pressed={kind === k} onClick={() => setKind(k)}>{l} ({n})</button>
          ))}
        </div>
        <div className="an-leadtools">
          <span className="wh-select an-lead-filter"><select value={src} onChange={(e) => setSrc(e.target.value)} aria-label="Source">
            <option value="">All sources</option>
            {LEAD_SOURCES.map(([k, label]) => <option key={k} value={k}>{label} ({srcCount(k)})</option>)}
          </select></span>
          <span className="wh-select an-lead-filter"><select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
            <option value="">All statuses</option>
            {Object.entries(LEAD_STATUS).map(([k, [label]]) => <option key={k} value={k}>{label} ({statusCount(k)})</option>)}
          </select></span>
          <span className="wh-select an-lead-filter"><select value={jf} onChange={(e) => setJf(e.target.value)} aria-label="Checkout journey">
            <option value="">All checkout journeys</option>
            {JOURNEY_FILTERS.map(([k, label]) => <option key={k} value={k}>{label} ({journeyCount(k)})</option>)}
          </select></span>
          <input className="an-search" type="search" placeholder="Search name, mobile, campaign…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search leads" />
          <button type="button" className="wh-btn wh-btn--outline wh-btn--small" onClick={download} disabled={!rows.length}>Download CSV</button>
        </div>
      </div>
      <Table cols={[
        { label: 'Date', value: (l) => <span className="an-nowrap">{when(l.at)}</span> },
        { label: 'Type', value: (l) => <span className={`an-kind is-${l.kind}`}>{KIND[l.kind]}</span> },
        { label: 'Name', value: (l) => <><strong>{l.name || '—'}</strong>{l.email && <span className="an-sub">{l.email}</span>}</> },
        { label: 'Mobile', value: (l) => <a className="an-nowrap" href={`tel:${String(l.phone).replace(/[^\d+]/g, '')}`}>{l.phone}</a> },
        { label: 'Came from / details', value: (l) => (
          <span className="an-detail">
            {l.kind === 'signup' ? [SOURCE[l.source] || l.source, l.campaign && `campaign ${l.campaign}`, l.ad && `ad ${l.ad}`].filter(Boolean).join(' · ') : l.detail || '—'}
          </span>
        ) },
        { label: 'Status', value: (l) => (
          <>
            <span className={`an-status is-${LEAD_STATUS[l.status][1]}`}><i />{LEAD_STATUS[l.status][0]}</span>
            {(l.result || l.calls > 0) && <span className="an-sub">{[l.result, l.calls ? `${l.calls} call${l.calls === 1 ? '' : 's'}` : null, l.caller].filter(Boolean).join(' · ')}</span>}
          </>
        ) },
        // How far they got on the website checkout, matched by mobile (the checkout form gives it).
        { label: 'Checkout journey', value: (l) => (l.journey ? (
          <>
            <span className={`an-status is-${JOURNEY[l.journey.stage]?.[1] || 'grey'}`}><i />{JOURNEY[l.journey.stage]?.[0] || l.journey.stage}</span>
            <span className="an-sub">{[when(l.journey.at), l.journey.value != null ? '₹' + Number(l.journey.value).toLocaleString('en-IN') : null, l.journey.order].filter(Boolean).join(' · ')}</span>
            {l.journey.items && <span className="an-sub">{l.journey.items}</span>}
            {l.journey.error && l.journey.stage !== 'purchased' && <span className="an-sub">Why: {l.journey.error}</span>}
          </>
        ) : <span className="wh-muted">No checkout</span>) },
        // What the telecaller noted on the latest NeoDove call.
        { label: 'Remarks', value: (l) => (l.remark
          ? <><span className="an-remark">{l.remark}</span>{l.calledAt && <span className="an-sub">{when(l.calledAt)}</span>}</>
          : <span className="wh-muted">—</span>) },
      ]} rows={rows.slice(page * LEAD_PAGE, (page + 1) * LEAD_PAGE)} empty={list.length ? 'No leads match.' : 'No new leads in this period.'} />
      {rows.length > LEAD_PAGE && (
        <div className="an-pager">
          <span className="wh-muted wh-small">{page * LEAD_PAGE + 1}–{Math.min((page + 1) * LEAD_PAGE, rows.length)} of {count(rows.length)}</span>
          <button type="button" className="wh-btn wh-btn--outline wh-btn--small" disabled={page === 0} onClick={() => setPage(page - 1)}>‹ Previous</button>
          <span className="wh-small">Page {page + 1} of {Math.ceil(rows.length / LEAD_PAGE)}</span>
          <button type="button" className="wh-btn wh-btn--outline wh-btn--small" disabled={(page + 1) * LEAD_PAGE >= rows.length} onClick={() => setPage(page + 1)}>Next ›</button>
        </div>
      )}
    </Panel>
  )
}

function LeadsTab({ data }) {
  const l = data.leads
  const nl = l.newLeads
  const sources = Object.entries(nl.bySource).map(([source, n]) => ({ source, n }))
  if (nl.whatsappChats) sources.push({ source: 'WhatsApp chats (AskEva)', n: nl.whatsappChats })
  return (
    <>
      <section className="an-stats">
        <Tile hero label="New leads" value={count(nl.total)} delta={data.previous?.newLeads} note="Sign-ups, expo QR, WhatsApp chats" icon="users" />
        <Tile label="Contacted leads" value={count(l.contacted.total)} note="Called on NeoDove in this period" icon="truck" />
        <Tile label="Conversion rate" value={pct(l.conversion)} note="Paid orders ÷ new leads" icon="reports" />
        <Tile label="Time to convert" value={l.daysToConvert == null ? '—' : `${l.daysToConvert} days`} note="Lead to first paid order" icon="calendar" />
        <Tile label="Overdue follow-ups" value={count(l.overdue.total)} note="Follow-up date passed · target 0" alert={l.overdue.total > 0} icon="returns" />
      </section>
      <div className="an-grid">
        <LeadList list={l.list || []} />
        <Panel title="New leads by source">
          <Bars rows={sources} value={(r) => r.n} label={(r) => r.source} />
        </Panel>
        <Panel title="Lead funnel" note="Website sign-ups and expo leads of this period, and how far each got.">
          <Bars rows={l.funnel} value={(r) => r.n} label={(r) => r.stage} sub={(r) => (l.funnel[0].n ? `· ${Math.round((r.n / l.funnel[0].n) * 100)}%` : '')} />
        </Panel>
        <Panel title="Conversion by source" wide>
          <Table cols={[
            { label: 'Source', value: (r) => <strong>{r.source}</strong> },
            { label: 'Leads', value: (r) => count(r.leads), num: true },
            { label: 'Won (paid)', value: (r) => count(r.won), num: true },
            { label: 'Conversion', value: (r) => pct(r.conversion), num: true },
            { label: 'Days to convert', value: (r) => (r.daysToConvert == null ? '—' : r.daysToConvert), num: true },
          ]} rows={l.bySource} />
        </Panel>
        <Panel title="Contacted, by caller" note="NeoDove call results received in this period.">
          <Table cols={[
            { label: 'Caller', value: (r) => r.caller },
            { label: 'Leads called', value: (r) => count(r.leads), num: true },
            { label: 'Calls', value: (r) => count(r.calls), num: true },
          ]} rows={l.contacted.byCaller} empty="No NeoDove calls in this period." />
        </Panel>
        <Panel title="Overdue follow-ups, by caller" note="Now — the follow-up date set on the last NeoDove call has passed.">
          <Bars rows={l.overdue.byCaller} value={(r) => r.n} label={(r) => r.caller} empty="None overdue." />
        </Panel>
        <Panel title="Overdue follow-ups" wide>
          <Table cols={[
            { label: 'Due', value: (r) => <span className="an-bad">{when(r.due)}</span> },
            { label: 'Name', value: (r) => r.name || '—' },
            { label: 'Mobile', value: (r) => <a href={`tel:${r.mobile}`}>{r.mobile}</a> },
            { label: 'Caller', value: (r) => r.caller },
            { label: 'Last result', value: (r) => [r.result, r.remark].filter(Boolean).join(' · ') || '—' },
          ]} rows={l.overdue.list} empty="No overdue follow-ups." />
        </Panel>
        <Panel title="Lost reasons — leads" note="NeoDove calls marked Not qualified in this period.">
          <Bars rows={l.lost.leads} value={(r) => r.n} label={(r) => r.reason} empty="No lost leads in this period." />
        </Panel>
        <Panel title="Lost reasons — orders" note="Orders cancelled in this period.">
          <Bars rows={l.lost.orders} value={(r) => r.n} label={(r) => r.reason} empty="No cancelled orders in this period." />
        </Panel>
      </div>
    </>
  )
}

/**
 * Meta ads — live: each Meta campaign for the period with Ads Manager's figures (from the Marketing API,
 * backend/lib/sales/meta-ads.js) beside the website's own visits, sign-ups and orders for it. A campaign
 * opens to its ads. Loaded on its own so the rest of the page never waits for Meta.
 */
export function MetaAdsPanel({ period }) {
  const [state, setState] = useState({ data: null, error: '', loading: true })
  const [open, setOpen] = useState(() => new Set())
  const load = useCallback((refresh = false) => {
    setState((s) => ({ ...s, loading: true, error: '' }))
    staffJson(`/api/admin/analyst/meta-ads?from=${period.from}&to=${period.to}${refresh ? '&refresh=1' : ''}`)
      .then((data) => setState({ data, error: '', loading: false }))
      .catch((err) => setState((s) => ({ ...s, error: err.message || 'Could not reach Meta.', loading: false })))
  }, [period.from, period.to])
  useEffect(() => { load() }, [load])
  const d = state.data
  const toggle = (id) => setOpen((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n })
  const money2 = (n) => inr(n, 2)
  const pctOf = (n) => (n == null ? '—' : `${Number(n).toFixed(2)}%`)
  const head = ['Campaign', 'Goal', 'Status', 'Spent', 'Impressions', 'Reach', 'Link clicks', 'Landing page views', 'Cost / LPV',
    'CTR', 'CPC', 'CPM', 'Website visits', 'Sign-ups', 'Orders', 'Revenue', 'Cost / order', 'ROAS']
  const cells = (r) => [
    r.goal ?? '', r.status, money2(r.spend), count(r.impressions), count(r.reach), count(r.linkClicks), count(r.landingPageViews),
    money2(r.costPerLandingPageView), pctOf(r.ctr), money2(r.cpc), money2(r.cpm),
    count(r.site.visits), count(r.site.leads), count(r.site.orders), inr(r.site.revenue), r.costPerOrder == null ? '—' : money2(r.costPerOrder),
    r.roas == null ? '—' : `${r.roas}×`,
  ]
  return (
    <Panel title="Meta ads — live" wide
      note="Straight from Meta Ads Manager for this period, next to what the website recorded from the same campaign. Click a campaign to see its ads.">
      {!d && state.loading && <p className="wh-empty">Loading from Meta…</p>}
      {state.error && <p className="wh-error">{state.error}</p>}
      {d && !d.connected && (
        <p className="wh-empty">Not connected to Meta yet. Add a Meta system user token with <strong>ads_read</strong> on ad account {d.account} as the secret <code>META_ADS_TOKEN</code>.</p>
      )}
      {d?.connected && (
        <>
          <section className="an-stats an-meta-stats">
            <Tile hero label="Spent on Meta" value={inr(d.totals.spend)} note={`${count(d.campaigns.length)} campaigns`} icon="print" />
            <Tile label="Landing page views" value={count(d.totals.landingPageViews)} note={`${money2(d.totals.costPerLandingPageView)} each`} icon="users" />
            <Tile label="Website visits" value={count(d.totals.visits)} note="Counted by the website from the ad links" icon="reports" />
            <Tile label="Orders" value={count(d.totals.orders)} note={d.totals.costPerOrder == null ? 'No orders from these ads yet' : `${money2(d.totals.costPerOrder)} per order`} icon="orders" />
            <Tile label="ROAS" value={d.totals.roas == null ? '—' : `${d.totals.roas}×`} note={`${inr(d.totals.revenue)} revenue ÷ spend`} icon="reports" />
          </section>
          {d.campaigns.length ? (
            <ScrollX className="an-table-wrap">
              <table className="an-table an-meta-table">
                <thead><tr>{head.map((h, i) => <th key={h} className={i > 2 ? 'is-num' : ''}>{h}</th>)}</tr></thead>
                <tbody>
                  {d.campaigns.map((c) => (
                    <Fragment key={c.id}>
                      <tr className="an-meta-campaign" onClick={() => toggle(c.id)}>
                        <td data-label="Campaign">
                          <button type="button" className="an-meta-toggle" aria-expanded={open.has(c.id)}>{open.has(c.id) ? '▾' : '▸'}</button>
                          <strong>{c.name}</strong>
                          <span className="an-meta-id">ID {c.id}{c.budget ? ` · budget ${inr(c.budget.amount)}/${c.budget.per}` : ''}</span>
                        </td>
                        {cells(c).map((v, i) => <td key={head[i + 1]} className={i > 1 ? 'is-num' : ''} data-label={head[i + 1]}>{v}</td>)}
                      </tr>
                      {open.has(c.id) && c.ads.map((a) => (
                        <tr key={a.id} className="an-meta-ad">
                          <td data-label="Ad"><span className="an-meta-adname">{a.name}</span><span className="an-meta-id">{a.adSet} · ID {a.id}</span></td>
                          {cells(a).map((v, i) => <td key={head[i + 1]} className={i > 1 ? 'is-num' : ''} data-label={head[i + 1]}>{v}</td>)}
                        </tr>
                      ))}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </ScrollX>
          ) : <p className="wh-empty">No Meta campaigns ran in this period.</p>}
          <p className="wh-muted wh-small an-meta-foot">
            Updated {new Date(d.fetchedAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })} · Meta's figures can change for up to 3 days.
            {' '}<button type="button" className="wh-btn wh-btn--outline wh-btn--small" disabled={state.loading} onClick={() => load(true)}>{state.loading ? 'Refreshing…' : 'Refresh from Meta'}</button>
          </p>
        </>
      )}
    </Panel>
  )
}

const rowKey = (r) => r.id || r.name
const istDateTime = (iso) => (iso ? new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—')
const istDay = (day) => new Date(day + 'T00:00:00+05:30').toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short' })

/** Details of one Google Ads row (owner, 5 Dec 2026): its orders, its days, the pages and ads, its sign-ups. */
export function GoogleAdsDetail({ row, onClose }) {
  const d = row.detail
  const pageText = (p) => (p ? String(p).split('?')[0] : '—')
  return (
    <section className="an-gads-detail" aria-label={`Details: ${row.name}`}>
      <div className="an-gads-detail-head">
        <h3>Details · {row.name}</h3>
        <button type="button" className="wh-btn wh-btn--outline wh-btn--small" onClick={onClose}>Close</button>
      </div>
      {row.untagged && !row.free && <p className="wh-muted wh-small">Visits from a Google ad whose link did not say which campaign it was (no utm_campaign and no gad_campaignid), or named a campaign that is not in the account.</p>}
      {row.free && <p className="wh-muted wh-small">Free product listings on Google (Shopping tab and product results) from Merchant Center: no ad was paid for these visits.</p>}

      <h4>Orders ({count(d.orders.length)})</h4>
      <Table empty="No paid orders from this row in the period." rows={d.orders} cols={[
        { label: 'Order', value: (o) => <strong>{o.number}</strong> },
        { label: 'Placed', value: (o) => istDateTime(o.at) },
        { label: 'Products', value: (o) => o.items || '—' },
        { label: 'Amount', value: (o) => inr(o.amount), num: true },
        { label: 'Status', value: (o) => String(o.status || '').replace(/_/g, ' ') },
        { label: 'Landed on', value: (o) => pageText(o.landing) },
        { label: 'Search words', value: (o) => o.term || '—' },
      ]} />

      <h4>Day by day</h4>
      <Table empty="Nothing recorded in the period." rows={d.days} cols={[
        { label: 'Day', value: (x) => istDay(x.day) },
        { label: 'Website visits', value: (x) => count(x.visits), num: true },
        { label: 'Sign-ups', value: (x) => count(x.leads), num: true },
        { label: 'Orders', value: (x) => count(x.orders), num: true },
        { label: 'Revenue', value: (x) => (x.revenue ? inr(x.revenue) : '—'), num: true },
      ]} />

      <div className="an-gads-detail-two">
        <div>
          <h4>Pages that brought orders and sign-ups</h4>
          <Table empty="No landing page recorded." rows={d.pages} cols={[
            { label: 'Page', value: (p) => p.page },
            { label: 'Orders', value: (p) => count(p.orders), num: true },
            { label: 'Sign-ups', value: (p) => count(p.leads), num: true },
          ]} />
        </div>
        <div>
          <h4>Visits by ad (from the link's utm_content)</h4>
          <Table empty="The links do not name an ad." rows={d.ads} cols={[
            { label: 'Ad', value: (a) => a.ad },
            { label: 'Visits', value: (a) => count(a.visits), num: true },
          ]} />
        </div>
      </div>

      <h4>Sign-ups ({count(d.leads.length)})</h4>
      <Table empty="No sign-ups from this row in the period." rows={d.leads} cols={[
        { label: 'Day', value: (l) => istDay(l.day) },
        { label: 'Landed on', value: (l) => pageText(l.landing) },
        { label: 'Phone checked', value: (l) => (l.verified ? 'Yes (OTP)' : 'No') },
      ]} />
      <p className="wh-muted wh-small">Names and phone numbers are not shown here; they are in Customers and the CRM.</p>
    </section>
  )
}

/**
 * Google Ads — live: each Google Ads campaign (through Sales Daddy, backend/lib/sales/google-ads.js) beside
 * the website's own visits, sign-ups and orders from it. Google's figures cover the last N days up to today.
 */
export function GoogleAdsPanel({ period }) {
  const [state, setState] = useState({ data: null, error: '', loading: true })
  const [openKey, setOpenKey] = useState(null)
  const load = useCallback((refresh = false) => {
    setState((s) => ({ ...s, loading: true, error: '' }))
    staffJson(`/api/admin/analyst/google-ads?from=${period.from}&to=${period.to}${refresh ? '&refresh=1' : ''}`)
      .then((data) => setState({ data, error: '', loading: false }))
      .catch((err) => setState((s) => ({ ...s, error: err.message || 'Could not reach Google Ads.', loading: false })))
  }, [period.from, period.to])
  useEffect(() => { load() }, [load])
  const d = state.data
  const money2 = (n) => inr(n, 2)
  const site = [
    { label: 'Website visits', value: (r) => count(r.site.visits), num: true },
    { label: 'Sign-ups', value: (r) => count(r.site.leads), num: true },
    { label: 'Orders', value: (r) => count(r.site.orders), num: true },
    { label: 'Revenue', value: (r) => inr(r.site.revenue), num: true },
  ]
  const cols = [
    { label: 'Campaign', value: (r) => (r.untagged
      ? <span className="an-meta-adname">{r.name}</span>
      : <><strong>{r.name}</strong><span className="an-meta-id">ID {r.id}{r.dailyBudget ? ` · budget ${inr(r.dailyBudget)}/day` : ''}</span></>) },
    { label: 'Type', value: (r) => r.type ?? '' },
    { label: 'Status', value: (r) => r.status ?? '' },
    { label: 'Spent', value: (r) => (r.untagged ? '' : money2(r.spend)), num: true },
    { label: 'Impressions', value: (r) => (r.untagged ? '' : count(r.impressions)), num: true },
    { label: 'Clicks', value: (r) => (r.untagged ? '' : count(r.clicks)), num: true },
    { label: 'CTR', value: (r) => (r.ctr == null ? (r.untagged ? '' : '—') : `${Number(r.ctr).toFixed(2)}%`), num: true },
    { label: 'CPC', value: (r) => (r.untagged ? '' : money2(r.cpc)), num: true },
    { label: 'Google conversions', value: (r) => (r.untagged ? '' : count(r.conversions)), num: true },
    ...site,
    { label: 'Cost / order', value: (r) => (r.costPerOrder == null ? (r.untagged ? '' : '—') : money2(r.costPerOrder)), num: true },
    { label: 'ROAS', value: (r) => (r.roas == null ? (r.untagged ? '' : '—') : `${r.roas}×`), num: true },
    { label: 'Details', value: (r) => (r.detail ? (
      <button type="button" className="wh-btn wh-btn--outline wh-btn--small" aria-expanded={openKey === rowKey(r)}
        onClick={() => setOpenKey((k) => (k === rowKey(r) ? null : rowKey(r)))}>{openKey === rowKey(r) ? 'Hide' : 'Details'}</button>
    ) : '') },
  ]
  const allRows = d?.connected ? [...d.campaigns, ...(d.untagged ? [d.untagged] : []), ...(d.free ? [d.free] : [])] : []
  const opened = allRows.find((r) => rowKey(r) === openKey)
  return (
    <Panel title="Google Ads — live" wide
      note={d?.connected ? `Google's figures are for the last ${d.days} day${d.days === 1 ? '' : 's'} up to today; the website's are for the period chosen above. Google's own conversion count appears once the Purchase conversion tag reports.` : 'Straight from Google Ads, next to what the website recorded from the same campaign.'}>
      {!d && state.loading && <p className="wh-empty">Loading from Google Ads…</p>}
      {state.error && <p className="wh-error">{state.error}</p>}
      {d && !d.connected && (
        <p className="wh-empty">Not connected yet. In Sales Daddy → Settings → Integrations → AI Assistants, create a read-only token with Marketing &amp; ads and save it as the secret <code>SALESDADDY_MCP_TOKEN</code>.</p>
      )}
      {d?.connected && (
        <>
          <section className="an-stats an-meta-stats">
            <Tile hero label="Spent on Google" value={inr(d.totals.spend)} note={`${count(d.campaigns.length)} campaign${d.campaigns.length === 1 ? '' : 's'} · last ${d.days} days`} icon="print" />
            <Tile label="Clicks" value={count(d.totals.clicks)} note={`${money2(d.totals.cpc)} each`} icon="users" />
            <Tile label="Website visits" value={count(d.totals.visits)} note="Google Ads visits the website counted" icon="reports" />
            <Tile label="Orders" value={count(d.totals.orders)} note={d.totals.costPerOrder == null ? 'No orders from Google Ads yet' : `${money2(d.totals.costPerOrder)} per order`} icon="orders" />
            <Tile label="ROAS" value={d.totals.roas == null ? '—' : `${d.totals.roas}×`} note={`${inr(d.totals.revenue)} revenue ÷ spend`} icon="reports" />
          </section>
          <Table cols={cols} rows={allRows} rowClass={(r) => `${r.untagged ? 'an-meta-ad' : 'an-meta-campaign'}${openKey === rowKey(r) ? ' is-open' : ''}`}
            empty="No Google Ads campaigns ran in this period." />
          {opened && <GoogleAdsDetail row={opened} onClose={() => setOpenKey(null)} />}
          <p className="wh-muted wh-small an-meta-foot">
            {d.account ? `Account ${String(d.account).replace(/(\d{3})(\d{3})(\d{4})/, '$1-$2-$3')} · ` : ''}Updated {new Date(d.fetchedAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}.
            {' '}<button type="button" className="wh-btn wh-btn--outline wh-btn--small" disabled={state.loading} onClick={() => load(true)}>{state.loading ? 'Refreshing…' : 'Refresh from Google'}</button>
          </p>
        </>
      )}
    </Panel>
  )
}
/* ------------------------------------------------- ads in plain words (Meta ads, Google Ads pages) */

// How the money came back: ROAS in words and colour. 2× and up earns well, 1–2× covers the ads, below 1× loses.
function roasTone(roas, orders) {
  if (!orders) return { tone: 'none', word: 'No orders yet' }
  if (roas == null) return { tone: 'none', word: '—' }
  if (roas >= 2) return { tone: 'good', word: 'Earning well' }
  if (roas >= 1) return { tone: 'ok', word: 'Covering its cost' }
  return { tone: 'bad', word: 'Losing money' }
}
function Return({ roas, orders, spend }) {
  if (!spend) return <span className="an-muted">—</span>
  const t = roasTone(roas, orders)
  return (
    <span className={`an-roas is-${t.tone}`} title="Revenue from these orders ÷ money spent on the ads">
      {orders ? `${roas}×` : '0×'}<small>{t.word}</small>
    </span>
  )
}
function StatusChip({ status, active }) {
  return <span className={`an-status${active ? ' is-on' : ''}`}>{status || '—'}</span>
}

/** One or two sentences anyone can read: spent, got back, per order, verdict. */
function AdsVerdict({ platform, totals }) {
  const { spend, orders, revenue, roas } = totals
  if (!spend) return <p className="an-verdict is-none">Nothing was spent on {platform} in this period.</p>
  const t = roasTone(roas, orders)
  const per = orders ? inr(spend / orders) : null
  return (
    <div className={`an-verdict is-${t.tone}`}>
      <strong>{t.word}.</strong>{' '}
      You spent <b>{inr(spend)}</b> on {platform}.{' '}
      {orders
        ? <>It brought <b>{count(orders)} paid order{orders === 1 ? '' : 's'}</b> worth <b>{inr(revenue)}</b> — about <b>{per} per order</b>, and <b>₹{Number(roas).toFixed(2)} back for every ₹1</b> spent.</>
        : <>No paid orders came from these ads yet. People clicked and visited, but nobody bought — check the offer, the price shown in the ad and the page the ad opens.</>}
    </div>
  )
}

/** The best campaign, and campaigns spending without a single order. */
function AdsHighlights({ rows, nameOf = (r) => r.name }) {
  const withOrders = rows.filter((r) => r.site?.orders > 0 && r.spend > 0)
  const best = withOrders.slice().sort((a, b) => (b.roas ?? 0) - (a.roas ?? 0))[0]
  const wasted = rows.filter((r) => r.spend >= 300 && !(r.site?.orders > 0)).sort((a, b) => b.spend - a.spend).slice(0, 3)
  if (!best && !wasted.length) return null
  return (
    <div className="an-ads-hl">
      {best && (
        <div className="an-ads-hl-card is-good">
          <span className="an-ads-hl-label">👍 Best campaign</span>
          <strong>{nameOf(best)}</strong>
          <span>{count(best.site.orders)} order{best.site.orders === 1 ? '' : 's'} · {inr(best.site.revenue)} from {inr(best.spend)} · {best.roas}× back</span>
        </div>
      )}
      {wasted.length > 0 && (
        <div className="an-ads-hl-card is-bad">
          <span className="an-ads-hl-label">⚠️ Spending, no orders yet</span>
          {wasted.map((r) => <span key={r.id || nameOf(r)}><strong>{nameOf(r)}</strong> · {inr(r.spend)} spent</span>)}
          <span className="an-muted">Look at these first: change the ad or the offer, or pause them.</span>
        </div>
      )}
    </div>
  )
}

const GLOSSARY = {
  meta: [
    ['Spent', 'Money Meta charged for the ads in these dates.'],
    ['Reach', 'How many different people saw the ad at least once.'],
    ['Impressions', 'How many times the ad was shown (one person can see it many times).'],
    ['Link clicks', 'Taps on the ad that open the website.'],
    ['Landing page views', 'Clicks where the website actually finished opening — the better number to watch.'],
    ['CTR', 'Out of 100 people shown the ad, how many clicked it. Above 1% is good for rice ads.'],
    ['CPC', 'What one click cost.'],
    ['CPM', 'What 1,000 views of the ad cost.'],
    ['Website visits / Orders / Revenue', 'Counted by our own website from the ad links — real paid orders.'],
    ['Cost per order', 'Money spent ÷ paid orders. Lower is better.'],
    ['ROAS (return)', 'Revenue ÷ money spent. 2× means ₹2 of sales for every ₹1 on ads. Below 1× loses money.'],
  ],
  google: [
    ['Spent', 'Money Google charged for the ads.'],
    ['Impressions', 'How many times the ad was shown.'],
    ['Clicks', 'Taps on the ad that open the website.'],
    ['CTR', 'Out of 100 people shown the ad, how many clicked it.'],
    ['CPC', 'What one click cost.'],
    ['Google conversions', 'Orders Google itself counted (from its tag on the website).'],
    ['Website visits / Orders / Revenue', 'Counted by our own website from the ad links — real paid orders.'],
    ['Cost per order', 'Money spent ÷ paid orders. Lower is better.'],
    ['ROAS (return)', 'Revenue ÷ money spent. 2× means ₹2 of sales for every ₹1 on ads. Below 1× loses money.'],
  ],
}
function Glossary({ which }) {
  return (
    <details className="an-glossary">
      <summary>What do these words mean?</summary>
      <dl>{GLOSSARY[which].map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
    </details>
  )
}
function DetailToggle({ full, setFull }) {
  return (
    <div className="an-detail-toggle" role="group" aria-label="How much detail">
      <button type="button" className={!full ? 'is-on' : ''} aria-pressed={!full} onClick={() => setFull(false)}>Simple</button>
      <button type="button" className={full ? 'is-on' : ''} aria-pressed={full} onClick={() => setFull(true)}>All details</button>
    </div>
  )
}

/**
 * Meta ads — plain words (the Performance team's Ad campaigns → Meta ads page): each Meta campaign for the period with Ads Manager's figures (from the Marketing API,
 * backend/lib/sales/meta-ads.js) beside the website's own visits, sign-ups and orders for it. A plain-words
 * summary, the best campaign and the ones spending without orders come first; the table is simple by
 * default (All details shows every Ads Manager figure). A campaign opens to its ads.
 */
export function MetaAdsPanelFriendly({ period }) {
  const [state, setState] = useState({ data: null, error: '', loading: true })
  const [open, setOpen] = useState(() => new Set())
  const [full, setFull] = useState(false)
  const load = useCallback((refresh = false) => {
    setState((s) => ({ ...s, loading: true, error: '' }))
    staffJson(`/api/admin/analyst/meta-ads?from=${period.from}&to=${period.to}${refresh ? '&refresh=1' : ''}`)
      .then((data) => setState({ data, error: '', loading: false }))
      .catch((err) => setState((s) => ({ ...s, error: err.message || 'Could not reach Meta.', loading: false })))
  }, [period.from, period.to])
  useEffect(() => { load() }, [load])
  const d = state.data
  const toggle = (id) => setOpen((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n })
  const money2 = (n) => inr(n, 2)
  const pctOf = (n) => (n == null ? '—' : `${Number(n).toFixed(2)}%`)
  // Columns: `simple` ones show by default; All details shows every one.
  const COLS = [
    { label: 'Status', simple: true, v: (r) => <StatusChip status={r.status} active={r.active ?? r.status === 'Active'} /> },
    { label: 'Goal', v: (r) => r.goal ?? '' },
    { label: 'Spent', simple: true, num: true, v: (r) => money2(r.spend) },
    { label: 'Reach', simple: true, num: true, v: (r) => count(r.reach), tip: 'Different people who saw the ad' },
    { label: 'Impressions', num: true, v: (r) => count(r.impressions) },
    { label: 'Link clicks', num: true, v: (r) => count(r.linkClicks) },
    { label: 'Opened the website', simple: true, num: true, v: (r) => count(r.landingPageViews), tip: 'Landing page views: clicks where the site finished opening' },
    { label: 'Cost / page view', num: true, v: (r) => money2(r.costPerLandingPageView) },
    { label: 'CTR', num: true, v: (r) => pctOf(r.ctr) },
    { label: 'CPC', num: true, v: (r) => money2(r.cpc) },
    { label: 'CPM', num: true, v: (r) => money2(r.cpm) },
    { label: 'Website visits', num: true, v: (r) => count(r.site.visits) },
    { label: 'Sign-ups', simple: true, num: true, v: (r) => count(r.site.leads) },
    { label: 'Orders', simple: true, num: true, v: (r) => <strong>{count(r.site.orders)}</strong> },
    { label: 'Revenue', simple: true, num: true, v: (r) => inr(r.site.revenue) },
    { label: 'Cost / order', simple: true, num: true, v: (r) => (r.costPerOrder == null ? '—' : money2(r.costPerOrder)) },
    { label: 'Return', simple: true, num: true, v: (r) => <Return roas={r.roas} orders={r.site.orders} spend={r.spend} />, tip: 'ROAS: revenue ÷ money spent' },
  ]
  const cols = COLS.filter((c) => full || c.simple)
  return (
    <Panel title="Meta ads — live from Ads Manager" wide
      note="Meta's own figures for these dates, next to the real paid orders our website got from the same ads. Tap a campaign to see its ads.">
      {!d && state.loading && <p className="wh-empty">Loading from Meta…</p>}
      {state.error && <p className="wh-error">{state.error}</p>}
      {d && !d.connected && (
        <p className="wh-empty">Not connected to Meta yet. Add a Meta system user token with <strong>ads_read</strong> on ad account {d.account} as the secret <code>META_ADS_TOKEN</code>.</p>
      )}
      {d?.connected && (
        <>
          <AdsVerdict platform="Meta ads" totals={{ spend: d.totals.spend, orders: d.totals.orders, revenue: d.totals.revenue, roas: d.totals.roas }} />
          <section className="an-stats an-meta-stats">
            <Tile hero label="Spent on Meta" value={inr(d.totals.spend)} note={`${count(d.campaigns.length)} campaign${d.campaigns.length === 1 ? '' : 's'}`} icon="print" />
            <Tile label="Opened the website" value={count(d.totals.landingPageViews)} note={`${money2(d.totals.costPerLandingPageView)} each`} icon="users" />
            <Tile label="Paid orders" value={count(d.totals.orders)} note={d.totals.costPerOrder == null ? 'No orders from these ads yet' : `${money2(d.totals.costPerOrder)} per order`} icon="orders" />
            <Tile label="Sales from the ads" value={inr(d.totals.revenue)} note="Real paid orders on the website" icon="reports" />
            <Tile label="Return" value={d.totals.roas == null ? '—' : `${d.totals.roas}×`} note={roasTone(d.totals.roas, d.totals.orders).word} icon="reports" alert={d.totals.spend > 0 && (d.totals.roas ?? 0) < 1} />
          </section>
          <AdsHighlights rows={d.campaigns} />
          <div className="an-ads-bar">
            <DetailToggle full={full} setFull={setFull} />
            <Glossary which="meta" />
          </div>
          {d.campaigns.length ? (
            <ScrollX className="an-table-wrap">
              <table className="an-table an-meta-table">
                <thead><tr><th>Campaign</th>{cols.map((c) => <th key={c.label} className={c.num ? 'is-num' : ''} title={c.tip}>{c.label}</th>)}</tr></thead>
                <tbody>
                  {d.campaigns.map((c) => (
                    <Fragment key={c.id}>
                      <tr className="an-meta-campaign" onClick={() => toggle(c.id)}>
                        <td data-label="Campaign">
                          <button type="button" className="an-meta-toggle" aria-expanded={open.has(c.id)}>{open.has(c.id) ? '▾' : '▸'}</button>
                          <strong>{c.name}</strong>
                          <span className="an-meta-id">{c.ads.length} ad{c.ads.length === 1 ? '' : 's'}{c.budget ? ` · budget ${inr(c.budget.amount)}/${c.budget.per}` : ''}{full ? ` · ID ${c.id}` : ''}</span>
                        </td>
                        {cols.map((col) => <td key={col.label} className={col.num ? 'is-num' : ''} data-label={col.label}>{col.v(c)}</td>)}
                      </tr>
                      {open.has(c.id) && c.ads.map((a) => (
                        <tr key={a.id} className="an-meta-ad">
                          <td data-label="Ad"><span className="an-meta-adname">{a.name}</span><span className="an-meta-id">{a.adSet}{full ? ` · ID ${a.id}` : ''}</span></td>
                          {cols.map((col) => <td key={col.label} className={col.num ? 'is-num' : ''} data-label={col.label}>{col.v(a)}</td>)}
                        </tr>
                      ))}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </ScrollX>
          ) : <p className="wh-empty">No Meta campaigns ran in this period.</p>}
          <p className="wh-muted wh-small an-meta-foot">
            Updated {new Date(d.fetchedAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })} · Meta's figures can change for up to 3 days.
            {' '}<button type="button" className="wh-btn wh-btn--outline wh-btn--small" disabled={state.loading} onClick={() => load(true)}>{state.loading ? 'Refreshing…' : 'Refresh from Meta'}</button>
          </p>
        </>
      )}
    </Panel>
  )
}

/**
 * Google Ads — live: each Google Ads campaign (through Sales Daddy, backend/lib/sales/google-ads.js) beside
 * the website's own visits, sign-ups and orders from it. Google's figures cover the last N days up to today.
 */
export function GoogleAdsPanelFriendly({ period }) {
  const [state, setState] = useState({ data: null, error: '', loading: true })
  const [full, setFull] = useState(false)
  const load = useCallback((refresh = false) => {
    setState((s) => ({ ...s, loading: true, error: '' }))
    staffJson(`/api/admin/analyst/google-ads?from=${period.from}&to=${period.to}${refresh ? '&refresh=1' : ''}`)
      .then((data) => setState({ data, error: '', loading: false }))
      .catch((err) => setState((s) => ({ ...s, error: err.message || 'Could not reach Google Ads.', loading: false })))
  }, [period.from, period.to])
  useEffect(() => { load() }, [load])
  const d = state.data
  const money2 = (n) => inr(n, 2)
  const site = [
    { label: 'Website visits', value: (r) => count(r.site.visits), num: true },
    { label: 'Sign-ups', simple: true, value: (r) => count(r.site.leads), num: true },
    { label: 'Orders', simple: true, value: (r) => <strong>{count(r.site.orders)}</strong>, num: true },
    { label: 'Revenue', simple: true, value: (r) => inr(r.site.revenue), num: true },
  ]
  // `simple` columns show by default; All details shows every one.
  const all = [
    { label: 'Campaign', value: (r) => (r.untagged
      ? <span className="an-meta-adname">{r.name}</span>
      : <><strong>{r.name}</strong><span className="an-meta-id">{r.type ? r.type : ''}{r.dailyBudget ? ` · budget ${inr(r.dailyBudget)}/day` : ''}{full ? ` · ID ${r.id}` : ''}</span></>), simple: true },
    { label: 'Type', value: (r) => r.type ?? '' },
    { label: 'Status', simple: true, value: (r) => (r.untagged ? '' : <StatusChip status={r.status} active={/^(active|enabled|eligible)/i.test(r.status || '')} />) },
    { label: 'Spent', simple: true, value: (r) => (r.untagged ? '' : money2(r.spend)), num: true },
    { label: 'Impressions', value: (r) => (r.untagged ? '' : count(r.impressions)), num: true },
    { label: 'Clicks', simple: true, value: (r) => (r.untagged ? '' : count(r.clicks)), num: true },
    { label: 'CTR', value: (r) => (r.ctr == null ? (r.untagged ? '' : '—') : `${Number(r.ctr).toFixed(2)}%`), num: true },
    { label: 'CPC', value: (r) => (r.untagged ? '' : money2(r.cpc)), num: true },
    { label: 'Google conversions', value: (r) => (r.untagged ? '' : count(r.conversions)), num: true },
    ...site,
    { label: 'Cost / order', simple: true, value: (r) => (r.costPerOrder == null ? (r.untagged ? '' : '—') : money2(r.costPerOrder)), num: true },
    { label: 'Return', simple: true, value: (r) => (r.untagged ? '' : <Return roas={r.roas} orders={r.site.orders} spend={r.spend} />), num: true },
  ]
  const cols = all.filter((c) => full || c.simple)
  return (
    <Panel title="Google Ads — live from Google" wide
      note={d?.connected ? `Google's figures are for the last ${d.days} day${d.days === 1 ? '' : 's'} up to today; the website's are for the period chosen above. Google's own conversion count appears once the Purchase conversion tag reports.` : 'Straight from Google Ads, next to what the website recorded from the same campaign.'}>
      {!d && state.loading && <p className="wh-empty">Loading from Google Ads…</p>}
      {state.error && <p className="wh-error">{state.error}</p>}
      {d && !d.connected && (
        <p className="wh-empty">Not connected yet. In Sales Daddy → Settings → Integrations → AI Assistants, create a read-only token with Marketing &amp; ads and save it as the secret <code>SALESDADDY_MCP_TOKEN</code>.</p>
      )}
      {d?.connected && (
        <>
          <AdsVerdict platform={`Google Ads (last ${d.days} days)`} totals={{ spend: d.totals.spend, orders: d.totals.orders, revenue: d.totals.revenue, roas: d.totals.roas }} />
          <section className="an-stats an-meta-stats">
            <Tile hero label="Spent on Google" value={inr(d.totals.spend)} note={`${count(d.campaigns.length)} campaign${d.campaigns.length === 1 ? '' : 's'} · last ${d.days} days`} icon="print" />
            <Tile label="Clicks" value={count(d.totals.clicks)} note={`${money2(d.totals.cpc)} each`} icon="users" />
            <Tile label="Website visits" value={count(d.totals.visits)} note="Google Ads visits the website counted" icon="reports" />
            <Tile label="Paid orders" value={count(d.totals.orders)} note={d.totals.costPerOrder == null ? 'No orders from Google Ads yet' : `${money2(d.totals.costPerOrder)} per order`} icon="orders" />
            <Tile label="Return" value={d.totals.roas == null ? '—' : `${d.totals.roas}×`} note={`${roasTone(d.totals.roas, d.totals.orders).word} · ${inr(d.totals.revenue)} sales`} icon="reports" alert={d.totals.spend > 0 && (d.totals.roas ?? 0) < 1} />
          </section>
          <AdsHighlights rows={d.campaigns} />
          <div className="an-ads-bar">
            <DetailToggle full={full} setFull={setFull} />
            <Glossary which="google" />
          </div>
          <Table cols={cols} rows={[...d.campaigns, ...(d.untagged ? [d.untagged] : []), ...(d.free ? [d.free] : [])]} rowClass={(r) => (r.untagged ? 'an-meta-ad' : 'an-meta-campaign')}
            empty="No Google Ads campaigns ran in this period." />
          <p className="wh-muted wh-small an-meta-foot">
            {d.account ? `Account ${String(d.account).replace(/(\d{3})(\d{3})(\d{4})/, '$1-$2-$3')} · ` : ''}Updated {new Date(d.fetchedAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}.
            {' '}<button type="button" className="wh-btn wh-btn--outline wh-btn--small" disabled={state.loading} onClick={() => load(true)}>{state.loading ? 'Refreshing…' : 'Refresh from Google'}</button>
          </p>
        </>
      )}
    </Panel>
  )
}

function CampaignsTab({ data, period, onAdd, say, onAuthError }) {
  const c = data.campaigns
  // Cost per lead / order and ROAS over the campaigns that have spend entered.
  const totals = c.byCampaign.filter((r) => r.spend > 0).reduce((a, r) => ({ leads: a.leads + r.leads, orders: a.orders + r.orders, revenue: a.revenue + r.revenue }), { leads: 0, orders: 0, revenue: 0 })
  const adCols = [
    { label: 'Ad', value: (r) => <strong>{r.ad}</strong> },
    { label: 'Campaign', value: (r) => r.campaign },
    { label: 'Spend', value: (r) => inr(r.spend), num: true },
    { label: 'Orders', value: (r) => count(r.orders), num: true },
    { label: 'Cost per order', value: (r) => (r.costPerOrder == null ? 'No orders' : inr(r.costPerOrder)), num: true },
  ]
  return (
    <>
      {/* Overall: every channel side by side (the same report as Ad campaigns). */}
      <ChannelTable rq={`from=${period.from}&to=${period.to}`} range={period} say={say} onAuthError={onAuthError} />
      <div className="an-grid"><MetaAdsPanel period={period} /><GoogleAdsPanel period={period} /></div>
      <h2 className="an-section-title">Spend entered by hand</h2>
      <section className="an-stats">
        <Tile hero label="Ad spend" value={inr(c.totalSpend)} note="Entered under Settings" icon="print" />
        <Tile label="Cost per lead" value={c.totalSpend && totals.leads ? inr(c.totalSpend / totals.leads) : '—'} note={`${count(totals.leads)} leads from campaigns with spend`} icon="users" />
        <Tile label="Cost per order" value={c.totalSpend && totals.orders ? inr(c.totalSpend / totals.orders) : '—'} note={`${count(totals.orders)} orders from campaigns with spend`} icon="orders" />
        <Tile label="ROAS" value={c.totalSpend ? `${(totals.revenue / c.totalSpend).toFixed(2)}×` : '—'} note="Revenue ÷ spend · above 1 earns more than it costs" icon="reports" />
      </section>
      <div className="an-grid">
        <Panel title="By campaign" note="Leads and paid orders are matched to ad spend by the campaign name in the ad's link (utm_campaign). Judge a campaign on cost per order." wide>
          <Table cols={[
            { label: 'Campaign', value: (r) => <strong>{r.campaign}</strong> },
            { label: 'Platform', value: (r) => (r.platform ? r.platform[0].toUpperCase() + r.platform.slice(1) : '—') },
            { label: 'Spend', value: (r) => inr(r.spend), num: true },
            { label: 'Leads', value: (r) => count(r.leads), num: true },
            { label: 'Cost / lead', value: (r) => (r.costPerLead == null ? '—' : inr(r.costPerLead)), num: true },
            { label: 'Orders', value: (r) => count(r.orders), num: true },
            { label: 'Cost / order', value: (r) => (r.costPerOrder == null ? '—' : inr(r.costPerOrder)), num: true },
            { label: 'Revenue', value: (r) => inr(r.revenue), num: true },
            { label: 'ROAS', value: (r) => (r.roas == null ? '—' : `${r.roas}×`), num: true },
          ]} rows={c.byCampaign} empty="No campaign leads, orders or ad spend in this period." />
          <button type="button" className="wh-btn wh-btn--outline wh-btn--small an-add" onClick={onAdd}>Enter ad spend</button>
        </Panel>
        <Panel title="Best ads" note="Lowest cost per order (ads with spend and at least one order).">
          <Table cols={adCols} rows={c.bestAds} empty="Needs ad spend entered per ad, and orders from those ads." />
        </Panel>
        <Panel title="Worst ads" note="Highest cost per order; ads with spend and no orders come first.">
          <Table cols={adCols} rows={c.worstAds} empty="Needs ad spend entered per ad." />
        </Panel>
      </div>
    </>
  )
}

function DeliveryTab({ data }) {
  const d = data.delivery
  const loc = data.leads.byLocation
  return (
    <>
      <section className="an-stats">
        <Tile hero label="Average delivery days" value={d.avgDeliveryDays == null ? '—' : `${d.avgDeliveryDays} days`} note="Payment to delivery, delivered in this period" icon="delivered" />
        <Tile label="Orders pending dispatch" value={count(d.pendingDispatch.total)} note="Paid, not yet shipped (now)" alert={d.pendingDispatch.total > 0} icon="truck" />
      </section>
      <div className="an-grid">
        <Panel title="Location-wise sales" note="Paid orders in this period, by delivery city." wide>
          <Bars rows={d.byCity} value={(r) => r.revenue} format={inr} label={(r) => r.city} sub={(r) => `· ${r.state} · ${r.orders} orders`} />
        </Panel>
        <Panel title="Delivery days, by state">
          <Table cols={[
            { label: 'State', value: (r) => r.state },
            { label: 'Delivered', value: (r) => count(r.orders), num: true },
            { label: 'Avg days', value: (r) => r.days, num: true },
          ]} rows={d.byState} empty="No deliveries in this period." />
        </Panel>
        <Panel title="Delivery days, by courier">
          <Table cols={[
            { label: 'Courier', value: (r) => r.courier.replace(/_/g, ' ') },
            { label: 'Delivered', value: (r) => count(r.orders), num: true },
            { label: 'Avg days', value: (r) => r.days, num: true },
          ]} rows={d.byCourier} empty="No deliveries in this period." />
        </Panel>
        <Panel title="Waiting longest for dispatch">
          <Table cols={[
            { label: 'Order', value: (r) => <span className="wh-mono">{r.order}</span> },
            { label: 'Customer', value: (r) => r.customer },
            { label: 'City', value: (r) => r.city || '—' },
            { label: 'Paid', value: (r) => when(r.placedAt) },
          ]} rows={d.pendingDispatch.oldest} empty="Nothing waiting." />
        </Panel>
        <Panel title="Open leads by location" note="Expo QR leads by the place they gave; open = no paid order yet. Website sign-ups do not ask for a city yet.">
          <Table cols={[
            { label: 'Location', value: (r) => r.location },
            { label: 'Leads', value: (r) => count(r.leads), num: true },
            { label: 'Open', value: (r) => count(r.open), num: true },
          ]} rows={loc} empty="No expo leads in this period." />
        </Panel>
      </div>
    </>
  )
}

/** Contest entries per day: one bar per day, hover / focus for website vs WhatsApp. */
function EntryDays({ days }) {
  const [hover, setHover] = useState(null)
  const max = Math.max(1, ...days.map((d) => d.entries))
  const ticks = [0, Math.round(max / 2), max]
  return (
    <figure className="wh-chart an-trend">
      <div className="wh-chart-plot" onMouseLeave={() => setHover(null)}>
        <div className="wh-chart-axis" aria-hidden="true">{ticks.slice().reverse().map((t, i) => <span key={i}>{count(t)}</span>)}</div>
        <div className="wh-chart-bars" style={{ '--n': days.length }}>
          {ticks.map((t, i) => <span key={'g' + i} className="wh-chart-grid" style={{ bottom: `${(t / max) * 100}%` }} />)}
          {days.map((d, i) => (
            <button key={d.day} type="button" className="wh-chart-hit" onMouseEnter={() => setHover(i)} onFocus={() => setHover(i)}
              aria-label={`${dayFmt(d.day)}: ${d.entries} entries (${d.website} website, ${d.whatsapp} WhatsApp)`}>
              <span className="wh-chart-bar" style={{ height: `${(d.entries / max) * 100}%`, background: BAR, opacity: hover === null || hover === i ? 1 : 0.55 }} />
            </button>
          ))}
          {hover !== null && (
            <div className="wh-chart-tip" style={{ left: `${((hover + 0.5) / days.length) * 100}%` }} role="status">
              <strong>{dayFmt(days[hover].day)}</strong>
              <span>{days[hover].entries} entries · {days[hover].website} website · {days[hover].whatsapp} WhatsApp</span>
            </div>
          )}
        </div>
      </div>
      {days.length > 1 && (
        <figcaption className="an-trend-x"><span>{dayFmt(days[0].day)}</span><span>{dayFmt(days[days.length - 1].day)}</span></figcaption>
      )}
    </figure>
  )
}

/** Every real entry of the period, newest first, with a search and a CSV of what is shown. */
function EntryList({ list }) {
  const [q, setQ] = useState('')
  const rows = list.filter((e) => !q || `${e.name || ''} ${e.phone || ''} ${e.coupon || ''} ${e.shop || ''} ${e.area || ''} ${e.district || ''} ${e.slogan || ''}`
    .toLowerCase().includes(q.trim().toLowerCase()))
  function download() {
    const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`
    const csv = [['Entered', 'Name', 'Mobile', 'Email', 'Coupon', 'Slogan', 'Pack', 'Shop', 'Area', 'District', 'Region', 'PIN', 'Entered on', 'Marketing consent', 'Also bought on the website'],
      ...rows.map((e) => [when(e.at), e.name, e.phone, e.email, e.coupon, e.slogan, e.pack, e.shop, e.area, e.district, e.region, e.pincode,
        e.source === 'whatsapp' ? 'WhatsApp' : 'Website', e.consent ? 'Yes' : 'No', e.boughtOnline ? 'Yes' : 'No'])]
      .map((r) => r.map(cell).join(',')).join('\r\n')
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv' }))
    a.download = 'contest-entries.csv'
    document.body.appendChild(a); a.click(); a.remove()
  }
  return (
    <Panel title="Entries — one by one" note="Newest first. “Bought online” means the same mobile has a paid order on this website." wide>
      <div className="an-leadbar">
        <span className="wh-muted wh-small">{count(rows.length)} of {count(list.length)}</span>
        <div className="an-leadtools">
          <input className="an-search" type="search" placeholder="Search name, mobile, coupon, shop…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search entries" />
          <button type="button" className="wh-btn wh-btn--outline wh-btn--small" onClick={download} disabled={!rows.length}>Download CSV</button>
        </div>
      </div>
      <Table cols={[
        { label: 'Date', value: (e) => <span className="an-nowrap">{when(e.at)}</span> },
        { label: 'Entrant', value: (e) => <><strong>{e.name || '—'}</strong>{e.phone && <a className="an-sub" href={`tel:${String(e.phone).replace(/[^\d+]/g, '')}`}>{e.phone}</a>}</> },
        { label: 'Coupon · pack', value: (e) => <><span className="wh-mono">{e.coupon || '—'}</span><span className="an-sub">{e.pack}</span></> },
        { label: 'Bought at', value: (e) => <span className="an-detail">{e.shop || '—'}{(e.area || e.district) && <span className="an-sub">{[e.area, e.district].filter(Boolean).join(', ')}</span>}</span> },
        { label: 'Slogan', value: (e) => <span className="an-detail">{e.slogan || '—'}</span> },
        { label: 'Via', value: (e) => <span className={`an-kind is-${e.source === 'whatsapp' ? 'whatsapp' : 'signup'}`}>{e.source === 'whatsapp' ? 'WhatsApp' : 'Website'}</span> },
        { label: 'Bought online', value: (e) => (e.boughtOnline ? <span className="an-status is-green"><i />Yes</span> : <span className="wh-muted">No</span>) },
      ]} rows={rows.slice(0, 300)} empty={list.length ? 'No entries match.' : 'No contest entries in this period.'} />
      {rows.length > 300 && <p className="wh-muted wh-small">Showing the newest 300 of {rows.length}. Download the CSV for all of them.</p>}
    </Panel>
  )
}

function ContestTab({ contest, error }) {
  if (error) return <p className="wh-empty">{error}</p>
  if (!contest) return <p className="wh-empty">Loading the contest entries…</p>
  const t = contest.totals
  const c = contest.coupons
  const b = contest.buyers
  return (
    <>
      <section className="an-stats">
        <Tile hero label="Contest entries" value={count(t.entries)} delta={t.changePercent} note={`${t.perDay} a day · ${count(t.people)} people`} icon="users" />
        <Tile label="Website / WhatsApp" value={`${count(t.website)} / ${count(t.whatsapp)}`} note="Where the coupon was entered" icon="orders" />
        <Tile label="Coupons used" value={count(c.used)} note={`of ${count(c.printed)} printed (${c.usedPercent ?? 0}%) · all time`} icon="box" />
        <Tile label="Also bought online" value={count(b.boughtOnline)} note={`of ${count(b.entrants)} entrants (${pct(b.percent)}) have a paid website order · ${inr(b.revenue)}`} icon="reports" />
        <Tile label="Marketing consent" value={pct(t.consentPercent)} note={`${count(t.consent)} said yes to offers`} icon="check" />
      </section>
      <div className="an-grid">
        <Panel title="Entries per day" note="Demo and test entries are left out." wide>
          <EntryDays days={contest.perDay} />
        </Panel>
        <Panel title="By pack size">
          <Bars rows={contest.byPack} value={(r) => r.n} label={(r) => r.label} sub={(r) => (t.entries ? `· ${Math.round((r.n / t.entries) * 100)}%` : '')} empty="No entries in this period." />
        </Panel>
        <Panel title="By region">
          <Bars rows={contest.byRegion} value={(r) => r.n} label={(r) => r.label} empty="No entries in this period." />
        </Panel>
        <Panel title="Top districts">
          <Bars rows={contest.byDistrict} value={(r) => r.n} label={(r) => r.label} empty="No districts given in this period." />
        </Panel>
        <Panel title="Top shops" note="The shop each entrant bought the pack from.">
          <Table cols={[
            { label: 'Shop', value: (r) => <strong>{r.shop}</strong> },
            { label: 'Place', value: (r) => r.place || '—' },
            { label: 'Entries', value: (r) => count(r.entries), num: true },
          ]} rows={contest.topShops} empty="No shops given in this period." />
        </Panel>
        <EntryList list={contest.list || []} />
      </div>
    </>
  )
}

function SettingsTab({ settings, period, say, onAuthError, reload }) {
  const [busy, setBusy] = useState(false)
  const [target, setTarget] = useState(settings.kgPerMonth ?? '')
  const [form, setForm] = useState({ spentOn: today(), platform: 'meta', campaign: '', ad: '', amount: '' })
  const [confirm, setConfirm] = useState(null)
  const run = async (fn, ok) => {
    setBusy(true)
    try { await fn(); if (ok) say(ok); reload() } catch (err) { if (!onAuthError(err)) say(err.message, 'error') } finally { setBusy(false) }
  }
  return (
    <div className="an-grid">
      <Panel title="Enter ad spend" note="What was spent on Meta / Google ads. Use the same campaign (and ad) name as in the ad's link — utm_campaign / utm_content — so leads and orders match it." wide>
        <form className="an-form" onSubmit={(e) => { e.preventDefault(); run(() => staffJson('/api/admin/analyst/ad-spend', { method: 'POST', body: JSON.stringify(form) }), 'Ad spend saved.').then(() => setForm((f) => ({ ...f, ad: '', amount: '' }))) }}>
          <label className="wh-field"><span>Date</span><input className="wh-input" type="date" required value={form.spentOn} max={today()} onChange={(e) => setForm({ ...form, spentOn: e.target.value })} /></label>
          <label className="wh-field"><span>Platform</span>
            <span className="wh-select"><select value={form.platform} onChange={(e) => setForm({ ...form, platform: e.target.value })}>
              <option value="meta">Meta (Facebook / Instagram)</option><option value="google">Google Ads</option><option value="other">Other</option>
            </select></span></label>
          <label className="wh-field"><span>Campaign</span><input className="wh-input" required maxLength={200} value={form.campaign} onChange={(e) => setForm({ ...form, campaign: e.target.value })} placeholder="e.g. Diwali Reels" /></label>
          <label className="wh-field"><span>Ad (optional)</span><input className="wh-input" maxLength={200} value={form.ad} onChange={(e) => setForm({ ...form, ad: e.target.value })} placeholder="e.g. Reel 3" /></label>
          <label className="wh-field"><span>Amount (₹)</span><input className="wh-input" type="number" required min="1" step="0.01" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} /></label>
          <button className="wh-btn wh-btn--primary" type="submit" disabled={busy}>Save</button>
        </form>
        <Table cols={[
          { label: 'Date', value: (r) => dayFmt(r.spentOn) },
          { label: 'Platform', value: (r) => r.platform },
          { label: 'Campaign', value: (r) => r.campaign },
          { label: 'Ad', value: (r) => r.ad || '—' },
          { label: 'Amount', value: (r) => inr(r.amount, 2), num: true },
          { label: '', value: (r) => <button type="button" className="wh-link-btn wh-small" onClick={() => setConfirm(r)}>Delete</button> },
        ]} rows={settings.adSpend} empty={`No ad spend entered for ${dayFmt(period.from)} – ${dayFmt(period.to)}.`} />
      </Panel>
      <Panel title="Monthly kg target" note="Kg sold this month is measured against this.">
        <form className="an-form an-form--row" onSubmit={(e) => { e.preventDefault(); run(() => staffJson('/api/admin/analyst/target', { method: 'PUT', body: JSON.stringify({ kgPerMonth: Number(target) || 0 }) }), 'Target saved.') }}>
          <label className="wh-field"><span>Kg per month</span><input className="wh-input" type="number" min="0" step="1" value={target} onChange={(e) => setTarget(e.target.value)} /></label>
          <button className="wh-btn wh-btn--primary" type="submit" disabled={busy}>Save</button>
        </form>
      </Panel>
      <Panel title="Rice type of each product" note="Sales split Raw / Idli / Boiled by this. A change applies to past orders too.">
        <Table cols={[
          { label: 'Product', value: (r) => <>{r.name}{!r.active && <span className="wh-muted"> (not sold)</span>}</> },
          { label: 'Rice type', value: (r) => (
            <span className="wh-select"><select aria-label={`Rice type of ${r.name}`} value={r.riceType} disabled={busy}
              onChange={(e) => run(() => staffJson('/api/admin/analyst/rice-type', { method: 'PUT', body: JSON.stringify({ slug: r.slug, riceType: e.target.value }) }), `${r.name}: ${RICE[e.target.value]}.`)}>
              {Object.entries(RICE).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select></span>
          ) },
        ]} rows={settings.products} />
      </Panel>
      {confirm && (
        <Confirm title="Delete this ad spend?" body={`${confirm.campaign}${confirm.ad ? ' · ' + confirm.ad : ''} — ${inr(confirm.amount, 2)} on ${dayFmt(confirm.spentOn)}`}
          confirmLabel="Delete" danger busy={busy} onCancel={() => setConfirm(null)}
          onConfirm={() => run(() => staffJson(`/api/admin/analyst/ad-spend/${confirm.id}`, { method: 'DELETE' }), 'Deleted.').then(() => setConfirm(null))} />
      )}
    </div>
  )
}

/* ------------------------------------------------------------------ page */

export default function AnalystView({ say, onAuthError, name = '' }) {
  const firstName = String(name || '').trim().split(/\s+/)[0]
  const [tab, setTab] = useState('overview')
  const [range, setRange] = useState('month')
  const [period, setPeriod] = useState(() => preset('month'))
  const [rice, setRice] = useState('')
  const [data, setData] = useState(null)
  const [settings, setSettings] = useState(null)
  const [contest, setContest] = useState({ data: null, error: null })
  const [tick, setTick] = useState(0)
  const reload = useCallback(() => setTick((t) => t + 1), [])

  const qs = useMemo(() => `from=${period.from}&to=${period.to}${rice ? `&rice=${rice}` : ''}`, [period, rice])
  useEffect(() => {
    let live = true
    setData(null)
    staffJson(`/api/admin/analyst?${qs}`)
      .then((d) => live && setData(d))
      .catch((err) => { if (live && !onAuthError(err)) say(err.message, 'error') })
    return () => { live = false }
  }, [qs, tick, say, onAuthError])
  useEffect(() => {
    if (tab !== 'settings') return undefined
    let live = true
    staffJson(`/api/admin/analyst/settings?from=${period.from}&to=${period.to}`)
      .then((d) => live && setSettings(d))
      .catch((err) => { if (live && !onAuthError(err)) say(err.message, 'error') })
    return () => { live = false }
  }, [tab, period, tick, say, onAuthError])
  // The contest is read from the coupon site only when its tab is open.
  useEffect(() => {
    if (tab !== 'contest') return undefined
    let live = true
    setContest({ data: null, error: null })
    staffJson(`/api/admin/contest?from=${period.from}&to=${period.to}`)
      .then((d) => live && setContest({ data: d, error: null }))
      .catch((err) => { if (live && !onAuthError(err)) setContest({ data: null, error: err.message }) })
    return () => { live = false }
  }, [tab, period, tick, onAuthError])

  const choose = (key) => { setRange(key); if (key !== 'custom') setPeriod(preset(key)) }

  return (
    <div className="an-page">
      <header className="an-head">
        <div>
          <h1 className="an-hello">{greeting()}{firstName ? `, ${firstName}` : ''}</h1>
          <p className="an-sub">Sales, leads, campaigns, delivery and the slogan contest for {dayFmt(period.from)} – {dayFmt(period.to)}{rice ? ` · ${RICE[rice]} rice` : ''}.</p>
        </div>
        <div className="an-controls">
          <div className="an-pills" role="group" aria-label="Period">
            {[['today', 'Today'], ['yesterday', 'Yesterday'], ['week', 'This week'], ['month', 'This month'], ['30', '30 days'], ['custom', 'Custom']].map(([k, l]) => (
              <button key={k} type="button" className={`an-pill${range === k ? ' is-active' : ''}`} aria-pressed={range === k} onClick={() => choose(k)}>{l}</button>
            ))}
          </div>
          <label className="an-rice">
            <span className="visually-hidden">Rice type</span>
            <select value={rice} onChange={(e) => setRice(e.target.value)}>
              <option value="">All rice</option><option value="raw">Raw</option><option value="idli">Idli</option><option value="boiled">Boiled</option>
            </select>
          </label>
        </div>
      </header>
      {range === 'custom' && (
        <div className="an-dates">
          <label className="wh-filter"><span>From</span><input className="wh-input" type="date" value={period.from} max={period.to} onChange={(e) => e.target.value && setPeriod((p) => ({ ...p, from: e.target.value }))} /></label>
          <label className="wh-filter"><span>To</span><input className="wh-input" type="date" value={period.to} min={period.from} max={today()} onChange={(e) => e.target.value && setPeriod((p) => ({ ...p, to: e.target.value }))} /></label>
        </div>
      )}

      <nav className="an-pills an-nav" aria-label="Analyst sections">
        {TABS.map((t) => (
          <button key={t.key} type="button" className={`an-pill${tab === t.key ? ' is-active' : ''}`} aria-pressed={tab === t.key} onClick={() => setTab(t.key)}>{t.label}</button>
        ))}
      </nav>

      {tab === 'settings'
        ? (settings ? <SettingsTab settings={settings} period={period} say={say} onAuthError={onAuthError} reload={reload} /> : <p className="wh-empty">Loading…</p>)
        : tab === 'contest' ? <ContestTab contest={contest.data} error={contest.error} />
        : !data ? <p className="wh-empty">Loading…</p>
          : tab === 'overview' ? <AnalystOverview data={data} go={setTab} periodLabel={`${dayFmt(period.from)} – ${dayFmt(period.to)}`} />
          : tab === 'ceo' ? <CeoReport ceo={data.ceo} />
            : tab === 'sales' ? <SalesTab data={data} rice={rice} />
              : tab === 'leads' ? <LeadsTab data={data} />
                : tab === 'campaigns' ? <CampaignsTab data={data} period={period} onAdd={() => setTab('settings')} say={say} onAuthError={onAuthError} />
                  : <DeliveryTab data={data} />}
    </div>
  )
}

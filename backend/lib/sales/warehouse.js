// The /warehouse page: paid orders with what to pack and where it goes.
//
// Deliberately price-free. The warehouse team sees packs, quantities, the
// customer's name, phone and delivery address, and payment status, but never
// a rupee figure: they do not need one to pack a bag.
import { query } from '../db.js'
import { httpError, str, parseTrackingRef, phoneKey } from './util.js'
import { PACK_DEALS } from './deals.js'
import { telecallerAttribution } from './telecallers.js'
import { isWaCampaign } from './wa-campaign.js'

// Status tabs, in the order the work happens. "To dispatch" also takes
// orders confirmed or packed from the office screens.
export const TABS = {
  to_dispatch: ['placed', 'confirmed', 'packed'],
  // The Dispatch page splits "to dispatch" into Ready and Packing.
  ready: ['placed', 'confirmed'],
  packing: ['packed'],
  dispatched: ['shipped'],
  delivered: ['delivered'],
  cancelled: ['cancelled', 'returned'],
  all: ['placed', 'confirmed', 'packed', 'shipped', 'delivered', 'cancelled', 'returned'],
}

// Cards arrive in pages as the list is scrolled.
const PAGE = 20
// The page asks for everything it has already loaded when it auto-refreshes.
const MAX_PAGE = 500

export const DATE = /^\d{4}-\d{2}-\d{2}$/
// India time, so "today" means the shop's today, not UTC's.
// An order that was never paid (failed / cancelled checkout) has no placed_at;
// it is dated by when the customer tried to check out.
const WHEN = 'coalesce(o.placed_at, o.created_at)'
const IST_DAY = `(${WHEN} at time zone 'Asia/Kolkata')::date`

/**
 * WHERE clause for every filter except the status tab, so the same filters
 * can drive the list, the tab counts and the packing summary.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** Order ids from a list or a comma-separated string: only well-formed ids, no repeats, at most 2000. */
export function chosenIds(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(',')
  return [...new Set(list.map((v) => String(v).trim()).filter((v) => UUID.test(v)))].slice(0, 2000)
}

export function filterSql(f, params) {
  const where = [`o.status <> 'pending_payment'`]
  const add = (value) => {
    params.push(value)
    return '$' + params.length
  }

  if (f.payment === 'paid') where.push(`o.payment_status = 'paid'`)
  else if (f.payment === 'refunded') where.push(`o.payment_status in ('refunded', 'partially_refunded')`)
  // Payment never went through (failed or abandoned), so the order was cancelled.
  else if (f.payment === 'failed') where.push(`o.payment_status in ('failed', 'pending')`)

  // Abandoned checkouts: the customer gave their details and pressed Pay, but never paid.
  if (f.abandoned === '1' || f.abandoned === true) where.push(`o.status = 'cancelled' and o.payment_status in ('failed', 'pending')`)

  // "Buy 2, save ₹50" (owner, 8 Dec 2026): orders that got the pack deal (deals.js). Checkout applies it to every
  // full set of bags of a deal pack from 4 Dec (the date invoice-model.js uses), so: a deal pack, at least one full
  // set of bags, placed from 4 Dec, and the bags stored at or below the deal price.
  if (String(f.pack) === 'deal') {
    const each = Object.entries(PACK_DEALS).map(([sku, d]) => {
      const s = add(sku), q = add(d.qty), off = add(d.offPaise)
      return `exists (select 1 from order_items x where x.order_id = o.id and upper(x.sku) = ${s}
        group by upper(x.sku) having sum(x.quantity) >= ${q}::int
          and min(x.unit_price_paise) * sum(x.quantity) < sum(x.line_total_paise) + floor(sum(x.quantity) / ${q}::int) * ${off}::int)`
    })
    where.push(`${WHEN} >= '2026-12-04T00:00:00+05:30'::timestamptz and (${each.join(' or ') || 'false'})`)
  }
  if (['5', '10', '26'].includes(String(f.pack))) {
    where.push(`exists (select 1 from order_items x where x.order_id = o.id and x.pack_kg = ${add(Number(f.pack))})`)
  }

  if (f.delivery === 'in_house') where.push(`o.delivery_method = 'in_house'`)
  else if (f.delivery === 'courier') where.push(`o.delivery_method = 'courier'`)

  if (f.state === 'tn') where.push(`lower(o.ship_state) in ('tamil nadu', 'tn')`)
  else if (f.state === 'other') where.push(`lower(o.ship_state) not in ('tamil nadu', 'tn')`)

  if (DATE.test(str(f.from))) where.push(`${IST_DAY} >= ${add(f.from)}::date`)
  if (DATE.test(str(f.to))) where.push(`${IST_DAY} <= ${add(f.to)}::date`)

  // Orders ticked on the page (the CSV of the selection): only these, by id.
  const ids = chosenIds(f.ids)
  if (ids.length) where.push(`o.id = any(${add(ids)}::uuid[])`)

  const q = str(f.q).slice(0, 100)
  if (q) {
    const ref = parseTrackingRef(q)
    if (ref?.orderNumber) where.push(`o.order_number = ${add(ref.orderNumber)}`)
    else if (ref?.shipmentId) where.push(`o.shipment_id = ${add(ref.shipmentId)}`)
    else {
      const like = add('%' + q + '%')
      const parts = [
        `o.order_number ilike ${like}`,
        `o.shipment_id ilike ${like}`,
        `o.contact_name ilike ${like}`,
        `o.shipping_address->>'city' ilike ${like}`,
        `o.shipping_address->>'pincode' ilike ${like}`,
        `exists (select 1 from order_items x where x.order_id = o.id and x.product_name ilike ${like})`,
      ]
      const digits = q.replace(/\D/g, '')
      if (digits.length >= 4) parts.push(`regexp_replace(o.contact_phone, '\\D', '', 'g') like ${add('%' + digits + '%')}`)
      where.push('(' + parts.join(' or ') + ')')
    }
  }
  return where
}

function shapeRow(r) {
  const a = r.shipping_address || {}
  const hoursWaiting = (Date.now() - new Date(r.placed_at).getTime()) / 3600000
  return {
    id: r.id,
    orderNumber: r.order_number,
    shipmentId: r.shipment_id,
    status: r.status,
    paymentStatus: r.payment_status,
    placedAt: r.placed_at,
    shippedAt: r.shipped_at,
    customer: { name: r.contact_name, phone: r.contact_phone },
    address: {
      line1: a.line1, line2: a.line2 || null, landmark: a.landmark || null,
      city: a.city, state: a.state, pincode: a.pincode,
    },
    items: r.items,
    packs: r.packs,
    totalKg: Number(r.total_kg),
    needsAttention: r.needs_attention,
    // 'in_house' = the customer chose delivery by our own team (delivery.js).
    deliveryMethod: r.delivery_method || 'courier',
    // A Spin & Win gift to pack with the order (e.g. a free 5 kg bag).
    giftNote: r.gift_note || null,
    // Shown as a red badge: waiting past the reminder times in jobs.js.
    overdue:
      r.status === 'placed' && hoursWaiting > 4 ? 'Waiting over 4 hours to confirm'
        : ['confirmed', 'packed'].includes(r.status) && hoursWaiting > 48 ? 'Not shipped 2 days after payment'
          : null,
  }
}

// The Platform filter (owner, 16 Dec 2026), two ways per platform, paid orders only:
//   <platform>           direct: the order was placed through that platform's link (channelKey() in attribution.js,
//                        which the Ad campaigns page counts by)
//   <platform>_customer  the buyer first came from that platform (their sign-up's source, else their first tagged
//                        order; a Meta lead-form lead is Meta, as on the Ad campaigns page), however they came back to order
const PAID_ORDER = `o.payment_status in ('paid', 'partially_refunded') and o.status not in ('cancelled', 'returned')`
const TEN = (c) => `right(regexp_replace(coalesce(${c}, ''), '[^0-9]', '', 'g'), 10)`
const direct = (match) => `${PAID_ORDER}
  and coalesce(o.traffic_campaign, '') !~* '\\{\\{|<(campaign|ad)[-_ ]?(name|id)>' and (${match})`
// Each buyer's first source, once per statement. `o.customer_id in (subquery)` was run again for every order row and
// held the database for minutes (18 Dec 2026), so the list filter uses ARRAY(subquery) (run once) and the counts below
// join this CTE once for all of their columns.
const CUSTOMER_SOURCES = `with bo as (
      select c.id as customer_id, mo.placed_at, mo.traffic_source, coalesce(nullif(${TEN('c.phone')}, ''), 'id:' || c.id::text) as pkey
        from customers c join orders mo on mo.customer_id = c.id
       where mo.status <> 'pending_payment' and exists (select 1 from order_items mi where mi.order_id = mo.id)
    ), cl as (
      -- one pass over the sign-ups and lead forms (a subquery per buyer re-read them for every buyer: minutes)
      select ${TEN('phone')} as p, (array_agg(source order by created_at))[1] as source from contest_leads group by 1
    ), lf as (
      select distinct ${TEN('mobile')} as p from lead_forms
    ), b as (
      select bo.pkey, coalesce(nullif(cl.source, 'direct'),
             case when lf.p is not null then 'meta_ads' end,
             (array_agg(bo.traffic_source order by (bo.traffic_source is not null and bo.traffic_source <> 'direct') desc, bo.placed_at asc nulls last))[1]) as source
        from bo left join cl on cl.p = bo.pkey left join lf on lf.p = bo.pkey
       group by bo.pkey, cl.source, lf.p
    )`
const customer = (match) => `${PAID_ORDER}
  and o.customer_id = any(array(
    ${CUSTOMER_SOURCES}
    select bo.customer_id from bo join b using (pkey) where ${match}))`
const GOOGLE = `in ('google_ads', 'google_shopping')`
const WHATSAPP = `in ('whatsapp', 'whatsapp_chat')`
const WA_CAMPAIGN = isWaCampaign()
const META_MATCH = (c) => `${c} ~ '^meta_ads' or ${c} in ('facebook', 'instagram')`
const PURCHASE_FILTERS = {
  whatsapp_campaign: WA_CAMPAIGN,
  meta: direct(`o.traffic_source like 'meta\\_ads%' or (o.traffic_source in ('facebook', 'instagram') and btrim(coalesce(o.traffic_campaign, '')) <> '')`),
  meta_customer: `${customer(META_MATCH('b.source'))} and not (${WA_CAMPAIGN})`,
  google: direct(`o.traffic_source ${GOOGLE}`),
  google_customer: `${customer(`b.source ${GOOGLE}`)} and not (${WA_CAMPAIGN})`,
  whatsapp: direct(`o.traffic_source ${WHATSAPP}`),
  whatsapp_customer: customer(`b.source ${WHATSAPP}`),
}

/**
 * One page of the list for the current tab and filters, plus a count for
 * every tab under the same filters (so the page knows when it has them all).
 * `limit`/`offset` page through; the CSV export passes a large limit.
 */
export async function listWarehouseOrders(f = {}, { maxLimit = MAX_PAGE, money = false, revenue = false } = {}) {
  const tab = TABS[f.tab] ? f.tab : 'to_dispatch'
  const sort = f.sort === 'newest' ? 'desc' : 'asc'
  const limit = Math.min(Math.max(Number(f.limit) || PAGE, 1), maxLimit)
  const offset = Math.max(Number(f.offset) || 0, 0)

  const params = []
  const where = filterSql(f, params)

  let platformCounts = null
  if (f.telecallers === '1') {
    const base = where.join(' and ')
    // The "customer" columns read each buyer's source from one shared CTE (cs), not one subquery per column.
    const byCs = (match) => `${PAID_ORDER} and (${match})`
    const countFilters = {
      ...PURCHASE_FILTERS,
      meta_customer: `${byCs(META_MATCH('cs.source'))} and not (${WA_CAMPAIGN})`,
      google_customer: `${byCs(`cs.source ${GOOGLE}`)} and not (${WA_CAMPAIGN})`,
      whatsapp_customer: byCs(`cs.source ${WHATSAPP}`),
    }
    const cols = Object.entries(countFilters).map(([k, sql]) => `count(*) filter (where ${sql})::int as ${k}`)
    ;({ rows: [platformCounts] } = await query(
      `${CUSTOMER_SOURCES}, cs as (select distinct bo.customer_id, b.source from bo join b using (pkey))
       select ${cols.join(', ')} from orders o left join cs on cs.customer_id = o.customer_id where ${base}`, params))
  }
  if (Object.hasOwn(PURCHASE_FILTERS, str(f.purchase))) where.push(PURCHASE_FILTERS[f.purchase])

  // Telecaller filter, badges and summary (telecallers.js). Without it the list still works.
  const wanted = str(f.telecaller)
  let tc = null
  if (wanted || f.telecallers === '1') {
    try {
      tc = await telecallerAttribution()
    } catch (err) {
      if (wanted) throw err
      console.error('[telecallers]', err.message)
    }
  }
  let summary = null
  if (tc && f.telecallers === '1') summary = await telecallerSummary(tc, f, where.join(' and '), params, revenue)
  if (wanted === 'none') {
    // Paid orders no telecaller converted. With a Platform picked, these are that platform's direct purchases.
    params.push([...tc.byOrder.keys()])
    where.push(PAID_ORDER, `o.id <> all($${params.length}::uuid[])`)
  } else if (wanted) {
    const matched = [...tc.byOrder].filter(([, t]) => wanted === '*' || t.name === wanted).map(([id]) => id)
    params.push(matched)
    where.push(`o.id = any($${params.length}::uuid[])`)
  }
  const base = where.join(' and ')

  const listParams = [...params, TABS[tab]]
  const { rows } = await query(
    `select o.id, o.order_number, o.shipment_id, o.status, o.payment_status, ${WHEN} as placed_at, o.shipped_at,
            o.contact_name, o.contact_phone, o.shipping_address, o.needs_attention, o.total_paise, o.shipping_paise, o.delivery_method, o.gift_note,
            ${WA_CAMPAIGN} as wa_campaign,
            (select json_build_object('id', sh.id, 'method', sh.method, 'carrier', sh.carrier_name,
                    'trackingNumber', sh.tracking_number, 'lrNumber', sh.lr_number, 'vehicle', sh.vehicle_number,
                    'trackingUrl', sh.tracking_url, 'driverName', sh.driver_name, 'driverPhone', sh.driver_phone,
                    'notes', sh.notes, 'expectedDelivery', sh.expected_delivery)
               from shipments sh where sh.order_id = o.id and sh.status <> 'cancelled'
              order by sh.created_at desc limit 1) as shipment,
            json_agg(json_build_object('name', i.product_name, 'packKg', i.pack_kg, 'qty', i.quantity, 'sku', i.sku,
                                       'image', p.image_url)
                     order by i.product_name, i.pack_kg) as items,
            sum(i.quantity)::int as packs,
            sum(i.quantity * i.pack_kg) as total_kg
       from orders o
       join order_items i on i.order_id = o.id
       join product_variants v on v.id = i.variant_id
       join products p on p.id = v.product_id
      where ${base} and o.status = any($${listParams.length})
      group by o.id
      order by ${WHEN} ${sort}, o.order_number
      limit ${limit} offset ${offset}`,
    listParams
  )

  const { rows: counts } = await query(
    `select o.status, count(*)::int as n from orders o where ${base} group by o.status`,
    params
  )
  const byStatus = Object.fromEntries(counts.map((c) => [c.status, c.n]))
  const tabCounts = Object.fromEntries(
    Object.entries(TABS).map(([key, statuses]) => [key, statuses.reduce((t, s) => t + (byStatus[s] || 0), 0)])
  )

  return {
    tab,
    // Amounts only for roles allowed to see money (owner, admin).
    orders: rows.map((r) => ({ ...shapeRow(r), shipment: r.shipment, telecaller: tc?.byOrder.get(r.id) || null, waCampaign: Boolean(r.wa_campaign), ...(money ? { total: Number(r.total_paise) / 100, deliveryCharge: Number(r.shipping_paise || 0) / 100 } : {}) })),
    counts: tabCounts,
    offset,
    tabCount: tabCounts[tab],
    hasMore: offset + rows.length < tabCounts[tab],
    ...(summary ? { telecallers: summary } : {}),
    ...(platformCounts ? { platformCounts } : {}),
  }
}

/** Orders per telecaller under the page's other filters, and the "marked ordered, no payment" remarks in its dates. */
async function telecallerSummary(tc, f, base, params, revenue) {
  const { rows } = await query(
    `select o.id, o.total_paise from orders o where ${base} and o.payment_status in ('paid', 'partially_refunded') and o.status not in ('cancelled', 'returned')`,
    params
  )
  const by = new Map()
  let none = 0
  for (const r of rows) {
    const t = tc.byOrder.get(r.id)
    if (!t) { none += 1; continue }
    const x = by.get(t.name) || { name: t.name, converted: 0, ...(revenue ? { revenue: 0 } : {}) }
    x.converted += 1
    if (revenue) x.revenue += Number(r.total_paise) / 100
    by.set(t.name, x)
  }
  const day = (ms) => new Date(ms + 330 * 60000).toISOString().slice(0, 10)
  const toCheck = tc.toCheck.filter((c) => (!DATE.test(str(f.from)) || day(c.at) >= f.from) && (!DATE.test(str(f.to)) || day(c.at) <= f.to))
  return {
    people: [...by.values()].sort((a, b) => b.converted - a.converted),
    names: [...new Set([...tc.byOrder.values()].map((t) => t.name))].sort(),
    toCheck,
    none,
  }
}

const STATUS_LABEL = {
  placed: 'To dispatch', confirmed: 'To dispatch', packed: 'To dispatch', shipped: 'Dispatched',
  delivered: 'Delivered', cancelled: 'Cancelled', returned: 'Returned',
}
const PAYMENT_LABEL = { paid: 'Paid', refunded: 'Refunded', partially_refunded: 'Partly refunded', pending: 'Pending', failed: 'Failed' }

/** One CSV cell. Text that Excel would run as a formula is defused. */
export function cell(value) {
  let s = value == null ? '' : String(value)
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
}

/** "98765 43210": the customer's 10 digits, kept as text so Excel cannot mangle it. */
function phoneForSheet(phone) {
  const d = phoneKey(phone)
  return d.length === 10 ? d.slice(0, 5) + ' ' + d.slice(5) : str(phone)
}

/** The filtered list as CSV, opening straight in Excel (UTF-8 with BOM, so ₹ and Tamil survive). */
export async function warehouseCsv(f = {}) {
  // Every matching order, not one page of them.
  // With ticked orders, exactly those (whatever tab or filter the page is showing); otherwise the filtered list.
  const picked = chosenIds(f.ids)
  // (A selection with no valid order in it is an empty file, never the whole list.)
  const { orders } = f.onlyIds && !picked.length
    ? { orders: [] }
    : await listWarehouseOrders(
      picked.length ? { tab: 'all', ids: picked, limit: 5000, offset: 0 } : { ...f, limit: 5000, offset: 0 },
      { maxLimit: 5000 })
  const header = [
    'Order ID', 'Shipment ID', 'Order date', 'Products', 'Total packs', 'Total weight (kg)',
    'Customer name', 'Phone', 'Address', 'City', 'State', 'PIN', 'Payment status', 'Order status',
  ]
  const lines = orders.map((o) => [
    o.orderNumber,
    o.shipmentId,
    new Date(o.placedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }),
    o.items.map((i) => `${i.qty} x ${i.name} (${Number(i.packKg)} kg)`).join('; '),
    o.packs,
    o.totalKg,
    o.customer.name,
    phoneForSheet(o.customer.phone),
    [o.address.line1, o.address.line2, o.address.landmark && 'Landmark: ' + o.address.landmark].filter(Boolean).join(', '),
    o.address.city,
    o.address.state,
    o.address.pincode,
    PAYMENT_LABEL[o.paymentStatus] || o.paymentStatus,
    STATUS_LABEL[o.status] || o.status,
  ].map(cell).join(','))
  return '﻿' + [header.map(cell).join(','), ...lines].join('\r\n') + '\r\n'
}

/** The Customers page as a spreadsheet: every customer matching the search, not one page of them. */
export async function customersCsv(f = {}) {
  const { customers } = await listWarehouseCustomers({ ...f, limit: 20000, offset: 0 }, { maxLimit: 20000 })
  const when = (d) => (d ? new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' }) : '')
  const header = ['Customer name', 'Phone', 'Email', 'Source', 'Status', 'City', 'State', 'Orders', 'Packs', 'First order', 'Last order']
  const lines = customers.map((c) => [
    c.name, phoneForSheet(c.phone), c.email, c.source, c.converted ? 'Converted' : 'Not converted', c.city, c.state, c.orders, c.packs, when(c.firstOrderAt), when(c.lastOrderAt),
  ].map(cell).join(','))
  return '\ufeff' + [header.map(cell).join(','), ...lines].join('\r\n') + '\r\n'
}

export function assertTab(tab) {
  if (tab && !TABS[tab]) throw httpError('Unknown tab.')
}

/**
 * Customers who have paid for an order, for the warehouse's Customers page:
 * who they are, how to reach them, where they are, and how often they buy.
 * No money: order counts and packs only.
 */
export async function listWarehouseCustomers(f = {}, { maxLimit = 100 } = {}) {
  const params = []
  const q = str(f.q).slice(0, 100)
  let search = ''
  if (q) {
    params.push('%' + q + '%')
    search = `(name ilike $1 or email ilike $1 or city ilike $1`
    const digits = q.replace(/\D/g, '')
    if (digits.length >= 4) {
      params.push('%' + digits + '%')
      search += ` or regexp_replace(phone, '[^0-9]', '', 'g') like $2`
    }
    search += ')'
  }
  // Converted = has paid for an order. Everyone else (a sign-up who has not bought, or a buyer whose
  // payment never went through) is "not converted".
  const status = f.status === 'converted' ? 'converted' : f.status === 'not_converted' ? 'not_converted' : ''
  const SOURCE_LABELS = ['Meta', 'Google Ads', 'Google search', 'WhatsApp', 'WhatsApp campaign', 'Expo QR', 'Other website', 'Direct']
  const source = SOURCE_LABELS.includes(f.source) ? f.source : ''
  let sourceSql = ''
  if (source) {
    params.push(source)
    sourceSql = `src_label = $${params.length}`
  }
  // Date range (India dates, both days included): their latest activity, i.e. last order or sign-up.
  const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(str(v)) && !Number.isNaN(Date.parse(str(v))) ? str(v) : '')
  const dates = []
  if (day(f.from)) {
    params.push(day(f.from))
    dates.push(`recent >= ($${params.length}::date)::timestamp at time zone 'Asia/Kolkata'`)
  }
  if (day(f.to)) {
    params.push(day(f.to))
    dates.push(`recent < ($${params.length}::date + 1)::timestamp at time zone 'Asia/Kolkata'`)
  }
  // The counts on the toggle ignore the status, so each button shows how many people it would list.
  const baseWhere = [search, sourceSql, ...dates].filter(Boolean).join(' and ')
  const where = [baseWhere, status === 'converted' ? 'converted' : status === 'not_converted' ? 'not converted' : ''].filter(Boolean).join(' and ')
  const limit = Math.min(Math.max(Number(f.limit) || 20, 1), maxLimit)
  const offset = Math.max(Number(f.offset) || 0, 0)

  // People who ordered (or tried to), plus contest sign-ups that have not ordered. A sign-up whose mobile
  // number has an order is shown once, as the customer.
  const base = `
    with bo as (
      -- Each order with its customer; one buyer per mobile number (Nov 2026), so a person saved twice (two emails)
      -- is listed once.
      select c.id, c.created_at as c_created, c.name, c.phone,
             -- A buyer who gave no email has a stand-in (m<mobile>@noemail.invalid, checkout.js): shown as none.
             case when c.email::text like '%@noemail.invalid' then null else c.email::text end as email, o.id as order_id,
             o.placed_at, o.created_at, o.shipping_address->>'city' as city, o.ship_state, o.traffic_source, o.payment_status, ${WA_CAMPAIGN} as wa,
             coalesce(nullif(right(regexp_replace(c.phone, '[^0-9]', '', 'g'), 10), ''), 'id:' || c.id::text) as pkey,
             (select sum(i.quantity) from order_items i where i.order_id = o.id) as packs
        from customers c
        join orders o on o.customer_id = c.id
       where o.status <> 'pending_payment' and exists (select 1 from order_items i where i.order_id = o.id)
    ), cl as (
      -- Each mobile's first sign-up source, in one pass (a subquery per buyer re-read every sign-up for every buyer: minutes).
      select right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) as p, (array_agg(source order by created_at))[1] as source
        from contest_leads group by 1
    ), buyers as (
      select (array_agg(id::text order by c_created, id))[1] as id,
             (array_agg(name order by placed_at desc nulls last, created_at desc))[1] as name,
             (array_agg(phone order by placed_at desc nulls last, created_at desc))[1] as phone,
             (array_agg(email order by placed_at desc nulls last, created_at desc))[1] as email,
             (array_agg(city order by placed_at desc nulls last))[1] as city,
             (array_agg(ship_state order by placed_at desc nulls last))[1] as state,
             count(distinct order_id)::int as orders,
             coalesce(sum(packs), 0)::int as packs,
             max(placed_at) as last_order_at,
             min(placed_at) as first_order_at,
             -- Where they first came from: the contest sign-up if they made one, else their earliest tagged order.
             coalesce(
               case when bool_or(wa) then 'whatsapp_campaign' end,
               nullif(cl.source, 'direct'),
               (array_agg(traffic_source order by (traffic_source is not null and traffic_source <> 'direct') desc, placed_at asc nulls last))[1]
             ) as source,
             bool_or(payment_status in ('paid', 'partially_refunded', 'refunded')) as converted,
             bo.pkey,
             max(coalesce(placed_at, created_at)) as recent
        from bo left join cl on cl.p = bo.pkey
       group by bo.pkey, cl.source
    ), signups_all as (
      select l.id::text as id, l.name, l.phone, l.email, null::text as city, null::text as state,
             0 as orders, 0 as packs, null::timestamptz as last_order_at, null::timestamptz as first_order_at,
             l.source, false as converted, right(regexp_replace(l.phone, '[^0-9]', '', 'g'), 10) as pkey, l.updated_at
        from contest_leads l
      union all
      select e.id::text, e.name, e.phone, coalesce(e.email, ''), e.location, null::text,
             0, 0, null::timestamptz, null::timestamptz,
             'expo', false, right(regexp_replace(e.phone, '[^0-9]', '', 'g'), 10), e.updated_at
        from expo_leads e
    ), signups as (
      -- A mobile that signed up more than once (contest and expo) is listed once, by its latest sign-up.
      select distinct on (pkey) * from signups_all
       where pkey not in (select pkey from buyers)
       order by pkey, updated_at desc
    ), everyone as (
      select id, name, phone, email, city, state, orders, packs, last_order_at, first_order_at, source, converted,
             'customer' as kind, recent
        from buyers
      union all
      select id, name, phone, email, city, state, orders, packs, last_order_at, first_order_at, source, converted,
             'signup' as kind, updated_at as recent
        from signups
    ), labeled as (
      select *, case
               when source ~ '^meta_ads' or source in ('facebook', 'instagram') then 'Meta'
               when source in ('google_ads', 'google_shopping') then 'Google Ads'
               when source = 'google_search' then 'Google search'
               when source = 'whatsapp' then 'WhatsApp'
               when source = 'whatsapp_campaign' then 'WhatsApp campaign'
               when source = 'expo' then 'Expo QR'
               when source = 'other_website' then 'Other website'
               else 'Direct' end as src_label
        from everyone
    )`
  const filter = where ? `where ${where}` : ''
  const { rows } = await query(
    `${base}
     select * from labeled ${filter}
      order by recent desc
      limit ${limit} offset ${offset}`,
    params
  )
  const { rows: [{ n }] } = await query(`${base} select count(*)::int as n from labeled ${filter}`, params)
  const { rows: [c] } = await query(
    `${base} select count(*)::int as everyone, count(*) filter (where converted)::int as converted,
                    count(*) filter (where not converted)::int as not_converted
               from labeled ${baseWhere ? 'where ' + baseWhere : ''}`,
    params
  )
  return {
    total: n,
    counts: { all: c.everyone, converted: c.converted, notConverted: c.not_converted },
    customers: rows.map((r) => ({
      id: r.id, kind: r.kind, name: r.name, phone: r.phone, email: r.email, city: r.city, state: r.state,
      orders: r.orders, packs: r.packs, lastOrderAt: r.last_order_at, firstOrderAt: r.first_order_at,
      converted: r.converted, source: r.src_label,
    })),
  }
}

/**
 * Warehouse reports over the last `days` days (default 30), in packs and
 * orders, never money: dispatches per day, packs per product, the status mix,
 * and how long paid orders wait before dispatch.
 */
export async function warehouseReport({ days } = {}) {
  const span = Math.min(Math.max(Number(days) || 30, 1), 365)
  const since = `now() - make_interval(days => ${span})`
  const [perDay, perProduct, mix, speed] = await Promise.all([
    query(
      `select (o.shipped_at at time zone 'Asia/Kolkata')::date::text as day, count(*)::int as orders,
              sum((select sum(quantity) from order_items i where i.order_id = o.id))::int as packs
         from orders o
        where o.shipped_at is not null and o.shipped_at > ${since} and o.status in ('shipped', 'delivered')
        group by 1 order by 1`),
    query(
      `select i.product_name as name, i.pack_kg as "packKg", sum(i.quantity)::int as packs, count(distinct o.id)::int as orders
         from orders o join order_items i on i.order_id = o.id
        where o.status not in ('pending_payment', 'cancelled') and o.placed_at > ${since}
        group by 1, 2 order by packs desc, name limit 20`),
    query(
      `select status, count(*)::int as n from orders
        where status <> 'pending_payment' and placed_at > ${since} group by status`),
    query(
      `select round(avg(extract(epoch from (shipped_at - placed_at)) / 3600)::numeric, 1)::float as avg_hours,
              count(*)::int as dispatched
         from orders where shipped_at is not null and placed_at > ${since} and status in ('shipped', 'delivered')`),
  ])
  return {
    days: span,
    perDay: perDay.rows,
    perProduct: perProduct.rows.map((r) => ({ ...r, packKg: Number(r.packKg) })),
    statusMix: Object.fromEntries(mix.rows.map((r) => [r.status, r.n])),
    avgHoursToDispatch: speed.rows[0].avg_hours,
    dispatched: speed.rows[0].dispatched,
  }
}

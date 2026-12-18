// Which telecaller an order counts for, for the Orders page (owner, 16 Dec 2026).
//
//   converted  the telecaller wrote that the customer ordered ("order placed", "booking done"…)
//              and there is a paid order from that mobile number
//   to check   a telecaller wrote that the customer ordered, but there is no paid order from that number
//
// An order placed before anyone called the customer counts for nobody, except an order placed after the telecallers' day
// (6 pm to 9 am): they log out at 6 pm and mark it ordered the next day (owner, 18 Dec 2026). Calls are NeoDove's webhook
// calls (neodove_events), matched to orders by the last 10 digits of the mobile number.
import { query as defaultQuery } from '../db.js'
import { parseCallResults } from '../neodove.js'

const HOUR = 3600000
const DAY = 24 * HOUR
const ON_CALL = HOUR // the remark is saved when the call ends, so an order placed on the call is a little older
const MARK_BEFORE = 2 * DAY
const MARK_AFTER = 7 * DAY
const NEXT_DAY = 20 * HOUR // an after-hours order is marked ordered within this long
const DAY_START = 9 // IST hours the telecallers work
const DAY_END = 18

/** Whether an instant falls outside the telecallers' working day (IST). */
function afterHours(at) {
  const h = new Date(at + 5.5 * HOUR).getUTCHours()
  return h >= DAY_END || h < DAY_START
}

const ORDERED = /\border(ed)?\s*(is\s*)?done\b|\border (is\s*)?(placed|purchased)\b|\border placed\b|\bplaced (the )?order\b|\bbooking (online )?done\b|\balready (booked|booking|ordered|order placed)\b|\balrdy ordered\b|^ordered$|\bordered placed\b|\b\d+ ?bags? order$|\bordered (over|on|in|through) (the )?(phone )?call\b|\bcustomer ordered\b|\bpurchased\b.*\bon call\b|\bdone order\b|^(oreded|orderd|ordred|oredered)$/
const NOT_ORDERED = /\bwill\b|\bwil\b|amazon|cancel|\bnot\b/

/** Whether a telecaller's remark says the customer has ordered from us. Pure. */
export function saysOrdered(remark) {
  const t = String(remark || '').toLowerCase().replace(/\s+/g, ' ').trim()
  return ORDERED.test(t) && !NOT_ORDERED.test(t)
}

const ten = (p) => String(p || '').replace(/\D/g, '').slice(-10)

/**
 * calls: [{ mobile, agent, remark, connected, at }], orders: paid orders [{ id, phone, at }].
 * Returns { byOrder: Map(order id → { name, remark }), toCheck: [{ name, remark, phone, at }] }. Pure.
 */
export function attribute(calls, orders) {
  const byPhone = new Map()
  for (const c of [...calls].sort((a, b) => a.at - b.at)) {
    if (!c.agent) continue
    const p = ten(c.mobile)
    if (!byPhone.has(p)) byPhone.set(p, [])
    byPhone.get(p).push(c)
  }
  const byOrder = new Map()
  const used = new Set()
  const buyers = new Set()
  // Every (order, "ordered" remark) pair that could belong together; the closest in time are matched first, so a remark
  // goes to the order it was written about, not to an older order of the same customer.
  const pairs = []
  for (const o of orders) {
    const p = ten(o.phone)
    buyers.add(p)
    const list = byPhone.get(p)
    if (!list) continue
    for (const c of list) {
      if (!saysOrdered(c.remark) || c.at < o.at - MARK_BEFORE || c.at > o.at + MARK_AFTER) continue
      const calledFirst = list[0].at <= o.at + ON_CALL
      const nextDay = afterHours(o.at) && c.at > o.at && c.at - o.at <= NEXT_DAY
      if (calledFirst || nextDay) pairs.push({ o, c, gap: Math.abs(c.at - o.at) })
    }
  }
  pairs.sort((a, b) => a.gap - b.gap || a.o.at - b.o.at)
  for (const { o, c } of pairs) {
    if (used.has(c) || byOrder.has(o.id)) continue
    used.add(c)
    byOrder.set(o.id, { name: c.agent, remark: c.remark })
  }
  const toCheck = []
  for (const [p, list] of byPhone) {
    if (buyers.has(p)) continue
    const c = list.filter((x) => saysOrdered(x.remark)).at(-1)
    if (c) toCheck.push({ name: c.agent, remark: c.remark, phone: p, at: c.at })
  }
  return { byOrder, toCheck: toCheck.sort((a, b) => b.at - a.at) }
}

let cache = null
const TTL = 60000

/** The attribution for all orders, from the database; kept for a minute. */
export async function telecallerAttribution({ query = defaultQuery, now = Date.now() } = {}) {
  if (cache && now - cache.at < TTL) return cache.value
  const [{ rows: events }, { rows: orders }] = await Promise.all([
    query('select payload, received_at from neodove_events'),
    query(`select id, contact_phone, placed_at from orders
            where payment_status in ('paid', 'partially_refunded') and status not in ('cancelled', 'returned') and placed_at is not null`),
  ])
  const calls = []
  for (const e of events) {
    for (const r of parseCallResults(e.payload)) calls.push({ ...r, at: new Date(e.received_at).getTime() })
  }
  const value = attribute(calls, orders.map((o) => ({ id: o.id, phone: o.contact_phone, at: new Date(o.placed_at).getTime() })))
  cache = { at: now, value }
  return value
}

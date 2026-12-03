/* Trader delivery: demo data for the localhost prototype (owner, 3 Dec 2026).
   Nothing here is real: sample traders and orders kept in this browser's storage, so the trader app and the
   team sheet (two tabs) show the same orders and update each other. The real version reads the database and
   logs traders in with an OTP; this one only shows how the screens work. */
import { useCallback, useEffect, useState } from 'react'

const KEY = 'cr-traders-demo-v1'
const EVT = 'cr-traders-demo'
const H = 3600e3
const M = 60e3

// Sample traders, laid out like the district mapping (TN District Nearby Store Mapping.csv).
export const TRADERS = [
  { id: 't1', name: 'Trichy Rice Mandi', district: 'Tiruchirappalli', covers: ['Ariyalur', 'Perambalur', 'Pudukkottai', 'Thanjavur'], head: 'Central head', phone: '9000000001' },
  { id: 't2', name: 'Nagercoil Rice Store', district: 'Kanyakumari', covers: ['Tirunelveli', 'Tenkasi'], head: 'South head', phone: '9000000002' },
  { id: 't3', name: 'Virudhunagar Traders', district: 'Virudhunagar', covers: ['Thoothukudi'], head: 'South head', phone: '9000000003' },
  { id: 't4', name: 'Ranipet Rice Centre', district: 'Ranipet', covers: ['Vellore'], head: 'North head', phone: '9000000004' },
  { id: 't5', name: 'Madurai Arisi Kadai', district: 'Madurai', covers: ['Sivaganga'], head: 'South head', phone: '9000000005' },
]
export const traderById = (id) => TRADERS.find((t) => t.id === id) || null

export const STATUS = {
  new: { label: 'New', hint: 'Waiting for the trader to accept' },
  accepted: { label: 'Accepted', hint: 'The trader will deliver' },
  onway: { label: 'On the way', hint: 'The trader is out delivering' },
  delivered: { label: 'Delivered', hint: 'Code checked, done' },
  courier: { label: 'Courier', hint: 'No trader nearby or none accepted' },
}

// Reminder rules from the plan: [first reminder, sales head alerted / late] in hours, per status.
const RULES = { new: [1, 2], accepted: [12, 24], onway: [8, 24] }
export function reminders(o, now = Date.now()) {
  const r = RULES[o.status]
  if (!r) return { count: 0, late: false }
  const h = (now - o.since) / H
  return { count: (h >= r[0] ? 1 : 0) + (h >= r[1] ? 1 : 0), late: h >= r[1] }
}

export const PACKS = ['Kitchidi Ponni 26 kg', 'Kitchidi Ponni 5 kg', 'Vintage 26 kg', 'Special Rajabhogam 10 kg', 'Idly Rice 26 kg']

function seed() {
  const now = Date.now()
  const o = (id, traderId, status, ago, pack, bags, district, pin, area, code) => ({
    id, traderId, status, placedAt: now - ago - 20 * M, since: now - ago, pack, bags, district, pin, area, code,
    customer: 'Customer (demo)', history: [{ status, at: now - ago }],
  })
  return {
    orders: [
      o('CR-7A4MK9C', 't1', 'new', 35 * M, 'Kitchidi Ponni 26 kg', 2, 'Thanjavur', '613001', 'Near Big Temple', '4821'),
      o('CR-7B2QP2D', 't1', 'accepted', 3 * H, 'Kitchidi Ponni 5 kg', 2, 'Ariyalur', '621704', 'Bus stand road', '1937'),
      o('CR-7C9XZ1A', 't1', 'onway', 50 * M, 'Vintage 26 kg', 1, 'Tiruchirappalli', '620017', 'Thillai Nagar', '5604'),
      o('CR-7D1LM8E', 't1', 'delivered', 26 * H, 'Idly Rice 26 kg', 1, 'Pudukkottai', '622001', 'East Main Street', '7712'),
      o('CR-7E5RT3F', 't2', 'new', 2.5 * H, 'Kitchidi Ponni 26 kg', 1, 'Tirunelveli', '627001', 'Palayamkottai', '3390'),
      o('CR-7F8YU6G', 't2', 'onway', 27 * H, 'Special Rajabhogam 10 kg', 3, 'Kanyakumari', '629001', 'Vadasery', '2468'),
      o('CR-7G3WE2H', 't3', 'accepted', 14 * H, 'Kitchidi Ponni 26 kg', 1, 'Thoothukudi', '628001', 'Harbour road', '8053'),
      o('CR-7H6NB4J', 't4', 'new', 1.2 * H, 'Kitchidi Ponni 5 kg', 4, 'Vellore', '632001', 'Katpadi', '6127'),
      o('CR-7J2KD7K', 't5', 'delivered', 5 * H, 'Vintage 26 kg', 2, 'Madurai', '625001', 'Anna Nagar', '4410'),
      o('CR-7K4PS9L', null, 'courier', 6 * H, 'Kitchidi Ponni 26 kg', 1, 'Nilgiris', '643001', 'Ooty town', '9921'),
    ],
  }
}

function load() {
  try { const s = JSON.parse(localStorage.getItem(KEY)); if (s?.orders) return s } catch { /* storage off */ }
  const s = seed(); save(s); return s
}
function save(s) {
  try { localStorage.setItem(KEY, JSON.stringify(s)) } catch { /* storage off: this tab only */ }
  window.dispatchEvent(new Event(EVT))
}

/** The demo orders, live across tabs, plus the actions both screens use. `now` ticks every 30 s for waiting times. */
export function useTraderDemo() {
  const [state, setState] = useState(load)
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const sync = () => { setState(load()); setNow(Date.now()) }
    const onStorage = (e) => { if (e.key === KEY) sync() }
    window.addEventListener(EVT, sync)
    window.addEventListener('storage', onStorage)
    const t = setInterval(() => setNow(Date.now()), 30e3)
    return () => { window.removeEventListener(EVT, sync); window.removeEventListener('storage', onStorage); clearInterval(t) }
  }, [])

  const update = useCallback((id, patch) => {
    const s = load()
    s.orders = s.orders.map((o) => {
      if (o.id !== id) return o
      const n = { ...o, ...patch }
      if (patch.status && patch.status !== o.status) { n.since = Date.now(); n.history = [...o.history, { status: patch.status, at: Date.now() }] }
      return n
    })
    save(s)
  }, [])

  const actions = {
    accept: (id) => update(id, { status: 'accepted' }),
    // Can't do: moves to the next trader covering that district, else the courier.
    cant: (id, reason) => {
      const o = load().orders.find((x) => x.id === id)
      const next = TRADERS.find((t) => t.id !== o.traderId && (t.district === o.district || t.covers.includes(o.district)))
      update(id, next ? { traderId: next.id, status: 'new', cantReason: reason } : { traderId: null, status: 'courier', cantReason: reason })
    },
    outForDelivery: (id) => update(id, { status: 'onway' }),
    deliver: (id, code) => {
      const o = load().orders.find((x) => x.id === id)
      if (!o || String(code) !== o.code) return false
      update(id, { status: 'delivered' }); return true
    },
    reassign: (id, traderId) => update(id, traderId === 'courier' ? { traderId: null, status: 'courier' } : { traderId, status: 'new' }),
    reset: () => save(seed()),
  }
  return { orders: state.orders, now, actions }
}

export function waitLabel(ms) {
  const m = Math.max(0, Math.round(ms / M))
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  return h < 24 ? `${h} h ${m % 60 ? `${m % 60} min` : ''}`.trim() : `${Math.floor(h / 24)} d ${h % 24} h`
}

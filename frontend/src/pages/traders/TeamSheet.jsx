import { useMemo, useState } from 'react'
import { STATUS, TRADERS, reminders, traderById, useTraderDemo, waitLabel } from './demoStore.js'

const KPIS = [
  { id: 'all', label: 'All open' },
  { id: 'new', label: 'New' },
  { id: 'accepted', label: 'Accepted' },
  { id: 'onway', label: 'On the way' },
  { id: 'late', label: 'Late' },
  { id: 'delivered', label: 'Delivered' },
  { id: 'courier', label: 'Courier' },
]

/* The team's live sheet (owner, 3 Dec 2026): every trader order like an Excel sheet that updates itself.
   Red rows = act now. Filter by status, sales head or a search; reassign from the dropdown; download for Excel.
   Desktop is a table; on a phone each row becomes a card. */
export default function TeamSheet() {
  const { orders, now, actions } = useTraderDemo()
  const [kpi, setKpi] = useState('all')
  const [head, setHead] = useState('')
  const [q, setQ] = useState('')

  const rows = useMemo(() => orders.map((o) => ({ o, t: traderById(o.traderId), r: reminders(o, now) })), [orders, now])
  const open = (x) => x.o.status !== 'delivered'
  const match = (x) => {
    if (kpi === 'all' && !open(x)) return false
    if (kpi === 'late' && !x.r.late) return false
    if (!['all', 'late'].includes(kpi) && x.o.status !== kpi) return false
    if (head && x.t?.head !== head) return false
    const s = q.trim().toLowerCase()
    return !s || [x.o.id, x.o.district, x.o.pin, x.o.pack, x.t?.name].some((v) => String(v || '').toLowerCase().includes(s))
  }
  const shown = rows.filter(match).sort((a, b) => (b.r.late - a.r.late) || (a.o.since - b.o.since))
  const count = (id) => rows.filter((x) => (id === 'all' ? open(x) : id === 'late' ? x.r.late : x.o.status === id)).length
  const heads = [...new Set(TRADERS.map((t) => t.head))]

  const download = () => {
    const head = ['Order', 'Placed', 'District', 'PIN', 'Pack', 'Bags', 'Trader', 'Sales head', 'Status', 'Late', 'Waiting', 'Reminders']
    const lines = shown.map(({ o, t, r }) => [o.id, new Date(o.placedAt).toLocaleString('en-IN'), o.district, o.pin, o.pack, o.bags, t?.name || '', t?.head || '', STATUS[o.status].label, r.late ? 'Yes' : '', waitLabel(now - o.since), r.count])
    const esc = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v))
    const blob = new Blob(['﻿' + [head, ...lines].map((l) => l.map(esc).join(',')).join('\r\n')], { type: 'text/csv' })
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'trader-deliveries.csv'; a.click(); URL.revokeObjectURL(a.href)
  }

  return (
    <div className="ts">
      <header className="ts-head">
        <div>
          <h1>Trader deliveries</h1>
          <p><span className="ts-live" aria-hidden="true" /> Live · updated {new Date(now).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}</p>
        </div>
        <button type="button" className="tr-btn tr-btn--ghost" onClick={download}>⬇ Download Excel</button>
      </header>

      <div className="ts-kpis" role="tablist" aria-label="Filter by status">
        {KPIS.map((k) => (
          <button key={k.id} type="button" role="tab" aria-selected={kpi === k.id} className={`ts-kpi ts-kpi--${k.id}${kpi === k.id ? ' is-on' : ''}`} onClick={() => setKpi(k.id)}>
            <strong>{count(k.id)}</strong><span>{k.label}</span>
          </button>
        ))}
      </div>

      <div className="ts-tools">
        <input type="search" placeholder="Search order, district, PIN, trader…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search" />
        <select value={head} onChange={(e) => setHead(e.target.value)} aria-label="Sales head">
          <option value="">All sales heads</option>
          {heads.map((h) => <option key={h}>{h}</option>)}
        </select>
      </div>

      {shown.length === 0 ? <p className="ts-empty">Nothing here. 👍</p> : (
        <div className="ts-table-wrap">
          <table className="ts-table">
            <thead>
              <tr><th>Order</th><th>Where</th><th>Pack</th><th>Trader</th><th>Sales head</th><th>Status</th><th>Waiting</th><th title="Reminders sent">🔔</th><th>Reassign</th></tr>
            </thead>
            <tbody>
              {shown.map(({ o, t, r }) => (
                <tr key={o.id} className={r.late ? 'is-late' : ''}>
                  <td data-l="Order"><strong>…{o.id.slice(-5)}</strong><small>{new Date(o.placedAt).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}</small></td>
                  <td data-l="Where">{o.district}<small>{o.pin}</small></td>
                  <td data-l="Pack">{o.bags} × {o.pack}</td>
                  <td data-l="Trader">{t?.name || '—'}</td>
                  <td data-l="Sales head">{t?.head || '—'}</td>
                  <td data-l="Status"><span className={`tr-pill tr-pill--${o.status}`}>{STATUS[o.status].label}</span>{r.late && <span className="tr-pill tr-pill--late">Late</span>}</td>
                  <td data-l="Waiting" className={r.late ? 'ts-late' : r.count ? 'ts-warn' : ''}>{o.status === 'delivered' ? '—' : waitLabel(now - o.since)}</td>
                  <td data-l="Reminders">{o.status === 'delivered' || o.status === 'courier' ? '—' : r.count}</td>
                  <td data-l="Reassign">
                    {o.status === 'delivered' ? '—' : (
                      <select value={o.traderId || 'courier'} onChange={(e) => actions.reassign(o.id, e.target.value)} aria-label={`Reassign ${o.id}`}>
                        {TRADERS.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                        <option value="courier">📦 Courier</option>
                      </select>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="ts-legend">
        Reminders: New 1 h → 2 h late · Accepted 12 h → 24 h · On the way 8 h → 24 h. No WhatsApp 9 pm – 7 am.
      </p>
    </div>
  )
}

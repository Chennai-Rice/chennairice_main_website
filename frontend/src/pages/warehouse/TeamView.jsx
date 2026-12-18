import { useCallback, useEffect, useState } from 'react'
import { staffJson } from '../../services/staffAuth.js'
import { Icon } from './shared.jsx'

// Who can sign in to /warehouse, and with what role. Owners and admins only
// (staff.manage); the backend enforces the same rules again.
const ROLES = [
  { key: 'warehouse', label: 'Warehouse staff', note: 'Orders to dispatch, tracking upload. Sees the price of each order, no revenue or reports.' },
  { key: 'dispatch', label: 'Dispatch', note: 'Packing, dispatch and deliveries.' },
  { key: 'sales', label: 'Sales', note: 'Orders, customers, cancellations and refunds.' },
  { key: 'inventory', label: 'Inventory', note: 'Stock, products and prices.' },
  { key: 'plant', label: 'Plant', note: 'Production batches (no warehouse panel).' },
  { key: 'accounts', label: 'Accounts', note: 'Invoices, payments, refunds and GST totals. View and download only; changes nothing.' },
  { key: 'admin', label: 'Warehouse Admin', note: 'Everything, including money and the team.' },
  { key: 'it', label: 'IT Team', note: 'Everything an admin can do, plus company settings.' },
  { key: 'cloud', label: 'Cloud Centre only', note: 'Opens /cloud (the Cloud Centre: projects, uptime, errors, cost). No orders, customers or money. Its password login is set up with db/create-cloud-login.js.' },
  { key: 'blog', label: 'Blog writer', note: 'Signs in at /admin with an email and password and opens the Journal (write, preview and publish blog posts). Nothing else. The password is set with db/create-blog-writer.js.' },
  { key: 'mis', label: 'MIS dashboard', note: 'Signs in at /admin with an email and password and opens the MIS dashboard (leads from the MIS Google Sheet). Nothing else. The password is set with db/create-password-login.js.' },
  { key: 'performance', label: 'Performance (Analyst)', note: 'Opens /admin → Analyst, Customers, Business Advisor, Checkout journeys, Reports and Ad campaigns. No orders, stock, settings or team. Signs in at /admin with an email and password (set with db/create-password-login.js, LOGIN_ROLE performance), or with Google.' },
  { key: 'whatsapp', label: 'WhatsApp only (Telesales)', note: 'Opens /whatsappbot (inbox, contacts, templates, broadcasts, bot) with Google sign-in. Sees the price of a customer’s orders in a chat. No orders pages, revenue, settings or team.' },
  { key: 'owner', label: 'Owner', note: 'Everything. Only an owner can add another owner.' },
]
const LABEL = Object.fromEntries(ROLES.map((r) => [r.key, r.label]))
// Extra roles on top of the main one: the panel roles (never owner). The person may do whatever any of them allows.
const PANEL = ['warehouse', 'dispatch', 'sales', 'inventory', 'plant', 'accounts', 'admin', 'it', 'whatsapp']
const EXTRA = ROLES.filter((r) => PANEL.includes(r.key))

export default function TeamView({ me, say, onAuthError }) {
  const [team, setTeam] = useState(null)
  const [form, setForm] = useState({ fullName: '', email: '', role: 'warehouse' })
  const [busy, setBusy] = useState(false)
  const roles = ROLES.filter((r) => r.key !== 'owner' || me.role === 'owner')

  const load = useCallback(() => {
    staffJson('/api/admin/staff')
      .then((r) => setTeam(r.staff))
      .catch((err) => { if (!onAuthError(err)) say(err.message, 'error') })
  }, [onAuthError, say])
  useEffect(() => { load() }, [load])

  async function add(event) {
    event.preventDefault()
    setBusy(true)
    try {
      await staffJson('/api/admin/staff', { method: 'POST', body: JSON.stringify(form) })
      say(`${form.fullName} added. They can now sign in with Google using ${form.email}.`)
      setForm({ fullName: '', email: '', role: 'warehouse' })
      load()
    } catch (err) {
      if (!onAuthError(err)) say(err.message, 'error')
    } finally {
      setBusy(false)
    }
  }

  async function change(person, patch, message) {
    try {
      await staffJson(`/api/admin/staff/${person.id}`, { method: 'PATCH', body: JSON.stringify(patch) })
      say(message)
      load()
    } catch (err) {
      if (!onAuthError(err)) say(err.message, 'error')
    }
  }

  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }))
  const canEdit = (p) => p.id !== me.id && (p.role !== 'owner' || me.role === 'owner')

  return (
    <section className="wh-panel wh-panel--team">
      <h2 className="wh-panel-title">Team</h2>
      <p className="wh-muted wh-small">
        People listed here can sign in to this panel with the Google account of that email. Turning someone off
        takes their access away at once.
      </p>

      <form className="wh-team-add" onSubmit={add}>
        <label className="wh-field">
          <span>Name</span>
          <input className="wh-input" value={form.fullName} onChange={set('fullName')} required maxLength={100} placeholder="e.g. Ravi Kumar" />
        </label>
        <label className="wh-field">
          <span>Google email</span>
          <input className="wh-input" type="email" value={form.email} onChange={set('email')} required placeholder="name@chennairiceindustries.com" />
        </label>
        <label className="wh-field">
          <span>Role</span>
          <span className="wh-select">
            <select value={form.role} onChange={set('role')}>
              {roles.map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}
            </select>
          </span>
        </label>
        <button type="submit" className="wh-btn wh-btn--primary" disabled={busy}>
          <Icon name="users" size={18} /> {busy ? 'Adding…' : 'Add to team'}
        </button>
        <p className="wh-muted wh-small wh-team-note">{ROLES.find((r) => r.key === form.role)?.note}</p>
      </form>

      {!team ? <p className="wh-muted">Loading…</p> : (
        <ul className="wh-team">
          {team.map((p) => (
            <li key={p.id} className={p.is_active ? '' : 'is-off'}>
              <div>
                <strong>{p.full_name}{p.id === me.id ? ' (you)' : ''}</strong>
                <span className="wh-muted wh-small">{p.email}</span>
                {canEdit(p) && PANEL.includes(p.role) ? (
                  <div className="wh-team-extra" role="group" aria-label={`Extra roles for ${p.full_name}`}>
                    <span className="wh-muted wh-small">Also:</span>
                    {EXTRA.filter((r) => r.key !== p.role).map((r) => {
                      const on = (p.extra_roles || []).includes(r.key)
                      const next = on ? (p.extra_roles || []).filter((x) => x !== r.key) : [...(p.extra_roles || []), r.key]
                      return (
                        <button key={r.key} type="button" className={`wh-role-toggle${on ? ' is-on' : ''}`} aria-pressed={on} title={r.note}
                          onClick={() => change(p, { extraRoles: next }, `${p.full_name}: ${[LABEL[p.role], ...next.map((x) => LABEL[x])].join(' + ')}.`)}>
                          {on ? '✓ ' : '+ '}{r.key === 'whatsapp' ? 'WhatsApp' : r.label}
                        </button>
                      )
                    })}
                  </div>
                ) : (p.extra_roles || []).length > 0 && (
                  <span className="wh-muted wh-small">Also: {p.extra_roles.map((x) => LABEL[x] || x).join(', ')}</span>
                )}
              </div>
              {canEdit(p) ? (
                <div className="wh-team-actions">
                  <span className="wh-select">
                    <select value={p.role} aria-label={`Role for ${p.full_name}`}
                      onChange={(e) => change(p, { role: e.target.value }, `${p.full_name} is now ${LABEL[e.target.value]}.`)}>
                      {roles.map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}
                    </select>
                  </span>
                  <label className="wh-toggle">
                    <input type="checkbox" checked={p.is_active}
                      onChange={(e) => change(p, { isActive: e.target.checked }, `${p.full_name} ${e.target.checked ? 'can sign in again' : 'no longer has access'}.`)} />
                    <span>{p.is_active ? 'Active' : 'Off'}</span>
                  </label>
                </div>
              ) : (
                <span className="wh-role-chip">{LABEL[p.role] || p.role}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

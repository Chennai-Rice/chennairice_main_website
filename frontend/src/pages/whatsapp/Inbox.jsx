import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import { staffJson, staffFetch } from '../../services/staffAuth.js'
import { I, WaText, when } from './ui.jsx'

// New: first message in the last 24 hours. Replied: wrote back after one of our templates (bulk message, broadcast).
const VIEWS = [['all', 'All'], ['new', 'New'], ['unread', 'Unread'], ['replied', 'Replied'], ['mine', 'Mine'], ['unassigned', 'Unassigned']]
const VIEW_COUNT = { new: 'new_chats', replied: 'replied', mine: 'mine', unassigned: 'unassigned' }
// A picture or PDF in the chat, loaded through our server (WhatsApp files need the token).
function ChatMedia({ id, kind }) {
  const [url, setUrl] = useState(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (kind !== 'image' && kind !== 'sticker') return undefined
    let u = null
    staffFetch(`/api/admin/whatsapp/media/${id}`).then((r) => (r.ok ? r.blob() : Promise.reject())).then((b) => { u = URL.createObjectURL(b); setUrl(u) }).catch(() => setFailed(true))
    return () => { if (u) URL.revokeObjectURL(u) }
  }, [id, kind])
  async function open() {
    try {
      const r = await staffFetch(`/api/admin/whatsapp/media/${id}`)
      if (!r.ok) throw new Error()
      window.open(URL.createObjectURL(await r.blob()), '_blank', 'noopener')
    } catch { setFailed(true) }
  }
  if (failed) return <small className="wa-muted">File no longer available</small>
  if (kind === 'image' || kind === 'sticker') return url ? <a href={url} target="_blank" rel="noopener noreferrer"><img className="wa-msg-img" src={url} alt="" /></a> : <span className="wa-msg-img wa-msg-img--loading" />
  return <button type="button" className="wa-link" onClick={open}>Open file</button>
}

const TICKS = { sent: '✓', delivered: '✓✓', read: '✓✓', failed: '!' }
const STATUS = { placed: 'Placed', confirmed: 'Confirmed', packed: 'Packed', shipped: 'Shipped', delivered: 'Delivered', cancelled: 'Cancelled', returned: 'Returned' }
const initials = (s) => String(s || '?').replace(/[^A-Za-z ]/g, '').split(' ').filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || '#'
const hm = (d) => new Date(d).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })
// Date-wise (owner, 30 Nov 2026): India day of a time (YYYY-MM-DD), and its label in the chat ("Today", "Yesterday",
// "Sat, 28 Nov 2026").
const istDay = (d) => new Date(new Date(d).getTime() + 330 * 60000).toISOString().slice(0, 10)
const todayIst = (back = 0) => istDay(Date.now() - back * 864e5)
function dayLabel(day) {
  if (day === todayIst()) return 'Today'
  if (day === todayIst(1)) return 'Yesterday'
  return new Date(day + 'T06:30:00Z').toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
}
const DATE_FILTERS = [['', 'Any day'], ['today', 'Today'], ['yesterday', 'Yesterday'], ['7', 'Last 7 days'], ['30', 'Last 30 days'], ['pick', 'Pick a date…']]
function dateRange(f, picked) {
  if (f === 'today') return { from: todayIst(), to: todayIst() }
  if (f === 'yesterday') return { from: todayIst(1), to: todayIst(1) }
  if (f === '7' || f === '30') return { from: todayIst(Number(f) - 1), to: todayIst() }
  if (f === 'pick' && picked) return { from: picked, to: picked }
  return { from: '', to: '' }
}

function useInterval(fn, ms) {
  const saved = useRef(fn)
  useEffect(() => { saved.current = fn }, [fn])
  useEffect(() => { const id = setInterval(() => { if (!document.hidden) saved.current() }, ms); return () => clearInterval(id) }, [ms])
}

function TemplateSender({ phone, name = '', onSent }) {
  const [list, setList] = useState(null)
  const [id, setId] = useState('')
  const [vals, setVals] = useState({ body: [], buttons: {} })
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  useEffect(() => { staffJson('/api/admin/whatsapp/templates').then((d) => setList(d.templates.filter((t) => t.status === 'APPROVED'))).catch((e) => setErr(e.message)) }, [])
  const t = list?.find((x) => x.id === id)
  const vars = t ? [...new Set([...t.model.body.text.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1])))].sort((a, b) => a - b) : []
  const dyn = t ? t.model.buttons.map((b, i) => [b, i]).filter(([b]) => (b.type === 'URL' && /\{\{1\}\}$/.test(b.url)) || b.type === 'COPY_CODE') : []
  function pick(nextId) {
    setId(nextId)
    const tt = list.find((x) => x.id === nextId)
    // Never the template's example values (Meta's samples, e.g. "Lakshmi"): {{1}} is the customer's name when we
    // know it, everything else starts empty with the example shown as a hint (Nov 2026).
    const samples = tt?.model.body.samples || []
    setVals({ body: samples.map((s, i) => (i === 0 && name ? name : '')), buttons: {} })
  }
  const missing = vars.some((v) => !String(vals.body[v - 1] || '').trim()) || dyn.some(([, i]) => !String(vals.buttons[i] || '').trim())
  async function send() {
    setBusy(true)
    setErr('')
    try {
      await staffJson(`/api/admin/whatsapp/chats/${encodeURIComponent(phone)}/template`, { method: 'POST', body: JSON.stringify({ templateId: id, values: vals }) })
      onSent()
    } catch (e) { setErr(e.message) } finally { setBusy(false) }
  }
  if (!list) return <p className="wa-muted">{err || 'Loading templates…'}</p>
  if (!list.length) return <p className="wa-muted">No approved templates yet. Submit one in Templates.</p>
  return (
    <div className="wa-tsend">
      <select value={id} onChange={(e) => pick(e.target.value)}>
        <option value="">Choose an approved template…</option>
        {list.map((x) => <option key={x.id} value={x.id}>{x.name}{x.purpose ? ` — ${x.purpose}` : ''}</option>)}
      </select>
      {t && (
        <>
          <p className="wa-tsend-preview"><WaText text={t.model.body.text.replace(/\{\{(\d+)\}\}/g, (a, d) => vals.body[Number(d) - 1] || a)} /></p>
          <div className="wa-samples">
            {vars.map((v) => (
              <label key={v}><span>{`{{${v}}}`}</span>
                <input value={vals.body[v - 1] || ''} placeholder={t.model.body.samples?.[v - 1] ? `e.g. ${t.model.body.samples[v - 1]}` : ''}
                  onChange={(e) => { const body = [...vals.body]; body[v - 1] = e.target.value; setVals({ ...vals, body }) }} />
              </label>
            ))}
            {dyn.map(([b, i]) => (
              <label key={'b' + i}><span>{b.type === 'COPY_CODE' ? 'code' : 'link end'}</span>
                <input value={vals.buttons[i] || ''} placeholder={b.sample ? `e.g. ${b.sample}` : ''}
                  onChange={(e) => setVals({ ...vals, buttons: { ...vals.buttons, [i]: e.target.value } })} />
              </label>
            ))}
          </div>
          {missing && <small className="wa-muted">Fill in every blank above (the customer's name, etc.) before sending.</small>}
          <button type="button" className="wa-btn wa-btn--lime" disabled={busy || missing} onClick={send}><I name="send" size={14} /> {busy ? 'Sending…' : 'Send template'}</button>
        </>
      )}
      {err && <p className="wa-alert">{err}</p>}
    </div>
  )
}

function Chat({ phone, onChanged }) {
  const [c, setC] = useState(null)
  const [error, setError] = useState('')
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const [quick, setQuick] = useState([])
  const [showQuick, setShowQuick] = useState(false)
  const [showTemplate, setShowTemplate] = useState(false)
  const [tagText, setTagText] = useState('')
  const [file, setFile] = useState(null)
  const fileInput = useRef(null)
  const end = useRef(null)
  const load = useCallback(() => staffJson(`/api/admin/whatsapp/chats/${encodeURIComponent(phone)}`).then((d) => { setC(d); setError('') }).catch((e) => setError(e.message)), [phone])
  useEffect(() => { setC(null); load() }, [load])
  useEffect(() => { staffJson('/api/admin/whatsapp/quick-replies').then(setQuick).catch(() => {}) }, [])
  useInterval(load, 5000)
  const count = c?.messages.length
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }) }, [count])

  async function act(fn) {
    setBusy(true)
    setError('')
    try { await fn(); await load(); onChanged() } catch (e) { setError(e.message) } finally { setBusy(false) }
  }
  const put = (body) => act(() => staffJson(`/api/admin/whatsapp/chats/${encodeURIComponent(phone)}`, { method: 'PUT', body: JSON.stringify(body) }))
  const send = () => act(async () => {
    if (file) {
      const q = new URLSearchParams({ name: file.name, caption: text })
      const res = await staffFetch(`/api/admin/whatsapp/chats/${encodeURIComponent(phone)}/media?${q}`, { method: 'POST', body: file, headers: { 'Content-Type': file.type } })
      const d = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(d.error || d.message || 'Could not send the file.')
      setFile(null)
    } else {
      await staffJson(`/api/admin/whatsapp/chats/${encodeURIComponent(phone)}/reply`, { method: 'POST', body: JSON.stringify({ text }) })
    }
    setText('')
  })
  function pick(e) {
    const f = e.target.files?.[0]
    e.target.value = ''
    if (!f) return
    if (!['image/jpeg', 'image/png', 'application/pdf'].includes(f.type)) { setError('Choose a JPG or PNG picture, or a PDF.'); return }
    if (f.type !== 'application/pdf' && f.size > 5 * 1024 * 1024) { setError('A picture can be 5 MB at most.'); return }
    if (f.size > 16 * 1024 * 1024) { setError('A PDF can be 16 MB at most.'); return }
    setError('')
    setFile(f)
  }
  if (!c) return <div className="wa-chat"><p className="wa-empty">{error || 'Loading…'}</p></div>
  const left = c.windowEndsAt ? Math.max(0, new Date(c.windowEndsAt) - Date.now()) : 0
  const leftText = left > 3600e3 ? `${Math.floor(left / 3600e3)} h left to reply` : `${Math.ceil(left / 60e3)} min left to reply`

  return (
    <div className="wa-chat">
      <div className="wa-chat-head">
        <span className="wa-av wa-av--in">{initials(c.name || c.phone.slice(-2))}</span>
        <div className="wa-chat-who">
          <b>{c.name || c.phone}</b>
          <small>{c.phone} · {c.windowOpen ? <span className="wa-window">⏱ {leftText}</span> : <span className="wa-window wa-window--closed">24-hour window closed: template only</span>}</small>
        </div>
        {!(c.botPausedUntil && c.me && c.assignedTo === c.me) && (
          <button type="button" className="wa-btn wa-btn--small wa-btn--lime" disabled={busy} onClick={() => put({ intervene: true })}
            title="Take this chat over: assigned to you and the bot paused, so you chat with the customer yourself">✋ Intervene</button>
        )}
        <select value={c.assignedTo || ''} onChange={(e) => put({ assignedTo: e.target.value || null })} disabled={busy} title="Assign">
          <option value="">Unassigned</option>
          {c.staff.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        {c.status === 'open'
          ? <button type="button" className="wa-btn wa-btn--small" disabled={busy} onClick={() => put({ status: 'resolved' })}><I name="check" size={14} /> Resolve</button>
          : <button type="button" className="wa-btn wa-btn--small" disabled={busy} onClick={() => put({ status: 'open' })}>Reopen</button>}
      </div>
      {c.botPausedUntil && (
        <p className="wa-botbar">
          {c.me && c.assignedTo === c.me ? '✋ You have taken over this chat.' : ''} 🤖 Bot is paused here until {hm(c.botPausedUntil)} so you can reply.{' '}
          <button type="button" className="wa-link" onClick={() => put({ bot: 'resume' })}>Turn the bot back on</button>
        </p>
      )}
      <div className="wa-thread">
        {c.messages.map((m, i) => (
          <Fragment key={m.id}>
          {(i === 0 || istDay(m.at) !== istDay(c.messages[i - 1].at)) && <div className="wa-day"><span>{dayLabel(istDay(m.at))}</span></div>}
          <div className={'wa-msg wa-msg--' + m.direction}>
            <div className="wa-msg-bubble">
              {m.source && m.direction === 'out' && <span className="wa-msg-src">{m.source === 'bot' ? '🤖 Bot' : m.source === 'ai' ? '✨ AI' : m.source === 'inbox' ? 'Team' : m.template || m.source}</span>}
              {m.mediaId && <ChatMedia id={m.mediaId} kind={m.kind} />}
              <WaText text={m.body || `[${m.kind}]`} />
              <span className="wa-msg-meta" title={new Date(m.at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })}>{hm(m.at)} {m.direction === 'out' && <b className={'wa-tick wa-tick--' + m.status}>{TICKS[m.status] || ''}</b>}</span>
              {m.error && <small className="wa-msg-err">{m.error}</small>}
            </div>
          </div>
          </Fragment>
        ))}
        <span ref={end} />
      </div>
      {error && <p className="wa-alert">{error}</p>}
      {c.windowOpen && !showTemplate ? (
        <div className="wa-composer">
          {showQuick && (
            <div className="wa-quick">
              {quick.length === 0 && <p className="wa-muted">No quick replies yet. Add them below the customer details.</p>}
              {quick.map((q) => <button key={q.id} type="button" onClick={() => { setText(q.body); setShowQuick(false) }}><b>/{q.title}</b> {q.body.slice(0, 80)}</button>)}
            </div>
          )}
          <button type="button" className="wa-round wa-round--small" title="Quick replies" onClick={() => setShowQuick((x) => !x)}><I name="bolt" size={14} /></button>
          <button type="button" className="wa-round wa-round--small" title="Send a template" onClick={() => setShowTemplate(true)}><I name="template" size={14} /></button>
          <button type="button" className="wa-round wa-round--small" title="Attach a picture or PDF" onClick={() => fileInput.current?.click()} disabled={busy}><I name="clip" size={14} /></button>
          <input ref={fileInput} type="file" accept="image/jpeg,image/png,application/pdf" hidden onChange={pick} />
          {file && <span className="wa-attach">{file.type === 'application/pdf' ? '📄' : '📷'} {file.name} <button type="button" onClick={() => setFile(null)} aria-label="Remove file">×</button></span>}
          <textarea rows={2} value={text} placeholder={file ? 'Add a caption (optional)… Enter to send' : 'Type a reply… (Enter to send, Shift+Enter for a new line)'} disabled={busy}
            onChange={(e) => { setText(e.target.value); setShowQuick(e.target.value.startsWith('/')) }}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (text.trim() || file) send() } }} />
          <button type="button" className="wa-btn wa-btn--lime" disabled={busy || (!text.trim() && !file)} onClick={send}><I name="send" size={14} /> {busy && file ? 'Sending…' : 'Send'}</button>
        </div>
      ) : (
        <div className="wa-composer wa-composer--template">
          {!c.windowOpen && (
            <p className="wa-muted wa-window-note">
              WhatsApp lets you type freely only within 24 hours of the customer's last message. Send a template now:
              as soon as they reply, the message box opens here and you can chat with them.
            </p>
          )}
          <TemplateSender phone={c.phone} name={c.name || ''} onSent={() => { setShowTemplate(false); load(); onChanged() }} />
          {c.windowOpen && <button type="button" className="wa-link" onClick={() => setShowTemplate(false)}>Back to a normal reply</button>}
        </div>
      )}

      <aside className="wa-side">
        <h3>Customer</h3>
        <p className="wa-side-perm">
          WhatsApp offers: {c.optedOutAt ? <b className="wa-red">said STOP</b> : c.optedInAt ? <b className="wa-green">yes</b> : <span>not asked</span>}
        </p>
        <h4>Orders</h4>
        {c.customer.orders.length === 0 ? <p className="wa-muted">No orders on this number.</p> : (
          <ul className="wa-side-list">
            {c.customer.orders.map((o) => <li key={o.number}><b>{o.number}</b><span>{STATUS[o.status] || o.status}{o.total ? ` · ${o.total}` : ''} · {when(o.at)}</span></li>)}
          </ul>
        )}
        {c.customer.spin && <><h4>Spin & Win</h4><p>{c.customer.spin.prize}{c.customer.spin.code ? ` · ${c.customer.spin.code}` : ''} {c.customer.spin.used ? '(used)' : ''}</p></>}
        {c.customer.referralCode && <><h4>Referral code</h4><p>{c.customer.referralCode}</p></>}
        <h4>Tags</h4>
        <div className="wa-tags">
          {c.tags.map((t) => <span key={t} className="wa-tag">{t} <button type="button" onClick={() => act(() => staffJson(`/api/admin/whatsapp/contacts/${c.phone}/tags`, { method: 'PUT', body: JSON.stringify({ tags: c.tags.filter((x) => x !== t) }) }))}>×</button></span>)}
          <form onSubmit={(e) => { e.preventDefault(); if (tagText.trim()) act(() => staffJson(`/api/admin/whatsapp/contacts/${c.phone}/tags`, { method: 'PUT', body: JSON.stringify({ tags: [...c.tags, tagText] }) })).then(() => setTagText('')) }}>
            <input value={tagText} placeholder="+ tag" onChange={(e) => setTagText(e.target.value)} />
          </form>
        </div>
        <h4>Notes (team only)</h4>
        <form className="wa-note-form" onSubmit={(e) => { e.preventDefault(); if (note.trim()) act(() => staffJson(`/api/admin/whatsapp/chats/${encodeURIComponent(c.phone)}/notes`, { method: 'POST', body: JSON.stringify({ body: note }) })).then(() => setNote('')) }}>
          <textarea rows={2} value={note} placeholder="Add a note" onChange={(e) => setNote(e.target.value)} />
          <button type="submit" className="wa-btn wa-btn--small" disabled={busy || !note.trim()}>Add</button>
        </form>
        <ul className="wa-notes">{c.notes.map((n) => <li key={n.id}><p>{n.body}</p><small>{n.by || 'Team'} · {when(n.at)}</small></li>)}</ul>
        <QuickReplies list={quick} onChange={setQuick} />
      </aside>
    </div>
  )
}

function QuickReplies({ list, onChange }) {
  const [open, setOpen] = useState(false)
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [err, setErr] = useState('')
  const save = async () => {
    try { onChange(await staffJson('/api/admin/whatsapp/quick-replies', { method: 'POST', body: JSON.stringify({ title, body }) })); setTitle(''); setBody(''); setErr('') } catch (e) { setErr(e.message) }
  }
  return (
    <div className="wa-qr">
      <button type="button" className="wa-link" onClick={() => setOpen((x) => !x)}>{open ? 'Hide' : 'Manage'} quick replies ({list.length})</button>
      {open && (
        <>
          <ul>{list.map((q) => <li key={q.id}><b>/{q.title}</b> {q.body.slice(0, 60)} <button type="button" onClick={async () => onChange(await staffJson(`/api/admin/whatsapp/quick-replies/${q.id}`, { method: 'DELETE' }))}>×</button></li>)}</ul>
          <input value={title} placeholder="Name, e.g. price" onChange={(e) => setTitle(e.target.value.replace(/\s+/g, '-').toLowerCase())} />
          <textarea rows={2} value={body} placeholder="The text" onChange={(e) => setBody(e.target.value)} />
          <button type="button" className="wa-btn wa-btn--small" onClick={save} disabled={!title || !body}>Save quick reply</button>
          {err && <p className="wa-alert">{err}</p>}
        </>
      )}
    </div>
  )
}

export default function Inbox() {
  const [view, setView] = useState('all')
  const [status, setStatus] = useState('open')
  const [q, setQ] = useState('')
  // A campaign's own inbox: only people sent that template (influencer_collab…). Remembered in this browser.
  const [template, setTemplateRaw] = useState(() => { try { return localStorage.getItem('wa.inbox.template') || '' } catch { return '' } })
  const setTemplate = (v) => { setTemplateRaw(v); try { localStorage.setItem('wa.inbox.template', v) } catch { /* private mode */ } }
  const [dateF, setDateF] = useState('')
  const [picked, setPicked] = useState(() => todayIst())
  const range = dateRange(dateF, picked)
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [sel, setSel] = useState(null)
  const [num, setNum] = useState('')
  const [numErr, setNumErr] = useState('')
  // New chat: any Indian mobile number, stored as its last 10 digits like every chat.
  function startChat(e) {
    e.preventDefault()
    const d = num.replace(/\D/g, '').slice(-10)
    if (!/^[6-9]\d{9}$/.test(d)) { setNumErr('Enter a 10-digit mobile number.'); return }
    setNumErr('')
    setNum('')
    setSel(d)
  }
  const load = useCallback(() => {
    const p = new URLSearchParams({ view, status, q, template, from: range.from, to: range.to })
    return staffJson('/api/admin/whatsapp/chats?' + p).then((d) => { setData(d); setError('') }).catch((e) => setError(e.message))
  }, [view, status, q, template, range.from, range.to])
  const camp = data?.campaigns?.find((c) => c.name === template)
  useEffect(() => { load() }, [load])
  useInterval(load, 8000)

  return (
    <>
      <div className="wa-titlebar">
        <h1>Inbox</h1>
        <div className="wa-actions">
          <div className="wa-seg">
            {[['open', `Open ${data?.counts?.open ?? ''}`], ['resolved', 'Resolved'], ['all', 'All']].map(([id, label]) => (
              <button key={id} type="button" className={status === id ? 'is-on' : ''} onClick={() => setStatus(id)}>{label}</button>
            ))}
          </div>
        </div>
      </div>
      {error && <p className="wa-alert">{error}</p>}
      <section className="wa-dark wa-dark--tabs">
        <div className="wa-tabs-notch">
          {VIEWS.map(([id, label]) => (
            <button key={id} type="button" className={view === id ? 'is-on' : ''} onClick={() => setView(id)}>
              {label}{data && VIEW_COUNT[id] && data.counts[VIEW_COUNT[id]] != null ? <span className="wa-count">{data.counts[VIEW_COUNT[id]]}</span> : null}
            </button>
          ))}
        </div>
        <div className="wa-inbox">
          <div className="wa-inbox-list">
            <form className="wa-search wa-search--dark wa-newchat" onSubmit={startChat}>
              <I name="plus" size={16} />
              <input value={num} inputMode="tel" placeholder="New chat: mobile number" aria-label="New chat mobile number" onChange={(e) => setNum(e.target.value)} />
              <button type="submit" className="wa-btn wa-btn--small wa-btn--lime" disabled={!num.trim()}>Open</button>
            </form>
            {numErr && <p className="wa-alert">{numErr}</p>}
            <label className="wa-campaign">
              <span>Campaign inbox</span>
              <select value={template} onChange={(e) => setTemplate(e.target.value)}>
                <option value="">All chats</option>
                {(data?.campaigns || []).map((c) => <option key={c.name} value={c.name}>{c.name} · {c.people} sent · {c.replied} replied</option>)}
                {template && !camp && data && <option value={template}>{template}</option>}
              </select>
            </label>
            {template && <p className="wa-campaign-note">Only people sent <b>{template}</b>{camp ? ` (${camp.replied} of ${camp.people} replied)` : ''}. <button type="button" className="wa-link" onClick={() => setTemplate('')}>Show all chats</button></p>}
            <div className="wa-search wa-search--dark"><I name="search" size={16} /><input value={q} placeholder="Search name or number" onChange={(e) => setQ(e.target.value)} /></div>
            <div className="wa-datefilter">
              <label className="wa-campaign"><span>Date</span>
                <select value={dateF} onChange={(e) => setDateF(e.target.value)}>
                  {DATE_FILTERS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
                </select>
              </label>
              {dateF === 'pick' && <input type="date" value={picked} max={todayIst()} onChange={(e) => setPicked(e.target.value)} aria-label="Chats on this date" />}
            </div>
            {range.from && data && <p className="wa-campaign-note">{data.chats.length}{data.chats.length >= 200 ? '+' : ''} chat{data.chats.length === 1 ? '' : 's'} with messages {range.from === range.to ? (dayLabel(range.from).length < 10 ? dayLabel(range.from).toLowerCase() : 'on ' + dayLabel(range.from)) : `from ${dayLabel(range.from)} to ${dayLabel(range.to).toLowerCase() === 'today' ? 'today' : dayLabel(range.to)}`}. <button type="button" className="wa-link" onClick={() => setDateF('')}>Any day</button></p>}
            <ul className="wa-list">
              {!data && <li className="wa-empty">Loading…</li>}
              {data?.chats.length === 0 && <li className="wa-empty">No chats here.</li>}
              {data?.chats.map((c) => (
                <li key={c.phone}>
                  <button type="button" className={'wa-row wa-row--btn wa-row--chat' + (sel === c.phone ? ' is-on' : '')} onClick={() => setSel(c.phone)}>
                    <span className="wa-av wa-av--in">{initials(c.name || c.phone.slice(-2))}</span>
                    <span className="wa-row-main">
                      <b>{c.name || c.phone}</b>
                      <span className="wa-row-text">{c.lastDirection === 'out' ? '↩ ' : ''}{c.last}</span>
                    </span>
                    <span className="wa-row-side">
                      <small>{when(c.lastAt)}</small>
                      {c.unread > 0 && <span className="wa-unread">{c.unread}</span>}
                      {c.assignedName && <small className="wa-assigned">{c.assignedName.split(' ')[0]}</small>}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
          {sel ? <Chat key={sel} phone={sel} onChanged={load} /> : <div className="wa-chat"><p className="wa-empty">Choose a chat.</p></div>}
        </div>
      </section>
    </>
  )
}

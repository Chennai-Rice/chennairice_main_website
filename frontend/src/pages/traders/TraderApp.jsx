import { useLayoutEffect, useRef, useState } from 'react'
import gsap from 'gsap'
import { STATUS, TRADERS, reminders, traderById, useTraderDemo, waitLabel } from './demoStore.js'

const reduced = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
const SESSION = 'cr-traders-demo-me'
const REASONS = ['No stock of this pack', 'Too far for us', 'Shop closed today', 'Other reason']

/* The trader's phone screen (owner, 3 Dec 2026): log in with the mobile number + OTP, then one big button for
   each step: Accept → Out for delivery → Delivered (with the customer's 4-digit code). Nothing else to type. */
export default function TraderApp() {
  const [me, setMe] = useState(() => { try { return sessionStorage.getItem(SESSION) } catch { return null } })
  const trader = traderById(me)
  const login = (id) => { try { sessionStorage.setItem(SESSION, id) } catch { /* ignore */ } setMe(id) }
  const logout = () => { try { sessionStorage.removeItem(SESSION) } catch { /* ignore */ } setMe(null) }
  return trader ? <Orders trader={trader} onLogout={logout} /> : <Login onLogin={login} />
}

function Login({ onLogin }) {
  const [phone, setPhone] = useState('')
  const [step, setStep] = useState('phone')
  const [otp, setOtp] = useState('')
  const [err, setErr] = useState('')
  const card = useRef(null)
  const trader = TRADERS.find((t) => t.phone === phone)

  const send = (e) => {
    e.preventDefault()
    if (!/^\d{10}$/.test(phone)) return setErr('Enter your 10-digit mobile number')
    if (!trader) return setErr('This number is not registered as a Chennai Rice trader')
    setErr(''); setStep('otp')
  }
  const verify = (e) => {
    e.preventDefault()
    if (otp !== '1234') { setErr('Wrong OTP, try again'); shake(card.current); return }
    onLogin(trader.id)
  }

  return (
    <div className="tr-login">
      <div className="tr-login-card" ref={card}>
        <div className="tr-brand"><span className="tr-brand-mark">CR</span><div><strong>Chennai Rice</strong><span>Trader deliveries</span></div></div>
        {step === 'phone' ? (
          <form onSubmit={send}>
            <label className="tr-label" htmlFor="tr-phone">Your mobile number</label>
            <div className="tr-phone"><span>+91</span>
              <input id="tr-phone" inputMode="numeric" autoComplete="tel-national" maxLength={10} value={phone}
                onChange={(e) => { setPhone(e.target.value.replace(/\D/g, '')); setErr('') }} placeholder="98765 43210" />
            </div>
            {err && <p className="tr-err" role="alert">{err}</p>}
            <button className="tr-btn tr-btn--primary tr-btn--block" type="submit">Send OTP</button>
            <div className="tr-demo-pick">
              <span>Demo: tap a trader</span>
              {TRADERS.map((t) => <button type="button" key={t.id} onClick={() => { setPhone(t.phone); setErr('') }}>{t.name}</button>)}
            </div>
          </form>
        ) : (
          <form onSubmit={verify}>
            <p className="tr-otp-to">OTP sent to <strong>+91 {phone.slice(0, 5)} {phone.slice(5)}</strong> <button type="button" className="tr-link" onClick={() => { setStep('phone'); setOtp(''); setErr('') }}>Change</button></p>
            <label className="tr-label" htmlFor="tr-otp">Enter the 4-digit OTP</label>
            <CodeInput id="tr-otp" value={otp} onChange={(v) => { setOtp(v); setErr('') }} autoFocus />
            {err && <p className="tr-err" role="alert">{err}</p>}
            <button className="tr-btn tr-btn--primary tr-btn--block" type="submit" disabled={otp.length !== 4}>Login</button>
            <p className="tr-demo-note">Demo OTP: 1234</p>
          </form>
        )}
      </div>
    </div>
  )
}

const TABS = [
  { id: 'new', label: 'New', match: (o) => o.status === 'new' },
  { id: 'todo', label: 'To deliver', match: (o) => o.status === 'accepted' || o.status === 'onway' },
  { id: 'done', label: 'Done', match: (o) => o.status === 'delivered' },
]

function Orders({ trader, onLogout }) {
  const { orders, now, actions } = useTraderDemo()
  const mine = orders.filter((o) => o.traderId === trader.id)
  const [tab, setTab] = useState(() => (mine.some((o) => o.status === 'new') ? 'new' : 'todo'))
  const [toast, setToast] = useState(null)
  const [sheet, setSheet] = useState(null)
  const list = useRef(null)
  const shown = mine.filter(TABS.find((t) => t.id === tab).match).sort((a, b) => a.since - b.since)

  useLayoutEffect(() => {
    if (reduced() || !list.current) return undefined
    const ctx = gsap.context(() => { gsap.from('.tr-card', { y: 14, opacity: 0, duration: 0.35, stagger: 0.06, ease: 'power2.out' }) }, list)
    return () => ctx.revert()
  }, [tab])

  const say = (msg, kind = 'ok') => { setToast({ msg, kind, k: Date.now() }); setTimeout(() => setToast((t) => (t && Date.now() - t.k > 2200 ? null : t)), 2400) }
  // The card slides out, then the order moves on.
  const leave = (el, done) => {
    if (reduced() || !el) return done()
    gsap.timeline({ onComplete: done })
      .to(el, { x: 40, opacity: 0, duration: 0.25, ease: 'power2.in' })
      .to(el, { height: 0, marginTop: 0, marginBottom: 0, paddingTop: 0, paddingBottom: 0, duration: 0.2 })
  }
  const counts = Object.fromEntries(TABS.map((t) => [t.id, mine.filter(t.match).length]))

  return (
    <div className="tr-app">
      <header className="tr-head">
        <div className="tr-head-who">
          <span className="tr-avatar" aria-hidden="true">{trader.name[0]}</span>
          <div><strong>{trader.name}</strong><span>{trader.district}{trader.covers.length ? ` · also ${trader.covers.join(', ')}` : ''}</span></div>
        </div>
        <button type="button" className="tr-link" onClick={onLogout}>Logout</button>
      </header>

      <nav className="tr-tabs" role="tablist">
        {TABS.map((t) => (
          <button key={t.id} role="tab" aria-selected={tab === t.id} className={`tr-tab${tab === t.id ? ' is-on' : ''}`} onClick={() => setTab(t.id)}>
            {t.label}{counts[t.id] > 0 && <span className={`tr-count${t.id === 'new' ? ' tr-count--new' : ''}`}>{counts[t.id]}</span>}
          </button>
        ))}
      </nav>

      {tab === 'done' && <Statement orders={mine.filter((o) => o.status === 'delivered')} now={now} />}

      <div className="tr-list" ref={list}>
        {shown.length === 0 && (
          <div className="tr-empty">
            <span aria-hidden="true">{tab === 'new' ? '☕' : tab === 'todo' ? '✓' : '📦'}</span>
            <p>{tab === 'new' ? 'No new orders right now. We will WhatsApp you when one comes.' : tab === 'todo' ? 'Nothing to deliver. All done!' : 'No deliveries yet this week.'}</p>
          </div>
        )}
        {shown.map((o) => (
          <OrderCard key={o.id} o={o} now={now}
            onAccept={(el) => leave(el, () => { actions.accept(o.id); say('Accepted. It is in To deliver.') })}
            onCant={() => setSheet(o)}
            onOut={() => { actions.outForDelivery(o.id); say('Customer told: your rice is on the way') }}
            onDeliver={(code, el, fail) => {
              if (code !== o.code) { fail(); return }
              leave(el, () => { actions.deliver(o.id, code); say('Delivered ✓ Added to your statement') })
            }} />
        ))}
      </div>

      {sheet && (
        <CantSheet order={sheet} onClose={() => setSheet(null)}
          onPick={(r) => { const id = sheet.id; setSheet(null); actions.cant(id, r); say('Okay. We will give it to another trader.', 'info') }} />
      )}
      {toast && <div key={toast.k} className={`tr-toast tr-toast--${toast.kind}`} role="status">{toast.msg}</div>}
    </div>
  )
}

function OrderCard({ o, now, onAccept, onCant, onOut, onDeliver }) {
  const el = useRef(null)
  const [code, setCode] = useState('')
  const [bad, setBad] = useState(false)
  const r = reminders(o, now)
  const wait = waitLabel(now - o.since)
  return (
    <article ref={el} className={`tr-card tr-card--${o.status}${r.late ? ' is-late' : ''}`}>
      <div className="tr-card-top">
        <span className={`tr-pill tr-pill--${o.status}`}>{STATUS[o.status].label}</span>
        <span className="tr-card-id">#{o.id.slice(-5)}</span>
        {o.status !== 'delivered' && <span className={`tr-wait${r.late ? ' is-late' : r.count ? ' is-warn' : ''}`}>{r.late ? 'Late · ' : ''}{wait}</span>}
      </div>
      <p className="tr-pack"><strong>{o.bags} ×</strong> {o.pack}</p>
      <p className="tr-where">
        <span aria-hidden="true">📍</span> {o.area}, {o.district} · {o.pin}
      </p>
      {o.status !== 'delivered' && o.status !== 'new' && (
        <a className="tr-call" href="tel:+910000000000" onClick={(e) => e.preventDefault()}>📞 Call customer</a>
      )}

      {o.status === 'new' && (
        <div className="tr-actions">
          <button type="button" className="tr-btn tr-btn--go" onClick={() => onAccept(el.current)}>✓ Accept</button>
          <button type="button" className="tr-btn tr-btn--ghost" onClick={onCant}>Can't do</button>
        </div>
      )}
      {o.status === 'accepted' && (
        <div className="tr-actions">
          <button type="button" className="tr-btn tr-btn--primary tr-btn--block" onClick={onOut}>🚚 Out for delivery</button>
        </div>
      )}
      {o.status === 'onway' && (
        <form className="tr-deliver" onSubmit={(e) => {
          e.preventDefault()
          onDeliver(code, el.current, () => { setBad(true); shake(el.current.querySelector('.tr-code')) })
        }}>
          <label className="tr-label" htmlFor={`code-${o.id}`}>Ask the customer for their 4-digit code</label>
          <CodeInput id={`code-${o.id}`} value={code} onChange={(v) => { setCode(v); setBad(false) }} />
          {bad && <p className="tr-err" role="alert">That code is not right. Check with the customer.</p>}
          <button type="submit" className="tr-btn tr-btn--go tr-btn--block" disabled={code.length !== 4}>✓ Delivered</button>
          <p className="tr-demo-note">Demo code: {o.code}</p>
        </form>
      )}
      {o.status === 'delivered' && (
        <p className="tr-done-at">✓ Delivered {new Date(o.since).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}</p>
      )}
    </article>
  )
}

/* Four boxes for a 4-digit code, one hidden input behind them (paste and the phone's OTP autofill work). */
function CodeInput({ id, value, onChange, autoFocus }) {
  return (
    <div className="tr-code">
      <input id={id} className="tr-code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={4} value={value} autoFocus={autoFocus}
        onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, 4))} aria-label="4-digit code" />
      {[0, 1, 2, 3].map((i) => <span key={i} className={`tr-code-box${value.length === i ? ' is-cur' : ''}${value[i] ? ' is-full' : ''}`} aria-hidden="true">{value[i] || ''}</span>)}
    </div>
  )
}

function CantSheet({ order, onClose, onPick }) {
  const panel = useRef(null)
  useLayoutEffect(() => {
    if (reduced()) return undefined
    const t = gsap.fromTo(panel.current, { yPercent: 100 }, { yPercent: 0, duration: 0.35, ease: 'power3.out' })
    return () => t.kill()
  }, [])
  return (
    <div className="tr-sheet-bg" onClick={onClose}>
      <div className="tr-sheet" ref={panel} role="dialog" aria-label="Why can't you deliver?" onClick={(e) => e.stopPropagation()}>
        <span className="tr-sheet-grab" aria-hidden="true" />
        <h3>Why can't you take #{order.id.slice(-5)}?</h3>
        <p>We will pass it to the next trader nearby, or send it by courier.</p>
        {REASONS.map((r) => <button key={r} type="button" className="tr-sheet-opt" onClick={() => onPick(r)}>{r}</button>)}
        <button type="button" className="tr-btn tr-btn--ghost tr-btn--block" onClick={onClose}>Cancel</button>
      </div>
    </div>
  )
}

function Statement({ orders, now }) {
  const week = orders.filter((o) => now - o.since < 7 * 24 * 3600e3)
  const bags = week.reduce((n, o) => n + o.bags, 0)
  return (
    <section className="tr-statement">
      <div><span>This week</span><strong>{week.length}</strong><em>orders</em></div>
      <div><span>Bags delivered</span><strong>{bags}</strong><em>bags</em></div>
      <div><span>Delivery fee</span><strong className="tr-statement-tbd">To be set</strong><em>by Chennai Rice</em></div>
    </section>
  )
}

function shake(el) {
  if (!el || reduced()) return
  gsap.fromTo(el, { x: 0 }, { x: 0, keyframes: { x: [-8, 8, -6, 6, -3, 0] }, duration: 0.4, ease: 'power1.out' })
}

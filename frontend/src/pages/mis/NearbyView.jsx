import { useRef, useState } from 'react'
import { staffFetch, staffJson } from '../../services/staffAuth.js'
import { downloadCsv } from './aggregate.js'

/**
 * MIS → Nearby parties (5 Dec 2026): type a PIN code or an area and see the parties of the party master (Particulars,
 * Salesman, Address, Contact: the Tally CSV uploaded here and kept in the database, else the MIS sheet's party tab) nearest to it, closest first, with the distance in km. No distance
 * filter (owner): the nearest 50, and more on request.
 * The search runs on the server (backend/lib/sales/nearby.js): distances are straight-line km between PIN code centres.
 */
const STEP = 50
const num = (n) => Number(n).toLocaleString('en-IN')
const kmText = (k) => (k < 1 ? '< 1 km' : `${k.toLocaleString('en-IN', { maximumFractionDigits: 1 })} km`)
const mapUrl = (p) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${p.name.split(',')[0]}, ${p.address}`)}`

export default function NearbyView() {
  const [q, setQ] = useState('')
  const [res, setRes] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [upload, setUpload] = useState({ busy: false, msg: '', err: '' })
  const fileRef = useRef(null)

  const search = async ({ text = q, pin = '', limit = STEP } = {}) => {
    if (!text.trim() && !pin) return
    setBusy(true)
    setError('')
    try {
      const qs = new URLSearchParams({ q: text.trim(), limit: String(limit) })
      if (pin) qs.set('pin', pin)
      setRes(await staffJson('/api/admin/mis/nearby?' + qs))
    } catch (err) {
      setError(err.message || 'Could not search.')
    } finally {
      setBusy(false)
    }
  }
  // The party master CSV (Tally export) goes to the server as it is; it replaces the list kept in the database.
  const uploadFile = async (file) => {
    if (!file) return
    setUpload({ busy: true, msg: '', err: '' })
    try {
      const text = await file.text()
      const res2 = await staffFetch('/api/admin/mis/parties?filename=' + encodeURIComponent(file.name), { method: 'POST', body: text, headers: { 'Content-Type': 'text/csv' } })
      const out = await res2.json()
      setUpload({ busy: false, err: '', msg: `Saved: ${num(out.count)} parties (${num(out.placed)} with a location).` })
      if (q.trim()) search({ text: q, pin: res?.place?.pin || '' })
    } catch (err) {
      setUpload({ busy: false, msg: '', err: err.message || 'Could not upload the file.' })
    } finally {
      if (fileRef.current) fileRef.current.value = ''
    }
  }
  const exportList = () => downloadCsv(
    `nearby-parties-${res.place.pin}.csv`,
    ['Distance (km)', 'Particulars', 'Salesman', 'Address', 'PIN code', 'District', 'Contact person', 'Phone', 'Location'],
    res.results.map((p) => [p.km, p.name, p.salesman, p.address, p.pin, p.district, p.person, p.phone, p.approx ? 'Approximate' : 'PIN code']),
  )

  const info = res?.info
  return (
    <>
      <section className="mis-panel mis-nearby">
        <form className="mis-nearby-form" onSubmit={(e) => { e.preventDefault(); search() }}>
          <label className="mis-nearby-q">
            <span>PIN code or area</span>
            <input type="search" inputMode="search" placeholder="e.g. 600107 or Anna Nagar" value={q} onChange={(e) => setQ(e.target.value)} maxLength={80} autoFocus />
          </label>
          <button type="submit" className="mis-btn mis-btn-primary" disabled={busy || !q.trim()}>
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4.5 4.5" /></svg>
            {busy ? 'Searching…' : 'Search'}
          </button>
        </form>
        <p className="mis-nearby-note">Distances are straight-line km between PIN code centres (not road distance). Parties with no PIN in their address are placed by the area or town written in it and marked ≈.</p>
        <div className="mis-nearby-upload">
          <input ref={fileRef} type="file" accept=".csv,text/csv" hidden onChange={(e) => uploadFile(e.target.files?.[0])} />
          <button type="button" className="mis-btn" disabled={upload.busy} onClick={() => fileRef.current?.click()}>
            {upload.busy ? 'Uploading…' : 'Upload party list (CSV)'}
          </button>
          <span className="mis-nearby-note">
            {upload.msg || (info?.source === 'upload'
              ? `Party list: ${num(info.count)} parties, uploaded ${info.uploadedAt ? new Date(info.uploadedAt).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' }) : ''}${info.uploadedBy ? ' by ' + info.uploadedBy : ''}`
              : 'The party master exported from Tally (Sl No., Particulars, Salesman, Address, Contact…). A new upload replaces the list.')}
          </span>
        </div>
        {upload.err && <p className="mis-warn" role="alert">{upload.err}</p>}
      </section>

      {error && <div className="mis-alert" role="alert"><p>{error}</p></div>}

      {info && !info.found && (
        <p className="mis-warn">
          {info.error ? info.error + ' ' : 'No party list yet. '}Press <strong>Upload party list (CSV)</strong> above and choose the party master exported
          from Tally (columns Sl No., Particulars, Salesman, Address, Contact Person, Contact Number-1, Contact Number-2), then search again.
        </p>
      )}

      {res && info?.found && !res.place && (
        <p className="mis-warn">No place found for “{res.query}”. Type a 6-digit PIN code in Tamil Nadu or Puducherry, or an area or town name.</p>
      )}

      {res?.place && info?.found && (
        <section className="mis-panel">
          <div className="mis-nearby-head">
            <div>
              <h2>Nearest part{res.results.length === 1 ? 'y' : 'ies'} to {res.place.label}</h2>
              <p className="mis-sub">
                {res.place.approx && 'This PIN code’s location is estimated, so distances are rough. '}
                {info && `${num(info.placed)} of ${num(info.count)} parties have a location`}{res.unplaced ? ` · ${num(res.unplaced)} could not be placed` : ''}
              </p>
            </div>
            {res.results.length > 0 && <button type="button" className="mis-btn" onClick={exportList}>Export {num(res.results.length)}</button>}
          </div>
          {res.choices?.length > 0 && (
            <div className="mis-nearby-choices">
              <span>Did you mean:</span>
              {res.choices.map((c) => (
                <button key={c.pin} type="button" className="mis-link" onClick={() => search({ text: q, pin: c.pin })}>{c.label}</button>
              ))}
            </div>
          )}
          {res.results.length === 0
            ? <p className="mis-sub">No parties with a location yet.</p>
            : (
              <div className="mis-scroll">
                <table className="mis-table">
                  <thead>
                    <tr><th className="r">Distance</th><th>Particulars</th><th>Salesman</th><th>Address</th><th>Contact</th><th /></tr>
                  </thead>
                  <tbody>
                    {res.results.map((p, i) => (
                      <tr key={`${p.sl}-${i}`}>
                        <td className="r nowrap" title={p.approx ? 'Approximate: placed by the area named in the address' : `PIN ${p.pin}`}>{p.approx ? '≈ ' : ''}{kmText(p.km)}</td>
                        <td><strong>{p.name}</strong>{p.district && <><br /><small>{p.district}{p.pin ? ` · ${p.pin}` : p.area ? ` · ${p.area}` : ''}</small></>}</td>
                        <td className="nowrap">{p.salesman || <small>—</small>}</td>
                        <td>{p.address}</td>
                        <td>
                          {p.person && <>{p.person}<br /></>}
                          {p.phone.split(', ').filter(Boolean).map((ph) => <a key={ph} href={`tel:${ph}`} className="nowrap">{ph} </a>)}
                        </td>
                        <td className="nowrap"><a href={mapUrl(p)} target="_blank" rel="noopener noreferrer">Map ↗</a></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          {res.more > 0 && (
            <p className="mis-sub">
              Showing the nearest {num(res.results.length)} of {num(res.results.length + res.more)}.{' '}
              <button type="button" className="mis-link" disabled={busy} onClick={() => search({ text: q, pin: res.place.pin, limit: res.results.length + STEP })}>Show {num(Math.min(STEP, res.more))} more</button>
            </p>
          )}
        </section>
      )}
    </>
  )
}

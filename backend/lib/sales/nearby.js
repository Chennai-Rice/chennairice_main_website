// MIS dashboard → "Nearby parties" (owner, 5 Dec 2026): type a PIN code or an area, get the parties (dealers / shops
// from the party master: Particulars, Salesman, Address, Contact) nearest to it, closest first, with the distance in km.
//
// The parties are read from the MIS sheet's party tab (any tab with a Particulars and an Address column) (the party master pasted or imported as it is: the header
// row "Sl No. | Particulars | Salesman | Address | Contact Person | Contact Number-1 | Contact Number-2" is found
// wherever it is, rows above it are ignored). Each party is placed by the PIN code in its address; one with no PIN is
// placed by the area or town its address (or name) mentions, and marked approximate.
//
// Locations come from data/tn-pins.js (India Post's PIN directory, bundled: no lookup leaves the server). Distances are
// straight-line km between PIN code centres, not road distance: good for "who is near", not for route planning.
import geo from './data/tn-pins.js'

const R = 6371
const rad = (d) => (d * Math.PI) / 180
/** Straight-line distance in km between two [lat, lng]. */
export function km(a, b) {
  const dLat = rad(b[0] - a[0])
  const dLng = rad(b[1] - a[1])
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)))
}

const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').replace(/\s*,\s*(,\s*)+/g, ', ').trim()
const key = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const norm = (h) => String(h ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')

/** A PIN's location: { pin, lat, lng, approx, district } or null when the PIN is not in the list. */
export function pinPoint(pin) {
  const p = geo.pins[String(pin)]
  return p ? { pin: String(pin), lat: p[0], lng: p[1], approx: Boolean(p[2]), district: p[3] } : null
}

// Words that are post-office names somewhere but in an address are just part of a street or shop name.
const GENERIC = new Set(('nagar palayam pettai pet road street colony market bazaar bazar main cross east west north south ' +
  'new old big small periya chinna puram puthur pudur kottai salai layout extension town village post office station ' +
  'junction temple school college hospital bus stand opp near lane avenue phase block sector garden gardens park ' +
  'industrial estate complex mill mills palli agraharam').split(' '))

// One spelling for names written several ways, used on both sides (the address typed and the post-office list):
// "Tiruppur", "Thiruppur" and "Tirupur" are one town; "Kancheepuram" is "Kanchipuram".
const SPELLING = {
  tiruppur: 'tirupur', thiruppur: 'tirupur', kancheepuram: 'kanchipuram', thoothukudi: 'tuticorin',
  thoothukkudi: 'tuticorin', viluppuram: 'villupuram', vilupuram: 'villupuram', puducherry: 'pondicherry', pondy: 'pondicherry',
  thiruvallur: 'tiruvallur', thiruvarur: 'tiruvarur', thiruvannamalai: 'tiruvannamalai', thirunelveli: 'tirunelveli',
  sivagangai: 'sivaganga', kovai: 'coimbatore', tirupattur: 'tirupathur', thirupathur: 'tirupathur', thiruppathur: 'tirupathur',
  kanyakumari: 'kanniyakumari', nilgiri: 'nilgiris', trichy: 'tiruchirappalli', tiruchirapalli: 'tiruchirappalli', tiruchy: 'tiruchirappalli',
}
const spell = (k) => k.split(' ').map((w) => SPELLING[w] || w).join(' ')
const title = (k) => k.replace(/\b[a-z]/g, (c) => c.toUpperCase())

// How a name sounds, to match spellings the list does not have (owner, 7 Dec 2026): Vayasarpadi = Vyasarpadi,
// Ayyanavaram = Aynavaram, Tiruvettiyur = Tiruvottiyur, Guduvanchery = Guduvancheri, Washermenpet = Washermanpet,
// Thirumullaivoyal = Tirumullaivoyal. Per word: th/sh/ph as t/s/p, double letters single, then the first letter and the
// consonants after it.
const skelWord = (w) => {
  const x = w.replace(/th/g, 't').replace(/sh/g, 's').replace(/ph/g, 'p').replace(/(.)\1+/g, '$1')
  return (x[0] + x.slice(1).replace(/[aeiouy]/g, '')).replace(/(.)\1+/g, '$1')
}
const skel = (k) => k.split(' ').filter(Boolean).map(skelWord).join(' ')

// A district written in an address → the districts of the post-office list it may mean: Chennai's suburbs are filed
// under Tiruvallur, Chengalpattu and Kanchipuram; addresses still name the district a new one was carved from.
const DISTRICT_ALIAS = {
  chennai: ['chennai', 'tiruvallur', 'chengalpattu', 'kanchipuram'], kanchipuram: ['kanchipuram', 'chengalpattu'],
  chengalpattu: ['chengalpattu', 'kanchipuram'], vellore: ['vellore', 'ranipet', 'tirupathur'], villupuram: ['villupuram', 'kallakurichi'],
  tirunelveli: ['tirunelveli', 'tenkasi'], nagapattinam: ['nagapattinam', 'mayiladuthurai'], coimbatore: ['coimbatore', 'tirupur'],
  tirupur: ['tirupur', 'coimbatore', 'erode'], erode: ['erode', 'tirupur'], nilgiris: ['the nilgiris'], ooty: ['the nilgiris'],
  karaikal: ['karaikal', 'pondicherry'], pondicherry: ['pondicherry', 'karaikal'],
}

// Area names (post offices). Names of 4+ letters only, generic words left out. Each area keeps its PINs with the
// district and whether it is the head office (the town centre), to choose between areas of the same name.
let AREAS = null
let DISTRICTS = null
function areas() {
  if (AREAS) return AREAS
  const seen = new Map()
  for (const [name, pin, ho] of geo.places) {
    // "Manali SO Tiruvallur", "Madhavaram SO Tiruvallur": the office type and district stuck to the name are not part of it.
    const k = spell(key(name).replace(/ (?:s o|b o|h o|so|bo|ho|po)(?: .*)?$/, ''))
    // "Old Perungalathur" is also Perungalathur, as addresses write it.
    const bare = k.replace(/^(?:old|new|east|west|north|south) /, '')
    for (const n of new Set([k, bare])) {
      if (n.replace(/ /g, '').length < 4 || /^d/.test(n) || GENERIC.has(n)) continue
      if (!seen.has(n)) seen.set(n, { name: title(n), k: n, s: skel(n), pins: new Map() })
      if (!seen.get(n).pins.has(pin)) seen.get(n).pins.set(pin, { ho: Boolean(ho), district: spell(key(geo.pins[pin]?.[3])) })
    }
  }
  AREAS = [...seen.values()].sort((a, b) => b.k.length - a.k.length)
  DISTRICTS = new Set([...Object.values(geo.pins).map((p) => spell(key(p[3]))), ...Object.keys(DISTRICT_ALIAS)])
  return AREAS
}

/** The districts written in a text (as the post-office list names them). */
function districtsIn(text) {
  areas()
  const words = ' ' + spell(key(text)) + ' '
  const out = new Set()
  for (const d of DISTRICTS) if (words.includes(' ' + d + ' ')) for (const x of DISTRICT_ALIAS[d] || [d]) out.add(x)
  return out
}

/** Of an area's PINs, the one meant here: in a district the text names, then the head office, then the lowest PIN. */
function pickPin(area, districts = new Set()) {
  const score = ([pin, v]) => (districts.has(v.district) ? 4 : 0) + (v.ho ? 2 : 0) - Number(pin) / 1e7
  return [...area.pins].sort((a, b) => score(b) - score(a))[0][0]
}

/** The last PIN code (6xxxxx, Tamil Nadu / Puducherry) written in an address; "600 040" counts. */
export function pinOf(text) {
  const t = String(text || '').replace(/(\d{3})\s(\d{3})(?!\d)/g, '$1$2')
  const all = [...t.matchAll(/(?<!\d)(6[0-4]\d{4})(?!\d)/g)].map((m) => m[1]).filter((p) => geo.pins[p])
  if (all.length) return all[all.length - 1]
  // The city's short form (owner, 7 Dec 2026): "Chennai-68", "Chennai - 23", "Madras 14" is 600068, 600023, 600014.
  const short = [...t.matchAll(/\b(?:chennai|madras)\s*[-–.:,]?\s*(\d{1,3})(?![\w/])/gi)].map((m) => '600' + m[1].padStart(3, '0')).filter((p) => geo.pins[p])
  return short.length ? short[short.length - 1] : ''
}

/** The area named in free text (an address with no PIN, or a party's name): { name, pin } or null. */
export function areaIn(text, context = '') {
  // "Salem Main Road", "Vellore Road": a road named after another town says nothing about where the shop is.
  const t = ' ' + spell(key(String(text || '').replace(/\b[a-z.]+\s+(?:main\s+)?(?:road|raod|rd|salai|high road)\b/gi, ' '))) + ' '
  if (t.trim().length < 4) return null
  // The districts written here, or in the context (the address, when the text is the party's name).
  const districts = districtsIn(t + ' ' + context)
  let best = null
  for (const a of areas()) {
    const at = t.lastIndexOf(' ' + a.k + ' ')
    if (at < 0) continue
    // The address names a district and this area has no post office there: it is another place of the same name.
    if (districts.size && ![...a.pins.values()].some((v) => districts.has(v.district))) continue
    // A town or area beats a district name (more exact), and Chennai beats other district names ("Chennai, Chengalpattu" is a
    // Chennai suburb, not Chengalpattu town); then the name written last (usually the town); then the longest.
    const town = !DISTRICTS.has(a.k) ? 2 : a.k === 'chennai' ? 1 : 0
    if (!best || town > best.town || (town === best.town && (at > best.at || (at === best.at && a.k.length > best.a.k.length)))) best = { a, at, town }
  }
  // No town or area written as the list spells it: the same name spelt another way (by sound; 5+ consonants, so short
  // names do not match by chance). Districts are left to the exact pass.
  if (!best || best.town < 2) {
    const ts = ' ' + skel(t) + ' '
    let near = null
    for (const a of areas()) {
      if (DISTRICTS.has(a.k) || a.s.replace(/ /g, '').length < 5 || GENERIC.has(a.k)) continue
      const at = ts.lastIndexOf(' ' + a.s + ' ')
      if (at < 0) continue
      if (districts.size && ![...a.pins.values()].some((v) => districts.has(v.district))) continue
      if (!near || at > near.at || (at === near.at && a.s.length > near.a.s.length)) near = { a, at, town: 2 }
    }
    if (near) best = near
  }
  // Only district names matched and one of them is Chennai: the city (its head office), not the other district's town.
  if (best && best.town === 0 && t.includes(' chennai ')) best = null
  if (best) return { name: best.a.name, pin: pickPin(best.a, districts), district: best.town === 0 }
  // Only a district is written ("…, Chennai"): its head office stands in for it.
  let last = null
  for (const d of DISTRICTS) {
    const at = t.lastIndexOf(' ' + d + ' ')
    if (at >= 0 && (!last || at > last.at)) last = { d, at }
  }
  if (t.includes(' chennai ')) last = { d: 'chennai', at: 0 } // the city wins over the district around it
  const district = last && (DISTRICT_ALIAS[last.d] || [last.d])[0]
  const pin = district && districtCentre(district)
  return pin ? { name: geo.pins[pin][3], pin, district: true } : null
}

// A district's head office: the H.O named after the district, else its first H.O, else its lowest PIN.
const CENTRES = new Map()
function districtCentre(district) {
  if (CENTRES.has(district)) return CENTRES.get(district)
  const inside = geo.places.filter(([, pin]) => spell(key(geo.pins[pin]?.[3])) === district)
  const named = inside.find(([n, , ho]) => ho && key(n).startsWith(district.slice(0, 5)))
  const pin = (named || inside.find(([, , ho]) => ho) || inside.sort((a, b) => a[1].localeCompare(b[1]))[0])?.[1] || null
  CENTRES.set(district, pin)
  return pin
}

/** The party master tab (rows of cells) as parties with a location. */
export function parseParties(matrix) {
  const rows = Array.isArray(matrix) ? matrix : []
  const head = rows.findIndex((r) => (r || []).some((c) => norm(c) === 'particulars') && (r || []).some((c) => norm(c) === 'address'))
  if (head < 0) return { parties: [], found: false }
  const h = rows[head].map(norm)
  const col = (...names) => { for (const n of names) { const i = h.findIndex((x) => x === n || (n.length > 5 && x.startsWith(n))); if (i >= 0) return i } return -1 }
  const c = {
    sl: col('slno', 'sl', 'sno'), name: col('particulars', 'partyname', 'name'), salesman: col('salesman', 'salesperson'),
    address: col('address'), person: col('contactperson'), p1: col('contactnumber1', 'contactnumber', 'phone', 'mobile'), p2: col('contactnumber2'),
  }
  const cell = (r, i) => (i >= 0 ? clean(r[i]) : '')
  const na = (v) => (/^#n\/?a$/i.test(v) ? '' : v)
  const parties = []
  for (const r of rows.slice(head + 1)) {
    const name = cell(r, c.name)
    const address = cell(r, c.address)
    if (!name || norm(name) === 'particulars') continue
    const phones = [...new Set([na(cell(r, c.p1)), na(cell(r, c.p2))].join(',').split(/[,/]/)
      .map((s) => s.replace(/^\s*\+91-?/, '').replace(/\D/g, '')).filter((s) => s.length >= 8))].join(', ')
    let pin = pinOf(address)
    let placedBy = pin ? 'pin' : ''
    let area = ''
    if (!pin) {
      // The address names only a city or district ("…, Chennai, Chengalpattu"): a town in the party's name is more exact
      // ("Puvi Store-Perungalattur"), and so is the district the name gives ("Patturaja Agro Foods, Chengalpattu").
      const byAddress = areaIn(address)
      const byName = !byAddress || byAddress.district ? areaIn(name, address) : null
      const hit = byName && (!byAddress || !byName.district || byName.pin !== byAddress.pin) ? byName : byAddress
      if (hit) { pin = hit.pin; placedBy = 'area'; area = hit.name }
    }
    const pt = pin ? pinPoint(pin) : null
    parties.push({
      sl: cell(r, c.sl), name, salesman: na(cell(r, c.salesman)), address, person: na(cell(r, c.person)), phone: phones,
      pin: placedBy === 'pin' ? pin : '', area, district: pt?.district || '',
      lat: pt?.lat ?? null, lng: pt?.lng ?? null, approx: placedBy === 'area' || Boolean(pt?.approx), placed: Boolean(pt),
    })
  }
  return { parties, found: true }
}

/** What the search box typed: a PIN code or an area name → the places it can mean (best first). */
export function resolvePlace(q) {
  const text = clean(q)
  const digits = text.replace(/\s/g, '')
  if (/^\d{6}$/.test(digits)) {
    const p = pinPoint(digits)
    if (!p) return []
    const names = geo.places.filter(([, pin]) => pin === digits).map(([n]) => n)
    return [{ ...p, label: `${digits} · ${names.slice(0, 3).join(', ') || p.district}${names.length > 3 ? '…' : ''}` }]
  }
  const k = spell(key(text))
  if (k.length < 3) return []
  const out = []
  const push = (a, how) => {
    const first = pickPin(a)
    for (const pin of [first, ...[...a.pins.keys()].filter((p) => p !== first).sort()]) {
      if (out.some((o) => o.pin === pin)) continue
      const p = pinPoint(pin)
      if (p) out.push({ ...p, label: `${a.name} · ${pin} · ${p.district}`, how })
    }
  }
  for (const a of areas()) if (a.k === k) push(a, 'exact')
  for (const a of areas()) if (a.k !== k && a.k.startsWith(k)) push(a, 'starts')
  for (const a of areas()) if (!a.k.startsWith(k) && a.k.includes(k)) push(a, 'contains')
  return out.slice(0, 12)
}

/**
 * The parties nearest the place `q` (a PIN or area; `pin` picks one of several matches), nearest first, no distance
 * limit (owner, 5 Dec 2026: no km filter). `limit` parties at a time (25–500).
 * Returns { query, place, choices, results, more, unplaced, total }.
 */
export function nearbyParties(parties, { q, pin = '', limit = 50 } = {}) {
  const choices = resolvePlace(pin || q)
  const place = choices[0] || null
  const n = Math.min(500, Math.max(25, Number(limit) || 50))
  if (!place) return { query: clean(q), place: null, choices: [], results: [], more: 0, unplaced: 0, total: parties.length }
  const from = [place.lat, place.lng]
  const results = parties
    .filter((p) => p.placed)
    .map((p) => ({ ...p, km: Math.round(km(from, [p.lat, p.lng]) * 10) / 10 }))
    .sort((a, b) => a.km - b.km || Number(a.approx) - Number(b.approx) || a.name.localeCompare(b.name))
  return {
    query: clean(q), place, choices: pin ? [] : choices.slice(1),
    results: results.slice(0, n), more: Math.max(0, results.length - n),
    unplaced: parties.filter((p) => !p.placed).length, total: parties.length,
  }
}

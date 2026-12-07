// Builds backend/lib/sales/data/tn-pins.js (PIN code locations for the MIS "Nearby parties" search) from three open
// lists:
//   OpenStreetMap's postcode areas (Nominatim search ?postalcode=…&country=in, ODbL), looked up once per PIN and saved
//     as osm-pins.json { PIN: [lat, lng, state, district] | null }: the main source (owner, 5 Dec 2026: India Post and
//     GeoNames both had central Chennai PINs kilometres out, e.g. 600084 Flowers Road placed near Avadi);
//   India Post's All India Pincode Directory (data.gov.in, GODL; copy github.com/dropdevrahul/pincodes-india, pincode.csv)
//   GeoNames' India postal codes (download.geonames.org/export/zip/IN.zip → IN.txt, CC BY 4.0).
// usage: node scripts/build-tn-pins.mjs pincode.csv IN.txt osm-pins.json backend/lib/sales/data/tn-pins.js
import fs from 'node:fs'
const [,, ipFile, gnFile, osmFile, outFile] = process.argv
const osm = JSON.parse(fs.readFileSync(osmFile, 'utf8'))
const parse = (line) => [...line.matchAll(/"([^"]*)"|([^,]+)|(?<=,|^)(?=,|$)/g)].map((m) => m[1] ?? m[2] ?? '')
const title = (s) => String(s || '').toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase())
const clean = (s) => String(s || '').replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+(S\.?O|B\.?O|H\.?O|N\.?D\.?\s*S\.?O|NDS\.?O|SO|BO|HO|PO)\.?\s*$/i, '').replace(/\s+/g, ' ').trim()
const inTN = (lat, lng) => lat > 7.8 && lat < 13.8 && lng > 75.9 && lng < 80.6
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }
const rad = (d) => (d * Math.PI) / 180
const km = (a, b) => { const h = Math.sin(rad(b[0] - a[0]) / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(rad(b[1] - a[1]) / 2) ** 2; return 12742 * Math.asin(Math.min(1, Math.sqrt(h))) }

// India Post: post offices per PIN.
const lines = fs.readFileSync(ipFile, 'utf8').split(/\r?\n/).filter(Boolean)
const head = parse(lines[0])
const I = Object.fromEntries(['OfficeName', 'Pincode', 'OfficeType', 'District', 'Latitude', 'Longitude'].map((n) => [n, head.indexOf(n)]))
const ip = new Map()
const coordPins = new Map() // "lat,lng" → { pins:Set, hoPin }
for (const line of lines.slice(1)) {
  const r = parse(line)
  const pin = r[I.Pincode]
  if (!/^6[0-4]\d{4}$/.test(pin)) continue
  const g = ip.get(pin) || { pts: [], places: new Map(), districts: {} }
  const lat = Number(r[I.Latitude]); const lng = Number(r[I.Longitude])
  const ho = r[I.OfficeType] === 'HO'
  if (inTN(lat, lng)) {
    g.pts.push({ lat, lng, ho })
    const c = `${lat},${lng}`
    const cp = coordPins.get(c) || { pins: new Set(), hoPin: '' }
    cp.pins.add(pin); if (ho) cp.hoPin = pin
    coordPins.set(c, cp)
  }
  const d = title(r[I.District]); g.districts[d] = (g.districts[d] || 0) + 1
  const p = clean(r[I.OfficeName]); if (p.length >= 3) g.places.set(p, (g.places.get(p) || 0) | (ho ? 1 : 0))
  ip.set(pin, g)
}
// GeoNames: best-accuracy point per PIN.
const gn = new Map()
for (const r of fs.readFileSync(gnFile, 'utf8').split('\n').map((l) => l.split('\t'))) {
  if (!/^6[0-4]\d{4}$/.test(r[1])) continue
  const lat = +r[9]; const lng = +r[10]; const acc = +r[11] || 1
  if (!inTN(lat, lng)) continue
  const g = gn.get(r[1]) || { acc: 0, pts: [] }
  if (acc > g.acc) { g.acc = acc; g.pts = [] }
  if (acc === g.acc) g.pts.push([lat, lng])
  gn.set(r[1], g)
}

// India Post's location per PIN: a location shared by several PINs belongs to the one whose head office it is (or to
// none): it was copied to the others. Then the head office, else the median of the post offices.
const ipPoint = new Map()
for (const [pin, g] of ip) {
  const own = g.pts.filter((p) => { const cp = coordPins.get(`${p.lat},${p.lng}`); return cp.pins.size === 1 || cp.hoPin === pin })
  if (!own.length) continue
  const ho = own.filter((p) => p.ho)
  const use = ho.length ? ho : own
  ipPoint.set(pin, { at: [median(use.map((p) => p.lat)), median(use.map((p) => p.lng))], n: own.length })
}
// The neighbourhood of a PIN: the median of the India Post locations of the PINs with the same first 4 digits (else 3).
const groupMedian = (len) => {
  const m = new Map()
  for (const [pin, v] of ipPoint) { const k = pin.slice(0, len); if (!m.has(k)) m.set(k, []); m.get(k).push(v.at) }
  return new Map([...m].map(([k, pts]) => [k, { at: [median(pts.map((p) => p[0])), median(pts.map((p) => p[1]))], n: pts.length }]))
}
const g4 = groupMedian(4); const g3 = groupMedian(3)
const near = (pin) => { const a = g4.get(pin.slice(0, 4)); return a && a.n >= 3 ? a.at : g3.get(pin.slice(0, 3))?.at }

const pins = {}
const places = []
const stats = { osm: 0, osmOverruled: 0, ip: 0, gn: 0, agree: 0, rough: 0, none: 0 }
for (const pin of [...new Set([...ip.keys(), ...gn.keys()])].sort()) {
  const a = ipPoint.get(pin)?.at
  const gg = gn.get(pin)
  const b = gg ? [gg.pts.reduce((t, p) => t + p[0], 0) / gg.pts.length, gg.pts.reduce((t, p) => t + p[1], 0) / gg.pts.length] : null
  const ref = near(pin)
  let at = null; let rough = 0
  const o = osm[pin] && inTN(osm[pin][0], osm[pin][1]) && /tamil|puducherry|pondicherry|^$/i.test(osm[pin][2] || '') ? [osm[pin][0], osm[pin][1]] : null
  // OpenStreetMap first; it is overruled only when India Post and GeoNames agree with each other and it is far (over
  // 15 km) from both.
  if (o && !(a && b && km(a, b) <= 3 && km(o, a) > 15 && km(o, b) > 15)) { at = o; stats.osm++ }
  else if (a && b && km(a, b) <= 3) { at = a; stats.agree++; if (o) stats.osmOverruled++ }
  else if (a && b) {
    // They disagree: the one nearer the neighbouring PINs wins; a GeoNames estimate (accuracy 1) only beats India Post
    // when India Post's is clearly out of place (over 25 km from the neighbours).
    const da = ref ? km(a, ref) : 0; const db = ref ? km(b, ref) : 0
    const useB = gg.acc > 1 ? db < da : da > 25 && db < da
    at = useB ? b : a; stats[useB ? 'gn' : 'ip']++
  } else if (a) { at = a; stats.ip++ }
  else if (b) { at = b; rough = gg.acc === 1 ? 1 : 0; stats.gn++ }
  else { stats.none++; continue }
  // Less certain: the two lists did not agree and the location is far (over 15 km) from the neighbouring PINs.
  if (at !== o && !(a && b && km(a, b) <= 3) && ref && km(at, ref) > 15) rough = 1
  if (rough) stats.rough++
  const g = ip.get(pin)
  const district = g ? Object.entries(g.districts).sort((x, y) => y[1] - x[1])[0][0] : ''
  pins[pin] = [Math.round(at[0] * 1e4) / 1e4, Math.round(at[1] * 1e4) / 1e4, rough, district]
  if (g) for (const [p, h] of g.places) places.push(h ? [p, pin, 1] : [p, pin])
}
const banner = `// PIN code locations for Tamil Nadu and Puducherry (PINs 60xxxx–64xxxx), for the MIS dashboard's "Nearby parties"
// search (5 Dec 2026; OpenStreetMap first since 7 Dec 2026). Locations: OpenStreetMap's postcode areas (© OpenStreetMap
// contributors, ODbL), unless India Post's All India Pincode Directory (data.gov.in, Government Open Data License – India)
// and GeoNames' postal codes (www.geonames.org, CC BY 4.0) agree with each other and it is over 15 km from both; with no
// OpenStreetMap location, India Post and GeoNames, the one nearer the neighbouring PINs when they disagree. pins: PIN → [lat, lng, rough (1 = the location is less certain),
// district]; places: [post office name, PIN, 1 when it is the head office (the town centre)].
// Generated file: rebuild rather than edit by hand.
`
fs.writeFileSync(outFile, banner + 'export default ' + JSON.stringify({ pins, places }) + '\n')
console.log({ pins: Object.keys(pins).length, ...stats, places: places.length, bytes: fs.statSync(outFile).size })
for (const p of ['600026', '600040', '600045', '600107', '600017', '641601', '638452']) console.log(p, pins[p])

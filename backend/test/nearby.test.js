// MIS → Nearby parties (owner, 5 Dec 2026): parties from the PARTIES tab, placed by PIN (or area), nearest first.
import test from 'node:test'
import assert from 'node:assert/strict'
import { km, pinOf, areaIn, parseParties, resolvePlace, nearbyParties, pinPoint } from '../lib/sales/nearby.js'

// The party master as it comes out of the accounts software: title rows first, then the header.
const SHEET = [
  ['CHENNAI RICE INDUSTRIES INDIA (P) LTD.,'],
  ['Party list'],
  ['Sl No.', 'Particulars', 'Salesman', 'Address', 'Contact Person', 'Contact Number-1', 'Contact Number-2'],
  ['1', 'Test Traders, Koyambedu', 'Rajan', 'No. 11, Food Grain Market, Koyambedu, Chennai- 600107', 'Ravi', '#N/A', '+91-98400 00001'],
  ['2', 'Test Stores, Anna Nagar', 'Rajan', '5, 2nd Avenue, Anna Nagar, Chennai 600 040', '', '9840000002', ''],
  ['3', 'Test Agency, Tirupur', 'Murugantham', '64a, Trichy Road, Palladam, Tiruppur', '', '9840000003', ''],
  ['4', 'Test Mart, Salem', '#N/A', '17, Main Bazaar, Salem - 636001', '', '9840000004/9840000005', ''],
  ['5', 'Nowhere Co', 'Rajan', 'Shop 4', '', '', ''],
]

test('km: straight-line distance (Chennai Central to Salem ≈ 280 km)', () => {
  const d = km([13.0827, 80.2707], [11.6643, 78.146])
  assert.ok(d > 270 && d < 290, String(d))
  assert.equal(km([12, 80], [12, 80]), 0)
})

test('pinOf: the last Tamil Nadu PIN in an address; "600 040" counts; unknown PINs are ignored', () => {
  assert.equal(pinOf('Koyambedu, Chennai- 600107'), '600107')
  assert.equal(pinOf('Anna Nagar, Chennai 600 040'), '600040')
  assert.equal(pinOf('Door 600001, Salem 636001'), '636001')
  assert.equal(pinOf('Bengaluru 560001'), '')
  assert.equal(pinOf('Ph 9443331687'), '')
})

test('areaIn: the town written in an address; spelling and district decide between places of the same name', () => {
  assert.equal(areaIn('64a, Trichy Road, Palladam, Tiruppur')?.name, 'Palladam')
  // "Tiruppur" alone is the town (Tirupur H.O), not the village of that name in Pudukkottai
  assert.equal(areaIn('Postal Colony College Road, Tiruppur')?.pin, '641601')
  // a road named after a town does not place the shop there
  assert.notEqual(pinPoint(areaIn('Salem Main Road, Gudiyattam, Vellore')?.pin)?.district, 'Salem')
  assert.equal(areaIn('Shop 4'), null)
})

test('parseParties: finds the header below title rows, cleans phones and #N/A, places by PIN or area', () => {
  const { parties, found } = parseParties(SHEET)
  assert.equal(found, true)
  assert.equal(parties.length, 5)
  const [a, b, c, d, e] = parties
  assert.equal(a.pin, '600107')
  assert.equal(a.phone, '9840000001')
  assert.equal(a.approx, false)
  assert.equal(b.pin, '600040')
  assert.equal(c.pin, '')
  assert.equal(c.area, 'Palladam')
  assert.equal(c.approx, true)
  assert.equal(d.salesman, '')
  assert.equal(d.phone, '9840000004, 9840000005')
  assert.equal(e.placed, false)
  assert.equal(parseParties([['Name', 'Phone']]).found, false)
})

test('resolvePlace: a PIN, or an area name (exact first, then starts-with)', () => {
  const [p] = resolvePlace('600040')
  assert.equal(p.pin, '600040')
  assert.match(p.label, /Anna Nagar/)
  assert.equal(resolvePlace('600 040')[0].pin, '600040')
  assert.equal(resolvePlace('560001').length, 0)
  const anna = resolvePlace('anna nagar')
  assert.equal(anna[0].pin, '600040')
  assert.equal(resolvePlace('Tiruppur')[0].pin, '641601')
  assert.equal(resolvePlace('ab').length, 0)
})

test('nearbyParties: every placed party, nearest first, no distance limit; another match can be picked by PIN', () => {
  const { parties } = parseParties(SHEET)
  const r = nearbyParties(parties, { q: '600107' })
  assert.equal(r.place.pin, '600107')
  assert.deepEqual(r.results.map((p) => p.sl), ['1', '2', '4', '3']) // Koyambedu, Anna Nagar, then Salem, then Palladam
  assert.equal(r.results[0].km, 0)
  assert.ok(r.results[1].km > 0 && r.results[1].km < 10)
  assert.ok(r.results[3].km > 300)
  assert.equal(r.more, 0)
  assert.equal(r.unplaced, 1)
  assert.equal(r.total, 5)
  const picked = nearbyParties(parties, { q: 'anything', pin: '636001' })
  assert.equal(picked.results[0].sl, '4')
  assert.equal(nearbyParties(parties, { q: 'zzzz' }).place, null)
})

test('nearbyParties: a page of the nearest (at least 25), the rest counted in more', () => {
  const many = Array.from({ length: 60 }, (_, i) => ['', 'P' + i, '', 'Shop, Salem 636001'])
  const { parties } = parseParties([['Particulars', 'Address'], ...many.map((r) => [r[1], r[3]])])
  const r = nearbyParties(parties, { q: '636001', limit: 25 })
  assert.equal(r.results.length, 25)
  assert.equal(r.more, 35)
  assert.equal(nearbyParties(parties, { q: '636001', limit: 5 }).results.length, 25)
  assert.equal(nearbyParties(parties, { q: '636001' }).results.length, 50)
})

test('PIN locations: central Chennai PINs sit where they are (owner, 7 Dec 2026: 600084 Flowers Road was placed near Avadi)', () => {
  const at = (pin) => { const p = pinPoint(pin); return [p.lat, p.lng] }
  assert.ok(km(at('600084'), [13.0806, 80.2545]) < 2) // Flowers Road, Kilpauk
  assert.ok(km(at('600040'), [13.0850, 80.2101]) < 2) // Anna Nagar
  assert.ok(km(at('600084'), at('600054')) > 12) // to Avadi: about 16 km, not 3
  assert.ok(km(at('600084'), at('600010')) < 4) // to Kilpauk: next door
  for (const [pin, place] of [['636001', [11.6643, 78.146]], ['625001', [9.9195, 78.1193]], ['641001', [10.9955, 76.9618]], ['605001', [11.9342, 79.8306]]]) {
    assert.ok(km(at(pin), place) < 4, pin)
  }
})

test('areas written another way are still found (owner, 7 Dec 2026: Chennai parties were all placed at the city centre)', () => {
  // The city's short PIN form
  assert.equal(pinOf('No-32, School Street, Manali, Chennai-68'), '600068')
  assert.equal(pinOf('507-200 K.H Road, Ayyanavaram, Chennai - 23'), '600023')
  assert.equal(pinOf('2nd Street, Chennai'), '')
  // Spelt another way than the post-office list
  assert.equal(areaIn('No:1/58, Gandhi Nagar, 2nd Street, Vayasarpadi, Chennai')?.pin, '600039')
  assert.equal(areaIn('797/397, 1 H Road, Tiruvettiyur, Chennai')?.pin, '600019')
  assert.equal(areaIn('8, GST Road, (Near EB), Guduvanchery, Chennai')?.pin, '603202')
  assert.equal(areaIn('School Street, Manali, Chennai')?.pin, '600068') // listed as "Manali SO Tiruvallur"
  // Only "Chennai, Chengalpattu" in the address: the town in the party's name, in those districts
  const { parties } = parseParties([['Particulars', 'Address'],
    ['Puvi Store-Perungalattur,CHE', '200, Puvi Store, Gandhi Road, Chennai, Chengalpattu'],
    ['Patturaja Agro Foods,Chengalpattu', 'No.13, Malliga Nagar, Chennai, Chengalpattu'],
    ['X Traders, Chennai', '12, Main Road, Chennai']])
  assert.deepEqual(parties.map((p) => p.area), ['Perungalathur', 'Chengalpattu', 'Chennai'])
  assert.equal(parties[0].district, 'Chengalpattu')
})

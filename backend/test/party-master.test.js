// MIS → Nearby parties: the party master CSV uploaded from the screen and kept in company_settings (owner, 5 Dec 2026).
import test from 'node:test'
import assert from 'node:assert/strict'
import { savePartyMaster, loadPartyMaster, clearPartyMasterCache, PARTY_KEY } from '../lib/sales/party-master.js'

// A stand-in for the database: company_settings and the audit log in memory.
function fakeDb() {
  const settings = new Map()
  const audits = []
  const query = async (sql, params = []) => {
    if (/insert into company_settings/.test(sql)) { settings.set(params[0], { value: params[1], updated_at: new Date() }); return { rows: [] } }
    if (/from company_settings where key/.test(sql)) { const r = settings.get(params[0]); return { rows: r ? [r] : [] } }
    if (/staff_audit_log/.test(sql)) { audits.push(params); return { rows: [] } }
    throw new Error('unexpected sql: ' + sql)
  }
  return { query, settings, audits }
}

// As Tally exports it: company rows on top, then the header; an address and a name running over two lines.
const CSV = [
  '"CHENNAI RICE INDUSTRIES INDIA (P) LTD.,",,,,,,',
  'All Parties under: Regionwise Sales @ TN,,,,,,',
  'Sl No.,Particulars,Salesman,Address,Contact Person,Contact Number-1,Contact Number-2',
  '1,"Test Traders,Koyambedu,TL,030002",Rajan,"No. G/A 11,, Food Grain Market,, Koyambedu, Chennai- 600107",Ravi,,9840000001',
  '2,"Test Mart,Salem",#N/A,"17, Main Bazaar,\n, Salem - 636001\n","Mr.Kumar\n",+91-98400 00002,',
].join('\r\n')

test('an uploaded CSV is saved from the header down, and loads as parties with locations', async () => {
  clearPartyMasterCache()
  const db = fakeDb()
  const info = await savePartyMaster({ id: 7, email: 'it@test' }, { csv: CSV, filename: 'partys master data.csv' }, { query: db.query })
  assert.equal(info.count, 2)
  assert.equal(info.placed, 2)
  assert.equal(info.source, 'upload')
  assert.equal(info.uploadedBy, 'it@test')
  const saved = JSON.parse(db.settings.get(PARTY_KEY).value)
  assert.equal(saved.rows[0][1], 'Particulars') // the company rows above the header are not kept
  assert.equal(saved.filename, 'partys master data.csv')
  assert.equal(db.audits.length, 1)

  const loaded = await loadPartyMaster({ query: db.query })
  assert.equal(loaded.parties.length, 2)
  assert.equal(loaded.parties[0].pin, '600107')
  assert.equal(loaded.parties[1].pin, '636001')
  assert.equal(loaded.parties[1].salesman, '')
  assert.equal(loaded.parties[1].person, 'Mr.Kumar')
  assert.equal(loaded.info.count, 2)
})

test('nothing uploaded: load gives null (the MIS sheet is used instead)', async () => {
  clearPartyMasterCache()
  assert.equal(await loadPartyMaster({ query: fakeDb().query }), null)
})

test('a file with no party list is refused and nothing is saved', async () => {
  clearPartyMasterCache()
  const db = fakeDb()
  await assert.rejects(() => savePartyMaster({}, { csv: 'Name,Phone\nA,1' }, { query: db.query }), /Particulars and Address/)
  await assert.rejects(() => savePartyMaster({}, { csv: '' }, { query: db.query }), /empty/)
  await assert.rejects(() => savePartyMaster({}, { csv: 'Sl No.,Particulars,Address\n' }, { query: db.query }), /no parties/)
  assert.equal(db.settings.size, 0)
})

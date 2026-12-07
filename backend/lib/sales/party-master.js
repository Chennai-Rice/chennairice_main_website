// The party master for MIS → Nearby parties, kept in the website's database (owner, 5 Dec 2026): the CSV exported from
// Tally ("All Parties under: Regionwise Sales @ TN": Sl No., Particulars, Salesman, Address, Contact Person, Contact
// Number-1, Contact Number-2) is uploaded from the Nearby parties screen and stored as it is in company_settings
// (key mis_party_master), so no new table is needed. A new upload replaces the list. It is kept separate from the MIS
// Google Sheet: Nearby parties uses only this list.
import { query as defaultQuery } from '../db.js'
import { parseCsv } from './advisor-files.js'
import { audit } from './staff.js'
import { httpError } from './util.js'
import { parseParties } from './nearby.js'

export const PARTY_KEY = 'mis_party_master'
const MAX_BYTES = 3 * 1024 * 1024
const CACHE_MS = 5 * 60_000
let cache = null // { at, value }

/** The uploaded list: { parties, info } or null when none was uploaded. Parsed once per 5 minutes per instance. */
export async function loadPartyMaster({ query = defaultQuery, now = Date.now() } = {}) {
  if (cache && now - cache.at < CACHE_MS) return cache.value
  const { rows: [r] } = await query(`select value, updated_at from company_settings where key = $1`, [PARTY_KEY])
  let value = null
  if (r) {
    let saved = null
    try { saved = JSON.parse(r.value) } catch { saved = null }
    if (saved?.rows) {
      const { parties } = parseParties(saved.rows)
      value = { parties, info: infoOf(parties, saved, r.updated_at) }
    }
  }
  cache = { at: now, value }
  return value
}

function infoOf(parties, saved, updatedAt) {
  return {
    source: 'upload', tab: saved.filename || 'Uploaded CSV', found: true, count: parties.length,
    placed: parties.filter((p) => p.placed).length, uploadedAt: saved.uploadedAt || updatedAt || null, uploadedBy: saved.uploadedBy || '', error: '',
  }
}

/** Saves an uploaded party master CSV ({ csv, filename }); returns the new info. Refuses a file with no party list in it. */
export async function savePartyMaster(staff, body, { query = defaultQuery } = {}) {
  const csv = String(body?.csv || '')
  if (!csv.trim()) throw httpError('The file is empty.')
  if (Buffer.byteLength(csv) > MAX_BYTES) throw httpError('The file is too big (over 3 MB). Export only the party list.')
  const rows = parseCsv(csv)
  const { parties, found } = parseParties(rows)
  if (!found) throw httpError('No party list in this file: it needs a header row with Particulars and Address (the Tally party list export).')
  if (!parties.length) throw httpError('The file has the header but no parties under it.')
  // Only the rows from the header down are kept (the company name and address above it are not needed).
  const head = rows.findIndex((r) => r.some((c) => /^particulars$/i.test(String(c).trim())) && r.some((c) => /^address$/i.test(String(c).trim())))
  const saved = {
    rows: rows.slice(head), filename: String(body?.filename || 'party list.csv').replace(/[^\w .()-]/g, '').slice(0, 80) || 'party list.csv',
    uploadedAt: new Date().toISOString(), uploadedBy: staff?.email || '',
  }
  await query(
    `insert into company_settings (key, value, updated_at) values ($1, $2, now())
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [PARTY_KEY, JSON.stringify(saved)])
  await audit({ query }, staff, 'mis.party_master.upload', 'settings', PARTY_KEY, { parties: parties.length, filename: saved.filename }).catch(() => {})
  cache = null
  return infoOf(parties, saved)
}

/** For tests. */
export function clearPartyMasterCache() { cache = null }

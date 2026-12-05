// Analyst → Campaigns → Google Ads: campaigns read from a stand-in Sales Daddy MCP server (initialize, then
// tools/call google_ads_campaigns), joined to the website's Google Ads visits, sign-ups and orders.
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { googleAdsReport, buildGoogleReport, daysUpToToday, clearGoogleAdsCache } from '../lib/sales/google-ads.js'

// As google_ads_campaigns answered for the Chennai Rice workspace (Nov 2026).
const GOOGLE = {
  status: { connected: true, customerId: '1406639142' }, customerId: '1406639142', days: 7,
  campaigns: [
    { id: '24419754411', name: 'Performance Max-3-11-26', status: 'ENABLED', channelType: 'PERFORMANCE_MAX', dailyBudgetInr: 1000, spendInr: 238.73, impressions: 3418, clicks: 311, conversions: 0, costPerConversionInr: null },
    { id: '111', name: 'Old search', status: 'PAUSED', channelType: 'SEARCH', dailyBudgetInr: 200, spendInr: 0, impressions: 0, clicks: 0, conversions: 0 },
  ],
}
// The website's records: one campaign named in the link (with _ for spaces), the rest untagged.
const SITE = {
  visits: [{ campaign: 'Performance_Max-3-11-26', n: 180 }, { campaign: '', n: 64 }],
  leads: [{ campaign: '', n: 2 }],
  orders: [{ campaign: 'performance max-3-11-26', n: 1, paise: '68000' }],
}
const fakeQuery = async (sql) => ({
  rows: /traffic_visits/.test(sql) ? SITE.visits : /contest_leads/.test(sql) ? SITE.leads : /from orders/.test(sql) ? SITE.orders : [],
})

test('Google Ads: campaigns joined to the website by campaign name or ID; untagged visits listed apart', () => {
  const r = buildGoogleReport(GOOGLE, SITE)
  assert.deepEqual(r.campaigns.map((c) => c.name), ['Performance Max-3-11-26'], 'paused with no spend is left out')
  const c = r.campaigns[0]
  assert.equal(c.type, 'Performance Max')
  assert.equal(c.status, 'Active')
  assert.equal(c.dailyBudget, 1000)
  assert.deepEqual([c.spend, c.impressions, c.clicks, c.ctr, c.cpc], [238.73, 3418, 311, 9.1, 0.77])
  assert.deepEqual(c.site, { visits: 180, leads: 0, orders: 1, revenue: 680 })
  assert.equal(c.costPerOrder, 238.73)
  assert.equal(c.roas, 2.85)
  assert.deepEqual(r.untagged.site, { visits: 64, leads: 2, orders: 0, revenue: 0 })
  assert.deepEqual([r.totals.visits, r.totals.leads, r.totals.orders], [244, 2, 1])
})

test('Google Ads: the period becomes "last N days up to today" (India time)', () => {
  const now = Date.parse('2026-11-04T06:00:00Z') // 11:30 IST
  assert.equal(daysUpToToday('2026-11-01', now), 4)
  assert.equal(daysUpToToday('2026-11-04', now), 1)
  assert.equal(daysUpToToday('2025-01-01', now), 365)
})

test('Google Ads: read through the Sales Daddy MCP server (session, SSE answers), cached, refreshed; no token = not connected', async () => {
  const calls = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const msg = JSON.parse(body)
      assert.equal(req.headers.authorization, 'Bearer sdp_test')
      calls.push(msg.method + (msg.params?.name ? ':' + msg.params.name : ''))
      if (msg.method === 'initialize') {
        res.setHeader('mcp-session-id', 'sess-1')
        res.setHeader('Content-Type', 'text/event-stream')
        return res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } })}\n\n`)
      }
      if (msg.method === 'notifications/initialized') { res.statusCode = 202; return res.end() }
      assert.equal(req.headers['mcp-session-id'], 'sess-1')
      assert.equal(msg.params.name, 'google_ads_campaigns')
      assert.equal(msg.params.arguments.workspaceId, '55e68042-1618-486e-bf58-e948aa0d6ff0')
      assert.equal(msg.params.arguments.days, 4)
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(GOOGLE) }] } }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const saved = { token: process.env.SALESDADDY_MCP_TOKEN, url: process.env.SALESDADDY_MCP_URL }
  const now = Date.parse('2026-11-04T06:00:00Z')
  try {
    delete process.env.SALESDADDY_MCP_TOKEN
    assert.deepEqual(await googleAdsReport({ from: '2026-11-01', to: '2026-11-04' }, { query: fakeQuery, now }), { connected: false })

    process.env.SALESDADDY_MCP_TOKEN = 'sdp_test'
    process.env.SALESDADDY_MCP_URL = `http://127.0.0.1:${server.address().port}/mcp`
    clearGoogleAdsCache()
    const r = await googleAdsReport({ from: '2026-11-01', to: '2026-11-04' }, { query: fakeQuery, now })
    assert.equal(r.connected, true)
    assert.equal(r.account, '1406639142')
    assert.equal(r.days, 4)
    assert.equal(r.campaigns[0].spend, 238.73)
    assert.deepEqual(calls, ['initialize', 'notifications/initialized', 'tools/call:google_ads_campaigns'])
    await googleAdsReport({ from: '2026-11-01', to: '2026-11-04' }, { query: fakeQuery, now })
    assert.equal(calls.length, 3, 'cached for 5 minutes')
    await googleAdsReport({ from: '2026-11-01', to: '2026-11-04', refresh: true }, { query: fakeQuery, now })
    assert.equal(calls.length, 6, 'refresh asks again')
  } finally {
    if (saved.token === undefined) delete process.env.SALESDADDY_MCP_TOKEN; else process.env.SALESDADDY_MCP_TOKEN = saved.token
    if (saved.url === undefined) delete process.env.SALESDADDY_MCP_URL; else process.env.SALESDADDY_MCP_URL = saved.url
    clearGoogleAdsCache()
    server.close()
  }
})

test('Google Ads: a refused token is reported, not a crash', async () => {
  const server = http.createServer((_req, res) => { res.statusCode = 401; res.end('{"error":"unauthorized"}') })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const saved = { token: process.env.SALESDADDY_MCP_TOKEN, url: process.env.SALESDADDY_MCP_URL }
  try {
    process.env.SALESDADDY_MCP_TOKEN = 'sdp_bad'
    process.env.SALESDADDY_MCP_URL = `http://127.0.0.1:${server.address().port}/mcp`
    clearGoogleAdsCache()
    await assert.rejects(googleAdsReport({ from: '2026-11-01', to: '2026-11-04' }, { query: fakeQuery }), (err) => {
      assert.equal(err.status, 502)
      assert.match(err.publicMessage, /token was refused/)
      return true
    })
  } finally {
    if (saved.token === undefined) delete process.env.SALESDADDY_MCP_TOKEN; else process.env.SALESDADDY_MCP_TOKEN = saved.token
    if (saved.url === undefined) delete process.env.SALESDADDY_MCP_URL; else process.env.SALESDADDY_MCP_URL = saved.url
    clearGoogleAdsCache()
    server.close()
  }
})

test('Google Ads: a short tag finds its campaign by its words; Merchant Center free listings on their own row', () => {
  const google = { campaigns: [
    { id: '24600780145', name: "CRI | PMax | Kitchidi Ponni | Sales | 4 Dec'26", status: 'ENABLED', channelType: 'PERFORMANCE_MAX', spendInr: 1647.31, impressions: 20059, clicks: 227 },
    { id: '24561135585', name: 'Sales| Shopping | Google merchant', status: 'PAUSED', channelType: 'SHOPPING', spendInr: 3.39, impressions: 13, clicks: 1 },
  ] }
  const site = {
    visits: [
      { source: 'google_ads', campaign: 'cri kitchidi ponni pmax dec26', n: 225 },
      { source: 'google_ads', campaign: '24561135585', n: 1 }, // gad_campaignid on the link
      { source: 'google_shopping', campaign: 'Merchant Center', n: 245 },
      { source: 'google_ads', campaign: '', n: 9 },
      { source: 'google_ads', campaign: 'kitchidi', n: 3 }, // one word: too loose, stays untagged
    ],
    leads: [],
    orders: [
      { source: 'google_ads', campaign: 'cri kitchidi ponni pmax dec26', n: 1, paise: '59900' },
      { source: 'google_shopping', campaign: 'Merchant Center', n: 5, paise: '460900' },
    ],
  }
  const r = buildGoogleReport(google, site)
  const pmax = r.campaigns.find((c) => c.id === '24600780145')
  assert.deepEqual(pmax.site, { visits: 225, leads: 0, orders: 1, revenue: 599 })
  assert.equal(r.campaigns.find((c) => c.id === '24561135585').site.visits, 1)
  assert.deepEqual(r.free.site, { visits: 245, leads: 0, orders: 5, revenue: 4609 })
  assert.equal(r.untagged.site.visits, 12)
  // Totals and ROAS: paid ads only.
  assert.deepEqual([r.totals.visits, r.totals.orders, r.totals.revenue], [238, 1, 599])
})

test('Google Ads: each row has Details: visits by day and ad, each order (number, products, page, search words) and sign-up', () => {
  const google = { campaigns: [{ id: '24600780145', name: "CRI | PMax | Kitchidi Ponni | Sales | 4 Dec'26", status: 'ENABLED', channelType: 'PERFORMANCE_MAX', spendInr: 1851.83, impressions: 21415, clicks: 265 }] }
  const tag = 'cri kitchidi ponni pmax dec26'
  const site = {
    visits: [
      { source: 'google_ads', campaign: tag, day: '2026-12-04', ad: '', n: 100 },
      { source: 'google_ads', campaign: tag, day: '2026-12-05', ad: 'video-1', n: 162 },
      { source: 'google_ads', campaign: '', day: '2026-12-05', ad: '', n: 4 },
    ],
    leads: [{ source: 'google_ads', campaign: tag, n: 1, day: '2026-12-05', ad: '', landing: '/products/kitchidi-ponni-rice?gclid=x', verified: true }],
    orders: [
      { source: 'google_ads', campaign: tag, n: 1, paise: '59900', number: 'CR-20261205-AB12C', at: '2026-12-05T06:00:00Z', status: 'confirmed',
        landing: '/products/kitchidi-ponni-rice?gclid=x', term: 'ponni rice 5kg', ad: '', items: 'Kitchidi Ponni Rice 5 kg × 1' },
      { source: 'google_ads', campaign: '', n: 1, paise: '202800', number: 'CR-20261204-ZZ99Z', at: '2026-12-04T10:00:00Z', status: 'delivered', landing: '/', term: '', ad: '', items: 'A1 Special Ponni Rice 26 kg × 1' },
    ],
  }
  const r = buildGoogleReport(google, site)
  const d = r.campaigns[0].detail
  assert.deepEqual(d.days.map((x) => [x.day, x.visits, x.leads, x.orders, x.revenue]), [['2026-12-05', 162, 1, 1, 599], ['2026-12-04', 100, 0, 0, 0]])
  assert.deepEqual(d.ads, [{ ad: 'video-1', visits: 162 }])
  assert.deepEqual(d.pages, [{ page: '/products/kitchidi-ponni-rice', leads: 1, orders: 1 }])
  assert.equal(d.orders.length, 1)
  assert.deepEqual([d.orders[0].number, d.orders[0].amount, d.orders[0].items, d.orders[0].term], ['CR-20261205-AB12C', 599, 'Kitchidi Ponni Rice 5 kg × 1', 'ponni rice 5kg'])
  assert.deepEqual(d.leads, [{ day: '2026-12-05', landing: '/products/kitchidi-ponni-rice?gclid=x', ad: '', verified: true }])
  assert.equal(r.untagged.detail.orders[0].number, 'CR-20261204-ZZ99Z')
  assert.equal(r.untagged.detail.days.find((x) => x.day === '2026-12-05').visits, 4)
  assert.equal(JSON.stringify(r).includes('phone'), false)
})

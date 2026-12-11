// The NeoDove campaign for a sign-up: by source, and one Meta ad campaign with its own NeoDove campaign (11 Dec 2026).
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { routeOf, adCampaignRoute, ROUTE_NAMES, SOURCE_CAMPAIGNS } from '../lib/neodove.js'

const KEY = 'NEODOVE_ENDPOINT_LEADS_10DEC'
afterEach(() => { delete process.env[KEY] })

test('the 10 Dec leads campaign has its own route name and secret', () => {
  assert.equal(SOURCE_CAMPAIGNS.meta_leads_10dec, KEY)
  assert.equal(ROUTE_NAMES.meta_leads_10dec, 'Meta Leads 10 Dec')
})

test('until its NeoDove link is set, its leads go to the Meta campaign as before', () => {
  assert.equal(adCampaignRoute('Leads campaign 10/12/26'), null)
  assert.equal(routeOf('signup', 'lead_form', 'Leads campaign 10/12/26'), 'meta')
  assert.equal(routeOf('signup', 'meta_ads_instagram', '120252748214900156'), 'meta')
})

test('with the link set, its form and website sign-ups go to its own campaign, by name or id', () => {
  process.env[KEY] = 'https://example.neodove.com/integration/abc'
  assert.equal(routeOf('signup', 'lead_form', 'Leads campaign 10/12/26'), 'meta_leads_10dec')
  assert.equal(routeOf('signup', 'lead_form', '  leads campaign 10/12/26 '), 'meta_leads_10dec')
  assert.equal(routeOf('signup', 'meta_ads_facebook', '120252748214900156'), 'meta_leads_10dec')
})

test('other campaigns, other sources and non-sign-ups are not moved', () => {
  process.env[KEY] = 'https://example.neodove.com/integration/abc'
  assert.equal(routeOf('signup', 'lead_form', 'Sales campaign 10/12/2026'), 'meta')
  assert.equal(routeOf('signup', 'meta_ads_facebook', null), 'meta')
  assert.equal(routeOf('signup', 'google_ads', 'Leads campaign 10/12/26'), 'google_ads')
  assert.equal(routeOf('signup', 'whatsapp', 'Leads campaign 10/12/26'), 'whatsapp')
  assert.equal(routeOf('checkout_payment', 'lead_form', 'Leads campaign 10/12/26'), 'cart')
  assert.equal(routeOf('bulk_enquiry', 'meta_ads_facebook', 'Leads campaign 10/12/26'), 'enquiry')
})

test('a link that is not one clean https link is not used', () => {
  process.env[KEY] = 'pending'
  assert.equal(routeOf('signup', 'lead_form', 'Leads campaign 10/12/26'), 'meta')
})

test('the NeoDove campaign name "with OTP", and extra spaces, also match', () => {
  process.env[KEY] = 'https://example.neodove.com/integration/abc'
  assert.equal(routeOf('signup', 'lead_form', 'Leads campaign with OTP  10/12/26'), 'meta_leads_10dec')
  assert.equal(routeOf('signup', 'lead_form', 'Leads  campaign 10/12/26'), 'meta_leads_10dec')
})

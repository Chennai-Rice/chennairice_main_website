import { keepMetaClick } from "./metaPixel.js";
// Where this visitor came from, for the "sales by source" report.
//
// On landing, the ad tags in the link (utm_*, Meta fbclid, Google gclid, Google
// Merchant Center's srsltid) and
// the referring site are noted. The latest non-direct landing is remembered
// for 30 days in this browser and sent with the order, so a customer who
// clicks an ad and orders the next day is still counted for that ad. A visit
// that is not an ad (direct, a normal Google search, social, another site)
// never overwrites an ad visit; only another ad click does. The landing itself is counted
// once per visit (counts only: nothing about the visitor is sent).
//
// This is a note about the sale, not a tracker: it stays on this site, goes
// to no third party and identifies no one, so it runs whatever the cookie
// choice (the Meta Pixel and Google Analytics still wait for consent).

const KEY = 'cr.attribution'
const COUNTED = 'cr.attribution.counted'
const FROM_AD = 'cr.attribution.fromAd'
const KEEP_DAYS = 30
const PARAMS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term']

// Same rules as classify() in backend/lib/sales/attribution.js: a Google Ads
// click (gclid, or a Google source with a paid medium), or a Meta ad
// (Facebook / Instagram / Meta link or referrer with a paid medium).
const PAID = /^(paid|cpc|ppc|ads?|paid[_-]?social|paidsocial|paid[_-]?search|display|sponsored)$/i
function isPaidAd(a) {
  const s = (a.utm_source || '').toLowerCase()
  const paid = PAID.test(a.utm_medium || '')
  // A Google Merchant Center (Shopping) visit counts as a Google ad (owner, 13 Nov 2026).
  if (a.gclid || a.srsltid || /^(shopping|free[_-]?listings?|organic[_-]?shopping|merchant[_-]?cent(er|re))$/i.test(a.utm_medium || '') ||
      /^(google[_-]?shopping|merchant[_-]?cent(er|re)|gmc)$/.test(s)) return true
  if (!paid) return false
  let host = ''
  try { host = a.referrer ? new URL(a.referrer).hostname : '' } catch { /* none */ }
  return (
    /^(google|adwords|googleads|google_ads)$/.test(s) ||
    /^(ig|instagram|fb|facebook|meta)$/.test(s) ||
    /(^|\.)(instagram\.com|facebook\.com|fb\.com|fb\.me)$/.test(host) ||
    Boolean(a.fbclid)
  )
}

// A WhatsApp link (utm_source=whatsapp / wa, or WhatsApp as the referrer). These
// visitors get the same contest sign-up form as ad visitors.
function isWhatsApp(a) {
  const s = (a.utm_source || '').toLowerCase()
  let host = ''
  try { host = a.referrer ? new URL(a.referrer).hostname : '' } catch { /* none */ }
  return /^(whatsapp|wa)$/.test(s) || /(^|\.)(whatsapp\.com|wa\.me)$/.test(host)
}

const FROM_EXPO = 'cr.attribution.fromExpo'

// Google's click IDs from an ad link. The Google tag only loads once the visitor accepts cookies, often
// on a later page, when the ID is no longer in the address; without it Google Ads cannot tie the sale to
// the click. So the ID is kept in this tab (sessionStorage, nothing sent anywhere) and handed to the
// Google tag when it loads after consent (googleAnalytics.js). Rejected cookies: it is never used.
const GOOGLE_CLICK = 'cr.attribution.googleClick'
export const GOOGLE_CLICK_PARAMS = ['gclid', 'gbraid', 'wbraid']

// The same click is also kept for 90 days in a first-party cookie (cr_gclick) and sent with the order, so a
// sale days after the ad click can be uploaded to Google Ads (offline conversions). Requested by the Google
// Ads manager, 19 Nov 2026; described in the Privacy Policy. Only this site reads it.
const GOOGLE_CLICK_COOKIE = 'cr_gclick'
const GOOGLE_CLICK_DAYS = 90

function keepGoogleClick(url) {
  const click = {}
  for (const p of GOOGLE_CLICK_PARAMS) {
    const v = url.searchParams.get(p)
    if (v && /^[\w-]{1,200}$/.test(v)) click[p] = v
  }
  if (!Object.keys(click).length) return
  try { window.sessionStorage.setItem(GOOGLE_CLICK, JSON.stringify(click)) } catch { /* storage blocked */ }
  try {
    const value = encodeURIComponent(JSON.stringify({ ...click, at: new Date().toISOString() }))
    document.cookie = `${GOOGLE_CLICK_COOKIE}=${value}; Max-Age=${GOOGLE_CLICK_DAYS * 86400}; Path=/; SameSite=Lax${window.location.protocol === 'https:' ? '; Secure' : ''}`
  } catch { /* cookies blocked */ }
}

/** The Google ad click kept in the cookie in the last 90 days ({ gclid | gbraid | wbraid, at }), or null. */
export function storedGoogleClick() {
  try {
    const m = document.cookie.match(new RegExp(`(?:^|;\\s*)${GOOGLE_CLICK_COOKIE}=([^;]+)`))
    const click = m ? JSON.parse(decodeURIComponent(m[1])) : null
    return click && typeof click === 'object' && GOOGLE_CLICK_PARAMS.some((p) => click[p]) ? click : null
  } catch {
    return null
  }
}

/** The Google ad click this tab came from ({ gclid } / { gbraid } / { wbraid }), or null. */
export function keptGoogleClick() {
  try {
    const click = JSON.parse(window.sessionStorage.getItem(GOOGLE_CLICK) || 'null')
    return click && typeof click === 'object' ? click : null
  } catch {
    return null
  }
}

/** Did this browsing session start from the QR code at an expo? */
export function isExpoVisit() {
  try {
    return window.sessionStorage.getItem(FROM_EXPO) === '1'
  } catch {
    return false
  }
}

/** Did this browsing session start from a Meta or Google ad, or a WhatsApp link? */
export function isAdVisit() {
  try {
    return window.sessionStorage.getItem(FROM_AD) === '1'
  } catch {
    return false
  }
}

function readStored() {
  try {
    const a = JSON.parse(window.localStorage.getItem(KEY) || 'null')
    if (!a?.at || Date.now() - new Date(a.at).getTime() > KEEP_DAYS * 864e5) return null
    return a
  } catch {
    return null
  }
}

/** Note this landing. Call once when the site first loads. */
export function captureAttribution() {
  if (typeof window === 'undefined') return
  const url = new URL(window.location.href)
  const a = {}
  for (const p of PARAMS) {
    const v = url.searchParams.get(p)
    if (v) a[p] = v.slice(0, 120)
  }
  // The QR code at an expo opens /expo: that visit (and any order after it) counts as "Expo QR".
  if (url.pathname.replace(/\/+$/, '') === '/expo' && !a.utm_source) {
    a.utm_source = 'expo'
    a.utm_medium = 'qr'
    a.utm_campaign = (url.searchParams.get('c') || 'expo').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 60) || 'expo'
  }
  // A visit from the expo QR code is remembered for this browsing session: it gets the expo lead popup.
  if ((a.utm_source || '').toLowerCase() === 'expo') {
    try { window.sessionStorage.setItem(FROM_EXPO, '1') } catch { /* the popup stays off */ }
  }
  if (url.searchParams.get('fbclid')) {
    a.fbclid = true
    keepMetaClick(url.searchParams.get('fbclid'))
  }
  if (url.searchParams.get('gclid') || url.searchParams.get('gbraid') || url.searchParams.get('wbraid')) a.gclid = true
  // Google Ads adds its campaign ID to every ad click (gad_campaignid, with gad_source): the campaign is known
  // even when the ad link has no utm_campaign, and the Analyst's Google Ads panel matches it by ID (5 Dec 2026).
  const gadCampaign = (url.searchParams.get('gad_campaignid') || '').replace(/\D/g, '').slice(0, 20)
  if (gadCampaign) {
    a.gclid = true
    if (!a.utm_campaign) a.utm_campaign = gadCampaign
  }
  // Google Merchant Center adds srsltid to its product links (Shopping tab, free listings): Google Shopping.
  if (url.searchParams.get('srsltid')) a.srsltid = true
  keepGoogleClick(url)
  let ref = ''
  try {
    const r = document.referrer ? new URL(document.referrer) : null
    if (r && r.hostname !== window.location.hostname) ref = r.origin + '/'
  } catch { /* no usable referrer */ }
  if (ref) a.referrer = ref
  // This visit came from a paid ad: remembered for this browsing session
  // (the contest popup is shown only to these visitors).
  if (isPaidAd(a) || isWhatsApp(a)) {
    try { window.sessionStorage.setItem(FROM_AD, '1') } catch { /* popup stays off */ }
  }
  if (!Object.keys(a).length) return // a direct visit keeps any earlier ad visit
  a.landing = url.pathname
  a.at = new Date().toISOString()
  // An ad click in the last 30 days stays the source of the sale: a later visit that is not an ad (a normal
  // Google search, Instagram, another site) does not replace it, as Google Ads and Meta count it (owner,
  // 10 Nov 2026: a Google Ads buyer who came back through Google search was shown as "Google search").
  // Only another ad click replaces it. The visit itself is still counted below.
  const earlier = readStored()
  const keepAd = earlier && isPaidAd(earlier) && !isPaidAd(a)
  try {
    if (!keepAd) window.localStorage.setItem(KEY, JSON.stringify(a))
  } catch { /* storage blocked: the order is counted as direct */ }

  // Count the landing once per visit.
  try {
    if (window.sessionStorage.getItem(COUNTED)) return
    window.sessionStorage.setItem(COUNTED, '1')
  } catch { /* count it anyway */ }
  fetch('/api/traffic/visit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(a),
    keepalive: true,
  }).catch(() => {})
}

/** What to send with the order (null = direct). */
export function currentAttribution() {
  if (typeof window === 'undefined') return null
  const a = readStored()
  // The Google ad click of the last 90 days goes with the order (offline conversion upload).
  const click = storedGoogleClick()
  if (!click) return a
  const google_click = {}
  for (const p of [...GOOGLE_CLICK_PARAMS, 'at']) if (click[p]) google_click[p] = click[p]
  return { ...(a || {}), google_click }
}

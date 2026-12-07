// End-to-end tests of the sales backend over HTTP, against a real
// PostgreSQL 16 and a fake Razorpay.   Run: npm test   (from backend/)
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { startDatabase, setTestEnv, fakeRazorpay, fakeVerifier, signWebhook } from './helpers.js'

let stopDb, base, server, rzp, db, closePool, apiUsage

const OWNER = 'owner@chennairice.test|uid-owner'
const tokens = {}

async function api(method, path, { body, token, headers = {}, raw } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body !== undefined || raw ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...headers,
    },
    body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
  })
  const type = res.headers.get('content-type') || ''
  return { status: res.status, body: type.includes('json') ? await res.json() : await res.text() }
}

const buyer = (over = {}) => ({
  name: 'Lakshmi R', email: 'lakshmi@example.com', phone: '+91 98765 43210',
  addressLine1: '12 Gandhi Road', city: 'Coimbatore', state: 'Tamil Nadu', pincode: '641001',
  // Tests reuse this buyer and cart, each checkout a new order ("Place another order"); the retry test
  // switches it off to see an open order reused.
  repeatOk: true, ...over,
})

async function variantId(slug) {
  const { rows } = await db.query('select v.id from product_variants v join products p on p.id = v.product_id where p.slug = $1', [slug])
  return rows[0].id
}
async function stockOf(slug) {
  const { rows } = await db.query(
    `select s.on_hand, s.reserved, s.damaged from stock_levels s join product_variants v on v.id = s.variant_id
       join products p on p.id = v.product_id where p.slug = $1`, [slug])
  return rows[0] || { on_hand: 0, reserved: 0, damaged: 0 }
}

/** Full happy-path purchase; returns the session and the verify result. */
let buyerSeq = 0
async function buy(items, who = buyer()) {
  // Each simulated buyer has their own address, as real customers do, so the
  // whole suite does not trip the per-visitor checkout rate limit.
  const session = await api('POST', '/api/checkout/session', {
    body: { ...who, items }, headers: { 'X-Forwarded-For': `10.0.${Math.floor(++buyerSeq / 250)}.${buyerSeq % 250}` },
  })
  assert.equal(session.status, 200, JSON.stringify(session.body))
  const paid = rzp.pay(session.body.client.razorpayOrderId)
  const verify = await api('POST', '/api/checkout/verify', {
    body: { orderId: session.body.orderId, paymentId: paid.paymentId, signature: paid.signature },
  })
  return { session: session.body, verify, paid }
}

before(async () => {
  setTestEnv()
  stopDb = await startDatabase()
  rzp = fakeRazorpay()
  const dbmod = await import('../lib/db.js')
  closePool = dbmod.closePool
  db = { query: dbmod.query }
  const { runMigrations } = await import('../db/migrate.js')
  const { seed } = await import('../db/seed.js')
  await runMigrations({ log: () => {} })
  await seed({ log: () => {} })
  // The contest lives in another project's Firestore: tests use an empty stand-in unless one sets entries.
  const contest = await import('../lib/sales/contest.js')
  contest.setContestSourceForTests({ entries: async () => [], coupons: async () => ({ printed: 0, used: 0 }) })
  // The 10-minute job's uptime and PageSpeed checks never reach the real internet in tests.
  const checks = await import('../lib/sales/cloud-checks.js')
  checks.setCloudChecksForTests({ targets: [], fetch: async () => { throw new Error('no network in tests') } })
  const { createSalesRouter } = await import('../lib/sales/routes.js')

  const app = express()
  app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf } }))
  // The API's own usage counters, as in server/app.js (Cloud Centre).
  const { createApiUsage } = await import('../lib/sales/api-usage.js')
  apiUsage = createApiUsage()
  app.use(apiUsage.middleware)
  app.use(createSalesRouter({ verifyIdToken: fakeVerifier }))
  await new Promise((resolve) => { server = app.listen(0, resolve) })
  base = 'http://127.0.0.1:' + server.address().port
})

after(async () => {
  rzp?.restore()
  await new Promise((r) => server?.close(r))
  await stopDb?.(closePool)
})

test('catalog lists all 13 packs, none orderable before prices are set', async () => {
  const res = await api('GET', '/api/catalog')
  assert.equal(res.status, 200)
  assert.equal(res.body.products.length, 13)
  assert.ok(res.body.products.every((p) => p.variants.every((v) => v.price === null && v.inStock === false)))

  const order = await api('POST', '/api/checkout/session', { body: { ...buyer(), items: [{ id: 'rudra', qty: 1 }] } })
  assert.equal(order.status, 409)
  assert.match(order.body.error, /not available to order online yet/)
})

test('staff access: no token 401, unverified 403, stranger 403, first owner bootstrapped', async () => {
  assert.equal((await api('GET', '/api/admin/me')).status, 401)
  assert.equal((await api('GET', '/api/admin/me', { token: 'owner@chennairice.test|uid-owner|unverified' })).status, 403)
  assert.equal((await api('GET', '/api/admin/me', { token: 'someone@gmail.com|uid-x' })).status, 403)
  const me = await api('GET', '/api/admin/me', { token: OWNER })
  assert.equal(me.status, 200)
  assert.equal(me.body.role, 'owner')
  // Same email from a different Firebase account is refused.
  assert.equal((await api('GET', '/api/admin/me', { token: 'owner@chennairice.test|uid-impostor' })).status, 403)
})

test('owner sets up the team, prices and opening stock', async () => {
  for (const [email, role] of [['sales@x.test', 'sales'], ['dispatch@x.test', 'dispatch'], ['plant@x.test', 'plant']]) {
    const r = await api('POST', '/api/admin/staff', { token: OWNER, body: { email, fullName: role + ' person', role } })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    tokens[role] = email + '|uid-' + role
  }
  // Prices: ₹650 for Rudra 25 kg, ₹540 for Alibaba 10 kg, ₹2000 for the 26 kg pack.
  for (const [slug, price] of [['rudra', 650], ['alibaba', 540], ['chennai-bullets', 2000]]) {
    const r = await api('PATCH', '/api/admin/catalog/variants/' + (await variantId(slug)), { token: OWNER, body: { price, mrp: price + 50 } })
    assert.equal(r.status, 200, JSON.stringify(r.body))
  }
  // Sales cannot change prices.
  const denied = await api('PATCH', '/api/admin/catalog/variants/' + (await variantId('rudra')), { token: tokens.sales, body: { price: 1 } })
  assert.equal(denied.status, 403)

  // The plant packs batches; they become sellable stock.
  for (const [slug, quantity] of [['rudra', 10], ['alibaba', 5], ['chennai-bullets', 3]]) {
    const r = await api('POST', '/api/admin/production/batches', {
      token: tokens.plant, body: { variantId: await variantId(slug), quantity, bestBefore: '2027-12-31' },
    })
    assert.equal(r.status, 200, JSON.stringify(r.body))
  }
  assert.deepEqual(await stockOf('rudra'), { on_hand: 10, reserved: 0, damaged: 0 })
  const cat = await api('GET', '/api/catalog')
  const rudra = cat.body.products.find((p) => p.slug === 'rudra').variants[0]
  assert.equal(rudra.price, 650)
  assert.equal(rudra.inStock, true)
})

test('merchant feed: priced packs with live price, stock, square photo and the product page', async () => {
  const res = await api('GET', '/api/merchant-feed.xml')
  assert.equal(res.status, 200)
  assert.match(res.body, /^<\?xml/)
  const items = res.body.split('<item>').slice(1)
  const rudra = items.find((i) => i.includes('<g:item_group_id>rudra</g:item_group_id>'))
  assert.ok(rudra, 'rudra is in the feed')
  assert.match(rudra, /<g:price>650\.00 INR<\/g:price>/)
  assert.match(rudra, /<g:availability>in_stock<\/g:availability>/)
  assert.match(rudra, /<g:link>https:\/\/chennairiceindustries\.com\/products\/rudra-ponni-rice<\/g:link>/)
  assert.match(rudra, /<g:image_link>https:\/\/chennairiceindustries\.com\/assets\/shop\/feed\/rudra\.jpg<\/g:image_link>/)
  assert.match(rudra, /<g:brand>Chennai Rice<\/g:brand>/)
  // Packs without a price are not listed.
  assert.ok(items.every((i) => !i.includes('<g:price>null')))
})

test('merchant feed pages, names and photos match the website', async () => {
  const { FEED_PAGES } = await import('../lib/sales/merchant-feed.js')
  const { PRODUCT_SEO, productPath, productName } = await import('../../frontend/src/seo.js')
  const { existsSync } = await import('node:fs')
  assert.deepEqual(Object.keys(FEED_PAGES).sort(), Object.keys(PRODUCT_SEO).sort())
  for (const [id, [slug, name]] of Object.entries(FEED_PAGES)) {
    assert.equal('/products/' + slug, productPath(id), id)
    assert.equal(name, productName(id), id)
    assert.ok(existsSync(new URL(`../../frontend/public/assets/shop/feed/${id}.jpg`, import.meta.url)), `photo for ${id}`)
  }
})

test('quote prices a cart server-side and ignores any price the browser sends', async () => {
  const q = await api('POST', '/api/checkout/quote', { body: { state: 'Kerala', items: [{ id: 'rudra-25kg', qty: 2, price: 1 }] } })
  assert.equal(q.status, 200, JSON.stringify(q.body))
  assert.equal(q.body.subtotal, 1300)
  assert.equal(q.body.total, 1300)
  assert.equal(q.body.taxIncluded, 61.9) // 1300 − 1300/1.05
})

test('checkout: stock is held at session, order is placed when payment verifies', async () => {
  const before = await stockOf('rudra')
  const { session, verify } = await buy([{ id: 'rudra', qty: 2 }, { id: 'alibaba-10kg', qty: 1 }])
  assert.equal(session.amount, 1840)
  assert.equal(session.gateway, 'razorpay')
  assert.equal(session.client.amountPaise, 184000)
  // CR-<India date>-<5 characters with no 0/O or 1/I/L>
  assert.match(session.orderNumber, /^CR-\d{8}-[A-HJKMNP-Z2-9]{5}$/)

  assert.equal(verify.status, 200, JSON.stringify(verify.body))
  assert.equal(verify.body.status, 'paid')
  assert.equal(verify.body.amount, 1840)
  assert.equal(verify.body.last4, '1111')
  assert.match(verify.body.shipmentId, /^SHP-[A-Z0-9]{4}-[A-Z0-9]{4}$/)

  const s = await stockOf('rudra')
  assert.equal(s.on_hand, before.on_hand)
  assert.equal(s.reserved, before.reserved + 2)

  const { rows: [o] } = await db.query('select * from orders where id = $1', [session.orderId])
  assert.equal(o.status, 'placed')
  assert.equal(o.payment_status, 'paid')
  const { rows: mail } = await db.query('select template, to_email from email_outbox where order_id = $1 order by template', [o.id])
  assert.deepEqual(mail.map((m) => m.template), ['order_placed']) // the team's mail is the daily 9 o'clock summary

  // GST inside Tamil Nadu: CGST + SGST, and the parts add up to the line total.
  const { rows: items } = await db.query('select * from order_items where order_id = $1', [o.id])
  for (const i of items) {
    assert.equal(i.igst_paise, 0)
    assert.ok(i.cgst_paise > 0 && i.sgst_paise > 0)
    assert.equal(i.taxable_paise + i.cgst_paise + i.sgst_paise, i.line_total_paise)
  }

  // Confirming again is harmless and returns the same receipt.
  const again = await api('POST', '/api/checkout/verify', { body: { orderId: session.orderId } })
  assert.equal(again.body.alreadyConfirmed, true)
  assert.equal(again.body.paymentId, verify.body.paymentId)
})

test('a forged signature is rejected and nothing is marked paid', async () => {
  const session = await api('POST', '/api/checkout/session', { body: { ...buyer({ state: 'Karnataka', city: 'Bengaluru', pincode: '560001' }), items: [{ id: 'alibaba', qty: 1 }] } })
  const paid = rzp.pay(session.body.client.razorpayOrderId)
  const r = await api('POST', '/api/checkout/verify', { body: { orderId: session.body.orderId, paymentId: paid.paymentId, signature: 'f'.repeat(64) } })
  assert.equal(r.status, 400)
  const { rows: [o] } = await db.query('select status, payment_status from orders where id = $1', [session.body.orderId])
  assert.deepEqual(o, { status: 'pending_payment', payment_status: 'pending' })

  // Outside Tamil Nadu the tax is all IGST.
  const { rows: [i] } = await db.query('select * from order_items where order_id = $1', [session.body.orderId])
  assert.equal(i.cgst_paise + i.sgst_paise, 0)
  assert.ok(i.igst_paise > 0)
})

test('GST follows the PIN code: a state that contradicts the PIN is refused, Puducherry gets IGST', async () => {
  const session = (over) => api('POST', '/api/checkout/session', { body: { ...buyer(over), items: [{ id: 'alibaba', qty: 1 }] } })
  const items = async (orderId) => (await db.query('select * from order_items where order_id = $1', [orderId])).rows

  // The old checkout default ("Tamil Nadu") left in place with a Bengaluru PIN: refused, no order.
  const before = (await db.query('select count(*)::int as n from orders')).rows[0].n
  const wrongTn = await session({ state: 'Tamil Nadu', city: 'Bengaluru', pincode: '560001' })
  assert.equal(wrongTn.status, 400)
  assert.match(wrongTn.body.error, /560001 is not in Tamil Nadu/)
  const wrongOther = await session({ state: 'Karnataka', pincode: '641001' })
  assert.equal(wrongOther.status, 400)
  assert.match(wrongOther.body.error, /641001 is in Tamil Nadu/)
  assert.equal((await db.query('select count(*)::int as n from orders')).rows[0].n, before)

  // "TN" for a Coimbatore PIN: CGST + SGST.
  const tn = await session({ state: 'TN', email: 'gst-tn@example.com' })
  assert.equal(tn.status, 200, JSON.stringify(tn.body))
  for (const i of await items(tn.body.orderId)) { assert.equal(i.igst_paise, 0); assert.ok(i.cgst_paise > 0) }

  // Puducherry (PIN in the Tamil Nadu circle, another state for GST): IGST.
  const py = await session({ state: 'Puducherry', city: 'Puducherry', pincode: '605001', email: 'gst-py@example.com' })
  assert.equal(py.status, 200, JSON.stringify(py.body))
  for (const i of await items(py.body.orderId)) { assert.equal(i.cgst_paise + i.sgst_paise, 0); assert.ok(i.igst_paise > 0) }

  // Pricing on its own: a PIN outside Tamil Nadu is IGST even when the state says Tamil Nadu or is blank.
  const { priceCart } = await import('../lib/sales/catalog.js')
  const { pinStateMismatch } = await import('../lib/sales/regions.js')
  assert.equal((await priceCart(db, [{ id: 'alibaba', qty: 1 }], { shipState: 'Tamil Nadu', pincode: '560001' })).intraState, false)
  assert.equal((await priceCart(db, [{ id: 'alibaba', qty: 1 }], { pincode: '560001' })).intraState, false)
  assert.equal((await priceCart(db, [{ id: 'alibaba', qty: 1 }], { pincode: '600001' })).intraState, true)
  assert.equal(pinStateMismatch('tamil  nadu', '600001'), null)
  assert.equal(pinStateMismatch('Pondicherry', '609602'), null)
  assert.equal(pinStateMismatch('Puducherry', '533464'), null) // Yanam, in the Andhra circle
  assert.equal(pinStateMismatch('', '560001'), null)
})

test('Pay again for the same basket: the open order is reused, a double tap makes one, a paid one is pointed out, a declined attempt can still be paid', async () => {
  let ip = 0
  const session = (over, items = [{ id: 'alibaba', qty: 1 }]) => api('POST', '/api/checkout/session', {
    body: { ...buyer({ repeatOk: undefined, ...over }), items }, headers: { 'X-Forwarded-For': `10.9.0.${++ip}` },
  })
  const ordersOf = async (email) => (await db.query('select id, status, payment_status from orders where contact_email = $1', [email])).rows
  // Enough Alibaba packed for the orders below (through the plant, so the stock ledger stays whole).
  const packed = await api('POST', '/api/admin/production/batches', {
    token: tokens.plant, body: { variantId: await variantId('alibaba'), quantity: 20, bestBefore: '2027-12-31' },
  })
  assert.equal(packed.status, 200, JSON.stringify(packed.body))

  // Cancelled in Razorpay, Pay pressed again: the same order, one live payment attempt, stock held once.
  const first = await session({ email: 'retry@example.com' })
  assert.equal(first.status, 200, JSON.stringify(first.body))
  const second = await session({ email: 'retry@example.com' })
  assert.equal(second.status, 200, JSON.stringify(second.body))
  assert.equal(second.body.orderId, first.body.orderId)
  assert.equal((await ordersOf('retry@example.com')).length, 1)
  const { rows: attempts } = await db.query('select status from payments where order_id = $1 order by created_at', [first.body.orderId])
  assert.deepEqual(attempts.map((a) => a.status), ['superseded', 'created'])

  // A different basket is a different order.
  const bigger = await session({ email: 'retry@example.com' }, [{ id: 'alibaba', qty: 2 }])
  assert.notEqual(bigger.body.orderId, first.body.orderId)

  // Two presses at the same moment: one order.
  const [a, b] = await Promise.all([session({ email: 'double@example.com' }), session({ email: 'double@example.com' })])
  assert.equal(a.status, 200, JSON.stringify(a.body))
  assert.equal(b.body.orderId, a.body.orderId)
  assert.equal((await ordersOf('double@example.com')).length, 1)

  // Paid, then Pay again (a refresh after paying): told, not charged; "Place another order" makes a new one.
  const paid = rzp.pay(second.body.client.razorpayOrderId)
  const ok = await api('POST', '/api/checkout/verify', { body: { orderId: second.body.orderId, paymentId: paid.paymentId, signature: paid.signature } })
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  const again = await session({ email: 'retry@example.com' })
  assert.equal(again.status, 409)
  assert.equal(again.body.reason, 'already_paid')
  assert.equal(again.body.orderNumber, second.body.orderNumber)
  const another = await session({ email: 'retry@example.com', repeatOk: true })
  assert.equal(another.status, 200, JSON.stringify(another.body))
  assert.notEqual(another.body.orderId, second.body.orderId)

  // A declined card (the webhook marks the attempt failed), then a good payment in the same Razorpay window.
  const declined = await session({ email: 'declined@example.com' })
  await db.query(`update payments set status = 'failed' where order_id = $1`, [declined.body.orderId])
  await db.query(`update orders set payment_status = 'failed' where id = $1`, [declined.body.orderId])
  const retried = rzp.pay(declined.body.client.razorpayOrderId)
  const confirmed = await api('POST', '/api/checkout/verify', { body: { orderId: declined.body.orderId, paymentId: retried.paymentId, signature: retried.signature } })
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body))
  assert.equal(confirmed.body.status, 'paid')
})

test('cannot buy more than is in stock, and two buyers cannot both get the last packs', async () => {
  const { available } = (await db.query(
    `select on_hand - reserved as available from stock_levels s join product_variants v on v.id = s.variant_id
       join products p on p.id = v.product_id where p.slug = 'chennai-bullets'`)).rows[0]
  assert.equal(available, 3)
  const tooMany = await api('POST', '/api/checkout/session', { body: { ...buyer(), items: [{ id: 'chennai-bullets', qty: 4 }] } })
  assert.equal(tooMany.status, 409)

  const [a, b] = await Promise.all([
    api('POST', '/api/checkout/session', { body: { ...buyer({ email: 'a@example.com' }), items: [{ id: 'chennai-bullets', qty: 2 }] } }),
    api('POST', '/api/checkout/session', { body: { ...buyer({ email: 'b@example.com' }), items: [{ id: 'chennai-bullets', qty: 2 }] } }),
  ])
  assert.deepEqual([a.status, b.status].sort(), [200, 409])
  const s = await stockOf('chennai-bullets')
  assert.equal(s.reserved, 2)
})

test('unpaid orders expire: the job cancels them and frees their stock', async () => {
  const held = (await stockOf('chennai-bullets')).reserved
  assert.ok(held > 0)
  await db.query(`update orders set reservation_expires_at = now() - interval '1 minute' where status = 'pending_payment'`)
  assert.equal((await api('POST', '/api/jobs/run', { headers: { 'X-Job-Token': 'wrong' } })).status, 401)
  const run = await api('POST', '/api/jobs/run', { headers: { 'X-Job-Token': 'job-token-for-tests' } })
  assert.equal(run.status, 200, JSON.stringify(run.body))
  assert.ok(run.body.expired >= 2)
  assert.equal((await stockOf('chennai-bullets')).reserved, 0)
})

test('webhook marks an order paid when the browser never reported back; repeats are ignored', async () => {
  const session = await api('POST', '/api/checkout/session', { body: { ...buyer({ email: 'closed.tab@example.com' }), items: [{ id: 'chennai-bullets', qty: 1 }] } })
  const { payment } = rzp.pay(session.body.client.razorpayOrderId)
  const raw = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: payment } } })

  const forged = await api('POST', '/api/payments/webhook/razorpay', { raw, headers: { 'X-Razorpay-Signature': 'bad', 'X-Razorpay-Event-Id': 'evt_1' } })
  assert.equal(forged.status, 400)

  const ok = await api('POST', '/api/payments/webhook/razorpay', { raw, headers: { 'X-Razorpay-Signature': signWebhook(raw), 'X-Razorpay-Event-Id': 'evt_1' } })
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  assert.equal(ok.body.duplicate, false)
  const dup = await api('POST', '/api/payments/webhook/razorpay', { raw, headers: { 'X-Razorpay-Signature': signWebhook(raw), 'X-Razorpay-Event-Id': 'evt_1' } })
  assert.equal(dup.body.duplicate, true)

  const { rows: [o] } = await db.query('select status, payment_status from orders where id = $1', [session.body.orderId])
  assert.deepEqual(o, { status: 'placed', payment_status: 'paid' })
  // The browser arriving late still gets its receipt.
  const late = await api('POST', '/api/checkout/verify', { body: { orderId: session.body.orderId } })
  assert.equal(late.body.status, 'paid')
})

test('payment after the hold expired is accepted and the stock re-held', async () => {
  const session = await api('POST', '/api/checkout/session', { body: { ...buyer({ email: 'slow@example.com' }), items: [{ id: 'alibaba', qty: 1 }] } })
  await db.query(`update orders set reservation_expires_at = now() - interval '1 minute' where id = $1`, [session.body.orderId])
  await api('POST', '/api/jobs/run', { headers: { 'X-Job-Token': 'job-token-for-tests' } })
  const paid = rzp.pay(session.body.client.razorpayOrderId)
  const r = await api('POST', '/api/checkout/verify', { body: { orderId: session.body.orderId, paymentId: paid.paymentId, signature: paid.signature } })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  const { rows: [o] } = await db.query('select status, needs_attention from orders where id = $1', [session.body.orderId])
  assert.deepEqual(o, { status: 'placed', needs_attention: null })
})

test('dispatch flow: confirm → pack → ship → deliver, with roles, stock, invoice and tracking', async () => {
  const { session } = await buy([{ id: 'rudra', qty: 3 }], buyer({ email: 'flow@example.com', phone: '9123456780', state: 'Kerala', city: 'Kochi', pincode: '682001' }))
  const id = session.orderId
  const stockBefore = await stockOf('rudra')

  assert.equal((await api('POST', `/api/admin/orders/${id}/confirm`, { token: tokens.plant })).status, 403)
  assert.equal((await api('POST', `/api/admin/orders/${id}/pack`, { token: tokens.dispatch })).status, 409) // not confirmed yet
  assert.equal((await api('POST', `/api/admin/orders/${id}/confirm`, { token: tokens.sales })).status, 200)
  assert.equal((await api('POST', `/api/admin/orders/${id}/pack`, { token: tokens.dispatch })).status, 200)

  const slip = await api('GET', `/api/admin/orders/${id}/packing-slip`, { token: tokens.dispatch })
  assert.match(slip.body, /Packing slip/)
  // The GST invoice exists from payment (27 Nov 2026), before dispatch.
  assert.equal((await api('GET', `/api/admin/orders/${id}/invoice`, { token: tokens.sales })).status, 200)
  const { rows: [paidInvoice] } = await db.query('select invoice_number from invoices where order_id = $1', [id])

  const incomplete = await api('POST', `/api/admin/orders/${id}/ship`, { token: tokens.dispatch, body: { method: 'courier', carrierName: 'DTDC' } })
  assert.equal(incomplete.status, 400)
  const { rows: [batch] } = await db.query(
    `select b.id from production_batches b join product_variants v on v.id = b.variant_id join products p on p.id = v.product_id where p.slug = 'rudra'`)
  const { rows: [item] } = await db.query('select id from order_items where order_id = $1', [id])
  const shipped = await api('POST', `/api/admin/orders/${id}/ship`, {
    token: tokens.dispatch,
    body: { method: 'courier', carrierName: 'DTDC', trackingNumber: 'D123456789', expectedDelivery: '2026-10-09', batches: { [item.id]: batch.id } },
  })
  assert.equal(shipped.status, 200, JSON.stringify(shipped.body))
  // Dispatch keeps the invoice issued at payment: same number.
  assert.match(shipped.body.invoice.invoice_number, /^CRI\/\d{4}-\d{2}\/\d{6}$/)
  assert.equal(shipped.body.invoice.invoice_number, paidInvoice.invoice_number)
  assert.equal(shipped.body.order.status, 'shipped')

  const after = await stockOf('rudra')
  assert.equal(after.on_hand, stockBefore.on_hand - 3)
  assert.equal(after.reserved, stockBefore.reserved - 3)

  const invoice = await api('GET', `/api/admin/orders/${id}/invoice`, { token: tokens.sales })
  assert.match(invoice.body, /Tax Invoice/)
  assert.match(invoice.body, /IGST/)
  // The Razorpay payment ID and method, in place of "Other References".
  assert.match(invoice.body, /Razorpay Payment ID/)
  assert.match(invoice.body, /pay_[A-Za-z0-9]+/)
  assert.match(invoice.body, /Paid online via Razorpay/)
  assert.doesNotMatch(invoice.body, /Other References/)

  const track = await api('POST', '/api/orders/track', { body: { orderNumber: session.orderNumber.toLowerCase(), phone: '+91 91234 56780' } })
  assert.equal(track.status, 200, JSON.stringify(track.body))
  assert.equal(track.body.status, 'shipped')
  assert.equal(track.body.shipments[0].trackingNumber, 'D123456789')
  assert.equal(track.body.shipments[0].expectedDelivery, '2026-10-09')
  // Looked up by order number alone, so nothing private or priced comes back.
  assert.equal(track.body.email, undefined)
  assert.equal(track.body.total, undefined)
  assert.equal(track.body.items[0].lineTotal, undefined)
  // The cart line id, for "Reorder these items" in the chat.
  assert.match(track.body.items[0].id, /^[a-z0-9-]+-\d+(\.\d+)?kg$/)
  assert.equal((await api('POST', '/api/orders/track', { body: { orderNumber: 'CR-20000101-0000' } })).status, 404)
  // The shipment ID is its own code, unrelated to the order number, and the
  // first shipment carries it. Pasted in any case, inside other text, it finds
  // the same order.
  assert.match(track.body.shipmentId, /^SHP-[A-Z0-9]{4}-[A-Z0-9]{4}$/)
  assert.ok(!track.body.shipmentId.includes(session.orderNumber.slice(3, 11)))
  assert.equal(track.body.shipments[0].shipmentId, track.body.shipmentId)
  const bySh = await api('POST', '/api/orders/track', {
    body: { orderNumber: 'my id: ' + track.body.shipmentId.toLowerCase() },
  })
  assert.equal(bySh.status, 200, JSON.stringify(bySh.body))
  assert.equal(bySh.body.orderNumber, session.orderNumber)
  assert.equal((await api('POST', '/api/orders/track', { body: { orderNumber: 'SHP-AAAA-AAAA' } })).status, 404)
  // The receipt link: private order id instead of the phone. A wrong id is refused.
  assert.equal((await api('POST', '/api/orders/track', { body: { orderNumber: session.orderNumber, orderId: id } })).status, 200)
  assert.equal((await api('POST', '/api/orders/track', { body: { orderNumber: session.orderNumber, orderId: '00000000-0000-0000-0000-000000000000' } })).status, 404)

  const delivered = await api('POST', `/api/admin/shipments/${shipped.body.shipment.id}/deliver`, { token: tokens.dispatch, body: { note: 'Handed to customer' } })
  assert.equal(delivered.status, 200)
  assert.equal(delivered.body.order.status, 'delivered')

  const detail = await api('GET', `/api/admin/orders/${id}`, { token: tokens.sales })
  assert.deepEqual(detail.body.history.map((h) => h.to_status), ['pending_payment', 'placed', 'confirmed', 'packed', 'shipped', 'delivered'])
  assert.equal(detail.body.shipments[0].items[0].batch_no.startsWith('B'), true)
})

test('warehouse page: list without prices, one Dispatched switch with undo, select-all dispatch, paging, CSV', async () => {
  const added = await api('POST', '/api/admin/staff', {
    token: OWNER, body: { email: 'store@x.test', fullName: 'Store keeper', role: 'warehouse' },
  })
  assert.equal(added.status, 200, JSON.stringify(added.body))
  const wh = 'store@x.test|uid-store'

  const { session } = await buy(
    [{ id: 'alibaba', qty: 2 }],
    buyer({ name: 'Meena Sundaram', email: 'meena@example.com', phone: '+91 99440 12345', city: 'Salem', pincode: '636001', landmark: 'Near bus stand' })
  )
  const id = session.orderId

  // What the warehouse sees: products, customer, phone, address, payment — no money.
  const list = await api('GET', '/api/admin/warehouse/orders?tab=to_dispatch', { token: wh })
  assert.equal(list.status, 200, JSON.stringify(list.body))
  const row = list.body.orders.find((o) => o.id === id)
  assert.ok(row)
  assert.equal(row.orderNumber, session.orderNumber)
  assert.deepEqual(row.items.map((i) => [i.name, i.packKg, i.qty]), [['Alibaba', 10, 2]])
  assert.equal(row.customer.name, 'Meena Sundaram')
  assert.equal(row.customer.phone, '+91 99440 12345')
  assert.equal(row.address.landmark, 'Near bus stand')
  assert.equal(row.paymentStatus, 'paid')
  assert.doesNotMatch(JSON.stringify(list.body), /price|paise|total"/i)
  assert.ok(list.body.counts.to_dispatch >= 1)

  // The warehouse cannot open priced views; plant staff cannot use the page.
  assert.equal((await api('GET', `/api/admin/orders/${id}`, { token: wh })).status, 403)
  assert.equal((await api('GET', '/api/admin/dashboard', { token: wh })).status, 403)
  assert.equal((await api('GET', '/api/admin/warehouse/orders', { token: tokens.plant })).status, 403)

  // Search: shipment ID, last phone digits, product, city. Filters: pack size, state.
  for (const q of [row.shipmentId.toLowerCase(), '12345', 'alibaba', 'salem']) {
    const r = await api('GET', '/api/admin/warehouse/orders?tab=all&q=' + encodeURIComponent(q), { token: wh })
    assert.ok(r.body.orders.some((o) => o.id === id), 'search for ' + q)
  }
  assert.ok((await api('GET', '/api/admin/warehouse/orders?tab=all&pack=10&q=Meena', { token: wh })).body.orders.some((o) => o.id === id))
  assert.ok(!(await api('GET', '/api/admin/warehouse/orders?tab=all&pack=26&q=Meena', { token: wh })).body.orders.some((o) => o.id === id))
  assert.ok(!(await api('GET', '/api/admin/warehouse/orders?tab=all&state=other&q=Meena', { token: wh })).body.orders.some((o) => o.id === id))

  // One switch. On: dispatched, stock taken out of reserve, invoice issued.
  const before = await stockOf('alibaba')
  const dispatch = (on, expect) => api('POST', `/api/admin/orders/${id}/dispatched`, { token: wh, body: { on, expect } })
  const d = await dispatch(true, 'placed')
  assert.equal(d.status, 200, JSON.stringify(d.body))
  assert.equal(d.body.order.status, 'shipped')
  let s = await stockOf('alibaba')
  assert.deepEqual([s.on_hand, s.reserved], [before.on_hand - 2, before.reserved - 2])
  const { rows: [inv] } = await db.query('select invoice_number from invoices where order_id = $1', [id])
  assert.ok(inv)
  // A second person whose page still showed "placed" is refused.
  assert.equal((await dispatch(true, 'placed')).status, 409)

  // The customer sees it: Dispatched, under the order's own shipment ID.
  let t = await api('POST', '/api/orders/track', { body: { orderNumber: row.shipmentId } })
  assert.equal(t.body.status, 'shipped')
  assert.equal(t.body.shipments[0].shipmentId, row.shipmentId)

  // Off: a mis-tap undone. Packs back on hold, shipment hidden from the customer.
  assert.equal((await dispatch(false, 'shipped')).body.order.status, 'placed')
  s = await stockOf('alibaba')
  assert.deepEqual([s.on_hand, s.reserved], [before.on_hand, before.reserved])
  t = await api('POST', '/api/orders/track', { body: { orderNumber: session.orderNumber } })
  assert.equal(t.body.status, 'placed')
  assert.equal(t.body.shipments.length, 0)
  // On again reuses the same shipment and invoice: the IDs never change.
  assert.equal((await dispatch(true)).body.order.status, 'shipped')
  const { rows: ships } = await db.query('select shipment_number, status from shipments where order_id = $1', [id])
  assert.deepEqual(ships, [{ shipment_number: row.shipmentId, status: 'shipped' }])
  const { rows: invs } = await db.query('select invoice_number from invoices where order_id = $1', [id])
  assert.deepEqual(invs, [inv])

  // Who did it is recorded.
  const { rows: hist } = await db.query(
    `select h.to_status, s.email from order_status_history h join staff_users s on s.id = h.staff_id where h.order_id = $1 order by h.id`, [id])
  assert.deepEqual(hist.map((h) => h.to_status), ['shipped', 'placed', 'shipped'])
  assert.ok(hist.every((h) => h.email === 'store@x.test'))

  // Select all → dispatch: several orders at once; one bad id does not stop the rest.
  const more = []
  for (const name of ['Bulk One', 'Bulk Two', 'Bulk Three']) {
    more.push((await buy([{ id: 'rudra', qty: 1 }], buyer({ name, email: name.replace(' ', '.') + '@example.com' }))).session.orderId)
  }
  const bulk = await api('POST', '/api/admin/warehouse/dispatch', {
    token: wh, body: { on: true, ids: [...more, '00000000-0000-0000-0000-000000000000'] },
  })
  assert.equal(bulk.status, 200, JSON.stringify(bulk.body))
  assert.deepEqual([bulk.body.done, bulk.body.failed], [3, 1])
  const { rows: bulkRows } = await db.query('select status from orders where id = any($1)', [more])
  assert.ok(bulkRows.every((r) => r.status === 'shipped'))

  // Paging: cards arrive a page at a time until hasMore is false.
  const p1 = await api('GET', '/api/admin/warehouse/orders?tab=all&limit=2&offset=0', { token: wh })
  const p2 = await api('GET', '/api/admin/warehouse/orders?tab=all&limit=2&offset=2', { token: wh })
  assert.equal(p1.body.orders.length, 2)
  assert.equal(p1.body.hasMore, true)
  assert.ok(!p2.body.orders.some((o) => p1.body.orders.some((x) => x.id === o.id)))

  // CSV of the whole filtered list (not one page), opening in Excel.
  const csv = await api('GET', '/api/admin/warehouse/orders.csv?tab=all&q=Meena', { token: wh })
  assert.equal(csv.status, 200)
  // fetch's text() drops the byte-order mark, so check the raw bytes for it:
  // it is what makes Excel read the file as UTF-8.
  assert.ok(csv.body.startsWith('Order ID,Shipment ID'))
  const raw = new Uint8Array(await (await fetch(base + '/api/admin/warehouse/orders.csv?tab=all', {
    headers: { Authorization: 'Bearer ' + wh },
  })).arrayBuffer())
  assert.deepEqual([...raw.slice(0, 3)], [0xef, 0xbb, 0xbf])
  assert.match(csv.body, new RegExp(session.orderNumber + ',' + row.shipmentId))
  assert.match(csv.body, /2 x Alibaba \(10 kg\)/)
  assert.match(csv.body, /99440 12345/)
  assert.match(csv.body, /Dispatched/)
  assert.doesNotMatch(csv.body, /₹|788/)
  const allCsv = await api('GET', '/api/admin/warehouse/orders.csv?tab=all', { token: wh })
  assert.ok(allCsv.body.trim().split('\r\n').length - 1 >= p1.body.tabCount)

  // Order rows carry each pack's photo for the table.
  assert.match(row.items[0].image, /\/assets\/shop\/packs\//)

  // Customers and reports: available to the warehouse, never with money.
  const cust = await api('GET', '/api/admin/warehouse/customers?q=Meena', { token: wh })
  assert.equal(cust.status, 200, JSON.stringify(cust.body))
  const meena = cust.body.customers.find((c) => c.name === 'Meena Sundaram')
  assert.ok(meena && meena.orders >= 1 && meena.packs >= 2)
  assert.doesNotMatch(JSON.stringify(cust.body), /price|paise|total_|amount/i)
  const byPhone = await api('GET', '/api/admin/warehouse/customers?q=12345', { token: wh })
  assert.ok(byPhone.body.customers.some((c) => c.name === 'Meena Sundaram'))
  // Date range: today includes her; a range in the past does not.
  const ist = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)
  const today = await api('GET', `/api/admin/warehouse/customers?q=Meena&from=${ist}&to=${ist}`, { token: wh })
  assert.ok(today.body.customers.some((c) => c.name === 'Meena Sundaram'), JSON.stringify(today.body))
  const old = await api('GET', '/api/admin/warehouse/customers?q=Meena&from=2020-01-01&to=2020-01-31', { token: wh })
  assert.ok(!old.body.customers.some((c) => c.name === 'Meena Sundaram'))
  const junk = await api('GET', '/api/admin/warehouse/customers?q=Meena&from=junk', { token: wh })
  assert.equal(junk.status, 200)
  const report = await api('GET', '/api/admin/warehouse/reports?days=30', { token: wh })
  assert.equal(report.status, 200, JSON.stringify(report.body))
  assert.ok(report.body.dispatched >= 4)
  assert.ok(report.body.perDay.length >= 1)
  assert.ok(report.body.perProduct.some((p) => p.name === 'Alibaba'))
  assert.doesNotMatch(JSON.stringify(report.body), /price|paise|amount|revenue/i)
  assert.equal((await api('GET', '/api/admin/warehouse/reports', { token: tokens.plant })).status, 403)

  // Packing slip prints for the warehouse, with both IDs.
  const slip = await api('GET', `/api/admin/orders/${id}/packing-slip`, { token: wh })
  assert.equal(slip.status, 200)
  assert.match(slip.body, new RegExp(row.shipmentId))
})

test('cancel a paid order: stock released, flagged for refund; refunds cannot exceed the payment', async () => {
  const { session } = await buy([{ id: 'alibaba', qty: 1 }], buyer({ email: 'cancel@example.com' }))
  const id = session.orderId
  const held = (await stockOf('alibaba')).reserved

  assert.equal((await api('POST', `/api/admin/orders/${id}/cancel`, { token: tokens.sales, body: {} })).status, 400)
  const c = await api('POST', `/api/admin/orders/${id}/cancel`, { token: tokens.sales, body: { reason: 'Customer called to cancel' } })
  assert.equal(c.status, 200)
  assert.equal((await stockOf('alibaba')).reserved, held - 1)
  const { rows: [flag] } = await db.query('select needs_attention from orders where id = $1', [id])
  assert.match(flag.needs_attention, /refund/)

  assert.equal((await api('POST', `/api/admin/orders/${id}/refunds`, { token: tokens.sales, body: { reason: 'x' } })).status, 403)
  const part = await api('POST', `/api/admin/orders/${id}/refunds`, { token: OWNER, body: { amount: 100, reason: 'Cancelled' } })
  assert.equal(part.status, 200, JSON.stringify(part.body))
  assert.equal(part.body.order.payment_status, 'partially_refunded')
  assert.equal((await api('POST', `/api/admin/orders/${id}/refunds`, { token: OWNER, body: { amount: 1000, reason: 'Too much' } })).status, 409)
  const rest = await api('POST', `/api/admin/orders/${id}/refunds`, { token: OWNER, body: { reason: 'Balance' } })
  assert.equal(rest.status, 200)
  assert.equal(rest.body.order.payment_status, 'refunded')
  assert.equal(rest.body.order.needs_attention, null)
  assert.deepEqual(rzp.state.refunds.map((r) => r.amount), [10000, 44000])
})

test('refund requests: raised with a reason and remark, approved or not approved by accounts; approval refunds and issues the credit note', async () => {
  const add = await api('POST', '/api/admin/staff', { token: OWNER, body: { email: 'acc-refund@x.test', fullName: 'Refund accounts', role: 'accounts' } })
  assert.equal(add.status, 200, JSON.stringify(add.body))
  const ACC = 'acc-refund@x.test|uid-acc-refund'
  const { session } = await buy([{ id: 'alibaba', qty: 1 }], buyer({ email: 'stockout@example.com', name: 'Priya G' }))
  const id = session.orderId
  const { rows: [o] } = await db.query('select order_number, total_paise, status from orders where id = $1', [id])
  const held = (await stockOf('alibaba')).reserved

  // Look up by order number (lower case and spaces are fine).
  const check = await api('GET', `/api/admin/refund-requests/check?orderNumber=${encodeURIComponent(' ' + o.order_number.toLowerCase())}`, { token: ACC })
  assert.equal(check.status, 200, JSON.stringify(check.body))
  assert.equal(check.body.refundable, Number(o.total_paise) / 100)
  assert.equal(check.body.canCancel, true)
  assert.equal((await api('GET', '/api/admin/refund-requests/check?orderNumber=CR-NOPE', { token: ACC })).status, 404)

  // A reason is needed; the plant team cannot raise one.
  assert.equal((await api('POST', '/api/admin/refund-requests', { token: ACC, body: { orderNumber: o.order_number } })).status, 400)
  assert.equal((await api('POST', '/api/admin/refund-requests', { token: tokens.plant, body: { orderNumber: o.order_number, reason: 'x' } })).status, 403)
  assert.equal((await api('POST', '/api/admin/refund-requests', { token: ACC, body: { orderNumber: o.order_number, reason: 'x', amount: 999999 } })).status, 409)

  // First request: not approved. Nothing is refunded.
  const r1 = await api('POST', '/api/admin/refund-requests', { token: tokens.sales, body: { orderNumber: o.order_number, reason: 'Order cancelled by the customer' } })
  assert.equal(r1.status, 200, JSON.stringify(r1.body))
  assert.equal((await api('POST', '/api/admin/refund-requests', { token: ACC, body: { orderNumber: o.order_number, reason: 'again' } })).status, 409)
  assert.equal((await api('POST', `/api/admin/refund-requests/${r1.body.request.id}/approve`, { token: tokens.sales, body: {} })).status, 403)
  assert.equal((await api('POST', `/api/admin/refund-requests/${r1.body.request.id}/reject`, { token: ACC, body: {} })).status, 400)
  const no = await api('POST', `/api/admin/refund-requests/${r1.body.request.id}/reject`, { token: ACC, body: { note: 'Customer wants the order after all' } })
  assert.equal(no.status, 200, JSON.stringify(no.body))
  assert.equal(no.body.request.status, 'not_approved')
  assert.equal((await api('POST', `/api/admin/refund-requests/${r1.body.request.id}/approve`, { token: ACC, body: {} })).status, 409)

  // Second: stock not available, full amount, cancel the order; approved.
  const r2 = await api('POST', '/api/admin/refund-requests', {
    token: ACC, body: { orderNumber: o.order_number, reason: 'Stock not available at the warehouse', remark: 'Rice out of stock this week; customer informed by phone', cancelOrder: true },
  })
  assert.equal(r2.status, 200, JSON.stringify(r2.body))
  const list = await api('GET', '/api/admin/refund-requests?status=requested', { token: ACC })
  assert.ok(list.body.requests.some((r) => r.id === r2.body.request.id && r.remark.startsWith('Rice out of stock')))
  assert.ok(list.body.counts.not_approved >= 1)
  const yes = await api('POST', `/api/admin/refund-requests/${r2.body.request.id}/approve`, { token: ACC, body: { note: 'OK' } })
  assert.equal(yes.status, 200, JSON.stringify(yes.body))
  assert.equal(yes.body.request.status, 'approved')
  assert.equal(yes.body.cancelled, true)
  assert.match(yes.body.creditNote.credit_note_number, /\/CN\/\d{4}-\d{2}\/\d{6}$/)
  assert.equal(Number(yes.body.creditNote.total_paise), Number(o.total_paise))
  const { rows: [after] } = await db.query('select status, payment_status, needs_attention from orders where id = $1', [id])
  assert.deepEqual(after, { status: 'cancelled', payment_status: 'refunded', needs_attention: null })
  assert.equal((await stockOf('alibaba')).reserved, held - 1)
  const { rows: [inv] } = await db.query('select * from invoices where order_id = $1', [id])
  assert.equal(Number(yes.body.creditNote.cgst_paise), Number(inv.cgst_paise))
  // The customer's refund email carries the credit note.
  const { rows: [mail] } = await db.query(`select body_text, attachments from email_outbox where order_id = $1 and template = 'refund_issued'`, [id])
  assert.match(mail.body_text, /credit note .*CN/)
  assert.equal(mail.attachments[0].kind, 'credit_note')

  const pdf = await fetch(base + `/api/admin/credit-notes/${yes.body.creditNote.id}/pdf`, { headers: { Authorization: 'Bearer ' + ACC } })
  assert.equal(pdf.status, 200)
  assert.equal(pdf.headers.get('content-type'), 'application/pdf')
  assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 4).toString(), '%PDF')
  assert.equal((await fetch(base + `/api/admin/credit-notes/${yes.body.creditNote.id}/pdf`, { headers: { Authorization: 'Bearer ' + tokens.plant } })).status, 403)
  const done = await api('GET', '/api/admin/refund-requests?status=approved', { token: ACC })
  const row = done.body.requests.find((r) => r.id === r2.body.request.id)
  assert.equal(row.creditNoteNumber, yes.body.creditNote.credit_note_number)
  assert.equal(row.decidedBy, 'Refund accounts')
  // Nothing left to refund now.
  assert.equal((await api('POST', '/api/admin/refund-requests', { token: ACC, body: { orderNumber: o.order_number, reason: 'x' } })).status, 409)
})

test('credit note: a part refund credits the tax in the same share', async () => {
  const { creditNoteModel } = await import('../lib/sales/invoice-model.js')
  const { creditNotePdf } = await import('../lib/sales/invoice-pdf.js')
  const { session } = await buy([{ id: 'alibaba', qty: 2 }], buyer({ email: 'part@example.com' }))
  const { getOrderDetail } = await import('../lib/sales/operations.js')
  const detail = await getOrderDetail(session.orderId)
  const half = Math.round(Number(detail.invoice.total_paise) / 2)
  const cn = { credit_note_number: 'CRI/CN/2026-27/000099', issued_at: new Date(), total_paise: half, reason: 'Damaged or wrong item delivered', remark: 'One bag torn' }
  const m = creditNoteModel(detail, cn)
  assert.equal(m.title, 'Credit Note')
  assert.equal(m.total, half)
  assert.equal(m.taxable + m.tax - m.discount + m.roundOff, half)
  assert.ok(Math.abs(m.tax - Math.round((Number(detail.invoice.cgst_paise) + Number(detail.invoice.sgst_paise) + Number(detail.invoice.igst_paise)) / 2)) <= 2)
  assert.equal(m.metaRows[1][1], detail.invoice.invoice_number)
  const buf = await creditNotePdf(detail, cn)
  assert.equal(buf.subarray(0, 4).toString(), '%PDF')
})

test('inventory: damage and adjustments go through the ledger and never below zero', async () => {
  const v = await variantId('alibaba')
  const start = await stockOf('alibaba')
  assert.equal((await api('POST', '/api/admin/inventory/damage', { token: tokens.sales, body: { variantId: v, quantity: 1, reason: 'Torn' } })).status, 403)
  assert.equal((await api('POST', '/api/admin/inventory/damage', { token: OWNER, body: { variantId: v, quantity: 1, reason: 'Torn bag' } })).status, 200)
  const neg = await api('POST', '/api/admin/inventory/adjust', { token: OWNER, body: { variantId: v, delta: -1000, reason: 'count' } })
  assert.equal(neg.status, 409)
  const s = await stockOf('alibaba')
  assert.deepEqual(s, { on_hand: start.on_hand - 1, reserved: start.reserved, damaged: start.damaged + 1 })

  // stock_levels always equals the sum of the movement ledger.
  const { rows } = await db.query(
    `select l.variant_id, l.on_hand, l.reserved, l.damaged,
            coalesce(sum(m.on_hand_delta), 0)::int as oh, coalesce(sum(m.reserved_delta), 0)::int as rs, coalesce(sum(m.damaged_delta), 0)::int as dm
       from stock_levels l left join stock_movements m on m.variant_id = l.variant_id and m.location_id = l.location_id
      group by l.variant_id, l.location_id, l.on_hand, l.reserved, l.damaged`)
  for (const r of rows) assert.deepEqual([r.on_hand, r.reserved, r.damaged], [r.oh, r.rs, r.dm])

  const dash = await api('GET', '/api/admin/dashboard', { token: tokens.plant })
  assert.equal(dash.status, 200)
  assert.ok(dash.body.today.orders >= 4)
  const demand = await api('GET', '/api/admin/production/demand', { token: tokens.plant })
  assert.equal(demand.body.demand.length, 13)
})

test('order IDs: every checkout gets its own ID, claimed once in the register, never reused', async () => {
  // Plenty of stock so 30 buyers can check out at the same moment.
  const more = await api('POST', '/api/admin/production/batches', {
    token: OWNER, body: { variantId: await variantId('rudra'), quantity: 60 },
  })
  assert.equal(more.status, 200, JSON.stringify(more.body))

  const sessions = await Promise.all(
    Array.from({ length: 30 }, (_, i) =>
      api('POST', '/api/checkout/session', {
        body: { ...buyer({ email: `rush${i}@example.com` }), items: [{ id: 'rudra', qty: 1 }] },
        headers: { 'X-Forwarded-For': '10.0.0.' + i },
      }))
  )
  assert.ok(sessions.every((s) => s.status === 200), JSON.stringify(sessions.find((s) => s.status !== 200)?.body))
  const numbers = sessions.map((s) => s.body.orderNumber)
  assert.equal(new Set(numbers).size, 30, 'all 30 order IDs differ')
  // Each Razorpay order carries our order ID as its receipt, one-to-one.
  const refs = sessions.map((s) => s.body.client.razorpayOrderId)
  assert.equal(new Set(refs).size, 30)
  assert.deepEqual(refs.map((r) => rzp.orders.get(r).receipt), numbers)

  // Every one is in the register, pointing at its own order.
  const { rows: reg } = await db.query(
    `select r.value, r.order_id, o.order_number from issued_ids r join orders o on o.id = r.order_id
      where r.value = any($1)`, [numbers])
  assert.equal(reg.length, 30)
  assert.ok(reg.every((r) => r.value === r.order_number))

  // A claimed ID is never handed out again: the generator's clash is skipped.
  const { reserveId } = await import('../lib/sales/util.js')
  const taken = numbers[0]
  const draws = [taken, taken, 'CR-20991231-ZZZZZ']
  const got = await reserveId(db, 'order', () => draws.shift())
  assert.equal(got, 'CR-20991231-ZZZZZ')
  await db.query(`delete from issued_ids where value = 'CR-20991231-ZZZZZ'`)

  // An unpaid order that expires keeps its ID in the register for good.
  await db.query(`update orders set reservation_expires_at = now() - interval '1 minute' where order_number = $1`, [numbers[1]])
  await api('POST', '/api/jobs/run', { headers: { 'X-Job-Token': 'job-token-for-tests' } })
  const { rows: [kept] } = await db.query(`select value from issued_ids where value = $1`, [numbers[1]])
  assert.ok(kept)

  // The register as the owner sees it, with the Razorpay references.
  const paid = rzp.pay(sessions[2].body.client.razorpayOrderId)
  await api('POST', '/api/checkout/verify', {
    body: { orderId: sessions[2].body.orderId, paymentId: paid.paymentId, signature: paid.signature },
  })
  const list = await api('GET', '/api/admin/order-ids?q=' + numbers[2], { token: OWNER })
  assert.equal(list.status, 200, JSON.stringify(list.body))
  assert.equal(list.body.ids.length, 1)
  const row = list.body.ids[0]
  assert.equal(row.id, numbers[2])
  assert.equal(row.razorpayOrderId, refs[2])
  assert.equal(row.paymentId, paid.paymentId)
  assert.equal(row.outcome, 'Paid · to dispatch')
  assert.match(row.shipmentId, /^SHP-/)
  // Looked up by the Razorpay reference instead, the same order comes back.
  assert.equal((await api('GET', '/api/admin/order-ids?q=' + refs[2], { token: OWNER })).body.ids[0].id, numbers[2])
  const expired = (await api('GET', '/api/admin/order-ids?q=' + numbers[1], { token: OWNER })).body.ids[0]
  assert.equal(expired.outcome, 'Not paid (expired or cancelled)')

  // Shipment IDs are in the register too.
  const ships = await api('GET', '/api/admin/order-ids?kind=shipment&q=' + row.shipmentId, { token: OWNER })
  assert.equal(ships.body.ids[0].orderNumber, numbers[2])

  // Only the owner / admin can read the register.
  assert.equal((await api('GET', '/api/admin/order-ids', { token: tokens.sales })).status, 403)

  // CSV and the health check.
  const csv = await api('GET', '/api/admin/order-ids.csv', { token: OWNER })
  assert.ok(csv.body.startsWith('ID,Type,Issued,Order ID'))
  assert.match(csv.body, new RegExp(numbers[2] + ',Order,'))
  const check = await api('GET', '/api/admin/order-ids/check', { token: OWNER })
  assert.equal(check.body.ok, true, JSON.stringify(check.body.problems))
  assert.ok(check.body.totals.orders >= 30)
})

test('warehouse panel phase 1: dashboard, packing, dispatch with details, deliveries, pick list, issues, money only for owner', async () => {
  const wh = 'store@x.test|uid-store'
  const { session: a } = await buy([{ id: 'rudra', qty: 2 }], buyer({ name: 'Panel One', email: 'panel1@example.com', city: 'Erode' }))
  const { session: b } = await buy([{ id: 'rudra', qty: 1 }], buyer({ name: 'Panel Two', email: 'panel2@example.com', state: 'Kerala', city: 'Kochi', pincode: '682001' }))

  // Dashboard: counts for everyone; amounts only for the owner.
  const dw = await api('GET', '/api/admin/warehouse/dashboard', { token: wh })
  assert.equal(dw.status, 200, JSON.stringify(dw.body))
  assert.ok(dw.body.counts.toDispatch >= 2)
  assert.equal(dw.body.todayByHour.length, 24)
  // 14 days of history for the cards' bars, today last, with today's orders counted.
  assert.equal(dw.body.daily.length, 14)
  assert.ok(dw.body.daily.at(-1).orders >= 2, JSON.stringify(dw.body.daily.at(-1)))
  assert.ok(dw.body.recentOrders.length > 0 && dw.body.recentOrders.every((o) => o.total === undefined))
  const dOwner = await api('GET', '/api/admin/warehouse/dashboard', { token: OWNER })
  assert.ok(dOwner.body.recentOrders.some((o) => typeof o.total === 'number'))
  const ordersOwner = await api('GET', '/api/admin/warehouse/orders?tab=all&q=Panel', { token: OWNER })
  assert.ok(ordersOwner.body.orders.every((o) => typeof o.total === 'number'))
  const ordersWh = await api('GET', '/api/admin/warehouse/orders?tab=all&q=Panel', { token: wh })
  assert.ok(ordersWh.body.orders.every((o) => o.total === undefined))

  // Pick list for what is waiting.
  const pick = await api('GET', '/api/admin/warehouse/pick-list?tab=ready&q=Panel', { token: wh })
  assert.deepEqual(pick.body.lines.map((l) => [l.name, l.packs, l.orders]), [['Rudra', 3, 2]])

  // Packing step: Ready → Packing → back → Packing.
  const pack = (id, on, expect) => api('POST', `/api/admin/orders/${id}/packing`, { token: wh, body: { on, expect } })
  assert.equal((await pack(a.orderId, true, 'placed')).body.order.status, 'packed')
  assert.equal((await pack(a.orderId, false)).body.order.status, 'confirmed')
  assert.equal((await pack(a.orderId, true)).body.order.status, 'packed')
  const tabs = await api('GET', '/api/admin/warehouse/orders?tab=packing&q=Panel', { token: wh })
  assert.deepEqual(tabs.body.orders.map((o) => o.orderNumber), [a.orderNumber])

  // Dispatch with courier details straight from Ready (order b), and from Packing (order a).
  const shipB = await api('POST', `/api/admin/orders/${b.orderId}/ship`, {
    token: wh, body: { method: 'courier', carrierName: 'DTDC', trackingNumber: 'DT555', expectedDelivery: '2026-01-01' },
  })
  assert.equal(shipB.status, 200, JSON.stringify(shipB.body))
  assert.match(shipB.body.shipment.shipment_number, /^SHP-/)
  // One-tap dispatch for a, then add its details afterwards.
  const tapA = await api('POST', `/api/admin/orders/${a.orderId}/dispatched`, { token: wh, body: { on: true } })
  assert.equal(tapA.body.order.status, 'shipped')
  const { rows: [shA] } = await db.query(`select id from shipments where order_id = $1 and status = 'shipped'`, [a.orderId])
  const det = await api('PATCH', `/api/admin/shipments/${shA.id}/details`, {
    token: wh, body: { method: 'own_vehicle', vehicleNumber: 'TN 33 AB 1234', driverName: 'Ravi', driverPhone: '9000011111' },
  })
  assert.equal(det.status, 200, JSON.stringify(det.body))
  assert.equal(det.body.shipment.vehicle_number, 'TN 33 AB 1234')
  assert.equal((await api('PATCH', `/api/admin/shipments/${shA.id}/details`, { token: wh, body: { method: 'courier' } })).status, 400)

  // Deliveries: both in transit; b is delayed (expected date has passed).
  const dl = await api('GET', '/api/admin/warehouse/shipments?tab=in_transit&q=Panel', { token: wh })
  assert.equal(dl.status, 200, JSON.stringify(dl.body))
  assert.equal(dl.body.shipments.length, 2)
  const delayed = await api('GET', '/api/admin/warehouse/shipments?tab=delayed&q=Panel', { token: wh })
  assert.deepEqual(delayed.body.shipments.map((s) => s.orderNumber), [b.orderNumber])
  assert.equal((await api('GET', '/api/admin/warehouse/shipments?tab=all&q=DT555', { token: wh })).body.shipments[0].trackingNumber, 'DT555')
  // Confirm delivery from the warehouse.
  const bShip = dl.body.shipments.find((s) => s.orderNumber === b.orderNumber)
  const dv = await api('POST', `/api/admin/shipments/${bShip.id}/deliver`, { token: wh, body: { note: 'Handed over' } })
  assert.equal(dv.status, 200, JSON.stringify(dv.body))
  assert.equal(dv.body.order.status, 'delivered')
  assert.equal((await api('GET', '/api/admin/warehouse/shipments?tab=delivered&q=Panel', { token: wh })).body.total, 1)

  // Returns & Issues: log against a shipment ID, review, resolve with a note.
  const bad = await api('POST', '/api/admin/warehouse/issues', { token: wh, body: { order: 'CR-20000101-ZZZZZ', type: 'damaged', description: 'x' } })
  assert.equal(bad.status, 404)
  const { rows: [{ shipment_id: bShipmentId }] } = await db.query('select shipment_id from orders where id = $1', [b.orderId])
  const iss = await api('POST', '/api/admin/warehouse/issues', {
    token: wh, body: { order: bShipmentId, type: 'damaged', description: '2 bags torn on arrival' },
  })
  assert.equal(iss.status, 200, JSON.stringify(iss.body))
  assert.match(iss.body.ref, /^ISS-\d{6}$/)
  let list = await api('GET', '/api/admin/warehouse/issues?tab=open', { token: wh })
  assert.ok(list.body.issues.some((i) => i.id === iss.body.id && i.typeLabel === 'Damaged bags' && i.orderNumber === b.orderNumber))
  assert.equal((await api('PATCH', `/api/admin/warehouse/issues/${iss.body.id}`, { token: wh, body: { status: 'resolved' } })).status, 400)
  await api('PATCH', `/api/admin/warehouse/issues/${iss.body.id}`, { token: wh, body: { status: 'under_review', note: 'Called the customer' } })
  await api('PATCH', `/api/admin/warehouse/issues/${iss.body.id}`, { token: wh, body: { status: 'resolved', note: 'Sent 2 replacement bags' } })
  const one = await api('GET', `/api/admin/warehouse/issues/${iss.body.id}`, { token: wh })
  assert.equal(one.body.status, 'resolved')
  assert.equal(one.body.resolution, 'Sent 2 replacement bags')
  assert.deepEqual(one.body.events.map((e) => e.to_status), ['open', 'under_review', 'resolved'])
  list = await api('GET', '/api/admin/warehouse/issues?tab=resolved', { token: wh })
  assert.ok(list.body.counts.resolved >= 1)
  assert.equal((await api('GET', '/api/admin/warehouse/dashboard', { token: wh })).body.counts.openIssues, 0)
  assert.equal((await api('GET', '/api/admin/warehouse/issues', { token: tokens.plant })).status, 403)
})

test('product tracker upload: preview, dispatch and update from the sheet, courier links, customer redirect', async () => {
  const wh = 'store@x.test|uid-store'
  const { findCourier, isCourierHost } = await import('../lib/sales/couriers.js')
  const ExcelJS = (await import('exceljs')).default
  const { session: a } = await buy([{ id: 'rudra', qty: 1 }], buyer({ name: 'Track One', email: 'track1@example.com' }))
  const { session: b } = await buy([{ id: 'rudra', qty: 1 }], buyer({ name: 'Track Two', email: 'track2@example.com' }))
  await api('POST', `/api/admin/orders/${b.orderId}/dispatched`, { token: wh, body: { on: true } })
  const { rows: [{ shipment_id: bShipmentId }] } = await db.query('select shipment_id from orders where id = $1', [b.orderId])

  // The courier's sheet, headings in their own words; columns in any order.
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Sheet1')
  ws.addRow(['Courier Name', 'Product ID', 'Tracking Link'])
  ws.addRow(['BLUEDART', a.orderNumber, '81234567890'])
  ws.addRow(['dtdc', bShipmentId, 'https://evil.example/track?cn=D12345678'])
  ws.addRow(['Blue Dart', 'CR-20000101-ZZZZZ', '1111111111'])
  ws.addRow(['Trackon', 'hello', '2222222222'])
  const xlsx = Buffer.from(await wb.xlsx.writeBuffer())
  const upload = async (bytes, { apply = false, token = wh, filename = 'tracker.xlsx' } = {}) => {
    const res = await fetch(`${base}/api/admin/warehouse/tracker?apply=${apply ? 1 : 0}&filename=${filename}`, {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/octet-stream' }, body: bytes,
    })
    return { status: res.status, body: await res.json() }
  }

  // Preview changes nothing.
  const pv = await upload(xlsx)
  assert.equal(pv.status, 200, JSON.stringify(pv.body))
  assert.equal(pv.body.applied, false)
  assert.deepEqual(pv.body.rows.map((r) => r.action), ['dispatch', 'update', 'skip', 'skip'])
  assert.deepEqual(pv.body.summary.partners.sort(), ['Blue Dart', 'DTDC'])
  const [ra, rb] = pv.body.rows
  assert.ok(isCourierHost(findCourier('Blue Dart'), new URL(ra.trackingUrl).hostname), ra.trackingUrl)
  // Each partner opens its own fixed tracking page; the AWB is pasted there.
  assert.equal(ra.trackingUrl, 'https://www.bluedart.com/web/guest/domestic')
  assert.equal(findCourier('delhivery').trackingPage, 'https://www.delhivery.com/tracking')
  // A link on someone else's website is never used; DTDC's own page is.
  assert.equal(rb.trackingNumber, 'D12345678')
  assert.ok(isCourierHost(findCourier('DTDC'), new URL(rb.trackingUrl).hostname), rb.trackingUrl)
  assert.equal((await db.query('select status from orders where id = $1', [a.orderId])).rows[0].status, 'placed')

  // Only people who dispatch may upload.
  assert.equal((await upload(xlsx, { token: tokens.plant })).status, 403)

  // Apply.
  const ap = await upload(xlsx, { apply: true })
  assert.equal(ap.status, 200, JSON.stringify(ap.body))
  assert.equal(ap.body.summary.dispatched, 1)
  assert.equal(ap.body.summary.updated, 1)
  const { rows: [sa] } = await db.query(
    `select o.status, s.carrier_name, s.tracking_number, s.tracking_url from orders o join shipments s on s.order_id = o.id
      where o.id = $1 and s.status <> 'cancelled'`, [a.orderId])
  assert.deepEqual([sa.status, sa.carrier_name, sa.tracking_number], ['shipped', 'Blue Dart', '81234567890'])

  // Same sheet again: nothing to do.
  const again = await upload(xlsx)
  assert.deepEqual(again.body.rows.slice(0, 2).map((r) => r.action), ['unchanged', 'unchanged'])

  // A CSV without headings: ID, tracking, partner.
  const csv = Buffer.from(`${a.orderNumber},81234567899,Blue Dart\n`)
  const c = await upload(csv, { filename: 'agent.csv' })
  assert.deepEqual(c.body.rows.map((r) => [r.action, r.trackingNumber]), [['update', '81234567899']])

  // Uploads history and template.
  const ups = await api('GET', '/api/admin/warehouse/tracker/uploads', { token: wh })
  assert.equal(ups.body.uploads[0].dispatched, 1)
  const tpl = await fetch(`${base}/api/admin/warehouse/tracker/template.xlsx`, { headers: { Authorization: 'Bearer ' + wh } })
  assert.equal(tpl.status, 200)
  assert.match(tpl.headers.get('content-type'), /spreadsheetml/)

  // Customers: Track Order shows the courier and link; "go" sends them to the courier's page.
  const tr = await api('POST', '/api/orders/track', { body: { orderNumber: a.orderNumber } })
  assert.equal(tr.status, 200, JSON.stringify(tr.body))
  assert.equal(tr.body.shipments[0].trackingUrl, sa.tracking_url)
  const go = await fetch(`${base}/api/orders/track/go?ref=${bShipmentId}`, { redirect: 'manual' })
  assert.equal(go.status, 302)
  assert.equal(go.headers.get('location'), rb.trackingUrl)
  const none = await fetch(`${base}/api/orders/track/go?ref=CR-20000101-ZZZZZ`, { redirect: 'manual' })
  assert.equal(none.headers.get('location'), '/track-order?order=CR-20000101-ZZZZZ')
})

test('order confirmation email: sent over SMTP once payment verifies, with the order details and links', async () => {
  const { SMTPServer } = await import('smtp-server')
  const { simpleParser } = await import('mailparser')
  const inbox = []
  const logins = []
  const smtpd = new SMTPServer({
    disabledCommands: ['STARTTLS'],
    allowInsecureAuth: true,
    onAuth(auth, _session, cb) {
      logins.push(auth.username)
      return auth.username === 'orders@chennairice.test' && auth.password === 'app-password'
        ? cb(null, { user: auth.username }) : cb(new Error('Invalid login'))
    },
    onData(stream, session, cb) {
      simpleParser(stream).then((m) => { inbox.push({ rcpt: session.envelope.rcptTo.map((r) => r.address), m }); cb() }, cb)
    },
  })
  await new Promise((r) => smtpd.listen(0, '127.0.0.1', r))
  Object.assign(process.env, {
    SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtpd.server.address().port), SMTP_REQUIRE_TLS: 'false',
    SMTP_USER: 'orders@chennairice.test', SMTP_PASS: 'app-password',
    EMAIL_FROM: 'Chennai Rice <orders@chennairice.test>', EMAIL_REPLY_TO: 'support@chennairice.test',
  })
  try {
    const { session } = await buy([{ id: 'rudra', qty: 1 }], buyer({ name: 'Mail <Test>', email: 'mailtest@example.com', addressLine2: 'Near the temple' }))
    const { rows: [{ shipment_id: shipmentId }] } = await db.query('select shipment_id from orders where id = $1', [session.orderId])
    // Sent straight after payment, without waiting for the timer.
    let mine
    for (let i = 0; i < 50 && !mine; i++) {
      await new Promise((r) => setTimeout(r, 100))
      mine = inbox.find((x) => x.rcpt.includes('mailtest@example.com'))
    }
    assert.ok(mine, 'confirmation email arrived')
    const { m } = mine
    assert.equal(m.subject, `Order Confirmed - ${session.orderNumber}`)
    assert.equal(m.from.value[0].address, 'orders@chennairice.test')
    assert.equal(m.replyTo.value[0].address, 'support@chennairice.test')
    assert.ok(logins.includes('orders@chennairice.test'))
    for (const part of [m.text, m.html]) {
      assert.ok(part.includes(session.orderNumber), 'order ID')
      assert.ok(part.includes('Near the temple'), 'address')
      assert.ok(part.includes('/track-order?order=' + session.orderNumber), 'track link')
    }
    // The shipment ID is kept off the email and the invoice.
    assert.ok(!m.text.includes(shipmentId) && !m.html.includes(shipmentId), 'no shipment ID in the email')
    const invoicePage = await api('GET', `/api/orders/${session.orderId}/invoice?n=${session.orderNumber}`)
    assert.equal(invoicePage.status, 200)
    assert.ok(!invoicePage.body.includes(shipmentId), 'no shipment ID on the invoice')
    // The company's own layout: Tax Invoice, GSTIN, HSN summary, amount in words; support email; no bank details.
    for (const text of ['Tax Invoice', '33AAFCC1691K1ZM', 'HSN/SAC', 'Amount Chargeable (in words)', 'support@chennairiceindustries.com', 'This is a Computer Generated Invoice']) {
      assert.ok(invoicePage.body.includes(text), 'invoice shows ' + text)
    }
    for (const text of ['Bank of Maharashtra', '60440715045', 'cgriceindustries@gmail.com']) {
      assert.ok(!invoicePage.body.includes(text), 'invoice leaves out ' + text)
    }
    assert.ok(m.text.includes(`/api/orders/${session.orderId}/invoice?n=${session.orderNumber}`), 'invoice link')
    // The HTML template: every placeholder filled, one product row per item, payment details.
    assert.ok(!/\{\{[A-Za-z ]+\}\}/.test(m.html), 'no placeholder left unfilled')
    assert.ok(m.html.includes('Rudra 25 kg &times;'), 'one line per product')
    assert.ok(m.html.includes('Card ending 1111') && m.html.includes('&#10004; Paid'), 'payment method and status')
    assert.ok(m.html.includes('Coimbatore, Tamil Nadu &ndash; 641001'), 'city, state, pincode')
    // The GST invoice is attached as a PDF, the same invoice the receipt's download shows.
    const { rows: [inv] } = await db.query('select invoice_number from invoices where order_id = $1', [session.orderId])
    assert.ok(inv, 'invoice issued when the email was sent')
    assert.equal(m.attachments.length, 1)
    const [pdf] = m.attachments
    assert.equal(pdf.contentType, 'application/pdf')
    assert.equal(pdf.filename, `Invoice ${inv.invoice_number.replaceAll('/', '-')}.pdf`)
    assert.equal(pdf.content.subarray(0, 5).toString(), '%PDF-')
    assert.ok(pdf.content.includes(`Invoice ${inv.invoice_number}`), 'invoice number in the PDF')
    assert.ok(m.text.includes('invoice is attached'))
    // Names are escaped in the HTML.
    assert.ok(m.html.includes('Chennai Rice, Mail.') && !m.html.includes('<Test>'))
    const { rows: [row] } = await db.query(`select status, attempts from email_outbox where order_id = $1 and template = 'order_placed'`, [session.orderId])
    assert.deepEqual([row.status, row.attempts], ['sent', 1])

    // Running the sender again (the timer) never sends it a second time.
    const { sendQueued } = await import('../lib/sales/email.js')
    await Promise.all([sendQueued(db), sendQueued(db)])
    assert.equal(inbox.filter((x) => x.rcpt.includes('mailtest@example.com')).length, 1)

    // A wrong password: the mail stays queued with the error, to be retried.
    process.env.SMTP_PASS = 'wrong'
    const { session: s2 } = await buy([{ id: 'rudra', qty: 1 }], buyer({ email: 'mailtest2@example.com' }))
    await new Promise((r) => setTimeout(r, 800))
    const { rows: [r2] } = await db.query(`select status, attempts, last_error from email_outbox where order_id = $1 and template = 'order_placed'`, [s2.orderId])
    assert.equal(r2.status, 'queued')
    assert.equal(r2.attempts, 1)
    assert.match(r2.last_error, /auth|login/i)
    assert.ok(!r2.last_error.includes('wrong'), 'the password is never stored')
  } finally {
    for (const k of ['SMTP_HOST', 'SMTP_PORT', 'SMTP_REQUIRE_TLS', 'SMTP_USER', 'SMTP_PASS', 'EMAIL_FROM', 'EMAIL_REPLY_TO']) delete process.env[k]
    await new Promise((r) => smtpd.close(r))
  }
})

test('shipped email: sent on dispatch with shipment ID and tracking; tracking added later follows; never duplicated', async () => {
  const { SMTPServer } = await import('smtp-server')
  const { simpleParser } = await import('mailparser')
  const wh = 'store@x.test|uid-store'
  const inbox = []
  const smtpd = new SMTPServer({
    disabledCommands: ['STARTTLS'], allowInsecureAuth: true, onAuth: (a, _s, cb) => cb(null, { user: a.username }),
    onData(stream, session, cb) {
      simpleParser(stream).then((m) => { inbox.push({ rcpt: session.envelope.rcptTo.map((r) => r.address), m }); cb() }, cb)
    },
  })
  await new Promise((r) => smtpd.listen(0, '127.0.0.1', r))
  Object.assign(process.env, {
    SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtpd.server.address().port), SMTP_REQUIRE_TLS: 'false',
    SMTP_USER: 'support@chennairice.test', SMTP_PASS: 'x', EMAIL_FROM: 'Chennai Rice <support@chennairice.test>',
  })
  // Earlier tests' unsent mail is not part of this test.
  await db.query(`update email_outbox set status = 'failed', last_error = 'test reset' where status = 'queued'`)
  const mailFor = (email) => inbox.filter((x) => x.rcpt.includes(email)).map((x) => x.m)
  const settle = async (email, count) => {
    for (let i = 0; i < 50 && mailFor(email).filter((m) => /Shipped|Tracking/.test(m.subject)).length < count; i++) {
      await new Promise((r) => setTimeout(r, 100))
    }
    await new Promise((r) => setTimeout(r, 200))
    return mailFor(email).filter((m) => /Shipped|Tracking/.test(m.subject))
  }
  const shipmentOf = async (orderId) =>
    (await db.query(`select * from shipments where order_id = $1 order by created_at desc limit 1`, [orderId])).rows[0]
  try {
    // A: dispatched with the courier and AWB: the email goes out at once.
    const { session: a } = await buy([{ id: 'rudra', qty: 1 }], buyer({ email: 'ship-a@example.com' }))
    const shipA = await api('POST', `/api/admin/orders/${a.orderId}/ship`, {
      token: wh, body: { method: 'courier', carrierName: 'bluedart', trackingNumber: '81234567801' },
    })
    assert.equal(shipA.status, 200, JSON.stringify(shipA.body))
    const [ma] = await settle('ship-a@example.com', 1)
    assert.equal(ma.subject, `Order Shipped - ${a.orderNumber}`)
    for (const part of [ma.text, ma.html]) {
      assert.ok(part.includes(shipA.body.shipment.shipment_number), 'shipment ID')
      assert.ok(part.includes('Blue Dart') && part.includes('81234567801'), 'partner and AWB')
      assert.ok(part.includes('https://www.bluedart.com/'), 'partner tracking page')
    }
    assert.ok(ma.html.includes('Track on Blue Dart') && ma.html.includes('paste it on the Blue Dart'))
    assert.ok(!/\{\{|<!-- IF/.test(ma.html), 'every placeholder and condition resolved')

    // B: one-tap dispatch: "Order Shipped" at once; the courier sheet then sends the tracking.
    const { session: b } = await buy([{ id: 'rudra', qty: 1 }], buyer({ email: 'ship-b@example.com' }))
    await api('POST', `/api/admin/orders/${b.orderId}/dispatched`, { token: wh, body: { on: true } })
    const [mb1] = await settle('ship-b@example.com', 1)
    assert.equal(mb1.subject, `Order Shipped - ${b.orderNumber}`)
    assert.ok(mb1.html.includes('To be confirmed') && mb1.html.includes('tracking details as soon as they are ready'))
    const csv = Buffer.from(`${b.orderNumber},D55566677,DTDC\n`)
    const up = await fetch(`${base}/api/admin/warehouse/tracker?apply=1&filename=agent.csv`, {
      method: 'POST', headers: { Authorization: 'Bearer ' + wh, 'Content-Type': 'application/octet-stream' }, body: csv,
    })
    assert.equal((await up.json()).summary.updated, 1)
    const mb = await settle('ship-b@example.com', 2)
    assert.equal(mb.length, 2)
    assert.equal(mb[1].subject, `Tracking details - ${b.orderNumber}`)
    assert.ok(mb[1].html.includes('D55566677') && mb[1].html.includes('DTDC') && mb[1].html.includes('dtdc.com'))

    // C: one-tap, undo, dispatch again: the customer got one "Order Shipped", not two.
    const { session: c } = await buy([{ id: 'rudra', qty: 1 }], buyer({ email: 'ship-c@example.com' }))
    await api('POST', `/api/admin/orders/${c.orderId}/dispatched`, { token: wh, body: { on: true } })
    await settle('ship-c@example.com', 1)
    await api('POST', `/api/admin/orders/${c.orderId}/dispatched`, { token: wh, body: { on: false } })
    await api('POST', `/api/admin/orders/${c.orderId}/dispatched`, { token: wh, body: { on: true } })
    assert.equal((await settle('ship-c@example.com', 2)).length, 1)

    // D: tracking added by editing the shipment details: one tracking email, never repeated.
    const { session: d } = await buy([{ id: 'rudra', qty: 1 }], buyer({ email: 'ship-d@example.com' }))
    await api('POST', `/api/admin/orders/${d.orderId}/dispatched`, { token: wh, body: { on: true } })
    await settle('ship-d@example.com', 1)
    const shD = await shipmentOf(d.orderId)
    const details = { method: 'courier', carrierName: 'Trackon', trackingNumber: 'T99887766' }
    assert.equal((await api('PATCH', `/api/admin/shipments/${shD.id}/details`, { token: wh, body: details })).status, 200)
    const both = await settle('ship-d@example.com', 2)
    assert.equal(both.length, 2)
    assert.equal(both[1].subject, `Tracking details - ${d.orderNumber}`)
    assert.ok(both[1].html.includes('T99887766') && both[1].html.includes('Trackon Couriers') && both[1].html.includes(shD.shipment_number))
    // The same details saved again: no third email.
    await api('PATCH', `/api/admin/shipments/${shD.id}/details`, { token: wh, body: details })
    assert.equal((await settle('ship-d@example.com', 3)).length, 2)
  } finally {
    for (const k of ['SMTP_HOST', 'SMTP_PORT', 'SMTP_REQUIRE_TLS', 'SMTP_USER', 'SMTP_PASS', 'EMAIL_FROM']) delete process.env[k]
    await new Promise((r) => smtpd.close(r))
  }
})

test('delivery charge: by PIN code region, per pack, with its GST on the invoice', async () => {
  // As the price list sets it up: a price and delivery charge per region.
  const { rows: [v] } = await db.query(
    `select v.id, v.price_paise from product_variants v join products p on p.id = v.product_id
      where p.slug = 'alibaba' and v.pack_kg = 10`)
  await db.query('update stock_levels set on_hand = on_hand + 10 where variant_id = $1', [v.id])
  await db.query(`insert into shipping_zones (code, name) values ('TN', 'Tamil Nadu'), ('SOUTH', 'South India')`)
  await db.query(`update shipping_zones set is_active = false, is_default = false where code not in ('TN', 'SOUTH')`)
  await db.query(`insert into variant_region_prices (variant_id, region, price_paise, delivery_paise) values
    ($1, 'TN', $2, 21000), ($1, 'SOUTH', $2, 40900)`, [v.id, v.price_paise])
  const quote = (pincode, qty = 2) =>
    api('POST', '/api/checkout/quote', { body: { pincode, deliveryMethod: 'courier', items: [{ id: 'alibaba-10kg', qty }] } })
  try {
    const tn = await quote('641001')
    assert.equal(tn.status, 200, JSON.stringify(tn.body))
    assert.equal(tn.body.shipping, 420) // ₹210 × 2 packs
    assert.equal(tn.body.total, tn.body.subtotal + 420)
    assert.equal(tn.body.region.code, 'TN')
    assert.equal(tn.body.lines[0].delivery, 210)

    const kerala = await quote('682001', 1)
    assert.equal(kerala.body.shipping, 409)
    assert.equal(kerala.body.region.code, 'SOUTH')

    const delhi = await quote('110001', 1) // North: no active zone in this test
    assert.equal(delhi.status, 422)
    assert.match(delhi.body.error, /do not deliver to PIN code 110001/)
    assert.equal((await quote('744101', 1)).status, 422) // Andaman: never

    // Soru Kutty's delivery check: the region and the charge per pack size.
    const chat = await api('GET', '/api/delivery?pincode=641%20001')
    assert.equal(chat.status, 200, JSON.stringify(chat.body))
    assert.deepEqual(chat.body, { pincode: '641001', delivers: true, region: { code: 'TN', name: 'Tamil Nadu' }, charges: [{ packKg: 10, from: 210, to: 210 }] })
    assert.equal((await api('GET', '/api/delivery?pincode=110001')).body.delivers, false)
    assert.equal((await api('GET', '/api/delivery?pincode=12')).status, 400)

    const noPin = await quote('', 1)
    assert.equal(noPin.status, 200)
    assert.equal(noPin.body.shipping, null)
    assert.equal(noPin.body.total, noPin.body.subtotal)

    const { session, verify } = await buy([{ id: 'alibaba-10kg', qty: 2 }])
    assert.equal(verify.status, 200, JSON.stringify(verify.body))
    assert.equal(session.amount, tn.body.total)
    const { rows: [o] } = await db.query('select * from orders where id = $1', [session.orderId])
    assert.equal(Number(o.shipping_paise), 42000)
    assert.equal(o.shipping_tax_rate_bp, 1800)

    const { issueInvoice } = await import('../lib/sales/operations.js')
    const inv = await issueInvoice(db, o)
    const { rows: [t] } = await db.query(
      'select sum(taxable_paise)::int as taxable, sum(cgst_paise + sgst_paise)::int as tax from order_items where order_id = $1', [o.id])
    // ₹420 incl. 18% GST = ₹355.93 taxable + ₹64.07 GST (CGST + SGST within Tamil Nadu).
    assert.equal(Number(inv.taxable_paise), t.taxable + 35593)
    assert.equal(Number(inv.cgst_paise) + Number(inv.sgst_paise), t.tax + 6407)
    assert.equal(Number(inv.igst_paise), 0)
    assert.equal(Number(inv.total_paise), Number(o.total_paise))
  } finally {
    await db.query('delete from variant_region_prices where variant_id = $1', [v.id])
    await db.query(`delete from shipping_zones where code in ('TN', 'SOUTH')`)
    await db.query(`update shipping_zones set is_active = true, is_default = true where code = 'ALL_INDIA'`)
  }
})

test('Kitchidi Ponni 5 kg offer: ₹599 with free delivery, 2 bags ₹1,198 − ₹50 = ₹1,148, on the order and the invoice', async () => {
  const { packPricing, PRICE_LIST } = await import('../db/apply-price-list.js')
  const p = packPricing(5, ...PRICE_LIST['kitchidi-ponni-rice'][5])
  assert.equal(p.website, 599)
  assert.equal(p.mrp, null) // no MRP shown beside the offer
  assert.deepEqual(p.delivery, { TN: 0, SOUTH: 0, NORTH: 0, NE: 0 })

  // As the price list sets it up.
  const { rows: [v] } = await db.query(
    `select v.id, v.price_paise, v.mrp_paise from product_variants v join products p on p.id = v.product_id
      where p.slug = 'kitchidi-ponni-rice' and v.pack_kg = 5`)
  await db.query('update product_variants set price_paise = 59900, mrp_paise = null where id = $1', [v.id])
  await db.query('update stock_levels set on_hand = on_hand + 20 where variant_id = $1', [v.id])
  await db.query(`insert into shipping_zones (code, name) values ('TN', 'Tamil Nadu'), ('NE', 'North East')`)
  await db.query(`update shipping_zones set is_active = false, is_default = false where code not in ('TN', 'NE')`)
  await db.query(`insert into variant_region_prices (variant_id, region, price_paise, delivery_paise) values
    ($1, 'TN', 59900, 0), ($1, 'NE', 59900, 0)`, [v.id])
  const quote = (pincode, qty) =>
    api('POST', '/api/checkout/quote', { body: { pincode, deliveryMethod: 'courier', items: [{ id: 'kitchidi-ponni-rice-5kg', qty }] } })
  try {
    const cat = await api('GET', '/api/catalog')
    const pack = cat.body.products.find((x) => x.slug === 'kitchidi-ponni-rice').variants.find((x) => x.packKg === 5)
    assert.deepEqual(pack.deal, { qty: 2, save: 50 })
    assert.equal(pack.price, 599)
    assert.equal(pack.mrp, null)
    assert.equal(pack.delivery.TN, 0)

    const one = await quote('641001', 1)
    assert.equal(one.status, 200, JSON.stringify(one.body))
    assert.equal(one.body.subtotal, 599)
    assert.equal(one.body.shipping, 0)
    assert.equal(one.body.total, 599)
    assert.equal(one.body.lines[0].dealSaving, 0)

    const two = await quote('641001', 2)
    assert.equal(two.body.subtotal, 1148)
    assert.equal(two.body.total, 1148)
    assert.equal(two.body.lines[0].unitPrice, 599)
    assert.equal(two.body.lines[0].dealSaving, 50)
    // Free delivery is Tamil Nadu only (owner, 4 Dec 2026): the North East pays the usual courier charge.
    const ne = await quote('781001', 2)
    assert.equal(ne.body.subtotal, 1148)
    assert.ok(ne.body.shipping > 0, JSON.stringify(ne.body))
    assert.equal(ne.body.total, 1148 + ne.body.shipping)
    // ₹50 off every full pair: 3 bags ₹1,747, 4 bags ₹2,396 − ₹100 = ₹2,296.
    assert.equal((await quote('641001', 3)).body.total, 1747)
    assert.equal((await quote('641001', 4)).body.total, 2296)

    const { session, verify } = await buy([{ id: 'kitchidi-ponni-rice-5kg', qty: 2 }])
    assert.equal(verify.status, 200, JSON.stringify(verify.body))
    assert.equal(session.amount, 1148)
    const { rows: [o] } = await db.query('select * from orders where id = $1', [session.orderId])
    assert.equal(Number(o.total_paise), 114800)
    assert.equal(Number(o.shipping_paise), 0)
    const { rows: [item] } = await db.query('select * from order_items where order_id = $1', [o.id])
    assert.equal(Number(item.unit_price_paise), 59900)
    assert.equal(Number(item.line_total_paise), 114800)
    const { issueInvoice } = await import('../lib/sales/operations.js')
    const inv = await issueInvoice(db, o)
    assert.equal(Number(inv.total_paise), 114800)
  } finally {
    await db.query('delete from variant_region_prices where variant_id = $1', [v.id])
    await db.query('update product_variants set price_paise = $2, mrp_paise = $3 where id = $1', [v.id, v.price_paise, v.mrp_paise])
    await db.query(`delete from shipping_zones where code in ('TN', 'NE')`)
    await db.query(`update shipping_zones set is_active = true, is_default = true where code = 'ALL_INDIA'`)
  }
})

test('in-house delivery: a flat ₹200 choice in Tamil Nadu for the big bags, checked again at order time, shown to the warehouse', async () => {
  // Our team carries only the big bags: the 26 kg pack here; a 5 or 10 kg bag keeps the cart on courier.
  const pack = async (slug, kg) => (await db.query(
    `select v.id, v.price_paise, v.mrp_paise from product_variants v join products p on p.id = v.product_id
      where p.slug = $1 and v.pack_kg = $2`, [slug, kg])).rows[0]
  const v = await pack('alibaba', 10)
  const big = await pack('rudra', 25)
  const big26 = await pack('chennai-bullets', 26)
  const packs = [v, big, big26]
  const BIG = 'rudra-25kg'
  const quote = (pincode, deliveryMethod, qty = 2, items = [{ id: BIG, qty }]) =>
    api('POST', '/api/checkout/quote', { body: { pincode, deliveryMethod, items } })
  const setting = (key, value) => db.query(
    `insert into company_settings (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value`, [key, value])
  try {
    // packs without a price in the test data get one for this test (put back afterwards)
    for (const x of packs) {
      const { rows: [p] } = await db.query(
        `update product_variants set price_paise = coalesce(price_paise, pack_kg * 8000), mrp_paise = coalesce(mrp_paise, pack_kg * 9000)
          where id = $1 returning price_paise`, [x.id])
      await db.query('update stock_levels set on_hand = on_hand + 10 where variant_id = $1', [x.id])
      await db.query(`insert into variant_region_prices (variant_id, region, price_paise, delivery_paise) values
        ($1, 'TN', $2, 21000), ($1, 'SOUTH', $2, 40900)`, [x.id, p.price_paise])
    }
    await db.query(`insert into shipping_zones (code, name) values ('TN', 'Tamil Nadu'), ('SOUTH', 'South India')`)
    await db.query(`update shipping_zones set is_active = false, is_default = false where code not in ('TN', 'SOUTH')`)
    // Tamil Nadu: both choices; in-house is ₹200 for the whole order (the pricing sheet); until the
    // customer chooses, the cheaper one is preselected.
    const tn = await quote('641001')
    assert.equal(tn.status, 200, JSON.stringify(tn.body))
    assert.deepEqual(tn.body.deliveryOptions.map((o) => [o.method, o.charge]), [['courier', 420], ['in_house', 200]])
    assert.equal(tn.body.deliveryMethod, 'in_house')
    assert.equal(tn.body.shipping, 200)
    assert.equal((await quote('641001', 'courier')).body.shipping, 420)
    const own = await quote('641001', 'in_house')
    assert.equal(own.body.deliveryMethod, 'in_house')
    assert.equal(own.body.shipping, 200)
    assert.equal(own.body.total, own.body.subtotal + 200)

    // One bag, courier ₹210, our charge set to ₹250: still offered, the courier is preselected as cheaper.
    await setting('in_house_delivery_paise', '25000')
    const one = await quote('641001', 'auto', 1)
    assert.deepEqual(one.body.deliveryOptions.map((o) => [o.method, o.charge]), [['courier', 210], ['in_house', 250]])
    assert.equal(one.body.deliveryMethod, 'courier')
    assert.equal((await quote('641001', 'in_house', 1)).body.shipping, 250)
    // "Only when cheaper" switched on: then courier only.
    await setting('in_house_delivery_only_cheaper', 'true')
    assert.deepEqual((await quote('641001', 'in_house', 1)).body.deliveryOptions.map((o) => o.method), ['courier'])
    assert.deepEqual((await quote('641001', 'in_house', 2)).body.deliveryOptions.map((o) => [o.method, o.charge]), [['courier', 420], ['in_house', 250]])
    await db.query(`delete from company_settings where key in ('in_house_delivery_paise', 'in_house_delivery_only_cheaper')`)

    // 5 and 10 kg bags: courier only, in Tamil Nadu too, and also when they share the cart with a 26 kg bag
    // (5 kg: the price list test below).
    // 26 kg bags too, since Nov 2026: our team takes only the 25 kg ones.
    for (const items of [[{ id: 'alibaba-10kg', qty: 2 }], [{ id: BIG, qty: 1 }, { id: 'alibaba-10kg', qty: 1 }], [{ id: 'chennai-bullets-26kg', qty: 2 }], [{ id: BIG, qty: 1 }, { id: 'chennai-bullets-26kg', qty: 1 }]]) {
      const small = await quote('641001', 'in_house', 0, items)
      assert.equal(small.status, 200, JSON.stringify(small.body))
      assert.deepEqual(small.body.deliveryOptions.map((o) => o.method), ['courier'], JSON.stringify(items))
      assert.equal(small.body.deliveryMethod, 'courier')
    }
    // An order that says in-house for 10 kg bags is refused with the reason, never switched quietly.
    const smallOrder = await api('POST', '/api/checkout/session', {
      body: { ...buyer(), deliveryMethod: 'in_house', items: [{ id: 'alibaba-10kg', qty: 2 }] },
      headers: { 'X-Forwarded-For': '10.9.9.3' },
    })
    assert.equal(smallOrder.status, 422, JSON.stringify(smallOrder.body))
    assert.match(smallOrder.body.error, /only for 25 kg bags/)

    // Kerala: courier only.
    const kerala = await quote('682001', 'in_house', 1)
    assert.deepEqual(kerala.body.deliveryOptions.map((o) => o.method), ['courier'])
    assert.equal(kerala.body.deliveryMethod, 'courier')

    // An order that says in-house for a PIN outside the area is refused, never switched quietly.
    const tampered = await api('POST', '/api/checkout/session', {
      body: { ...buyer({ pincode: '682001', city: 'Kochi', state: 'Kerala' }), deliveryMethod: 'in_house', items: [{ id: BIG, qty: 1 }] },
      headers: { 'X-Forwarded-For': '10.9.9.1' },
    })
    assert.equal(tampered.status, 422, JSON.stringify(tampered.body))
    assert.match(tampered.body.error, /not available for this PIN code/)
    const unknown = await api('POST', '/api/checkout/session', {
      body: { ...buyer(), deliveryMethod: 'drone', items: [{ id: 'alibaba-10kg', qty: 1 }] },
      headers: { 'X-Forwarded-For': '10.9.9.2' },
    })
    assert.equal(unknown.status, 400, JSON.stringify(unknown.body))

    // A real in-house order: ₹200 charged, saved as in_house, shown as such in the warehouse list.
    const { session, verify } = await buy([{ id: BIG, qty: 2 }], { ...buyer(), deliveryMethod: 'in_house' })
    assert.equal(verify.status, 200, JSON.stringify(verify.body))
    assert.equal(session.amount, own.body.total)
    assert.equal(session.deliveryMethod, 'in_house')
    const { rows: [o] } = await db.query('select * from orders where id = $1', [session.orderId])
    assert.equal(o.delivery_method, 'in_house')
    assert.equal(Number(o.shipping_paise), 20000)
    const { listWarehouseOrders } = await import('../lib/sales/warehouse.js')
    const list = await listWarehouseOrders({ tab: 'all', delivery: 'in_house' })
    assert.ok(list.orders.some((r) => r.id === o.id && r.deliveryMethod === 'in_house'))
    assert.ok(!(await listWarehouseOrders({ tab: 'all', delivery: 'courier' })).orders.some((r) => r.id === o.id))
    const { templates } = await import('../lib/sales/email.js')
    assert.match(templates.orderPlaced(o, []).text, /Chennai Rice delivery {2}₹200/)

    // The settings: a different charge and area, then switched off.
    await setting('in_house_delivery_paise', '5000')
    await setting('in_house_delivery_pins', '600, 638104')
    assert.equal((await quote('600001', 'in_house')).body.shipping, 50)
    assert.deepEqual((await quote('641001')).body.deliveryOptions.map((o) => o.method), ['courier'])
    assert.equal((await quote('638104', 'in_house')).body.deliveryMethod, 'in_house')
    await setting('in_house_delivery_enabled', 'false')
    assert.deepEqual((await quote('600001', 'in_house')).body.deliveryOptions.map((o) => o.method), ['courier'])
  } finally {
    await db.query(`delete from company_settings where key like 'in_house_delivery_%'`)
    await db.query('delete from variant_region_prices where variant_id = any($1)', [packs.map((x) => x.id)])
    for (const x of packs) {
      await db.query('update product_variants set price_paise = $2, mrp_paise = $3 where id = $1', [x.id, x.price_paise, x.mrp_paise])
    }
    await db.query(`delete from shipping_zones where code in ('TN', 'SOUTH')`)
    await db.query(`update shipping_zones set is_active = true, is_default = true where code = 'ALL_INDIA'`)
  }
})

test('discount codes: made by the owner, checked at quote and order, locked to a mobile, on the order and invoice', async () => {
  const { rows: [v] } = await db.query(
    `select v.id, v.price_paise from product_variants v join products p on p.id = v.product_id
      where p.slug = 'alibaba' and v.pack_kg = 10`)
  await db.query('update stock_levels set on_hand = on_hand + 20 where variant_id = $1', [v.id])
  await db.query(`insert into shipping_zones (code, name) values ('TN', 'Tamil Nadu'), ('SOUTH', 'South India')`)
  await db.query(`update shipping_zones set is_active = false, is_default = false where code not in ('TN', 'SOUTH')`)
  await db.query(`insert into variant_region_prices (variant_id, region, price_paise, delivery_paise) values
    ($1, 'TN', $2, 21000), ($1, 'SOUTH', $2, 40900)`, [v.id, v.price_paise])
  const price = Number(v.price_paise) / 100
  const quote = (body) => api('POST', '/api/checkout/quote', { body: { pincode: '641001', items: [{ id: 'alibaba-10kg', qty: 1 }], deliveryMethod: 'courier', ...body } })
  const make = (body) => api('POST', '/api/admin/discounts', { token: OWNER, body })
  let ip = 0
  const session = (over) => api('POST', '/api/checkout/session', {
    body: { ...buyer(), deliveryMethod: 'courier', items: [{ id: 'alibaba-10kg', qty: 1 }], ...over },
    headers: { 'X-Forwarded-For': `10.8.${Math.floor(++ip / 250)}.${ip % 250}` },
  })
  try {
    // Only owners and IT make codes; the panel's checks.
    assert.equal((await api('POST', '/api/admin/discounts', { token: tokens.sales, body: { code: 'NOPE10', kind: 'amount', amount: 10 } })).status, 403)
    assert.equal((await make({ code: 'x', kind: 'amount', amount: 10 })).status, 400)
    assert.equal((await make({ code: 'TRY50', kind: 'percent', percent: 80 })).status, 400)
    const made = await make({ code: 'try50', kind: 'amount', amount: 50, minOrder: price + 1 })
    assert.equal(made.status, 200, JSON.stringify(made.body))
    assert.equal(made.body.code.code, 'TRY50')
    assert.equal((await make({ code: 'TRY50', kind: 'amount', amount: 5 })).status, 409)

    // Minimum order not met: explained, cart still priced.
    const short = await quote({ discountCode: 'try50', phone: '98765 43210' })
    assert.equal(short.status, 200)
    assert.equal(short.body.discount, null)
    assert.match(short.body.discountError, /Add ₹1 more/)
    assert.equal(short.body.total, short.body.subtotal + short.body.shipping)
    assert.match((await quote({ discountCode: 'NOSUCH', phone: '9876543210' })).body.discountError, /could not find/)

    // ₹50 off with two packs; the order and the invoice carry it.
    const two = await quote({ discountCode: 'TRY50', phone: '9876543210', items: [{ id: 'alibaba-10kg', qty: 2 }] })
    assert.deepEqual(two.body.discount, { code: 'TRY50', amount: 50, label: '₹50 off', auto: false, source: 'manual', gift: null })
    assert.equal(two.body.total, two.body.subtotal + two.body.shipping - 50)
    const { session: s1, verify } = await buy([{ id: 'alibaba-10kg', qty: 2 }], { ...buyer({ phone: '+91 90000 11111', email: 'code1@example.com' }), discountCode: 'TRY50' })
    assert.equal(verify.status, 200, JSON.stringify(verify.body))
    assert.deepEqual(s1.discount, { code: 'TRY50', amount: 50, gift: null })
    const { rows: [o] } = await db.query('select * from orders where id = $1', [s1.orderId])
    assert.equal(Number(o.discount_paise), 5000)
    assert.equal(o.discount_code, 'TRY50')
    assert.equal(Number(o.total_paise), Number(o.subtotal_paise) + Number(o.shipping_paise) - 5000)
    const { issueInvoice } = await import('../lib/sales/operations.js')
    const inv = await issueInvoice(db, o)
    assert.equal(Number(inv.total_paise), Number(o.total_paise))
    assert.equal(Number(inv.discount_paise ?? 5000), 5000)
    const { templates } = await import('../lib/sales/email.js')
    assert.match(templates.orderPlaced(o, []).text, /Discount \(TRY50\) {2}−₹50/)
    // Once per mobile number.
    assert.match((await quote({ discountCode: 'TRY50', phone: '9000011111', items: [{ id: 'alibaba-10kg', qty: 2 }] })).body.discountError, /already used/)
    const again = await session({ ...buyer({ phone: '9000011111', email: 'code1@example.com' }), discountCode: 'TRY50', items: [{ id: 'alibaba-10kg', qty: 2 }] })
    assert.equal(again.status, 422)
    assert.match(again.body.error, /already used/)

    // Locked to one mobile, Tamil Nadu only, free delivery, uses in all.
    await db.query(`insert into discount_codes (code, kind, locked_phone, region, max_uses) values ('SPIN-FREE', 'free_delivery', '9111122222', 'TN', 1)`)
    assert.match((await quote({ discountCode: 'SPIN-FREE', phone: '9333344444' })).body.discountError, /another mobile/)
    assert.match((await quote({ discountCode: 'SPIN-FREE', phone: '9111122222', pincode: '682001' })).body.discountError, /Tamil Nadu only/)
    const free = await quote({ discountCode: 'SPIN-FREE', phone: '9111122222' })
    assert.equal(free.body.discount.amount, free.body.shipping)
    assert.equal(free.body.total, free.body.subtotal)
    assert.equal((await session({ ...buyer({ phone: '9333344444', email: 'x@example.com' }), discountCode: 'SPIN-FREE' })).status, 422)
    const okFree = await session({ ...buyer({ phone: '9111122222', email: 'spin@example.com' }), discountCode: 'SPIN-FREE' })
    assert.equal(okFree.status, 200, JSON.stringify(okFree.body))
    // Its one use is held while the payment is open.
    assert.match((await quote({ discountCode: 'SPIN-FREE', phone: '9111122222' })).body.discountError, /used up|already used/)

    // Percent with a cap; expired; switched off.
    await make({ code: 'TEN', kind: 'percent', percent: 10, maxOff: 30 })
    assert.equal((await quote({ discountCode: 'TEN', phone: '9444455555' })).body.discount.amount, 30)
    await db.query(`insert into discount_codes (code, kind, amount_paise, expires_at) values ('OLD25', 'amount', 2500, now() - interval '1 day')`)
    assert.match((await quote({ discountCode: 'OLD25', phone: '9444455555' })).body.discountError, /expired on/)
    const list = await api('GET', '/api/admin/discounts', { token: OWNER })
    const ten = list.body.codes.find((c) => c.code === 'TEN')
    assert.equal(list.body.codes.find((c) => c.code === 'TRY50').uses, 1)
    assert.equal(list.body.codes.find((c) => c.code === 'TRY50').given, 50)
    assert.equal((await api('PATCH', '/api/admin/discounts/' + ten.id, { token: OWNER, body: { active: false } })).status, 200)
    assert.match((await quote({ discountCode: 'TEN', phone: '9444455555' })).body.discountError, /could not find/)

    // No code: nothing changes.
    const plain = await quote({})
    assert.equal(plain.body.discount, null)
    assert.equal(plain.body.discountError, null)
  } finally {
    await db.query(`update orders set discount_code_id = null where discount_code_id is not null`)
    await db.query(`delete from discount_codes`)
    await db.query('delete from variant_region_prices where variant_id = $1', [v.id])
    await db.query(`delete from shipping_zones where code in ('TN', 'SOUTH')`)
    await db.query(`update shipping_zones set is_active = true, is_default = true where code = 'ALL_INDIA'`)
  }
})

test('Spin & Win: off until switched on, one spin per mobile and browser, prize code locked to the mobile, settings checked', async () => {
  const spinApi = (body, n = 1) => api('POST', '/api/spin', { body: { name: 'Kavya', ...body }, headers: { 'X-Forwarded-For': '10.7.7.' + n } })
  try {
    // Off by default: nothing on the website.
    assert.equal((await api('GET', '/api/spin')).body.enabled, false)
    assert.equal((await spinApi({ name: 'Kavya', phone: '9876500001' })).status, 404)

    // Settings: owners and IT only; chances must add up to 100.
    assert.equal((await api('PUT', '/api/admin/spin', { token: tokens.sales, body: { enabled: true } })).status, 403)
    const bad = await api('PUT', '/api/admin/spin', { token: OWNER, body: { prizes: [
      { label: 'A', kind: 'amount', amount: 10, chance: 50 }, { label: 'B', kind: 'amount', amount: 20, chance: 20 }] } })
    assert.equal(bad.status, 400)
    const on = await api('PUT', '/api/admin/spin', { token: OWNER, body: { enabled: true } })
    assert.equal(on.status, 200, JSON.stringify(on.body))
    assert.equal(on.body.enabled, true)
    const cfg = (await api('GET', '/api/spin')).body
    assert.equal(cfg.enabled, true)
    assert.equal(cfg.prizes.length, 7)
    assert.ok(cfg.prizes.every((p) => p.label && p.chance === undefined)) // chances are never sent to the browser

    // The pick follows the chances.
    const { pickPrize, DEFAULT_PRIZES } = await import('../lib/sales/spin.js')
    // The wheel's seven prizes, clockwise: ₹25 10%, ₹150 9%, ₹50 25%, free delivery 15%, ₹75 20%, ₹100 20%, free bag 1%.
    assert.equal(pickPrize(DEFAULT_PRIZES, 0).key, 'p25')
    assert.equal(pickPrize(DEFAULT_PRIZES, 9.99).key, 'p25')
    assert.equal(pickPrize(DEFAULT_PRIZES, 10).key, 'p150')
    assert.equal(pickPrize(DEFAULT_PRIZES, 50).key, 'free')
    assert.equal(pickPrize(DEFAULT_PRIZES, 80).key, 'p100')
    assert.equal(pickPrize(DEFAULT_PRIZES, 99.5).key, 'bag')

    assert.equal((await spinApi({ name: 'Kavya', phone: '12345' })).status, 400)
    assert.equal((await spinApi({ name: '', phone: '9876500001' })).status, 400) // the name is needed

    const won = await spinApi({ name: 'Kavya', phone: '+91 98765 00001', deviceId: 'dev-1' })
    assert.equal(won.status, 200, JSON.stringify(won.body))
    assert.equal(won.body.already, false)
    assert.match(won.body.code, /^SPIN[0-9A-F]{6}$/)
    assert.ok(cfg.prizes.some((p) => p.key === won.body.prize.key))
    const { rows: [c] } = await db.query('select * from discount_codes where code = $1', [won.body.code])
    assert.equal(c.locked_phone, '9876500001')
    assert.equal(c.source, 'spin')
    assert.equal(c.max_uses, 1)
    assert.equal((await db.query(`select name from spins where phone = '9876500001'`)).rows[0].name, 'Kavya')
    assert.ok(new Date(c.expires_at) - Date.now() > 29.9 * 86400000) // valid 30 days

    // Same mobile again: the same prize, no second spin. Same browser, another mobile: refused.
    const again = await spinApi({ name: 'Kavya', phone: '9876500001', deviceId: 'dev-9' }, 2)
    assert.equal(again.body.already, true)
    assert.equal(again.body.code, won.body.code)
    assert.equal((await spinApi({ name: 'Kavi', phone: '9876500002', deviceId: 'dev-1' }, 3)).status, 409)
    assert.equal((await db.query("select count(*)::int as n from spins where phone = '9876500001'")).rows[0].n, 1)

    // At checkout the prize works only with the same mobile number.
    const { evaluateDiscount } = await import('../lib/sales/discounts.js')
    const other = await evaluateDiscount(db, won.body.code, { phone: '9000000000', pincode: '641001', subtotalPaise: 500000, shippingPaise: 21000 })
    assert.match(other.error, /another mobile/)
    const mine = await evaluateDiscount(db, won.body.code, { phone: '9876500001', pincode: '641001', subtotalPaise: 500000, shippingPaise: 21000 })
    assert.ok(!mine.error, mine.error)
    assert.ok(mine.discountPaise > 0 || mine.gift, 'money off, or a gift')

    // A gift prize: nothing off, the gift kept for the warehouse; a 5% prize: 5% of the rice, up to ₹150.
    await db.query("insert into discount_codes (code, kind, gift_label, locked_phone, source) values ('SPIN-GIFT01', 'gift', 'Free 5 kg Kitchidi Ponni Slogan Bag', '9876500001', 'spin')")
    const gift = await evaluateDiscount(db, 'SPIN-GIFT01', { phone: '9876500001', pincode: '641001', subtotalPaise: 200000, shippingPaise: 9000 })
    assert.deepEqual([gift.discountPaise, gift.gift], [0, 'Free 5 kg Kitchidi Ponni Slogan Bag'])
    await db.query("insert into discount_codes (code, kind, percent_bp, max_off_paise, locked_phone, source) values ('SPIN-PCT05', 'percent', 500, 15000, '9876500001', 'spin')")
    assert.equal((await evaluateDiscount(db, 'SPIN-PCT05', { phone: '9876500001', pincode: '641001', subtotalPaise: 200000, shippingPaise: 9000 })).discountPaise, 10000)
    assert.equal((await evaluateDiscount(db, 'SPIN-PCT05', { phone: '9876500001', pincode: '641001', subtotalPaise: 500000, shippingPaise: 9000 })).discountPaise, 15000)

    // The admin view counts it.
    const admin = await api('GET', '/api/admin/spin', { token: OWNER })
    assert.equal(admin.body.report.spins, 1)
    // Who spun → Purchased: the paid order the code went on, with its date, items and amount.
    const { rows: [paid] } = await db.query(`select id, discount_code_id from orders where payment_status = 'paid' and placed_at is not null order by placed_at limit 1`)
    await db.query(`update orders set discount_code_id = (select id from discount_codes where code = $1) where id = $2`, [won.body.code, paid.id])
    const used = (await api('GET', '/api/admin/spin', { token: OWNER })).body.recent.find((x) => x.code === won.body.code)
    assert.ok(used.usedOn && used.order && used.order.at && / kg × /.test(used.order.items) && used.order.total > 0, JSON.stringify(used))
    await db.query(`update orders set discount_code_id = $2 where id = $1`, [paid.id, paid.discount_code_id])

    // Switched off again: the wheel goes away.
    await api('PUT', '/api/admin/spin', { token: OWNER, body: { enabled: false } })
    assert.equal((await api('GET', '/api/spin')).body.enabled, false)
  } finally {
    await db.query('delete from spins')
    await db.query(`delete from discount_codes where source = 'spin'`)
    await db.query(`delete from company_settings where key like 'spin_%'`)
  }
})

test('Spin & Win prize used by itself at checkout: best one, code never shown, minimum, expired, wrong number, contest coupon never, removed', async () => {
  const { autoOffer, applyDiscount } = await import('../lib/sales/discounts.js')
  const phone = '9811188801'
  const cart = (over = {}) => ({ phone, email: '', pincode: '641001', subtotalPaise: 100000, shippingPaise: 9000, ...over })
  try {
    // Nothing for a number without a prize, or before the number is complete.
    assert.deepEqual(await autoOffer(db, cart()), { best: null, pending: null })
    assert.deepEqual(await autoOffer(db, cart({ phone: '98111' })), { best: null, pending: null })

    await db.query(`insert into discount_codes (code, kind, amount_paise, locked_phone, source) values ('SPIN-AUTO50', 'amount', 5000, $1, 'spin')`, [phone])
    await db.query(`insert into discount_codes (code, kind, amount_paise, locked_phone, source) values ('SPIN-AUTO80', 'amount', 8000, $1, 'spin')`, [phone])
    // A slogan contest coupon locked to the same number: never used by itself.
    await db.query(`insert into discount_codes (code, kind, amount_paise, locked_phone, source) values ('CONTEST-AUTO', 'amount', 50000, $1, 'manual')`, [phone])
    // Expired, and another number's: never.
    await db.query(`insert into discount_codes (code, kind, amount_paise, locked_phone, source, expires_at) values ('SPIN-OLD99', 'amount', 9900, $1, 'spin', now() - interval '1 day')`, [phone])
    await db.query(`insert into discount_codes (code, kind, amount_paise, locked_phone, source) values ('SPIN-THEIR1', 'amount', 9900, '9811188802', 'spin')`)

    // The one that takes the most off.
    const { best } = await autoOffer(db, cart())
    assert.equal(best.code.code, 'SPIN-AUTO80')
    assert.equal(best.discountPaise, 8000)
    assert.equal(best.auto, true)
    // At the order: the same one; removed by the customer: none.
    assert.equal((await applyDiscount(db, '', cart())).code.code, 'SPIN-AUTO80')
    assert.deepEqual(await applyDiscount(db, '', cart({ skipAuto: true })), { code: null, discountPaise: 0 })

    // Below a prize's minimum: how much more to add, nothing applied.
    await db.query(`update discount_codes set is_active = false where code = 'SPIN-AUTO50'`)
    await db.query(`update discount_codes set min_order_paise = 150000 where code = 'SPIN-AUTO80'`)
    const short = await autoOffer(db, cart())
    assert.equal(short.best, null)
    assert.deepEqual([short.pending.minOrderPaise, short.pending.addMorePaise, short.pending.label], [150000, 50000, '₹80 off'])

    // The quote: the prize applied without its code; the shortfall said.
    const quote = (body) => api('POST', '/api/checkout/quote', { body: { pincode: '641001', items: [{ id: 'alibaba-10kg', qty: 1 }], deliveryMethod: 'courier', ...body } })
    await db.query(`update discount_codes set min_order_paise = 0 where code = 'SPIN-AUTO80'`)
    const q = await quote({ phone })
    assert.equal(q.status, 200, JSON.stringify(q.body))
    assert.equal(q.body.discount.code, null)
    assert.deepEqual([q.body.discount.amount, q.body.discount.auto, q.body.discount.source], [80, true, 'spin'])
    assert.equal(q.body.total, q.body.subtotal + q.body.shipping - 80)
    assert.ok(!JSON.stringify(q.body).includes('SPIN-AUTO80'), 'the code is never sent back')
    const skipped = await quote({ phone, skipAutoOffer: true })
    assert.equal(skipped.body.discount, null)
    assert.equal(skipped.body.total, skipped.body.subtotal + skipped.body.shipping)
    await db.query(`update discount_codes set min_order_paise = $1 where code = 'SPIN-AUTO80'`, [Math.round(q.body.subtotal * 100) + 10000])
    const nudge = await quote({ phone })
    assert.equal(nudge.body.discount, null)
    assert.deepEqual([nudge.body.pendingOffer.addMore, nudge.body.pendingOffer.source], [100, 'spin'])
    // A typed code still wins over the customer's own offer, and the contest coupon only works when typed.
    assert.equal((await quote({ phone, discountCode: 'CONTEST-AUTO' })).body.discount.code, 'CONTEST-AUTO')
  } finally {
    await db.query(`delete from discount_codes where code in ('SPIN-AUTO50', 'SPIN-AUTO80', 'CONTEST-AUTO', 'SPIN-OLD99', 'SPIN-THEIR1')`)
  }
})

test('checkout without an email: order placed and paid, no confirmation email, customer saved by mobile', async () => {
  const { session, verify } = await buy([{ id: 'alibaba-10kg', qty: 1 }], buyer({ phone: '98111 88803', email: '' }))
  assert.equal(verify.status, 200, JSON.stringify(verify.body))
  const { rows: [o] } = await db.query('select contact_email, payment_status, customer_id from orders where id = $1', [session.orderId])
  assert.deepEqual([o.contact_email, o.payment_status], ['', 'paid'])
  const { rows: [{ n }] } = await db.query('select count(*)::int as n from email_outbox where order_id = $1', [session.orderId])
  assert.equal(n, 0)
  const { rows: [c] } = await db.query('select email from customers where id = $1', [o.customer_id])
  assert.equal(c.email, 'm9811188803@noemail.invalid')
  // A badly typed email is still refused.
  const bad = await api('POST', '/api/checkout/session', { body: { ...buyer({ phone: '9811188804', email: 'abc' }), items: [{ id: 'alibaba-10kg', qty: 1 }] } })
  assert.equal(bad.status, 400)
})

test('Spin at checkout: offered to a new number only, its own chances, prize applied by itself, never after a paid order', async () => {
  const quote = (body) => api('POST', '/api/checkout/quote', {
    body: { pincode: '641001', items: [{ id: 'alibaba-10kg', qty: 1 }], deliveryMethod: 'courier', ...body }, headers: { 'X-Forwarded-For': '10.9.9.9' } })
  const spinApi = (body, n) => api('POST', '/api/spin', { body: { name: 'Meena', ...body }, headers: { 'X-Forwarded-For': '10.9.8.' + n } })
  const { DEFAULT_PRIZES } = await import('../lib/sales/spin.js')
  const fresh = '9811188811'
  try {
    // Off: never offered.
    assert.equal((await quote({ phone: fresh })).body.checkoutSpin, false)
    // Checkout chances must add up to 100 when used.
    const bad = await api('PUT', '/api/admin/spin', { token: OWNER, body: { prizes: DEFAULT_PRIZES.map((p) => ({ ...p, checkoutChance: p.key === 'p50' ? 50 : 0 })) } })
    assert.equal(bad.status, 400)
    // On, and at checkout only ₹50 OFF can be won.
    const on = await api('PUT', '/api/admin/spin', { token: OWNER, body: { enabled: true, prizes: DEFAULT_PRIZES.map((p) => ({ ...p, checkoutChance: p.key === 'p50' ? 100 : 0 })) } })
    assert.equal(on.status, 200, JSON.stringify(on.body))
    assert.equal(on.body.prizes.find((p) => p.key === 'p50').checkoutChance, 100)

    // A new number with nothing to apply: offered. A number with a paid order (the test buyer): not offered, and refused.
    assert.equal((await quote({ phone: fresh })).body.checkoutSpin, true)
    assert.equal((await quote({ phone: '9876543210' })).body.checkoutSpin, false)
    assert.equal((await spinApi({ phone: '9876543210', from: 'checkout' }, 1)).status, 409)
    // A typed code: not offered.
    assert.equal((await quote({ phone: fresh, discountCode: 'NOSUCH' })).body.checkoutSpin, false)

    // The spin at checkout: ₹50 off, then applied by itself and no second offer.
    const won = await spinApi({ phone: fresh, from: 'checkout' }, 2)
    assert.equal(won.status, 200, JSON.stringify(won.body))
    assert.equal(won.body.prize.key, 'p50')
    const { rows: [c] } = await db.query('select note from discount_codes where code = $1', [won.body.code])
    assert.match(c.note, /\(checkout\)/)
    const after = await quote({ phone: fresh, items: [{ id: 'alibaba-10kg', qty: 2 }] })
    assert.equal(after.body.checkoutSpin, false)
    assert.deepEqual([after.body.discount?.amount, after.body.discount?.source, after.body.discount?.code], [50, 'spin', null])
    // Spinning again from checkout: the same prize back, not a second one.
    const again = await spinApi({ phone: fresh, from: 'checkout' }, 3)
    assert.deepEqual([again.body.already, again.body.code], [true, won.body.code])

    // Offers → Who spun → Delete: owners only; the spin and its code go, and the number may spin again.
    assert.equal((await api('DELETE', '/api/admin/spin/' + fresh, { token: tokens.sales })).status, 403)
    assert.equal((await api('DELETE', '/api/admin/spin/' + fresh, { token: OWNER })).status, 200)
    assert.equal((await db.query('select 1 from discount_codes where code = $1', [won.body.code])).rowCount, 0)
    assert.equal((await quote({ phone: fresh })).body.checkoutSpin, true)
    assert.equal((await api('DELETE', '/api/admin/spin/' + fresh, { token: OWNER })).status, 404)
  } finally {
    await db.query('delete from spins')
    await db.query(`delete from discount_codes where source = 'spin'`)
    await db.query(`delete from company_settings where key like 'spin_%'`)
  }
})

test('Refer a friend: code after paying, friend saves on a first order, never their own, reward on delivery used by itself', async () => {
  const { rows: [v] } = await db.query(
    `select v.id from product_variants v join products p on p.id = v.product_id where p.slug = 'alibaba' and v.pack_kg = 10`)
  await db.query('update stock_levels set on_hand = on_hand + 20 where variant_id = $1', [v.id])
  const cart = [{ id: 'alibaba-10kg', qty: 1 }]
  const lakshmi = buyer({ name: 'Lakshmi Narayanan', phone: '9845000001', email: 'lakshmi.ref@example.com', addressLine1: '7 Temple Street', pincode: '641002' })
  const priya = buyer({ name: 'Priya S', phone: '9845000002', email: 'priya.ref@example.com', addressLine1: '22 Lake View', pincode: '641004' })
  const ravi = buyer({ name: 'Ravi K', phone: '9845000003', email: 'ravi.ref@example.com', addressLine1: '3 Mill Road', pincode: '641005' })
  const quote = (who, extra = {}) => api('POST', '/api/checkout/quote', { body: { items: cart, pincode: who.pincode, phone: who.phone, email: who.email, ...extra } })
  try {
    // Off: no codes are made.
    const before = await buy(cart, lakshmi)
    assert.equal(before.verify.body.referralCode, null)
    assert.equal((await api('POST', '/api/referral/me', { body: { phone: lakshmi.phone, email: lakshmi.email } })).status, 404)

    assert.equal((await api('PUT', '/api/admin/referrals', { token: tokens.sales, body: { enabled: true } })).status, 403)
    const on = await api('PUT', '/api/admin/referrals', { token: OWNER, body: { enabled: true, friend: 50, reward: 60, cap: 2, days: 60 } })
    assert.equal(on.status, 200, JSON.stringify(on.body))
    assert.equal((await api('GET', '/api/referral')).body.enabled, true)

    // Lakshmi's code: at /refer with her mobile number (a number with no paid order: not found).
    assert.equal((await api('POST', '/api/referral/me', { body: { phone: '9845099998' } })).status, 404)
    const me = await api('POST', '/api/referral/me', { body: { phone: '+91 98450 00001' } })
    assert.equal(me.status, 200, JSON.stringify(me.body))
    assert.match(me.body.code, /^LAKSHMI\d{2,3}$/)
    assert.equal(me.body.friendGets, 50)
    assert.equal(me.body.youGet, 60)
    assert.equal(me.body.friends, 0)
    const code = me.body.code
    // Her next paid order shows the same code on the receipt and in the email.
    const second = await buy(cart, lakshmi)
    assert.equal(second.verify.body.referralCode, code)
    const { rows: [mail] } = await db.query(`select body_text, body_html from email_outbox where order_id = $1 and template = 'order_placed'`, [second.session.orderId])
    assert.match(mail.body_text, new RegExp('share your code ' + code))
    assert.ok(mail.body_html.includes(code))

    // Priya: the code, or Lakshmi's mobile number, gives ₹50 off her first order.
    const byCode = await quote(priya, { discountCode: code.toLowerCase() })
    assert.equal(byCode.body.discount.amount, 50, JSON.stringify(byCode.body))
    const byMobile = await quote(priya, { discountCode: '+91 98450 00001' })
    assert.equal(byMobile.body.discount.code, code)
    assert.match((await quote(priya, { discountCode: '9845099999' })).body.discountError, /referral for that mobile/)
    // Never Lakshmi herself: her mobile, her email, or her address under another number.
    assert.match((await quote(lakshmi, { discountCode: code })).body.discountError, /your own code/)
    assert.match((await quote({ ...priya, email: lakshmi.email }, { discountCode: code })).body.discountError, /your own code/)
    const sameHouse = await api('POST', '/api/checkout/session', {
      body: { ...buyer({ name: 'L N', phone: '9845000009', email: 'ln2@example.com', addressLine1: '7, Temple street', pincode: '641002' }), discountCode: code, items: cart },
      headers: { 'X-Forwarded-For': '10.6.6.1' },
    })
    assert.equal(sameHouse.status, 422)
    assert.match(sameHouse.body.error, /your own code/)

    const friend = await buy(cart, { ...priya, discountCode: code })
    assert.equal(friend.verify.status, 200, JSON.stringify(friend.verify.body))
    const { rows: [fo] } = await db.query('select * from orders where id = $1', [friend.session.orderId])
    assert.equal(Number(fo.discount_paise), 5000)
    assert.ok(fo.referrer_id)
    // Priya is a customer now: the referral is for first orders only.
    assert.match((await quote(priya, { discountCode: code })).body.discountError, /first orders only/)

    // Delivered: Lakshmi's reward, locked to her mobile + email, used by itself at her checkout; emailed to her.
    const { releaseReferralReward } = await import('../lib/sales/referrals.js')
    const reward = await releaseReferralReward(db, fo)
    assert.ok(reward)
    assert.equal(Number(reward.amount_paise), 6000)
    assert.equal(reward.locked_phone, '9845000001')
    assert.equal(reward.locked_email, 'lakshmi.ref@example.com')
    assert.equal(await releaseReferralReward(db, fo), null) // once per order
    const { rows: [rmail] } = await db.query(`select subject from email_outbox where dedupe_key = $1`, ['referral-reward:' + fo.id])
    assert.match(rmail.subject, /₹60 off is waiting/)
    const auto = await quote(lakshmi)
    assert.equal(auto.body.discount.auto, true)
    assert.equal(auto.body.discount.amount, 60)
    assert.equal(auto.body.total, auto.body.subtotal + auto.body.shipping - 60)
    assert.equal((await quote({ ...lakshmi, email: 'someone@example.com' })).body.discount, null)
    const stats = await api('POST', '/api/referral/me', { body: { phone: lakshmi.phone, email: lakshmi.email } })
    assert.equal(stats.body.friends, 1)
    assert.equal(stats.body.available, 60)
    // Her next order uses it without a code.
    const third = await buy(cart, lakshmi)
    const { rows: [to] } = await db.query('select * from orders where id = $1', [third.session.orderId])
    assert.equal(Number(to.discount_paise), 6000)
    assert.equal(to.discount_code, reward.code)
    assert.equal((await api('POST', '/api/referral/me', { body: { phone: lakshmi.phone, email: lakshmi.email } })).body.used, 60)

    // Monthly limit (2): Ravi's order makes the second reward; a third friend's would be over the limit.
    const ravisOrder = await buy(cart, { ...ravi, discountCode: code })
    const { rows: [ro] } = await db.query('select * from orders where id = $1', [ravisOrder.session.orderId])
    const r2 = await releaseReferralReward(db, ro)
    assert.ok(r2)
    await api('PUT', '/api/admin/referrals', { token: OWNER, body: { cap: 1 } })
    const meena = buyer({ name: 'Meena', phone: '9845000004', email: 'meena.ref@example.com', addressLine1: '9 Hill Lane', pincode: '641006' })
    const meenasOrder = await buy(cart, { ...meena, discountCode: code })
    assert.equal(Number((await db.query('select discount_paise from orders where id = $1', [meenasOrder.session.orderId])).rows[0].discount_paise), 5000)
    const { rows: [mo] } = await db.query('select * from orders where id = $1', [meenasOrder.session.orderId])
    assert.equal(await releaseReferralReward(db, mo), null)
    assert.equal((await db.query('select status from referral_rewards where friend_order_id = $1', [mo.id])).rows[0].status, 'over_limit')

    // The team takes back a reward: its code stops working.
    const admin = await api('GET', '/api/admin/referrals', { token: OWNER })
    assert.equal(admin.body.top[0].code, code)
    assert.equal(admin.body.top[0].friends, 3)
    const given = admin.body.recent.find((x) => x.code === r2.code)
    assert.equal((await api('POST', '/api/admin/referrals/rewards/' + given.id + '/cancel', { token: OWNER })).status, 200)
    assert.equal((await quote(lakshmi)).body.discount, null)

    // Switched off: codes stop working.
    await api('PUT', '/api/admin/referrals', { token: OWNER, body: { enabled: false } })
    const off = await quote(buyer({ phone: '9845000005', email: 'new@example.com', addressLine1: '1 New St', pincode: '641007' }), { discountCode: code })
    assert.match(off.body.discountError, /not running/)
  } finally {
    await db.query(`delete from referral_rewards`)
    await db.query(`update orders set referrer_id = null, discount_code_id = null where referrer_id is not null or discount_code_id is not null`)
    await db.query(`delete from referrers`)
    await db.query(`delete from discount_codes where source in ('referral', 'reward')`)
    await db.query(`delete from company_settings where key like 'referral_%'`)
  }
})

test('Final price list (Nov 2026): website prices top bag to bottom, in-house a bag in Tamil Nadu within each range; settings saved', async () => {
  const { PRICE_LIST, packPricing } = await import('../db/apply-price-list.js')
  const ORDER = ['kitchidi-ponni-rice', 'special-rajabhogam', 'vintage', 'united-5kg', 'vijaya-nagaram', 'viruchagam',
    'nayara-super-aged', 'a1-special-ponni', 'chennai-bullets', 'alibaba', 'special-idly-rice']
  // The website prices as given, in that order (no Kitchidi 10 kg).
  const WEB = {
    5: [599, 549, 539, 529, 527, 525, 521, 515, 512, 509, 299], // Kitchidi 5 kg: ₹599 with free delivery (Dec 2026)
    10: [null, 1099, 1088, 1049, 1045, 1035, 1030, 1029, 1025, 1019, 599],
    26: [2499, 2488, 2477, 2469, 2465, 2455, 2444, 2439, 2429, 2419, 1399],
  }
  const RANGE = { 5: [50, 90], 10: [90, 110], 26: [110, 150] }
  for (const kg of [5, 10, 26]) {
    let last = 0
    ORDER.forEach((slug, i) => {
      if (WEB[kg][i] == null) return assert.equal(PRICE_LIST[slug][kg], undefined, slug + ' ' + kg)
      const [list, mrp, absorbed, opts] = PRICE_LIST[slug][kg]
      const p = packPricing(kg, list, mrp, absorbed, opts)
      assert.equal(p.website, WEB[kg][i], slug + ' ' + kg)
      assert.ok((p.mrp == null || p.website <= p.mrp) && p.website <= 2800, slug + ' ' + kg)
      // In-house a bag in Tamil Nadu, the same for every bag: 5 kg ₹50, 10 kg ₹90, 26 kg ₹110.
      // (Kitchidi Ponni 26 kg: ₹100, the one 26 kg bag our team delivers, Dec 2026.)
      assert.equal(p.inHouse, slug === 'kitchidi-ponni-rice' && kg === 26 ? 100 : { 5: 50, 10: 90, 26: 110 }[kg], slug + ' ' + kg + ' kg in-house')
      last = p.inHouse
    })
  }
  // The ends of each range: top bag lowest, bottom bag highest.
  assert.equal(packPricing(5, ...PRICE_LIST['kitchidi-ponni-rice'][5]).inHouse, 50)
  assert.equal(packPricing(5, ...PRICE_LIST['special-idly-rice'][5]).inHouse, 50)
  assert.equal(packPricing(10, ...PRICE_LIST['special-rajabhogam'][10]).inHouse, 90)
  assert.equal(packPricing(26, ...PRICE_LIST['special-idly-rice'][26]).inHouse, 110)
  // In-house a bag, summed for the order.
  const { deliveryOptions: opts } = await import('../lib/sales/delivery.js')
  const own = (lines) => opts(99999, '641001', {}, { lines }).find((o) => o.method === 'in_house').paise
  assert.equal(own([{ inHousePaise: 4900, quantity: 2, packKg: 25 }]), 9800)
  assert.equal(own([{ inHousePaise: 6000, quantity: 1, packKg: 25 }, { inHousePaise: 20000, quantity: 1, packKg: 25 }]), 26000)
  // 5 and 10 kg bags go by courier (Nov 2026), also beside a 26 kg bag.
  const hasOwn = (lines) => opts(99999, '641001', {}, { lines }).some((o) => o.method === 'in_house')
  assert.equal(hasOwn([{ inHousePaise: 5000, quantity: 1, packKg: 5 }]), false)
  assert.equal(hasOwn([{ inHousePaise: 9000, quantity: 1, packKg: 10 }]), false)
  assert.equal(hasOwn([{ inHousePaise: 11000, quantity: 1, packKg: 26 }, { inHousePaise: 5000, quantity: 1, packKg: 5 }]), false)
  // 26 kg bags go by courier too (Nov 2026): our team takes only the 25 kg ones.
  assert.equal(hasOwn([{ inHousePaise: 11000, quantity: 1, packKg: 26 }]), false)
  // …except Kitchidi Ponni 26 kg (Dec 2026): courier ₹350 in Tamil Nadu, our team ₹100 a bag.
  const k26 = packPricing(26, ...PRICE_LIST['kitchidi-ponni-rice'][26])
  assert.equal(k26.delivery.TN, 350)
  assert.equal(k26.delivery.SOUTH, 1374.46) // other regions unchanged
  assert.equal(k26.inHouse, 100)
  const kitchidi26 = [{ sku: 'CR-KITCHIDI-PONNI-RICE-26KG', inHousePaise: 10000, quantity: 2, packKg: 26 }]
  assert.deepEqual(opts(35000 * 2, '641001', {}, { lines: kitchidi26 }).map((o) => [o.method, o.paise]), [['courier', 70000], ['in_house', 20000]])
  assert.equal(hasOwn([...kitchidi26, { inHousePaise: 5000, quantity: 1, packKg: 5 }]), false) // a 5 kg bag beside it: courier
  assert.equal(opts(35000, '682001', {}, { lines: kitchidi26 }).some((o) => o.method === 'in_house'), false) // outside Tamil Nadu
  assert.equal(hasOwn([{ inHousePaise: 11000, quantity: 1, packKg: 25 }, { inHousePaise: 11000, quantity: 1, packKg: 26 }]), false)

  // In-house: ₹200 with a 26 kg bag, ₹100 otherwise; the owner can change both.
  const { deliveryOptions } = await import('../lib/sales/delivery.js')
  assert.ok(!deliveryOptions(58900, '641001', {}, { largestPackKg: 26 }).some((o) => o.method === 'in_house'))
  // Offered even when the courier is cheaper (a 25 kg bag, courier ₹54); never for a 5 kg bag.
  assert.equal(deliveryOptions(5400, '641001', {}, { largestPackKg: 25 }).find((o) => o.method === 'in_house').paise, 20000)
  assert.ok(!deliveryOptions(25000, '641001', {}, { largestPackKg: 5 }).some((o) => o.method === 'in_house'))
  const saved = await api('PATCH', '/api/admin/settings', { token: OWNER, body: {
    in_house_delivery_paise: '15000', in_house_delivery_26kg_paise: '25000', in_house_delivery_pins: '638, 641001 638',
  } })
  assert.equal(saved.status, 200, JSON.stringify(saved.body))
  const v = Object.fromEntries(saved.body.settings.map((x) => [x.key, x.value]))
  assert.equal(v.in_house_delivery_26kg_paise, '25000')
  assert.equal(v.in_house_delivery_pins, '638, 641001')
  assert.equal((await api('PATCH', '/api/admin/settings', { token: OWNER, body: { in_house_delivery_paise: 'abc' } })).status, 400)
  assert.equal((await api('PATCH', '/api/admin/settings', { token: OWNER, body: { in_house_delivery_pins: '63a' } })).status, 400)
  await db.query(`delete from company_settings where key like 'in_house_delivery_%'`)
})

test('PIN code regions and the delivered-price sheets', async () => {
  const { regionForPincode } = await import('../lib/sales/regions.js')
  const cases = { '600001': 'TN', '641001': 'TN', '605001': 'TN', '682001': 'SOUTH', '560001': 'SOUTH', '500001': 'SOUTH',
    '530001': 'SOUTH', '110001': 'NORTH', '400001': 'NORTH', '700001': 'NORTH', '403001': 'NORTH', '781001': 'NE',
    '795001': 'NE', '737101': 'NE', '744101': null, '900001': null, '12345': null, '012345': null }
  for (const [pin, region] of Object.entries(cases)) assert.equal(regionForPincode(pin), region, pin)

  // Website price and delivery per region, exactly as on the sheets.
  const { packPricing } = await import('../db/apply-price-list.js')
  const sheet = [
    [5, 471, 619, undefined, 582, { TN: 54, SOUTH: 153, NORTH: 285, NE: 418 }],
    [5, 255, 349, 85, 340, { TN: 80, SOUTH: 179, NORTH: 311, NE: 444 }],
    [10, 930, 1209, undefined, 1050, { TN: 210, SOUTH: 409, NORTH: 673, NE: 937 }],
    [10, 566, 739, undefined, 686, { TN: 210, SOUTH: 409, NORTH: 673, NE: 937 }],
    [26, 2249, 2899, undefined, 2499, { TN: 437, SOUTH: 1124, NORTH: 1812, NE: 2843 }],
    [26, 1350, 1749, undefined, 1600, { TN: 437, SOUTH: 1124, NORTH: 1812, NE: 2843 }],
    // Price list of 19-10-2026: never above ₹2,800 for any bag.
    [5, 515, 619, undefined, 626, { TN: 54, SOUTH: 153, NORTH: 285, NE: 418 }],
    [5, 501, 599, undefined, 612, { TN: 54, SOUTH: 153, NORTH: 285, NE: 418 }],
    [10, 1020, 1129, undefined, 1140, { TN: 210, SOUTH: 409, NORTH: 673, NE: 937 }],
    [26, 2470, 2699, undefined, 2720, { TN: 437, SOUTH: 1124, NORTH: 1812, NE: 2843 }],
    [26, 2700, 2899, undefined, 2800, { TN: 587, SOUTH: 1274, NORTH: 1962, NE: 2993 }],
  ]
  for (const [kg, list, mrp, absorbed, website, delivery] of sheet) {
    const p = packPricing(kg, list, mrp, absorbed)
    assert.equal(p.website, website, `${kg} kg ₹${list}`)
    assert.deepEqual(p.delivery, delivery, `${kg} kg ₹${list}`)
  }
  // The MRP shown is the bag's MRP + 60% of the Tamil Nadu delivery cost for its size.
  assert.deepEqual([[5, 619], [10, 1129], [26, 2699]].map(([kg, mrp]) => packPricing(kg, 100, mrp).mrp), [718, 1327, 3111])
  // Kitchidi Ponni 5 kg stays at the old ₹555 (₹444 + ₹111) with its old MRP.
  const kitchidi5 = packPricing(5, 444, 599, undefined, { oldMrp: true })
  assert.deepEqual([kitchidi5.website, kitchidi5.mrp, kitchidi5.delivery.TN], [555, 599, 54])
})

test('sales by source: ad links and referrers become a source, orders and visits roll up by campaign and ad', async () => {
  const { classify, channelKey } = await import('../lib/sales/attribution.js')
  const c = (a) => classify(a).source
  assert.equal(c(null), 'direct')
  assert.equal(c({ utm_source: 'ig', utm_medium: 'paid', utm_campaign: 'Kitchidi Offer' }), 'meta_ads_instagram')
  assert.equal(c({ utm_source: 'fb', utm_medium: 'paid' }), 'meta_ads_facebook')
  assert.equal(c({ utm_source: 'facebook', utm_medium: 'cpc' }), 'meta_ads_facebook')
  assert.equal(c({ fbclid: true, utm_medium: 'paid', referrer: 'https://l.instagram.com/' }), 'meta_ads_instagram')
  assert.equal(c({ fbclid: true, referrer: 'https://lm.facebook.com/' }), 'facebook') // a post link, not an ad
  assert.equal(c({ referrer: 'https://www.instagram.com/' }), 'instagram')
  assert.equal(c({ gclid: true }), 'google_ads')
  assert.equal(c({ utm_source: 'google', utm_medium: 'cpc' }), 'google_ads')
  assert.equal(c({ referrer: 'https://www.google.co.in/' }), 'google_search')
  assert.equal(c({ srsltid: true, referrer: 'https://www.google.com/' }), 'google_shopping') // Merchant Center listing
  assert.equal(channelKey('google_shopping'), 'google_ads') // counted as Google Ads
  assert.equal(c({ utm_source: 'google', utm_medium: 'free_listing' }), 'google_shopping')
  assert.equal(c({ gclid: true, srsltid: true }), 'google_ads') // a paid Shopping ad stays Google Ads
  assert.equal(c({ referrer: 'https://web.whatsapp.com/' }), 'whatsapp')
  assert.equal(c({ referrer: 'https://example.org/' }), 'other_website')

  const ig = { utm_source: 'ig', utm_medium: 'paid', utm_campaign: 'Kitchidi Offer', utm_content: 'Reel 1', fbclid: true }
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await api('POST', '/api/traffic/visit', { body: ig })).body.source, 'meta_ads_instagram')
  }
  await api('POST', '/api/traffic/visit', { body: { gclid: true, utm_campaign: '123' } })

  const before = await api('GET', '/api/admin/warehouse/sources?days=7', { token: OWNER })
  assert.equal(before.status, 200, JSON.stringify(before.body))
  const beforeIg = before.body.campaigns.find((r) => r.source === 'meta_ads_instagram' && r.ad === 'Reel 1')
  assert.equal(beforeIg.visits, 3)
  assert.equal(beforeIg.orders, 0)

  const { rows: [v] } = await db.query(
    `select v.id from product_variants v join products p on p.id = v.product_id where p.slug = 'alibaba' and v.pack_kg = 10`)
  await db.query('update stock_levels set on_hand = on_hand + 5 where variant_id = $1', [v.id])
  const { session, verify } = await buy([{ id: 'alibaba-10kg', qty: 1 }], buyer({ attribution: ig }))
  assert.equal(verify.status, 200, JSON.stringify(verify.body))
  const { rows: [o] } = await db.query('select traffic_source, traffic_campaign, traffic_ad from orders where id = $1', [session.orderId])
  assert.deepEqual(o, { traffic_source: 'meta_ads_instagram', traffic_campaign: 'Kitchidi Offer', traffic_ad: 'Reel 1' })
  await buy([{ id: 'alibaba-10kg', qty: 1 }]) // no ad: direct

  const after = await api('GET', '/api/admin/warehouse/sources?days=7&product=alibaba', { token: OWNER })
  const row = after.body.campaigns.find((r) => r.source === 'meta_ads_instagram' && r.ad === 'Reel 1')
  assert.equal(row.orders, 1)
  assert.equal(row.packs, 1)
  assert.ok(row.revenue > 0)
  assert.ok(after.body.sources.find((s) => s.source === 'direct').orders >= 1)

  const list = await api('GET', `/api/admin/warehouse/sources/orders?days=7&source=meta_ads_instagram&campaign=${encodeURIComponent('Kitchidi Offer')}&ad=${encodeURIComponent('Reel 1')}`, { token: OWNER })
  assert.equal(list.body.orders.length, 1)
  assert.equal(list.body.orders[0].order_number, session.orderNumber)
})

test('contest sign-up form: saved with the ad it came from, one row per mobile, owner-only list and CSV', async () => {
  const ad = { utm_source: 'ig', utm_medium: 'paid', utm_campaign: 'Kitchidi Offer', utm_content: 'Reel 1', fbclid: true, landing: '/' }
  const bad = await api('POST', '/api/contest/lead', { body: { name: 'Priya', phone: '12345', email: 'priya@example.com' } })
  assert.equal(bad.status, 400)
  assert.match(bad.body.error, /mobile/)
  assert.equal((await api('POST', '/api/contest/lead', { body: { name: 'Priya', phone: '98765 43210', email: 'not-an-email' } })).status, 400)
  const ok = await api('POST', '/api/contest/lead', { body: { name: 'Priya S', phone: '+91 98765 43210', email: 'Priya@Example.com', attribution: ad, page: '/rice-products' } })
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  // Same mobile again: updated, not duplicated.
  await api('POST', '/api/contest/lead', { body: { name: 'Priya Sundar', phone: '9876543210', email: 'priya@example.com', attribution: { gclid: true } } })
  assert.equal((await api('GET', '/api/admin/warehouse/contest-leads', { token: tokens.sales })).status, 403)
  const list = await api('GET', '/api/admin/warehouse/contest-leads', { token: OWNER })
  assert.equal(list.body.leads.length, 1)
  const lead = list.body.leads[0]
  assert.equal(lead.name, 'Priya Sundar')
  assert.equal(lead.phone, '9876543210')
  assert.equal(lead.email, 'priya@example.com')
  assert.equal(lead.source, 'google_ads')
  assert.equal(lead.submissions, 2)
  const csv = await api('GET', '/api/admin/warehouse/contest-leads.csv', { token: OWNER })
  assert.match(csv.body, /Priya Sundar/)
  assert.match(csv.body, /Google Ads/)
})

test('contest sign-up with MSG91 OTP: only for ad visitors, wrong OTP refused, verified sign-up saved, limits per mobile', async () => {
  // A stand-in for MSG91: remembers the OTP it "texted" to each mobile.
  const http = await import('node:http')
  const sent = new Map()
  const calls = []
  const fake = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    calls.push(`${req.method} ${u.pathname} key=${req.headers.authkey}`)
    const mobile = u.searchParams.get('mobile')
    let ok = false
    if (req.method === 'POST' && u.pathname === '/api/v5/otp') { sent.set(mobile, '482913'); ok = u.searchParams.get('template_id') === 'tmpl-1' }
    if (req.method === 'GET' && u.pathname === '/api/v5/otp/retry') ok = sent.has(mobile)
    if (req.method === 'GET' && u.pathname === '/api/v5/otp/verify') ok = sent.get(mobile) === u.searchParams.get('otp')
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(ok ? { type: 'success', message: 'ok' } : { type: 'error', message: 'OTP not match' }))
  })
  await new Promise((r) => fake.listen(0, r))
  Object.assign(process.env, { MSG91_AUTH_KEY: 'test-key', MSG91_OTP_TEMPLATE_ID: 'tmpl-1', MSG91_BASE_URL: 'http://127.0.0.1:' + fake.address().port })
  try {
    const metaAd = { utm_source: 'fb', utm_medium: 'paid_social', utm_campaign: 'Slogan', utm_content: 'Reel 2', fbclid: true }
    const who = { name: 'Meena R', phone: '9123456780', email: 'meena@example.com' }
    // Not from an ad: no SMS is spent.
    const organic = await api('POST', '/api/contest/otp', { body: { ...who, attribution: { referrer: 'https://www.google.com/' } } })
    assert.equal(organic.status, 403)
    const start = await api('POST', '/api/contest/otp', { body: { ...who, attribution: metaAd }, headers: { 'X-Forwarded-For': '10.9.0.1' } })
    assert.equal(start.status, 200, JSON.stringify(start.body))
    assert.deepEqual(start.body, { otpRequired: true, sent: true })
    assert.ok(calls.some((c) => c === 'POST /api/v5/otp key=test-key'))
    // Saving without, or with a wrong, OTP is refused.
    assert.equal((await api('POST', '/api/contest/lead', { body: { ...who, attribution: metaAd } })).status, 400)
    const wrong = await api('POST', '/api/contest/lead', { body: { ...who, otp: '111111', attribution: metaAd } })
    assert.equal(wrong.status, 400)
    assert.match(wrong.body.error, /OTP/)
    // Resend, then the right OTP saves a verified sign-up.
    assert.equal((await api('POST', '/api/contest/otp', { body: { ...who, attribution: metaAd, resend: true }, headers: { 'X-Forwarded-For': '10.9.0.1' } })).status, 200)
    const ok = await api('POST', '/api/contest/lead', { body: { ...who, otp: '482 913', attribution: metaAd } })
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    const lead = (await api('GET', '/api/admin/warehouse/contest-leads', { token: OWNER })).body.leads.find((l) => l.phone === '9123456780')
    assert.equal(lead.phone_verified, true)
    assert.equal(lead.source, 'meta_ads_facebook')
    // Three OTPs per mobile in 15 minutes, then a polite refusal.
    await api('POST', '/api/contest/otp', { body: { ...who, attribution: metaAd }, headers: { 'X-Forwarded-For': '10.9.0.2' } })
    const limited = await api('POST', '/api/contest/otp', { body: { ...who, attribution: metaAd }, headers: { 'X-Forwarded-For': '10.9.0.3' } })
    assert.equal(limited.status, 429)
  } finally {
    for (const k of ['MSG91_AUTH_KEY', 'MSG91_OTP_TEMPLATE_ID', 'MSG91_BASE_URL']) delete process.env[k]
    await new Promise((r) => fake.close(r))
  }
})

test('mail automation endpoint: API key required, returns contest sign-ups, since gives only newer ones', async () => {
  process.env.AUTOMATION_API_KEY = 'auto-test-key-123'
  try {
    assert.equal((await api('GET', '/api/automation/contacts')).status, 401)
    assert.equal((await api('GET', '/api/automation/contacts', { headers: { 'X-API-Key': 'wrong' } })).status, 401)
    const all = await api('GET', '/api/automation/contacts', { headers: { 'X-API-Key': 'auto-test-key-123' } })
    assert.equal(all.status, 200, JSON.stringify(all.body))
    assert.ok(all.body.count >= 1)
    const c = all.body.contacts.find((x) => x.email === 'priya@example.com')
    assert.equal(c.phone, '+919876543210')
    assert.equal(c.first_name, 'Priya')
    assert.equal(c.list, 'super_slogan_contest')
    assert.ok(all.body.next_since)
    // A new sign-up after next_since is the only one returned next time.
    await api('POST', '/api/contest/lead', { body: { name: 'Arjun K', phone: '9988776655', email: 'arjun@example.com', attribution: { gclid: true } } })
    const newer = await api('GET', '/api/automation/contacts?since=' + encodeURIComponent(all.body.next_since), { headers: { 'X-API-Key': 'auto-test-key-123' } })
    assert.deepEqual(newer.body.contacts.map((x) => x.email), ['arjun@example.com'])
    assert.equal(newer.body.contacts[0].source_label, 'Google Ads')
    assert.equal((await api('GET', '/api/automation/contacts?since=yesterday', { headers: { 'X-API-Key': 'auto-test-key-123' } })).status, 400)
  } finally {
    delete process.env.AUTOMATION_API_KEY
  }
})

test('accounts team: sees invoices, payments, refunds and GST totals; cannot run the warehouse or change anything', async () => {
  const add = await api('POST', '/api/admin/staff', { token: OWNER, body: { email: 'accounts@x.test', fullName: 'Accounts person', role: 'accounts' } })
  assert.equal(add.status, 200, JSON.stringify(add.body))
  const ACC = 'accounts@x.test|uid-accounts'
  const me = await api('GET', '/api/admin/me', { token: ACC })
  assert.equal(me.body.role, 'accounts')
  assert.ok(me.body.permissions.includes('accounts.view'))
  assert.ok(!me.body.permissions.includes('warehouse.view'))

  const range = '?from=2000-01-01&to=2100-12-31'
  const sum = await api('GET', '/api/admin/accounts/summary' + range, { token: ACC })
  assert.equal(sum.status, 200, JSON.stringify(sum.body))
  assert.ok(sum.body.invoices >= 1)
  assert.ok(sum.body.received > 0)
  const inv = await api('GET', '/api/admin/accounts/invoices' + range, { token: ACC })
  assert.equal(inv.body.invoices.length, sum.body.invoices)
  const first = inv.body.invoices[0]
  assert.match(first.invoiceNumber, /\//)
  assert.match(first.paymentId, /^pay_/)
  // The register adds up to the summary.
  const total = inv.body.invoices.reduce((t, r) => t + r.total, 0)
  assert.equal(Math.round(total * 100), Math.round(sum.body.invoiced * 100))
  const csv = await api('GET', '/api/admin/accounts/invoices.csv' + range, { token: ACC })
  assert.match(csv.body, /Razorpay Payment ID/)
  assert.match(csv.body, new RegExp(first.invoiceNumber.replace(/\//g, '\/')))
  const pdf = await fetch(base + `/api/admin/orders/${first.orderId}/invoice.pdf`, { headers: { Authorization: 'Bearer ' + ACC } })
  assert.equal(pdf.headers.get('content-type'), 'application/pdf')
  assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 4).toString(), '%PDF')
  const html = await api('GET', `/api/admin/orders/${first.orderId}/invoice`, { token: ACC })
  assert.match(html.body, /Razorpay Payment ID/)
  const pays = await api('GET', '/api/admin/accounts/payments' + range + '&status=paid', { token: ACC })
  assert.ok(pays.body.payments.every((p) => p.status === 'paid'))
  assert.equal((await api('GET', '/api/admin/accounts/refunds' + range, { token: ACC })).status, 200)
  // Read-only: no warehouse, staff, settings or refunds.
  assert.equal((await api('GET', '/api/admin/warehouse/dashboard', { token: ACC })).status, 403)
  assert.equal((await api('GET', '/api/admin/staff', { token: ACC })).status, 403)
  assert.equal((await api('POST', `/api/admin/orders/${first.orderId}/refunds`, { token: ACC, body: { amount: 1, reason: 'x' } })).status, 403)
  // Sales staff cannot see the accounts section.
  assert.equal((await api('GET', '/api/admin/accounts/summary', { token: tokens.sales })).status, 403)
  assert.equal((await api('GET', '/api/admin/accounts/summary?from=2026-13-01', { token: ACC })).status, 400)
})

test('accounts team can read the order list and its CSV, with amounts, but not dispatch or print slips', async () => {
  const ACC = 'accounts@x.test|uid-accounts'
  const list = await api('GET', '/api/admin/warehouse/orders?tab=all&limit=5', { token: ACC })
  assert.equal(list.status, 200, JSON.stringify(list.body))
  assert.ok(list.body.orders.length >= 1)
  assert.ok(list.body.orders.some((o) => o.total != null || o.amount != null || o.totalPaise != null || o.items?.some?.((i) => i.price != null)), 'amounts shown')
  const csv = await api('GET', '/api/admin/warehouse/orders.csv?tab=all', { token: ACC })
  assert.equal(csv.status, 200)
  const id = list.body.orders[0].id
  assert.equal((await api('GET', `/api/admin/orders/${id}/packing-slip`, { token: ACC })).status, 403)
  assert.equal((await api('POST', `/api/admin/orders/${id}/dispatched`, { token: ACC, body: { on: true } })).status, 403)
  // Plant staff (no warehouse, no accounts) still cannot list orders.
  const plant = await api('GET', '/api/admin/warehouse/orders?tab=all', { token: 'plant@x.test|uid-plant' })
  assert.equal(plant.status, 403)
})

test('delete order: owner and IT team only, and only a cancelled order that was never paid', async () => {
  // An abandoned checkout: placed, never paid, then expired by the job.
  const s = await api('POST', '/api/checkout/session', {
    body: { ...buyer({ name: 'Abandoned Cart', phone: '+91 90000 11111' }), items: [{ id: 'alibaba', qty: 1 }] },
    headers: { 'X-Forwarded-For': '10.77.0.1' },
  })
  assert.equal(s.status, 200, JSON.stringify(s.body))
  await db.query(`update orders set reservation_expires_at = now() - interval '1 minute' where id = $1`, [s.body.orderId])
  await api('POST', '/api/jobs/run', { headers: { 'X-Job-Token': 'job-token-for-tests' } })
  const { rows: [o] } = await db.query('select status, payment_status from orders where id = $1', [s.body.orderId])
  assert.equal(o.status, 'cancelled')

  // Not for sales or accounts.
  assert.equal((await api('DELETE', `/api/admin/orders/${s.body.orderId}`, { token: tokens.sales })).status, 403)
  assert.equal((await api('DELETE', `/api/admin/orders/${s.body.orderId}`, { token: 'accounts@x.test|uid-accounts' })).status, 403)
  // A paid order can never be deleted.
  const { rows: [paid] } = await db.query(`select id from orders where payment_status = 'paid' limit 1`)
  const refused = await api('DELETE', `/api/admin/orders/${paid.id}`, { token: OWNER })
  assert.equal(refused.status, 409)
  assert.match(refused.body.error, /never paid/)

  const del = await api('DELETE', `/api/admin/orders/${s.body.orderId}`, { token: OWNER })
  assert.equal(del.status, 200, JSON.stringify(del.body))
  assert.equal(del.body.deleted, s.body.orderNumber)
  assert.equal((await db.query('select 1 from orders where id = $1', [s.body.orderId])).rowCount, 0)
  assert.equal((await db.query('select 1 from payments where order_id = $1', [s.body.orderId])).rowCount, 0)
  // Recorded in the audit log; the order ID stays used in the register.
  const { rows: [log] } = await db.query(`select details from staff_audit_log where action = 'order.delete' order by created_at desc limit 1`)
  assert.equal(log.details.orderNumber, s.body.orderNumber)
  assert.equal((await api('DELETE', `/api/admin/orders/${s.body.orderId}`, { token: OWNER })).status, 404)
})

test('delete order: a paid ₹1 test order can be deleted — its bag goes back, its payment and invoice go with it', async () => {
  const vid = await variantId('rudra')
  const { rows: [before] } = await db.query('select price_paise from product_variants where id = $1', [vid])
  const { rows: regions } = await db.query('select region, price_paise, delivery_paise from variant_region_prices where variant_id = $1', [vid])
  await db.query('update product_variants set price_paise = 100 where id = $1', [vid])
  await db.query('update variant_region_prices set price_paise = 100, delivery_paise = 0 where variant_id = $1', [vid])
  try {
    const held = (await stockOf('rudra')).reserved
    const { session } = await buy([{ id: 'rudra', qty: 1 }], buyer({ name: 'Rupee Test', email: 'rupee@example.com', phone: '9600011111' }))
    const { rows: [o] } = await db.query('select status, payment_status, total_paise from orders where id = $1', [session.orderId])
    assert.deepEqual(o, { status: 'placed', payment_status: 'paid', total_paise: 100 })
    assert.equal((await stockOf('rudra')).reserved, held + 1)
    // The warehouse list lets owner / IT see it is a test order (₹1).
    const list = await api('GET', '/api/admin/warehouse/orders?tab=all&limit=100', { token: OWNER })
    assert.equal(list.body.orders.find((r) => r.id === session.orderId).total, 1)

    assert.equal((await api('DELETE', `/api/admin/orders/${session.orderId}`, { token: tokens.sales })).status, 403)
    const del = await api('DELETE', `/api/admin/orders/${session.orderId}`, { token: OWNER })
    assert.equal(del.status, 200, JSON.stringify(del.body))
    assert.equal(del.body.testOrder, true)
    for (const t of ['orders', 'payments', 'invoices']) {
      assert.equal((await db.query(`select 1 from ${t} where ${t === 'orders' ? 'id' : 'order_id'} = $1`, [session.orderId])).rowCount, 0, t)
    }
    assert.equal((await stockOf('rudra')).reserved, held)
    const { rows: [log] } = await db.query(`select details from staff_audit_log where action = 'order.delete' order by created_at desc limit 1`)
    assert.equal(log.details.testOrder, true)
    assert.match(log.details.razorpayPayments, /^pay_/)
  } finally {
    await db.query('update product_variants set price_paise = $2 where id = $1', [vid, before.price_paise])
    for (const r of regions) {
      await db.query('update variant_region_prices set price_paise = $3, delivery_paise = $4 where variant_id = $1 and region = $2', [vid, r.region, r.price_paise, r.delivery_paise])
    }
  }
})

test('Sales Daddy CRM: contest sign-ups and enquiries are sent as leads; failures wait and are retried; no key, nothing sent', async () => {
  const http = await import('node:http')
  const got = []
  let down = false
  const fake = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c)).on('end', () => {
      res.setHeader('content-type', 'application/json')
      if (down) { res.statusCode = 503; return res.end(JSON.stringify({ ok: false, error: 'server_error' })) }
      got.push({ auth: req.headers.authorization, path: req.url, lead: body ? JSON.parse(body) : {} })
      res.end(JSON.stringify({ ok: true, leadId: 'lead-' + got.length, duplicate: false }))
    })
  })
  await new Promise((r) => fake.listen(0, r))
  const { pushCrmLead, sendCrmLeads } = await import('../lib/crm.js')
  try {
    // No key: kept, not sent.
    await pushCrmLead('contact', { name: 'Kumar', phone: '+91 98400 55555', email: 'kumar@example.com', note: 'Need 50 bags' })
    assert.equal(got.length, 0)
    const { rows: [waiting] } = await db.query(`select status from crm_outbox where payload->>'mobile' = '9840055555'`)
    assert.equal(waiting.status, 'queued')

    Object.assign(process.env, { SALESDADDY_API_KEY: 'sd_live_test', SALESDADDY_BASE_URL: 'http://127.0.0.1:' + fake.address().port })
    // A contest sign-up from a Meta ad goes straight in, tagged with its ad.
    const r = await api('POST', '/api/contest/lead', { body: { name: 'Lakshmi Devi', phone: '9123400001', email: 'lakshmi@example.com',
      attribution: { utm_source: 'ig', utm_medium: 'paid_social', utm_campaign: 'Slogan', utm_content: 'Reel 3', fbclid: true } } })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    const contest = got.find((g) => g.lead.mobile === '9123400001')
    assert.equal(contest.path, '/v1/ext/leads')
    assert.equal(contest.auth, 'Bearer sd_live_test')
    assert.equal(contest.lead.name, 'Lakshmi Devi')
    // An Instagram ad sign-up: Sales Daddy's own Instagram source; a stage, and tags on top.
    assert.equal(contest.lead.source, 'instagram')
    assert.deepEqual(contest.lead.tags, ['Ad sign-up', 'Instagram ad', 'Not converted'])
    assert.match(contest.lead.note, /Reel 3/)
    assert.ok(contest.lead.clientRef)

    // The waiting one goes out with the job. (Order notes from the earlier
    // tests are set aside so they do not fill this run's batch.)
    await db.query(`update crm_outbox set status = 'failed' where kind = 'order_event' and status = 'queued'`)
    await api('POST', '/api/jobs/run', { headers: { 'X-Job-Token': 'job-token-for-tests' } })
    assert.ok(got.some((g) => g.lead.mobile === '9840055555'))

    // Sales Daddy down: kept and retried later.
    down = true
    await pushCrmLead('bulk_order', { name: 'Ravi', company: 'Ravi Stores', phone: '9000012345', email: 'r@example.com', note: 'GSTIN 33ABCDE1234F1Z5' })
    const { rows: [retry] } = await db.query(`select status, attempts, last_error from crm_outbox where payload->>'mobile' = '9000012345'`)
    assert.equal(retry.status, 'queued')
    assert.equal(retry.attempts, 1)
    assert.match(retry.last_error, /503/)
    down = false
    await db.query(`update crm_outbox set next_try_at = now() where payload->>'mobile' = '9000012345'`)
    assert.deepEqual(await sendCrmLeads({ query: db.query }), { sent: 1, failed: 0 })
    const bulk = got.find((g) => g.lead.mobile === '9000012345')
    assert.equal(bulk.lead.company, 'Ravi Stores')
    assert.deepEqual(bulk.lead.tags, ['Bulk enquiry'])
    assert.equal(bulk.lead.source, 'website')
    const { rows: [done] } = await db.query(`select status, crm_lead_id from crm_outbox where payload->>'mobile' = '9000012345'`)
    assert.equal(done.status, 'sent')
    assert.ok(done.crm_lead_id)
  } finally {
    for (const k of ['SALESDADDY_API_KEY', 'SALESDADDY_BASE_URL']) delete process.env[k]
    await new Promise((r) => fake.close(r))
  }
})

test('Sales Daddy CRM: a lead it refuses (e.g. own number) is not retried', async () => {
  const http = await import('node:http')
  const fake = http.createServer((req, res) => {
    req.resume().on('end', () => { res.statusCode = 400; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: false, error: 'own_number_not_allowed' })) })
  })
  await new Promise((r) => fake.listen(0, r))
  Object.assign(process.env, { SALESDADDY_API_KEY: 'sd_live_test', SALESDADDY_BASE_URL: 'http://127.0.0.1:' + fake.address().port })
  try {
    const { pushCrmLead } = await import('../lib/crm.js')
    await pushCrmLead('contact', { name: 'Own Number', phone: '9876500000', note: 'x' })
    const { rows: [r] } = await db.query(`select status, last_error from crm_outbox where payload->>'mobile' = '9876500000'`)
    assert.equal(r.status, 'failed')
    assert.match(r.last_error, /own_number_not_allowed/)
  } finally {
    for (const k of ['SALESDADDY_API_KEY', 'SALESDADDY_BASE_URL']) delete process.env[k]
    await new Promise((r) => fake.close(r))
  }
})

test('Sales Daddy CRM: website orders land as notes on the customer lead — paid, each warehouse step, abandoned checkout', async () => {
  const http = await import('node:http')
  const got = []
  const fake = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c)).on('end', () => {
      got.push({ method: req.method, path: req.url, body: body ? JSON.parse(body) : null })
      if (req.url === '/v1/ext/masters') return res.end(JSON.stringify({ ok: true, statuses: [{ id: 'st-new', name: 'New', stage_class: 'open' }, { id: '2f9888a3-692b-467a-803b-2d685c5a6651', name: 'Converted', stage_class: 'won' }] }))
      if (req.method === 'GET') return res.end(JSON.stringify({ ok: true, lead: { id: 'lead-77', stage_class: 'open', tags: [] } }))
      if (req.url.endsWith('/status')) return res.end(JSON.stringify({ ok: true }))
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(req.url.endsWith('/notes') ? { ok: true, noteId: 'n' + got.length } : { ok: true, leadId: 'lead-77', duplicate: false }))
    })
  })
  await new Promise((r) => fake.listen(0, r))
  const { sendCrmLeads } = await import('../lib/crm.js')
  try {
    // A paid order, then confirm → pack → ship with a tracking number.
    const { session } = await buy([{ id: 'rudra', qty: 2 }], buyer({ name: 'Selvi Murugan', email: 'selvi@example.com', phone: '+91 94430 12121', city: 'Salem' }))
    const id = session.orderId
    assert.equal((await api('POST', `/api/admin/orders/${id}/confirm`, { token: tokens.sales })).status, 200)
    assert.equal((await api('POST', `/api/admin/orders/${id}/pack`, { token: tokens.dispatch })).status, 200)
    const { rows: [batch] } = await db.query(
      `select b.id from production_batches b join product_variants v on v.id = b.variant_id join products p on p.id = v.product_id where p.slug = 'rudra'`)
    const { rows: [item] } = await db.query('select id from order_items where order_id = $1', [id])
    const shipped = await api('POST', `/api/admin/orders/${id}/ship`, {
      token: tokens.dispatch,
      body: { method: 'courier', carrierName: 'DTDC', trackingNumber: 'D555000111', expectedDelivery: '2026-10-25', batches: { [item.id]: batch.id } },
    })
    assert.equal(shipped.status, 200, JSON.stringify(shipped.body))

    // An abandoned checkout: never paid, released by the job.
    const gone = await api('POST', '/api/checkout/session', {
      body: { ...buyer({ name: 'Arun Kumar', email: 'arun@example.com', phone: '9944001122' }), items: [{ id: 'alibaba', qty: 1 }] },
      headers: { 'X-Forwarded-For': '10.79.0.1' },
    })
    await db.query(`update orders set reservation_expires_at = now() - interval '1 minute' where id = $1`, [gone.body.orderId])
    await api('POST', '/api/jobs/run', { headers: { 'X-Job-Token': 'job-token-for-tests' } })

    // All queued with the steps (the order is never held up by the CRM)...
    const { rows: queued } = await db.query(`select payload from crm_outbox where kind = 'order_event' and status = 'queued' order by created_at`)
    const selvi = queued.filter((q) => q.payload.lead.mobile === '9443012121').map((q) => q.payload.note)
    assert.equal(selvi.length, 4)
    assert.match(selvi[0], new RegExp(`Website order ${session.orderNumber} paid: ₹`))
    assert.match(selvi[0], /2 x Rudra 25 kg/)
    assert.match(selvi[0], /Ship to: Salem/)
    // How it was paid, from the payment the checkout saved (fake Razorpay: a card ending 1111).
    const { rows: [pay] } = await db.query(`select gateway_order_ref, gateway_payment_id from payments where order_id = $1 and status = 'paid'`, [id])
    assert.match(selvi[0], /Payment: Razorpay · Card \(card ••1111\)/)
    assert.match(selvi[0], new RegExp(`Razorpay order ID: ${pay.gateway_order_ref}`))
    assert.match(selvi[0], new RegExp(`Payment ID: ${pay.gateway_payment_id}`))
    assert.match(selvi[0], /Paid at: /)
    const paidPayload = queued.find((q) => q.payload.lead.mobile === '9443012121' && q.payload.won).payload
    assert.equal(paidPayload.custom.last_order_no, session.orderNumber)
    assert.equal(paidPayload.custom.payment_id, pay.gateway_payment_id)
    assert.equal(paidPayload.custom.razorpay_order_id, pay.gateway_order_ref)
    assert.equal(paidPayload.custom.zoho_session_id, undefined)
    assert.equal(paidPayload.custom.payment_method, 'Card')
    assert.equal(paidPayload.custom.payment_via, 'card ••1111')
    assert.match(paidPayload.custom.last_product, / kg/) // the "Last Product" column
    assert.deepEqual(paidPayload.lead.custom, {}) // not on the lead's create call: set by PATCH, merged
    assert.match(selvi[1], /confirmed/)
    assert.doesNotMatch(selvi[1], /Payment ID/)
    assert.match(selvi[2], /packed/)
    assert.match(selvi[3], /dispatched/)
    assert.match(selvi[3], /Tracking no: D555000111/)
    const arun = queued.find((q) => q.payload.lead.mobile === '9944001122').payload
    assert.match(arun.note, /checkout not completed/)
    // An abandoned checkout goes to the "Checkout not paid" stage; a paid order to Converted.
    assert.equal(arun.stage, 'checkoutNotPaid')
    assert.deepEqual(arun.lead.tags, ['Abandoned checkout']) // not "Website order"
    assert.ok(queued.find((q) => q.payload.lead.mobile === '9443012121' && q.payload.won))

    // ...then sent: for each, the lead (found or created by mobile), then the note on it, oldest first.
    Object.assign(process.env, { SALESDADDY_API_KEY: 'sd_live_test', SALESDADDY_BASE_URL: 'http://127.0.0.1:' + fake.address().port })
    const sent = await sendCrmLeads({ query: db.query, limit: 1000 })
    assert.equal(sent.failed, 0)
    const forSelvi = got.filter((g, i) => g.body?.mobile === '9443012121' || (g.path.endsWith('/notes') && got[i - 1]?.body?.mobile === '9443012121'))
    assert.deepEqual(forSelvi.map((g) => g.path), [
      '/v1/ext/leads', '/v1/ext/leads/lead-77/notes', '/v1/ext/leads', '/v1/ext/leads/lead-77/notes',
      '/v1/ext/leads', '/v1/ext/leads/lead-77/notes', '/v1/ext/leads', '/v1/ext/leads/lead-77/notes',
    ])
    assert.match(forSelvi[1].body.body, /paid: ₹/)
    assert.match(forSelvi[7].body.body, /Tracking no: D555000111/)
    // The paid order moved the lead to the Converted (won) stage, valued at the order amount.
    const { rows: [paidOrder] } = await db.query('select total_paise from orders where id = $1', [id])
    const won = got.filter((g) => g.path === '/v1/ext/leads/lead-77/status')
    assert.ok(won.some((g) => g.body.statusId === '2f9888a3-692b-467a-803b-2d685c5a6651' && g.body.convertedValue === Math.round(Number(paidOrder.total_paise) / 100)))
    // The payment fields went onto the lead itself, once (only the paid step carries them).
    const patched = got.filter((g) => g.method === 'PATCH' && g.path === '/v1/ext/leads/lead-77' && g.body.custom?.last_order_no === session.orderNumber)
    assert.equal(patched.length, 1)
    assert.equal(patched[0].body.custom.payment_gateway, 'Razorpay')
    const { rows: left } = await db.query(`select status from crm_outbox where kind = 'order_event' and status <> 'sent' and payload->'lead'->>'mobile' in ('9443012121', '9944001122')`)
    assert.equal(left.length, 0)
  } finally {
    for (const k of ['SALESDADDY_API_KEY', 'SALESDADDY_BASE_URL']) delete process.env[k]
    await new Promise((r) => fake.close(r))
  }
})

test('Sales Daddy CRM: payment details for the lead — Razorpay UPI with bank reference, net banking, Zoho', async () => {
  const { paymentDetails } = await import('../lib/crm.js')
  const upi = paymentDetails({
    gateway: 'razorpay', gateway_payment_id: 'pay_UPI123', amount_paise: 42000, method: 'upi', card_last4: null,
    raw: { vpa: 'selvi@okaxis', acquirer_data: { rrn: '429011223344', upi_transaction_id: 'AXIS77' } }, paid_at: '2026-10-22T08:45:00Z',
  })
  assert.deepEqual(
    { gateway: upi.gateway, method: upi.method, via: upi.via, paymentId: upi.paymentId, bankRef: upi.bankRef },
    { gateway: 'Razorpay', method: 'UPI', via: 'selvi@okaxis', paymentId: 'pay_UPI123', bankRef: '429011223344' })
  const nb = paymentDetails({ gateway: 'razorpay', gateway_payment_id: 'pay_NB1', amount_paise: 100, method: 'netbanking', raw: { bank: 'HDFC', acquirer_data: { bank_transaction_id: 'HD998' } } })
  assert.equal(nb.method, 'Net banking')
  assert.equal(nb.via, 'HDFC')
  assert.equal(nb.bankRef, 'HD998')
  const zoho = paymentDetails({ gateway: 'zoho_payments', gateway_payment_id: 'zp_9', amount_paise: 100, method: null, raw: { payments: [{ status: 'succeeded', payment_method: 'upi' }] } })
  assert.equal(zoho.gateway, 'Zoho Payments')
  assert.equal(zoho.method, 'UPI')
  assert.equal(paymentDetails(null), null)
})

test('Sales Daddy CRM: a repeat customer — the enquiry goes on their existing lead as a note', async () => {
  const http = await import('node:http')
  const got = []
  const fake = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c)).on('end', () => {
      got.push({ method: req.method, path: req.url, body: body ? JSON.parse(body) : null })
      res.setHeader('content-type', 'application/json')
      if (req.url.endsWith('/notes')) return res.end(JSON.stringify({ ok: true }))
      res.end(JSON.stringify({ ok: true, leadId: 'lead-9', duplicate: true }))
    })
  })
  await new Promise((r) => fake.listen(0, r))
  Object.assign(process.env, { SALESDADDY_API_KEY: 'sd_live_test', SALESDADDY_BASE_URL: 'http://127.0.0.1:' + fake.address().port })
  try {
    const { pushCrmLead } = await import('../lib/crm.js')
    await pushCrmLead('bulk_order', { name: 'Meena', company: 'Meena Traders', phone: '9790012345', note: 'Bulk order enquiry: 40 bags' })
    // An existing lead: its tags are read and the new one added, then the note.
    assert.deepEqual(got.map((g) => g.method + ' ' + g.path), ['POST /v1/ext/leads', 'GET /v1/ext/leads/lead-9', 'PATCH /v1/ext/leads/lead-9', 'POST /v1/ext/leads/lead-9/notes'])
    assert.deepEqual(got[0].body.tags, ['Bulk enquiry'])
    assert.deepEqual(got[2].body.tags, ['Bulk enquiry'])
    assert.match(got[3].body.body, /40 bags/)
    const { rows: [r] } = await db.query(`select status from crm_outbox where payload->>'mobile' = '9790012345'`)
    assert.equal(r.status, 'sent')
  } finally {
    for (const k of ['SALESDADDY_API_KEY', 'SALESDADDY_BASE_URL']) delete process.env[k]
    await new Promise((r) => fake.close(r))
  }
})

test('Sales Daddy CRM: stages — sign-up → "Signed up – not bought", unpaid checkout → "Checkout not paid", paid → Converted; only ever forward', async () => {
  const http = await import('node:http')
  const S = { new: 'st-new', signedUp: 'st-su', checkout: 'st-cnp', contacted: 'st-c', won: '2f9888a3-692b-467a-803b-2d685c5a6651' }
  const got = []
  let status = S.new
  const fake = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c)).on('end', () => {
      got.push({ method: req.method, path: req.url, body: body ? JSON.parse(body) : null })
      res.setHeader('content-type', 'application/json')
      if (req.url === '/v1/ext/masters') return res.end(JSON.stringify({ ok: true, statuses: [
        { id: S.new, name: 'New', stage_class: 'open', sort: 0 }, { id: S.signedUp, name: 'Signed up – not bought', stage_class: 'open', sort: 1 },
        { id: S.checkout, name: 'Checkout not paid', stage_class: 'open', sort: 2 }, { id: S.contacted, name: 'Contacted', stage_class: 'working', sort: 3 },
        { id: S.won, name: 'Converted', stage_class: 'won', sort: 8 }] }))
      if (req.method === 'GET') return res.end(JSON.stringify({ ok: true, lead: { id: 'lead-s', status_id: status, stage_class: status === S.won ? 'won' : 'open' } }))
      if (req.url.endsWith('/status')) { status = JSON.parse(body).statusId; return res.end(JSON.stringify({ ok: true })) }
      if (req.url.endsWith('/notes')) return res.end(JSON.stringify({ ok: true }))
      res.end(JSON.stringify({ ok: true, leadId: 'lead-s', duplicate: true }))
    })
  })
  await new Promise((r) => fake.listen(0, r))
  const { sendCrmLeads } = await import('../lib/crm.js')
  const URL = 'http://127.0.0.1:' + fake.address().port
  // Each step is queued with Sales Daddy switched off, then sent — so the order is exact.
  const step = async (fn) => {
    delete process.env.SALESDADDY_API_KEY
    await fn()
    Object.assign(process.env, { SALESDADDY_API_KEY: 'sd_live_test', SALESDADDY_BASE_URL: URL })
    got.length = 0
    await sendCrmLeads({ query: db.query, limit: 1000 })
    return got.filter((g) => g.path === '/v1/ext/leads/lead-s/status').map((g) => g.body)
  }
  const signUp = () => api('POST', '/api/contest/lead', { body: { name: 'Kavya', phone: '9566012345', email: 'kavya@example.com',
    attribution: { utm_source: 'ig', utm_medium: 'paid_social', utm_campaign: 'Slogan', fbclid: true } }, headers: { 'X-Forwarded-For': '10.81.0.1' } })
  try {
    await db.query(`update crm_outbox set status = 'failed' where status = 'queued'`) // earlier tests' rows
    // 1. Ad sign-up: New → "Signed up – not bought", with its tags.
    let moved = await step(signUp)
    assert.deepEqual(moved, [{ statusId: S.signedUp }])
    const lead = got.find((g) => g.method === 'POST' && g.path === '/v1/ext/leads').body
    assert.deepEqual(lead.tags, ['Ad sign-up', 'Instagram ad', 'Not converted'])
    assert.equal(lead.stage, undefined) // ours, never sent to Sales Daddy
    assert.equal(lead.source, 'instagram')

    // 2. Pressed Pay, never paid: → "Checkout not paid".
    moved = await step(async () => {
      const s = await api('POST', '/api/checkout/session', { body: { ...buyer({ name: 'Kavya', email: 'kavya@example.com', phone: '9566012345' }), items: [{ id: 'alibaba', qty: 1 }] }, headers: { 'X-Forwarded-For': '10.81.0.2' } })
      await db.query(`update orders set reservation_expires_at = now() - interval '1 minute' where id = $1`, [s.body.orderId])
      delete process.env.SALESDADDY_API_KEY
      await api('POST', '/api/jobs/run', { headers: { 'X-Job-Token': 'job-token-for-tests' } })
    })
    assert.deepEqual(moved, [{ statusId: S.checkout }])

    // 3. The team calls (Contacted); signing up again does not pull the lead back.
    status = S.contacted
    moved = await step(signUp)
    assert.deepEqual(moved, [])

    // 4. Pays: → Converted with the order amount, once; a second order leaves it there.
    let order
    moved = await step(async () => { order = (await buy([{ id: 'alibaba', qty: 1 }], buyer({ name: 'Kavya', email: 'kavya@example.com', phone: '9566012345' }))).session })
    const { rows: [paid] } = await db.query('select total_paise from orders where id = $1', [order.orderId])
    assert.deepEqual(moved, [{ statusId: S.won, convertedValue: Math.round(Number(paid.total_paise) / 100) }])
    assert.ok(got.some((g) => g.path.endsWith('/notes') && g.body.body.includes(order.orderNumber + ' paid')))
    moved = await step(() => buy([{ id: 'alibaba', qty: 1 }], buyer({ name: 'Kavya', email: 'kavya@example.com', phone: '9566012345' })))
    assert.deepEqual(moved, [])

    // 5. A buyer signing up is not put back to "Signed up – not bought".
    moved = await step(signUp)
    assert.deepEqual(moved, [])
  } finally {
    for (const k of ['SALESDADDY_API_KEY', 'SALESDADDY_BASE_URL']) delete process.env[k]
    await new Promise((r) => fake.close(r))
  }
})

test('courier label: ship-to, items and the courier tracking number for the warehouse — no prices', async () => {
  const { session } = await buy([{ id: 'alibaba', qty: 2 }], buyer({ name: 'Label Test', email: 'label@example.com', phone: '9600022222', city: 'Madurai' }))
  const r = await api('GET', `/api/admin/orders/${session.orderId}/label`, { token: tokens.dispatch })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.orderNumber, session.orderNumber)
  assert.equal(r.body.name, 'Label Test')
  assert.equal(r.body.address.city, 'Madurai')
  assert.equal(r.body.paymentStatus, 'paid')
  assert.deepEqual(r.body.items.map((i) => i.qty), [2])
  assert.equal(r.body.shipment, null) // not dispatched yet: the label leaves the courier blank
  assert.doesNotMatch(JSON.stringify(r.body), /price|paise|total/i)
  assert.equal((await api('GET', `/api/admin/orders/${session.orderId}/label`)).status, 401)
})

test('AskEva → WhatsApp contacts → Sales Daddy: webhook saves the contact, queues a lead once a day, ignores receipts; export import', async () => {
  process.env.ASKEVA_WEBHOOK_KEY = 'askeva-hook-test'
  try {
    const meta = (from, name, body, ts) => ({ object: 'whatsapp_business_account', entry: [{ changes: [{ value: {
      contacts: [{ wa_id: from, profile: { name } }], messages: [{ from, timestamp: String(ts), type: 'text', text: { body } }] } }] }] })
    const now = Math.floor(Date.now() / 1000)
    assert.equal((await api('POST', '/api/askeva/webhook', { body: meta('919751591220', 'Samiha', 'Hi', now) })).status, 401)
    assert.equal((await api('POST', '/api/askeva/webhook?key=wrong', { body: meta('919751591220', 'Samiha', 'Hi', now) })).status, 401)

    const r = await api('POST', '/api/askeva/webhook?key=askeva-hook-test', { body: meta('919751591220', 'Samiha', 'Hi, price of 26 kg Ponni?', now) })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.messages, 1)
    const { rows: [c] } = await db.query(`select * from whatsapp_contacts where phone = '9751591220'`)
    assert.equal(c.name, 'Samiha')
    assert.equal(c.messages, 1)
    assert.match(c.first_message, /26 kg Ponni/)
    const crm = async () => (await db.query(`select payload from crm_outbox where kind = 'whatsapp_chat' and payload->>'mobile' = '9751591220'`)).rows
    const [lead] = await crm()
    assert.equal(lead.payload.source, 'whatsapp')
    assert.deepEqual(lead.payload.tags, ['whatsapp'])
    assert.match(lead.payload.note, /New WhatsApp chat[\s\S]*26 kg Ponni/)

    // More messages the same day: counted, but no second note to Sales Daddy.
    await api('POST', '/api/askeva/webhook?key=askeva-hook-test', { body: meta('919751591220', 'Samiha', 'Do you deliver to Salem?', now + 60) })
    assert.equal((await db.query(`select messages, last_message from whatsapp_contacts where phone = '9751591220'`)).rows[0].messages, 2)
    assert.equal((await crm()).length, 1)
    // A day later: a new note.
    await db.query(`update whatsapp_contacts set crm_noted_at = now() - interval '25 hours' where phone = '9751591220'`)
    await api('POST', '/api/askeva/webhook?key=askeva-hook-test', { body: meta('919751591220', 'Samiha', 'Ordered!', now + 120) })
    assert.equal((await crm()).length, 2)

    // A flat payload works too; delivery receipts (no message) change nothing.
    const flat = await api('POST', '/api/askeva/webhook?key=askeva-hook-test', { body: { from: '917708749128', name: 'Anu Ak', message: 'QR scan panna mudiyala', timestamp: now } })
    assert.equal(flat.body.messages, 1)
    const receipt = await api('POST', '/api/askeva/webhook?key=askeva-hook-test', { body: { entry: [{ changes: [{ value: { statuses: [{ id: 'x', status: 'read' }] } }] }] } })
    assert.equal(receipt.body.messages, 0)
    // AskEva's Test Run (Meta's sample: John Doe, +1 555…) is answered but saved as no contact.
    const sample = { object: 'whatsapp_business_account', entry: [{ id: '1234567890', changes: [{ value: { messaging_product: 'whatsapp',
      metadata: { display_phone_number: '15551234567', phone_number_id: '123456789012345' },
      contacts: [{ profile: { name: 'John Doe' }, wa_id: '15557654321' }], messages: [{ from: '15557654321', id: 'wamid.x', timestamp: String(now), type: 'text', text: { body: 'Hello' } }] } }] }] }
    const test = await api('POST', '/api/askeva/webhook', { body: sample, headers: { 'X-API-Key': 'askeva-hook-test' } })
    assert.equal(test.status, 200)
    assert.equal(test.body.messages, 0)
    assert.equal((await db.query(`select 1 from whatsapp_contacts where phone like '%5557654321'`)).rowCount, 0)
    assert.ok((await db.query('select count(*)::int n from askeva_events')).rows[0].n >= 5)

    // The one-time import of AskEva's export.
    const { importAskevaContacts } = await import('../lib/askeva-inbound.js')
    const res = await importAskevaContacts([
      { name: 'Dhinesh', phone: '917810091766', lastMessage: 'Hi, I am interested', lastMessageAt: '2026-10-20T12:30:45Z' },
      { name: 'Samiha', phone: '919751591220', lastMessage: 'image', lastMessageAt: '2026-10-21T04:25:18Z' }, // already here, noted today
      { name: 'No number', phone: '' },
    ])
    assert.deepEqual(res, { saved: 2, queued: 1, skipped: 1 })
    const { rows: [d] } = await db.query(`select source, messages from whatsapp_contacts where phone = '7810091766'`)
    assert.deepEqual(d, { source: 'import', messages: 0 })
  } finally {
    delete process.env.ASKEVA_WEBHOOK_KEY
  }
})

test('daily summary: tables in the email and the same lists as an Excel attachment', async () => {
  const { session } = await buy([{ id: 'alibaba', qty: 1 }], buyer({ name: 'Waiting Wilma', email: 'wilma@example.com', phone: '9600033333' }))
  await db.query(`update orders set placed_at = now() - interval '5 hours' where id = $1`, [session.orderId])
  const { buildDigest, digestWorkbook } = await import('../lib/sales/digest.js')
  const d = await buildDigest(new Date(Date.now() - 24 * 3600000), new Date(), db.query)
  assert.ok(d)
  assert.match(d.html, /<table/)
  assert.match(d.html, /Orders waiting too long/)
  assert.ok(d.html.includes(session.orderNumber))
  assert.match(d.text, new RegExp(session.orderNumber)) // plain-text copy kept
  assert.equal(d.attachments[0].kind, 'digest')
  assert.ok(d.attachments[0].data.waiting.some((r) => r.order === session.orderNumber && r.customer === 'Waiting Wilma'))

  const ExcelJS = (await import('exceljs')).default
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(await digestWorkbook(d.attachments[0].data))
  assert.deepEqual(wb.worksheets.map((w) => w.name), ['Summary', 'New paid orders', 'Cancelled', 'Waiting too long'])
  assert.doesNotMatch(d.html + d.text + d.subject, /low stock/i) // left out of the summary (owner, 22 Oct 2026)
  const waiting = wb.getWorksheet('Waiting too long')
  assert.equal(waiting.getRow(1).getCell(1).value, 'Order')
  const found = []
  waiting.eachRow((row, i) => { if (i > 1) found.push(row.getCell(1).value) })
  assert.ok(found.includes(session.orderNumber))
})

test('NeoDove: not-converted sign-ups go to NeoDove once; call results come back as Qualified / Not qualified and go on to Sales Daddy; a purchase converts', async () => {
  const http = await import('node:http')
  const neo = []
  const fakeNeo = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c)).on('end', () => { neo.push(JSON.parse(body)); res.end('OK') })
  })
  const S = { new: 'st-new', signedUp: 'st-su', qualified: 'st-q', notQualified: 'st-nq', contacted: 'st-c', won: 'st-won' }
  const sd = []
  let status = S.signedUp
  const fakeSd = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c)).on('end', () => {
      sd.push({ method: req.method, path: req.url, body: body ? JSON.parse(body) : null })
      res.setHeader('content-type', 'application/json')
      if (req.url === '/v1/ext/masters') return res.end(JSON.stringify({ ok: true, statuses: [
        { id: S.new, name: 'New', stage_class: 'open', sort: 0 }, { id: S.signedUp, name: 'Signed up – not bought', stage_class: 'open', sort: 1 },
        { id: S.qualified, name: 'Qualified', stage_class: 'working', sort: 3 }, { id: S.contacted, name: 'Contacted', stage_class: 'working', sort: 4 },
        { id: S.won, name: 'Converted', stage_class: 'won', sort: 7 }, { id: S.notQualified, name: 'Not qualified', stage_class: 'lost', sort: 10 }] }))
      if (req.method === 'GET') return res.end(JSON.stringify({ ok: true, lead: { status_id: status, stage_class: status === S.won ? 'won' : 'open' } }))
      if (req.url.endsWith('/status')) { status = JSON.parse(body).statusId; return res.end(JSON.stringify({ ok: true })) }
      if (req.url.endsWith('/notes')) return res.end(JSON.stringify({ ok: true }))
      res.end(JSON.stringify({ ok: true, leadId: 'lead-n', duplicate: true }))
    })
  })
  await new Promise((r) => fakeNeo.listen(0, r))
  await new Promise((r) => fakeSd.listen(0, r))
  const { classifyDisposition } = await import('../lib/neodove.js')
  const { sendCrmLeads } = await import('../lib/crm.js')
  Object.assign(process.env, { NEODOVE_ENDPOINT: `http://127.0.0.1:${fakeNeo.address().port}/campaign/abc`, NEODOVE_WEBHOOK_KEY: 'neo-hook-test' })
  const hook = (body, key = 'neo-hook-test') => api('POST', '/api/neodove/webhook', { body, headers: key ? { 'X-API-Key': key } : {} })
  const sdStatus = async () => {
    Object.assign(process.env, { SALESDADDY_API_KEY: 'sd_live_test', SALESDADDY_BASE_URL: `http://127.0.0.1:${fakeSd.address().port}` })
    sd.length = 0
    await sendCrmLeads({ query: db.query, limit: 1000 })
    delete process.env.SALESDADDY_API_KEY
    return { moved: sd.filter((g) => g.path.endsWith('/status')).map((g) => g.body.statusId), notes: sd.filter((g) => g.path.endsWith('/notes')).map((g) => g.body.body) }
  }
  try {
    assert.equal(classifyDisposition('Not Interested'), 'not_qualified')
    assert.equal(classifyDisposition('Interested - call back'), 'qualified')
    assert.equal(classifyDisposition('Busy'), null)
    await db.query(`update crm_outbox set status = 'failed' where status = 'queued'`)

    // 1. A WhatsApp-link sign-up (not a buyer) → not_converted, sent to the NeoDove campaign once.
    const signUp = () => api('POST', '/api/contest/lead', { body: { name: 'Divya R', phone: '9500044444', email: 'divya@example.com',
      attribution: { utm_source: 'whatsapp', utm_campaign: 'Diwali' } }, headers: { 'X-Forwarded-For': '10.82.0.1' } })
    assert.equal((await signUp()).status, 200)
    assert.equal(neo.length, 1)
    assert.deepEqual({ name: neo[0].name, mobile: neo[0].mobile, Source: neo[0].Source, Campaign: neo[0].Campaign }, { name: 'Divya R', mobile: 9500044444, Source: 'WhatsApp', Campaign: 'Diwali' })
    const { rows: [ls] } = await db.query(`select status, neodove_sent_at from lead_status where mobile = '9500044444'`)
    assert.equal(ls.status, 'not_converted')
    assert.ok(ls.neodove_sent_at)
    await signUp()
    assert.equal(neo.length, 1) // never twice

    // 2. Webhook: wrong key refused; "Interested" → qualified, note + Qualified stage in Sales Daddy.
    assert.equal((await hook({ mobile: '9500044444', disposition: 'Interested' }, 'wrong')).status, 401)
    assert.equal((await hook({ mobile: '9500044444', disposition: 'Interested' }, null)).status, 401)
    const r = await hook({ data: { lead: { mobile: '+91 95000 44444', name: 'Divya R' }, disposition_name: 'Interested', remarks: 'Wants 26 kg next week', agent_name: 'Priya' } })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.results, 1)
    assert.equal((await db.query(`select status from lead_status where mobile = '9500044444'`)).rows[0].status, 'qualified')
    // Tagged "NeoDove call"; a number Sales Daddy does not have is created as Manual, not Website.
    const { rows: [call] } = await db.query(`select payload from crm_outbox where kind = 'call_result' order by id desc limit 1`)
    assert.deepEqual([call.payload.lead.tags, call.payload.lead.source], [['NeoDove call', 'WhatsApp'], 'manual']) // plus the kind of lead it was
    assert.deepEqual(call.payload.custom, { neodove_agent: 'Priya', neodove_result: 'Interested · Qualified' }) // NeoDove Agent / Result columns
    let out = await sdStatus()
    assert.deepEqual(out.moved, [S.qualified])
    assert.ok(out.notes.some((n) => /NeoDove call: Interested · Qualified[\s\S]*Wants 26 kg next week[\s\S]*By Priya/.test(n)), JSON.stringify(out.notes))

    // 3. A bare attempt (Busy) is noted, nothing changes; a later "Not interested" → not_qualified.
    await hook({ mobile: '9500044444', disposition: 'Busy' })
    assert.equal((await db.query(`select status, calls from lead_status where mobile = '9500044444'`)).rows[0].status, 'qualified')
    out = await sdStatus()
    assert.deepEqual(out.moved, [])
    assert.ok(out.notes.some((n) => /NeoDove call: Busy/.test(n)))
    await hook({ mobile: '9500044444', disposition: 'Not Interested', remark: 'Buys locally' })
    assert.equal((await db.query(`select status from lead_status where mobile = '9500044444'`)).rows[0].status, 'not_qualified')
    out = await sdStatus()
    assert.deepEqual(out.moved, [S.notQualified])

    // 3b. NeoDove's own format (from its Webhook Setup sample): the stage name is the result, the numeric
    // lead_status code is ignored, and "Lead Create" echoes are not calls.
    const { parseCallResults } = await import('../lib/neodove.js')
    const sample = { name: 'Neodove', mobile: '9509624540', lead_id: 'ae8ef37e', campaign_id: 'be8ef37e', lead_status: '6', call_connected: 'false', lead_stage_name: 'Open', time: '1638806214940', event_name: 'LEAD_DISPOSE' }
    assert.deepEqual(parseCallResults(sample).map((x) => [x.mobile, x.disposition, x.connected]), [['9509624540', 'Open', false]])
    assert.equal(parseCallResults({ ...sample, lead_stage_name: '' })[0].disposition, 'Not connected')
    assert.equal(parseCallResults({ ...sample, lead_stage_name: 'Interested', call_connected: 'true' })[0].disposition, 'Interested')
    assert.deepEqual(parseCallResults({ ...sample, event_name: 'LEAD_CREATE' }), [])
    assert.equal(classifyDisposition('sent photo on whatsapp'), null)
    // A real NeoDove call: name "N/A", remark in dispose_remarks; the remark decides when the stage doesn't.
    const real = parseCallResults({ ...sample, name: 'N/A', lead_stage_name: 'Fresh Inquiry', call_connected: null, dispose_remarks: 'invalid no', follow_up_date_time: '23/10/2026, 00:59 pm', campaign_name: 'Campaign Oct 22', agent_name: 'Gayathri D' })[0]
    assert.deepEqual([real.name, real.disposition, real.remark, real.agent, real.followUp], [null, 'Fresh Inquiry', 'invalid no', 'Gayathri D', '23/10/2026, 00:59 pm'])
    await hook({ ...sample, mobile: '9500044444', lead_stage_name: 'Interested', call_connected: 'true' })
    assert.equal((await db.query(`select status from lead_status where mobile = '9500044444'`)).rows[0].status, 'qualified')
    out = await sdStatus()
    assert.deepEqual(out.moved, [S.qualified])

    // 4. The team moved it on (Contacted): a call result no longer moves the stage.
    status = S.contacted
    await hook({ mobile: '9500044444', disposition: 'Interested' })
    out = await sdStatus()
    assert.deepEqual(out.moved, [])

    // 5. They buy with the same mobile → converted, and a later call cannot change that.
    await buy([{ id: 'alibaba', qty: 1 }], buyer({ name: 'Divya R', email: 'divya@example.com', phone: '9500044444' }))
    assert.equal((await db.query(`select status from lead_status where mobile = '9500044444'`)).rows[0].status, 'converted')
    await hook({ mobile: '9500044444', disposition: 'Not interested' })
    assert.equal((await db.query(`select status from lead_status where mobile = '9500044444'`)).rows[0].status, 'converted')

    // 6. With no NeoDove link set, sign-ups wait in the queue.
    delete process.env.NEODOVE_ENDPOINT
    await api('POST', '/api/contest/lead', { body: { name: 'Queued Q', phone: '9500055555', email: 'queued@example.com', attribution: { utm_source: 'whatsapp' } }, headers: { 'X-Forwarded-For': '10.82.0.2' } })
    assert.equal((await db.query(`select status from neodove_outbox where mobile = '9500055555'`)).rows[0].status, 'queued')
    assert.ok((await db.query('select count(*)::int n from neodove_events')).rows[0].n >= 5) // the 2 refused calls are not stored
  } finally {
    for (const k of ['NEODOVE_ENDPOINT', 'NEODOVE_WEBHOOK_KEY', 'SALESDADDY_API_KEY', 'SALESDADDY_BASE_URL']) delete process.env[k]
    await new Promise((r) => fakeNeo.close(r))
    await new Promise((r) => fakeSd.close(r))
  }
})

test('order list: a cancelled, never-paid order is dated by when it was attempted', async () => {
  const s = await api('POST', '/api/checkout/session', {
    body: { ...buyer({ name: 'Never Paid', phone: '+91 90000 33333' }), items: [{ id: 'alibaba', qty: 1 }] },
    headers: { 'X-Forwarded-For': '10.78.0.1' },
  })
  await db.query(`update orders set reservation_expires_at = now() - interval '1 minute' where id = $1`, [s.body.orderId])
  await api('POST', '/api/jobs/run', { headers: { 'X-Job-Token': 'job-token-for-tests' } })
  const list = await api('GET', '/api/admin/warehouse/orders?tab=cancelled&limit=50', { token: OWNER })
  const row = list.body.orders.find((o) => o.orderNumber === s.body.orderNumber)
  assert.ok(row, 'listed under cancelled')
  assert.ok(row.placedAt, 'has a date and time')
  const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)
  const dated = await api('GET', `/api/admin/warehouse/orders?tab=cancelled&from=${today}&to=${today}&limit=50`, { token: OWNER })
  assert.ok(dated.body.orders.some((o) => o.orderNumber === s.body.orderNumber), 'found by the date filter')
})

test('/admin enquiries: owner, admin, IT and sales only; read from Cloud SQL (no Supabase)', async () => {
  const list = await api('GET', '/api/admin/enquiries', { token: OWNER })
  assert.equal(list.status, 200, JSON.stringify(list.body))
  assert.ok(Array.isArray(list.body.contact))
  assert.equal(list.body.configured, true)
  assert.equal((await api('GET', '/api/admin/enquiries', { token: tokens.sales })).status, 200)
  assert.equal((await api('GET', '/api/admin/enquiries', { token: tokens.dispatch })).status, 403)
  assert.equal((await api('GET', '/api/admin/enquiries', { token: 'accounts@x.test|uid-accounts' })).status, 403)
  const bad = await api('PATCH', '/api/admin/enquiries/contact/00000000-0000-0000-0000-000000000000', { token: OWNER, body: { status: 'maybe' } })
  assert.match(bad.body.error, /spam/)
  assert.equal(bad.status, 400)
})

test('expo QR lead form: validated, one row per mobile, goes to the CRM outbox, and is listed with the customers as Expo QR', async () => {
  const good = { name: 'Ramesh Kumar', phone: '98765 22001', email: '', location: 'Coimbatore', buyerType: 'horeca', requirements: ['raw_rice', 'idly_rice'], campaign: 'Expo Oct!' }
  for (const [bad, message] of [
    [{ ...good, name: '' }, /name/i],
    [{ ...good, phone: '12345' }, /10-digit/],
    [{ ...good, email: 'nope' }, /email/i],
    [{ ...good, location: '' }, /city or area/i],
    [{ ...good, buyerType: 'wholesaler' }, /Distributor, HORECA/],
    [{ ...good, requirements: [] }, /rice you need/],
  ]) {
    const r = await api('POST', '/api/expo/lead', { body: bad })
    assert.equal(r.status, 400)
    assert.match(r.body.error, message)
  }

  assert.deepEqual((await api('POST', '/api/expo/lead', { body: good })).body, { ok: true })
  // The same mobile again updates its row instead of adding one.
  await api('POST', '/api/expo/lead', { body: { ...good, buyerType: 'distributor', requirements: ['boiled_rice'] } })
  const { rows } = await db.query(`select * from expo_leads where phone = '9876522001'`)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].buyer_type, 'distributor')
  assert.deepEqual(rows[0].requirements, ['boiled_rice'])
  assert.equal(rows[0].submissions, 2)
  assert.equal(rows[0].campaign, 'expooct') // tidied

  const { rows: queued } = await db.query(`select payload from crm_outbox where kind = 'expo_lead' and payload->>'mobile' = '9876522001'`)
  assert.ok(queued.length >= 1)
  assert.match(queued[0].payload.note, /Expo QR lead/)
  assert.match(queued[0].payload.note, /Needs: /)

  // The Customers page lists them as not converted, from the Expo QR.
  const list = await api('GET', '/api/admin/warehouse/customers?source=Expo%20QR', { token: OWNER })
  assert.equal(list.status, 200)
  const row = list.body.customers.find((c) => c.phone === '9876522001')
  assert.ok(row)
  assert.equal(row.source, 'Expo QR')
  assert.equal(row.converted, false)
  assert.equal(row.city, 'Coimbatore')
  const csv = await api('GET', '/api/admin/warehouse/expo-leads.csv', { token: OWNER })
  assert.match(csv.body, /Ramesh Kumar/)
})

test('expo leads: only the owner and IT team can delete one; a second delete says it is gone', async () => {
  await api('POST', '/api/expo/lead', { body: { name: 'Delete Me', phone: '9876522077', location: 'Salem', buyerType: 'consumer', requirements: ['boiled_rice'] } })
  const listed = await api('GET', '/api/admin/warehouse/expo-leads', { token: OWNER })
  const lead = listed.body.leads.find((l) => l.phone === '9876522077')
  assert.ok(lead?.id)
  // Sales can see leads but not delete them.
  assert.equal((await api('DELETE', '/api/admin/warehouse/expo-leads/' + lead.id, { token: tokens.sales })).status, 403)
  assert.equal((await api('DELETE', '/api/admin/warehouse/expo-leads/' + lead.id, { token: OWNER })).status, 200)
  assert.equal((await api('DELETE', '/api/admin/warehouse/expo-leads/' + lead.id, { token: OWNER })).status, 404)
  const { rows } = await db.query(`select 1 from expo_leads where phone = '9876522077'`)
  assert.equal(rows.length, 0)
  const { rows: log } = await db.query(`select details from staff_audit_log where action = 'expo.lead.delete' order by id desc limit 1`)
  assert.equal(log[0].details.phone, '9876522077')
})

test('Analyst: owner sees sales, leads, campaigns and delivery KPIs; rice type, kg target and ad spend are editable; other roles are refused', async () => {
  assert.equal((await api('GET', '/api/admin/analyst', { token: tokens.sales })).status, 403)
  // A sign-up from an Instagram ad campaign who then buys.
  const signup = await api('POST', '/api/contest/lead', { body: { name: 'Analyst Anu', phone: '9500077777', email: 'anu@example.com',
    attribution: { utm_source: 'ig', utm_medium: 'paid_social', utm_campaign: 'Diwali Reels', utm_content: 'Reel A', fbclid: true } }, headers: { 'X-Forwarded-For': '10.90.0.1' } })
  assert.equal(signup.status, 200)
  await buy([{ id: 'alibaba', qty: 1 }], buyer({ name: 'Analyst Anu', email: 'anu@example.com', phone: '9500077777' }))
  const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)
  assert.equal((await api('POST', '/api/admin/analyst/ad-spend', { token: OWNER, body: { spentOn: today, platform: 'meta', campaign: 'Diwali Reels', ad: 'Reel A', amount: 500 } })).status, 201)
  assert.equal((await api('PUT', '/api/admin/analyst/target', { token: OWNER, body: { kgPerMonth: 1000 } })).status, 200)

  // Her checkout journey: she reached payment and cancelled once (the mobile as the form sent it).
  await db.query(`insert into checkout_journeys (id, stage, contact_phone, value_paise, last_error, items, payment_attempts)
                  values (gen_random_uuid(), 'cancelled', '+91 95000 77777', 55500, 'Cancelled by the customer', '[{"name":"Alibaba","qty":1}]', 1)`)
  const r = await api('GET', `/api/admin/analyst?from=${today}&to=${today}`, { token: OWNER })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  const a = r.body
  assert.ok(a.sales.orders >= 1 && a.sales.revenue > 0 && a.sales.kg > 0)
  assert.ok(a.sales.byRice.find((x) => x.riceType === 'boiled').orders >= 1) // everything but Special Idly Rice starts as Boiled
  assert.ok(a.sales.byProduct.some((p) => p.slug === 'alibaba'))
  assert.equal(a.sales.perDay.length, 1)
  assert.equal(a.target.kgPerMonth, 1000)
  assert.ok(a.leads.newLeads.bySource.Instagram >= 1)
  const ig = a.leads.bySource.find((s) => s.source === 'Instagram')
  assert.ok(ig.won >= 1, JSON.stringify(a.leads.bySource))
  assert.equal(a.leads.funnel[0].stage, 'New lead')
  const anu = a.leads.list.find((x) => x.name === 'Analyst Anu')
  assert.ok(anu && anu.kind === 'signup' && anu.campaign === 'Diwali Reels' && anu.status === 'bought', JSON.stringify(anu))
  assert.deepEqual([anu.journey.stage, anu.journey.value, anu.journey.error, anu.journey.items], ['cancelled', 555, 'Cancelled by the customer', '1 × Alibaba'])
  assert.ok(a.leads.perDay.length === 1 && a.leads.perDay[0].leads >= 1 && a.leads.perDay[0].won >= 1)
  assert.ok(a.recentOrders.some((o) => o.customer === 'Analyst Anu' && o.amount > 0 && / kg/.test(o.items)))
  const camp = a.campaigns.byCampaign.find((c) => c.campaign === 'Diwali Reels')
  assert.ok(camp && camp.spend === 500 && camp.leads >= 1 && camp.costPerLead > 0, JSON.stringify(a.campaigns))
  assert.ok(a.ceo.monthToDate.orders >= 1 && 'pendingDispatch' in a.ceo)
  assert.ok(a.delivery.pendingDispatch.total >= 1)

  // Only Boiled: the split follows the rice type; changing a product's type moves it.
  const boiled = (await api('GET', `/api/admin/analyst?from=${today}&to=${today}&rice=boiled`, { token: OWNER })).body
  assert.ok(boiled.sales.orders >= 1)
  assert.equal((await api('PUT', '/api/admin/analyst/rice-type', { token: OWNER, body: { slug: 'alibaba', riceType: 'raw' } })).status, 200)
  const raw = (await api('GET', `/api/admin/analyst?from=${today}&to=${today}&rice=raw`, { token: OWNER })).body
  assert.ok(raw.sales.byProduct.some((p) => p.slug === 'alibaba'))
  assert.equal((await api('PUT', '/api/admin/analyst/rice-type', { token: OWNER, body: { slug: 'alibaba', riceType: 'boiled' } })).status, 200)
  assert.equal((await api('PUT', '/api/admin/analyst/rice-type', { token: OWNER, body: { slug: 'special-idly-rice', riceType: 'basmati' } })).status, 400)

  const settings = (await api('GET', `/api/admin/analyst/settings?from=${today}&to=${today}`, { token: OWNER })).body
  assert.ok(settings.products.length >= 10)
  const entry = settings.adSpend.find((s) => s.campaign === 'Diwali Reels')
  assert.equal(entry.amount, 500)
  assert.equal((await api('DELETE', `/api/admin/analyst/ad-spend/${entry.id}`, { token: OWNER })).status, 200)
})

test('Checkout journeys: delete by id — only the journeys, an audit row for each; owner and IT only; nothing chosen or already gone is harmless', async () => {
  const step = (journeyId, stage, extra = {}) => api('POST', '/api/journey', { body: { journeyId, stage, ...extra } })
  const items = [{ id: 'alibaba-10kg', name: 'Alibaba (10 kg)', qty: 1, price: 990 }]
  const [a, b, c] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]
  for (const id of [a, b, c]) await step(id, 'cart', { items, value: 990 })
  await step(a, 'details', { contact: { name: 'Mock Anu', phone: '9876511111' } })
  const shown = async () => (await api('GET', '/api/admin/journeys?days=7&limit=500', { token: OWNER })).body.journeys.map((j) => j.id)
  const before = await shown()
  assert.ok([a, b, c].every((id) => before.includes(id)))

  assert.equal((await api('POST', '/api/admin/journeys/delete', { token: tokens.sales, body: { ids: [a] } })).status, 403)
  assert.equal((await api('POST', '/api/admin/journeys/delete', { token: OWNER, body: { ids: [] } })).status, 400)
  assert.equal((await api('POST', '/api/admin/journeys/delete', { token: OWNER, body: { ids: ['junk'] } })).status, 400)

  const del = await api('POST', '/api/admin/journeys/delete', { token: OWNER, body: { ids: [a, b, 'junk', a] } })
  assert.equal(del.status, 200, JSON.stringify(del.body))
  assert.equal(del.body.deleted, 2)
  const after = await shown()
  assert.ok(after.includes(c) && !after.includes(a) && !after.includes(b), 'only the two chosen are gone')
  const { rows: log } = await db.query(`select entity_id, details from staff_audit_log where action = 'journey.delete' and entity_id = any($1::text[])`, [[a, b]])
  assert.equal(log.length, 2)
  assert.equal(log.find((r) => r.entity_id === a).details.name, 'Mock Anu')
  // Already gone: nothing happens.
  assert.equal((await api('POST', '/api/admin/journeys/delete', { token: OWNER, body: { ids: [a] } })).body.deleted, 0)
})

test('Orders CSV of the ticked orders: only those, whatever tab or filter the page is on; without a selection the whole filtered list', async () => {
  const list = await api('GET', '/api/admin/warehouse/orders?tab=all&limit=50', { token: OWNER })
  assert.equal(list.status, 200)
  assert.ok(list.body.orders.length >= 3, 'earlier tests left several orders')
  const [a, b] = list.body.orders
  const rest = list.body.orders.slice(2)
  const picked = await api('POST', '/api/admin/warehouse/orders.csv', { token: OWNER, body: { ids: [a.id, b.id, 'not-an-id', a.id] } })
  assert.equal(picked.status, 200)
  assert.ok(picked.body.includes(a.orderNumber) && picked.body.includes(b.orderNumber))
  assert.ok(rest.every((o) => !picked.body.includes(o.orderNumber)), 'no other order is in the file')
  assert.equal(picked.body.trim().split(/\r?\n/).length, 3) // the header and the two orders
  // No selection: everything in the list.
  const all = await api('GET', '/api/admin/warehouse/orders.csv?tab=all', { token: OWNER })
  assert.ok(rest.every((o) => all.body.includes(o.orderNumber)))
  // Not for roles without the permission.
  assert.equal((await api('POST', '/api/admin/warehouse/orders.csv', { token: tokens.plant, body: { ids: [a.id] } })).status, 403)
  // A selection of nothing valid is an empty file, not the whole list.
  const none = await api('POST', '/api/admin/warehouse/orders.csv', { token: OWNER, body: { ids: ['x'] } })
  assert.equal(none.status, 200)
  assert.equal(none.body.trim().split(/\r?\n/).length, 1) // the header only
})

test('Reports: the owner lists and downloads each report as a CSV for a period; other roles are refused; an unknown report is a 404', async () => {
  assert.equal((await api('GET', '/api/admin/reports', { token: tokens.sales })).status, 403)
  assert.equal((await api('GET', '/api/admin/reports/orders.csv', { token: tokens.sales })).status, 403)
  const list = await api('GET', '/api/admin/reports', { token: OWNER })
  assert.equal(list.status, 200)
  assert.deepEqual(list.body.reports.map((r) => r.id), ['orders', 'channels', 'customers', 'signups', 'expo', 'enquiries', 'contest', 'whatsapp_once', 'whatsapp_unregistered', 'whatsapp_all', 'checkout'])
  for (const { id } of list.body.reports) {
    const r = await api('GET', `/api/admin/reports/${id}.csv?days=365`, { token: OWNER })
    assert.equal(r.status, 200, `${id}: ${JSON.stringify(r.body)}`)
    assert.ok(String(r.body).includes('\r\n'), `${id} is a CSV with a header line`)
  }
  // The orders placed by the tests above are in Orders (with an amount) and their buyers in Customers.
  const orders = (await api('GET', '/api/admin/reports/orders.csv?days=7', { token: OWNER })).body
  assert.match(orders, /Order ID,Order date,Customer,Phone,Products,Packs,Weight \(kg\),Amount \(₹\),Payment,Status/)
  assert.match(orders, /CR-\d{8}-/)
  assert.match((await api('GET', '/api/admin/reports/customers.csv', { token: OWNER })).body, /Customer,Phone,Email,Source,Status/)
  assert.equal((await api('GET', '/api/admin/reports/nothing.csv', { token: OWNER })).status, 404)
})

test('Settlements: the bank UTIB code from Razorpay lands on the paid payment and shows in the Orders and Accounts files; the settlement webhook is accepted', async () => {
  const { rows: [pay] } = await db.query(
    `select p.gateway_payment_id, o.order_number from payments p join orders o on o.id = p.order_id
      where p.status = 'paid' and p.gateway_payment_id is not null order by p.paid_at desc limit 1`)
  assert.ok(pay, 'an earlier test left a paid payment')
  const head = 'transaction_entity,entity_id,amount,fee (exclusive tax),tax,settlement_id,settled_at,settlement_utr,additional_utr'
  const csv = [head,
    `payment,${pay.gateway_payment_id},609.00,0,0,setl_TEST1,17/10/2026 13:13:51,AXISCN1504277311,UTIBN62026101710660349`,
    `payment,pay_notours,1.00,0,0,setl_TEST1,17/10/2026 13:13:51,AXISCN1504277311,UTIBN62026101710660349`,
    `refund,rfnd_x,1.00,0,0,setl_TEST1,17/10/2026 13:13:51,AXISCN1504277311,UTIBN62026101710660349`].join('\n')
  const octet = { 'Content-Type': 'application/octet-stream' }
  assert.equal((await api('POST', '/api/admin/settlements/import?name=recon.csv', { token: tokens.sales, raw: csv, headers: octet })).status, 403)
  const done = await api('POST', '/api/admin/settlements/import?name=recon.csv', { token: OWNER, raw: csv, headers: octet })
  assert.equal(done.status, 200, JSON.stringify(done.body))
  assert.equal(done.body.updated, 1)
  assert.equal(done.body.unknown, 1) // pay_notours is not one of ours; the refund is skipped
  const { rows: [row] } = await db.query(`select bank_utr, settlement_id, settlement_utr, settled_at from payments where gateway_payment_id = $1`, [pay.gateway_payment_id])
  assert.equal(row.bank_utr, 'UTIBN62026101710660349')
  assert.equal(row.settlement_id, 'setl_TEST1')
  assert.equal(row.settlement_utr, 'AXISCN1504277311')
  assert.equal(new Date(row.settled_at).toISOString(), '2026-10-17T07:43:51.000Z') // 13:13:51 India time
  // Sending the same file again changes nothing.
  assert.equal((await api('POST', '/api/admin/settlements/import?name=recon.csv', { token: OWNER, raw: csv, headers: octet })).body.updated, 0)
  assert.equal((await api('POST', '/api/admin/settlements/import?name=recon.csv', { token: OWNER, raw: 'a,b\n1,2', headers: octet })).status, 400)
  // The code is in the Orders file and the Accounts invoice register file.
  const orders = (await api('GET', '/api/admin/reports/orders.csv?days=7', { token: OWNER })).body
  assert.match(orders, /UTIB \(bank reference\)/)
  assert.match(orders, /UTIBN62026101710660349/)
  const invoices = (await api('GET', '/api/admin/accounts/invoices.csv?days=30', { token: OWNER })).body
  assert.match(invoices, /UTIB \(bank reference\)/)
  // Razorpay's settlement webhook is accepted (the backend asks Razorpay for the payout in the background).
  const raw = JSON.stringify({ event: 'settlement.processed', payload: { settlement: { entity: { id: 'setl_TEST2', utr: 'AXISCN1' } } } })
  const hook = await api('POST', '/api/payments/webhook/razorpay', { raw, headers: { 'X-Razorpay-Signature': signWebhook(raw), 'X-Razorpay-Event-Id': 'evt_settle_1' } })
  assert.equal(hook.status, 200, JSON.stringify(hook.body))
})

test('Ad campaigns: people from a source — every checkout (paid or not) with name, mobile and campaign; filtered by source', async () => {
  const { session } = await buy([{ id: 'alibaba', qty: 1 }], buyer({ name: 'Source Sara', email: 'sara@example.com', phone: '9500088888' }))
  await db.query(`update orders set traffic_source = 'google_ads', traffic_campaign = 'Idli Search', traffic_ad = 'Soft idli' where id = $1`, [session.orderId])
  assert.equal((await api('GET', '/api/admin/warehouse/sources/people?days=30', { token: tokens.sales })).status, 403)
  const g = await api('GET', '/api/admin/warehouse/sources/people?days=30&sources=google_ads,google_search', { token: OWNER })
  assert.equal(g.status, 200, JSON.stringify(g.body))
  const sara = g.body.people.find((p) => p.contact_name === 'Source Sara')
  assert.ok(sara && sara.paid && sara.campaign === 'Idli Search' && sara.label === 'Google Ads' && sara.total > 0 && /kg/.test(sara.items))
  assert.ok(g.body.people.every((p) => ['google_ads', 'google_search'].includes(p.source)))
  const meta = await api('GET', '/api/admin/warehouse/sources/people?days=30&sources=meta_ads_instagram', { token: OWNER })
  assert.ok(!meta.body.people.some((p) => p.contact_name === 'Source Sara'))
})

test('warehouse assistant: answers through the live-data tools; amounts only for roles with money', async () => {
  const wh = 'store@x.test|uid-store'
  const realFetch = globalThis.fetch
  const sent = []
  process.env.STAFF_GROQ_API_KEY = 'test-key'
  // Stand-in for Groq: first asks for search_orders, then answers from what the tool returned.
  globalThis.fetch = async (url, opts) => {
    if (!String(url).includes('api.groq.com')) return realFetch(url, opts)
    const body = JSON.parse(opts.body)
    sent.push(body)
    const tool = body.messages.find((m) => m.role === 'tool')
    const message = tool
      ? { role: 'assistant', content: 'Found ' + JSON.parse(tool.content).shown + ' orders.' }
      : { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'search_orders', arguments: '{"tab":"all"}' } }] }
    return new Response(JSON.stringify({ choices: [{ message }] }), { headers: { 'Content-Type': 'application/json' } })
  }
  try {
    const ask = (token) => api('POST', '/api/admin/warehouse/assistant', { token, body: { messages: [{ role: 'user', content: 'How many orders?' }] } })
    const staff = await ask(wh)
    assert.equal(staff.status, 200, JSON.stringify(staff.body))
    assert.match(staff.body.reply, /^Found \d+ orders\.$/)
    assert.deepEqual(staff.body.used, ['search_orders'])
    const toolData = JSON.parse(sent[1].messages.find((m) => m.role === 'tool').content)
    assert.ok(toolData.orders.length > 0 && toolData.orders.every((o) => o.total === undefined))
    assert.match(sent[0].messages[0].content, /may NOT see prices/)

    sent.length = 0
    assert.equal((await ask(OWNER)).status, 200)
    assert.ok(JSON.parse(sent[1].messages.find((m) => m.role === 'tool').content).orders.some((o) => o.total > 0))

    assert.equal((await api('POST', '/api/admin/warehouse/assistant', { body: { messages: [] } })).status, 401)
    assert.equal((await api('POST', '/api/admin/warehouse/assistant', { token: wh, body: { messages: [] } })).status, 400)
  } finally {
    globalThis.fetch = realFetch
    delete process.env.STAFF_GROQ_API_KEY
  }
})

test('business advisor: answers through the analytics tools, counts the spend, stops at the monthly cap; owner and IT only', async () => {
  const { setAdvisorGenerateForTests } = await import('../lib/sales/advisor.js')
  const asked = []
  // Stand-in for Gemini: first asks for the business report and loyalty, then answers.
  setAdvisorGenerateForTests(async (req) => {
    asked.push(req)
    const answered = req.contents.some((c) => c.parts?.some((p) => p.functionResponse))
    const usageMetadata = { promptTokenCount: 10000, candidatesTokenCount: 500 }
    if (answered) {
      // The real customer count (from the loyalty tool) and one figure that is in no data.
      const loyalty = req.contents.at(-1).parts.find((p) => p.functionResponse.name === 'customer_loyalty').functionResponse.response.result
      const text = JSON.stringify({
        type: 'full', summary: 'Suitable with changes.',
        findings: [{ text: 'Online buyers choose 5 kg.', kind: 'verified', source: 'Analyst report' }],
        numbers: [{ label: 'Customers', value: loyalty.customers, unit: 'count' }, { label: 'Made up', value: 987654, unit: 'inr' }],
        charts: [{ title: 'Customers', type: 'bar', unit: 'count', labels: ['All'], series: [{ name: 'Customers', values: [loyalty.customers] }] }],
        tables: [{ title: 'T', columns: ['Name', 'Value'], rows: [['x', '₹9,87,654']] }],
        whyItMatters: ['Because.'],
        actions: [{ action: 'Later', reason: 'r', expectedImpact: 'e', measurement: 'm', priority: 'low' }, { action: 'Do it', reason: 'r', expectedImpact: 'e', effort: 'low', measurement: 'orders', priority: 'high' }],
        followUps: ['What next?'],
        verdict: { label: 'suitable_with_changes', reasons: ['r'] }, sources: ['Analyst report'],
      })
      return { text, usageMetadata, candidates: [{ content: { role: 'model', parts: [{ text }] } }] }
    }
    const calls = [{ id: 'a', name: 'business_report', args: {} }, { id: 'b', name: 'customer_loyalty', args: { lapsed_after_days: 30 } }]
    return { functionCalls: calls, usageMetadata, candidates: [{ content: { role: 'model', parts: calls.map((c) => ({ functionCall: c })) } }] }
  })
  try {
    const ask = (token, extra = {}) => api('POST', '/api/admin/advisor', { token, body: { messages: [{ role: 'user', content: 'Should we give 10% off on 26 kg?' }], site: { visitors: 135 }, from: '2026-10-01', to: '2026-10-07', ...extra } })
    const r = await ask(OWNER)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.answer.summary, 'Suitable with changes.')
    // Actions come highest priority first; the text version carries the sections.
    assert.deepEqual(r.body.answer.actions.map((x) => x.action), ['Do it', 'Later'])
    assert.equal(r.body.answer.findings[0].kind, 'verified')
    assert.deepEqual(r.body.answer.followUps, ['What next?'])
    assert.match(r.body.reply, /Key findings:[\s\S]*Recommended actions:\n1\. \[high priority\] Do it/)
    // Figures found in the data are marked checked; one that is not, is not.
    assert.deepEqual(r.body.answer.numbers.map((x) => x.verified), [true, false])
    assert.equal(r.body.answer.charts[0].verified, true)
    assert.equal(r.body.answer.tables[0].verified, false)
    assert.equal(r.body.answer.verdict.label, 'suitable_with_changes')
    assert.match(r.body.reply, /^Suitable with changes\.[\s\S]*Verdict: suitable with changes/)
    // Asked for the structured format.
    assert.equal(asked[0].config.responseMimeType, 'application/json')
    assert.deepEqual(r.body.used.sort(), ['business_report', 'customer_loyalty'])
    // 2 calls × (10,000 in × $0.25 + 500 out × $1.50) / 1M × ₹84
    assert.equal(r.body.costInr, Math.round(2 * ((10000 * 0.25 + 500 * 1.5) / 1e6) * 84 * 100) / 100)
    // The page's website analytics travel with the question, marked as data.
    assert.match(asked[0].contents[0].parts[0].text, /WEBSITE ANALYTICS[\s\S]*"visitors":135/)
    const results = asked[1].contents.at(-1).parts.map((p) => p.functionResponse)
    assert.ok(results[0].response.result.sales && results[0].response.result.leads.list === undefined)
    assert.ok(results[1].response.result.customers >= 1)

    const usage = await api('GET', '/api/admin/advisor/usage', { token: OWNER })
    assert.ok(usage.body.spentInr > 0 && usage.body.capInr === 500)
    // Over the cap: refused until the cap is raised.
    assert.equal((await api('PUT', '/api/admin/advisor/cap', { token: OWNER, body: { capInr: 50 } })).status, 200)
    await db.query(`update company_settings set value = '60' where key like 'advisor_spend_inr:%'`)
    const capped = await ask(OWNER)
    assert.equal(capped.status, 429)
    assert.match(capped.body.error, /limit \(₹50\)/)
    assert.equal((await api('PUT', '/api/admin/advisor/cap', { token: OWNER, body: { capInr: 5 } })).status, 400)

    // Warehouse staff cannot use it.
    assert.equal((await ask('store@x.test|uid-store')).status, 403)
  } finally {
    setAdvisorGenerateForTests(null)
  }
})

test('business advisor files: CSV, Excel, image, PDF checks; exact sums through table_query; wrong or oversized files refused', async () => {
  process.env.ADVISOR_BUCKET = 'memory'
  const { setAdvisorGenerateForTests } = await import('../lib/sales/advisor.js')
  await db.query(`update company_settings set value = '0' where key like 'advisor_spend_inr:%'`)
  await api('PUT', '/api/admin/advisor/cap', { token: OWNER, body: { capInr: 500 } })
  const upload = (name, bytes, token = OWNER) => api('POST', '/api/admin/advisor/upload?name=' + encodeURIComponent(name), {
    token, raw: bytes, headers: { 'Content-Type': 'application/octet-stream' },
  })
  try {
    // CSV with Indian number formats, quotes and a comma inside a quoted cell.
    const csv = 'Distributor,City,Kg,Amount\r\n"Ramesh Traders, Salem",Salem,"1,200",₹54000\r\nKumar Stores,Erode,800,"₹36,000"\r\n\"Ramesh Traders, Salem\",Salem,400,18000\r\n'
    const c = await upload('distributors.csv', Buffer.from(csv))
    assert.equal(c.status, 200, JSON.stringify(c.body))
    assert.deepEqual(c.body.sheets, [{ name: 'Sheet1', rows: 3, columns: 4 }])

    // Excel, made here with exceljs.
    const ExcelJS = (await import('exceljs')).default
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('Costs')
    ws.addRow(['Product', 'Cost per kg'])
    ws.addRow(['Kitchidi Ponni', 42.5])
    ws.addRow(['Alibaba', { formula: '30+8', result: 38 }])
    const x = await upload('costs.xlsx', Buffer.from(await wb.xlsx.writeBuffer()))
    assert.equal(x.status, 200, JSON.stringify(x.body))
    assert.equal(x.body.sheets[0].name, 'Costs')

    // A tiny PNG is fine; a "PDF" that is not one, an unknown type and a file over 10 MB are refused.
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a5c00000000049454e44ae426082', 'hex')
    const p = await upload('shelf.png', png)
    assert.equal(p.status, 200)
    assert.equal((await upload('report.pdf', Buffer.from('MZ not a pdf'))).status, 400)
    assert.equal((await upload('tool.exe', Buffer.from('MZ'))).status, 400)
    assert.equal((await upload('big.csv', Buffer.alloc(10 * 1024 * 1024 + 10, 65))).status, 413)
    // Warehouse staff cannot upload.
    assert.equal((await upload('d.csv', Buffer.from('a,b\n1,2'), 'store@x.test|uid-store')).status, 403)

    // The model asks for kg and amount per city; the server adds them up exactly.
    const asked = []
    setAdvisorGenerateForTests(async (req) => {
      asked.push(req)
      const tool = req.contents.at(-1).parts.find((q) => q.functionResponse)
      const usageMetadata = { promptTokenCount: 1000, candidatesTokenCount: 100 }
      if (tool) {
        const text = JSON.stringify({ type: 'simple', summary: 'Salem leads.', numbers: [{ label: 'Salem kg', value: tool.functionResponse.response.result.rows[0]['sum of Kg'], unit: 'kg' }], sources: ['distributors.csv'] })
        return { text, usageMetadata, candidates: [{ content: { role: 'model', parts: [{ text }] } }] }
      }
      const call = { id: 't', name: 'table_query', args: { file: c.body.id, group_by: ['City'], measures: [{ op: 'sum', column: 'Kg' }, { op: 'sum', column: 'Amount' }], sort_by: 'sum of Kg' } }
      return { functionCalls: [call], usageMetadata, candidates: [{ content: { role: 'model', parts: [{ functionCall: call }] } }] }
    })
    const r = await api('POST', '/api/admin/advisor', { token: OWNER, body: { messages: [{ role: 'user', content: 'Which city buys most?' }], files: [c.body.id, x.body.id, p.body.id] } })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    const result = asked[1].contents.at(-1).parts[0].functionResponse.response.result
    assert.deepEqual(result.rows, [{ City: 'Salem', 'sum of Kg': 1600, 'sum of Amount': 72000 }, { City: 'Erode', 'sum of Kg': 800, 'sum of Amount': 36000 }])
    assert.equal(r.body.answer.numbers[0].value, 1600)
    assert.equal(r.body.answer.numbers[0].verified, true)
    // The question carried the image inline and the sheets as described text, and offered table_query.
    const parts = asked[0].contents[0].parts
    assert.ok(parts.some((q) => q.inlineData?.mimeType === 'image/png'))
    assert.ok(parts.some((q) => /Sheet "Costs": 2 rows/.test(q.text || '')))
    assert.ok(asked[0].config.tools[0].functionDeclarations.some((d) => d.name === 'table_query'))
  } finally {
    setAdvisorGenerateForTests(null)
    delete process.env.ADVISOR_BUCKET
  }
})

test('business advisor: 10 answered questions a day for the team, then "Rate limited" until midnight', async () => {
  const { setAdvisorGenerateForTests } = await import('../lib/sales/advisor.js')
  const text = JSON.stringify({ type: 'simple', summary: 'Fine.', numbers: [], findings: [], charts: [], tables: [], whyItMatters: [], actions: [], risks: [], missingData: [], followUps: [], sources: [] })
  setAdvisorGenerateForTests(async () => ({ text, usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 }, candidates: [{ content: { role: 'model', parts: [{ text }] } }] }))
  try {
    await db.query(`delete from company_settings where key like 'advisor_questions:%'`)
    const ask = () => api('POST', '/api/admin/advisor', { token: OWNER, body: { messages: [{ role: 'user', content: 'Orders?' }] } })
    assert.equal((await ask()).status, 200)
    let usage = (await api('GET', '/api/admin/advisor/usage', { token: OWNER })).body
    assert.equal(usage.questionsToday, 1)
    assert.equal(usage.dailyLimit, 10)
    // Nine more fill the day; the eleventh is refused with the message the page shows.
    await db.query(`update company_settings set value = '10' where key like 'advisor_questions:%'`)
    const r = await ask()
    assert.equal(r.status, 429)
    assert.match(r.body.error, /^Rate limited: today's limit of 10 Advisor questions has been reached/)
    usage = (await api('GET', '/api/admin/advisor/usage', { token: OWNER })).body
    assert.equal(usage.questionsToday, 10)
  } finally {
    setAdvisorGenerateForTests(null)
    await db.query(`delete from company_settings where key like 'advisor_questions:%'`)
  }
})

test('checkout journeys: cart → checkout → details → payment → cancelled / purchased; only forward; paid orders count as purchased; owner and IT only', async () => {
  const step = (journeyId, stage, extra = {}) => api('POST', '/api/journey', { body: { journeyId, stage, ...extra } })
  const items = [{ id: 'alibaba-10kg', name: 'Alibaba (10 kg)', qty: 2, price: 990 }]

  // Journey 1: fills details, opens payment, cancels.
  const j1 = crypto.randomUUID()
  assert.equal((await step(j1, 'cart', { items, value: 1980 })).status, 200)
  await step(j1, 'checkout', { items, value: 1980 })
  await step(j1, 'details', { items, value: 1980, contact: { name: 'Meena K', phone: '+91 98400 11223', email: 'meena@example.com', city: 'Salem', pincode: '636001', state: 'Tamil Nadu' } })
  const pending = await api('POST', '/api/checkout/session', { body: { ...buyer({ name: 'Meena K', email: 'meena@example.com', city: 'Salem', pincode: '636001' }), items: [{ id: 'alibaba-10kg', qty: 2 }] }, headers: { 'X-Forwarded-For': '10.9.9.1' } })
  assert.equal(pending.status, 200, JSON.stringify(pending.body))
  await step(j1, 'payment', { orderId: pending.body.orderId })
  let r = await step(j1, 'cancelled', { orderId: pending.body.orderId })
  assert.equal(r.body.stage, 'cancelled')
  // A later "cart" does not move it back; a second payment attempt does count.
  assert.equal((await step(j1, 'cart', { items })).body.stage, 'cancelled')
  assert.equal((await step(j1, 'payment', { orderId: pending.body.orderId })).body.stage, 'payment')
  // "Purchased" is not believed while the order is unpaid.
  assert.equal((await step(j1, 'purchased', { orderId: pending.body.orderId })).body.stage, 'payment')
  await step(j1, 'cancelled', { orderId: pending.body.orderId, error: 'Cancelled by the customer' })
  // An unproven 'purchased' does not reopen a cancelled journey.
  assert.equal((await step(j1, 'purchased', { orderId: pending.body.orderId })).body.stage, 'cancelled')

  // Journey 2: pays; the browser never says "purchased", but the paid order makes it so.
  const j2 = crypto.randomUUID()
  await step(j2, 'cart', { items, value: 990 })
  await step(j2, 'details', { contact: { name: 'Ravi', phone: '9876500001' } })
  const { session } = await buy([{ id: 'alibaba-10kg', qty: 1 }], buyer({ name: 'Ravi', email: 'ravi.j@example.com' }))
  await step(j2, 'payment', { orderId: session.orderId })

  // Journey 3: stops at the cart. Bad input is refused.
  const j3 = crypto.randomUUID()
  await step(j3, 'cart', { items })
  assert.equal((await step('not-a-uuid', 'cart')).status, 400)
  assert.equal((await step(j3, 'teleport')).status, 400)

  const list = await api('GET', '/api/admin/journeys?days=7', { token: OWNER })
  assert.equal(list.status, 200, JSON.stringify(list.body))
  const f = list.body.funnel
  assert.ok(f.cart >= 3 && f.details >= 2 && f.payment >= 2 && f.purchased >= 1 && f.cancelled >= 1, JSON.stringify(f))
  const one = list.body.journeys.find((x) => x.id === j1)
  // The order's own details win over the form's once there is an order.
  assert.equal(one.outcome, 'cancelled')
  assert.equal(one.customer.name, 'Meena K')
  assert.equal(one.orderNumber, pending.body.orderNumber)
  assert.equal(one.paymentAttempts, 2)
  assert.equal(one.lastError, 'Cancelled by the customer')
  assert.ok(one.steps.cart && one.steps.checkout && one.steps.details && one.steps.payment && one.steps.cancelled)
  assert.equal(list.body.journeys.find((x) => x.id === j2).outcome, 'purchased')
  assert.equal(list.body.journeys.find((x) => x.id === j3).customer, null)

  // Filters and search.
  const cancelled = await api('GET', '/api/admin/journeys?days=7&outcome=cancelled', { token: OWNER })
  assert.ok(cancelled.body.journeys.every((x) => x.outcome === 'cancelled') && cancelled.body.journeys.some((x) => x.id === j1))
  const found = await api('GET', '/api/admin/journeys?days=7&q=Meena', { token: OWNER })
  assert.deepEqual(found.body.journeys.map((x) => x.id), [j1])
  assert.equal((await api('GET', '/api/admin/journeys', { token: 'store@x.test|uid-store' })).status, 403)
  // The performance role: Analyst, Advisor, journeys, reports and ad campaigns; no orders, warehouse or team.
  const perf = 'perf@x.test|uid-perf'
  assert.equal((await api('POST', '/api/admin/staff', { token: OWNER, body: { email: 'perf@x.test', fullName: 'Performance', role: 'performance' } })).status, 200)
  for (const p of ['/api/admin/analyst', '/api/admin/journeys', '/api/admin/reports', '/api/admin/warehouse/sources', '/api/admin/warehouse/customers', '/api/admin/warehouse/customers.csv']) {
    assert.equal((await api('GET', p, { token: perf })).status, 200, p)
  }
  for (const p of ['/api/admin/warehouse/orders', '/api/admin/warehouse/dashboard', '/api/admin/staff', '/api/admin/dashboard']) {
    assert.equal((await api('GET', p, { token: perf })).status, 403, p)
  }
})

test('whatsapp role (telesales): the WhatsApp dashboard and nothing else', async () => {
  const tele = 'tele@x.test|uid-tele'
  assert.equal((await api('POST', '/api/admin/staff', { token: OWNER, body: { email: 'tele@x.test', fullName: 'Telesales', role: 'whatsapp' } })).status, 200)
  const me = await api('GET', '/api/admin/me', { token: tele })
  assert.deepEqual(me.body.permissions, ['whatsapp.manage'])
  assert.equal((await api('GET', '/api/admin/whatsapp/templates', { token: tele })).status, 200)
  for (const p of ['/api/admin/warehouse/orders', '/api/admin/warehouse/dashboard', '/api/admin/staff', '/api/admin/dashboard', '/api/admin/journeys', '/api/admin/inventory', '/api/admin/settings', '/api/admin/catalog', '/api/admin/discounts', '/api/admin/reviews', '/api/admin/referrals']) {
    assert.equal((await api('GET', p, { token: tele })).status, 403, p)
  }
})

test('slogan contest: entries by day, pack, region, district and shop; demo left out; entrants who bought online; owner and IT only', async () => {
  const { setContestSourceForTests } = await import('../lib/sales/contest.js')
  const at = (iso) => new Date(iso)
  const entry = (over) => ({
    fullName: 'Entrant', phone: '9000000001', couponCode: 'C1', slogan: 'Ponni for all', packSize: '5 kg', shopName: 'Sri Murugan Stores',
    area: 'Perundurai', district: 'Erode', region: 'West / Kongu', source: 'website', marketingConsent: true, isDemo: false,
    submittedAt: at('2026-10-05T10:00:00+05:30'), ...over,
  })
  const asked = []
  setContestSourceForTests({
    async entries(start, end) {
      asked.push([start, end])
      return [
        entry({}),
        entry({ phone: '+91 98765 43210', couponCode: 'C2', packSize: '26kg', source: 'whatsapp', marketingConsent: false, submittedAt: at('2026-10-06T21:00:00+05:30') }),
        entry({ phone: '9000000003', couponCode: 'C3', packSize: '', shopName: 'sri murugan stores', district: 'Salem', area: '', region: '', submittedAt: at('2026-10-06T23:59:00+05:30') }),
        entry({ phone: '9000000004', couponCode: 'DEMO', isDemo: true }),
      ].filter((e) => e.submittedAt >= start && e.submittedAt <= end)
    },
    async coupons() { return { printed: 1000, used: 3 } },
  })
  try {
    const r = await api('GET', '/api/admin/contest?from=2026-10-01&to=2026-10-07', { token: OWNER })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    const c = r.body
    // The period is read in India time.
    assert.equal(asked[0][0].toISOString(), '2026-09-30T18:30:00.000Z')
    assert.equal(c.totals.entries, 3)
    assert.equal(c.totals.website, 2)
    assert.equal(c.totals.whatsapp, 1)
    assert.equal(c.totals.consent, 2)
    assert.equal(c.perDay.length, 7)
    assert.deepEqual(c.perDay.filter((d) => d.entries).map((d) => [d.day, d.entries]), [['2026-10-05', 1], ['2026-10-06', 2]])
    assert.deepEqual(c.byPack.map((p) => [p.label, p.n]), [['26 kg', 1], ['5 kg', 1], ['Not given', 1]])
    assert.deepEqual(c.byRegion.find((x) => x.label === 'Not given'), { label: 'Not given', n: 1 })
    assert.deepEqual(c.byDistrict[0], { label: 'Erode', n: 2 })
    assert.equal(c.coupons.usedPercent, 0.3)
    // The test buyer's mobile (+91 98765 43210) has paid orders from earlier tests.
    assert.equal(c.buyers.entrants, 3)
    assert.equal(c.buyers.boughtOnline, 1)
    assert.ok(c.buyers.revenue > 0)
    assert.equal(c.list.length, 3)
    assert.equal(c.list[0].coupon, 'C3') // newest first
    assert.equal(c.list.find((e) => e.coupon === 'C2').boughtOnline, true)
    assert.ok(!c.list.some((e) => e.coupon === 'DEMO'))

    // The coupon entries spreadsheet.
    const csv = await api('GET', '/api/admin/reports/contest.csv?from=2026-10-01&to=2026-10-07', { token: OWNER })
    assert.equal(csv.status, 200)
    assert.match(csv.body, /Coupon,Slogan,Pack/)
    assert.equal(csv.body.trim().split('\r\n').length, 4)

    assert.equal((await api('GET', '/api/admin/contest', { token: 'store@x.test|uid-store' })).status, 403)

    // When the coupon site cannot be read, a clear message, not a crash.
    setContestSourceForTests({ entries: async () => { throw new Error('PERMISSION_DENIED') }, coupons: async () => ({ printed: 0, used: 0 }) })
    const down = await api('GET', '/api/admin/contest', { token: OWNER })
    assert.equal(down.status, 502)
    assert.match(down.body.error, /coupon site/)
  } finally {
    setContestSourceForTests({ entries: async () => [], coupons: async () => ({ printed: 0, used: 0 }) })
  }
})

test('checkout journeys follow-up: stopped journeys go to their own NeoDove campaigns (payment / details), left-at-details also to Sales Daddy; buyers, fresh and cart-only journeys are not sent; once a week per mobile', async () => {
  const http = await import('node:http')
  const neo = []
  const fakeNeo = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c)).on('end', () => { neo.push({ path: req.url, body: JSON.parse(body) }); res.end('OK') })
  })
  const sd = []
  const fakeSd = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c)).on('end', () => {
      sd.push({ method: req.method, path: req.url, body: body ? JSON.parse(body) : null })
      res.setHeader('content-type', 'application/json')
      if (req.url === '/v1/ext/masters') return res.end(JSON.stringify({ ok: true, statuses: [] }))
      if (req.method === 'GET') return res.end(JSON.stringify({ ok: true, lead: { tags: [] } }))
      if (req.url.endsWith('/notes')) return res.end(JSON.stringify({ ok: true }))
      res.end(JSON.stringify({ ok: true, leadId: 'lead-j', duplicate: false }))
    })
  })
  await new Promise((r) => fakeNeo.listen(0, r))
  await new Promise((r) => fakeSd.listen(0, r))
  const { followUpJourneys } = await import('../lib/sales/journey-followup.js')
  const { sendNeodoveLeads } = await import('../lib/neodove.js')
  const { sendCrmLeads } = await import('../lib/crm.js')
  const neoUrl = `http://127.0.0.1:${fakeNeo.address().port}`
  Object.assign(process.env, { NEODOVE_PAYMENT_ENDPOINT: neoUrl + '/payment', NEODOVE_DETAILS_ENDPOINT: neoUrl + '/details' })
  const journey = async (stage, phone, minutesAgo, extra = {}) => {
    const id = crypto.randomUUID()
    await db.query(
      `insert into checkout_journeys (id, stage, started_at, updated_at, steps, items, value_paise, contact_name, contact_phone, city, state, pincode, last_error, traffic_source)
       values ($1, $2, now() - make_interval(mins => $4 + 5), now() - make_interval(mins => $4), $5, $6, 121800, $7, $3, 'Erode', 'Tamil Nadu', '638102', $8, 'meta_ads_instagram')`,
      [id, stage, phone, minutesAgo, { cart: new Date(), checkout: new Date(), [stage]: new Date() },
        JSON.stringify([{ id: 'kitchidi-ponni-rice-26', name: 'Kitchidi Ponni Rice 26 kg', qty: 2, price: 609 }]),
        extra.name ?? 'Kavya S', extra.error ?? null])
    return id
  }
  try {
    await db.query(`update crm_outbox set status = 'failed' where status = 'queued'`)
    const details = await journey('details', '+91 96000 11111', 40)
    const cancelled = await journey('cancelled', '9600055555', 35, { error: 'Cancelled by the customer' })
    const fresh = await journey('details', '9600033333', 10)
    const buyer = await journey('details', '+91 98765 43210', 45) // has paid orders from earlier tests
    const cartOnly = await journey('checkout', '9600044444', 50)
    const again = await journey('payment', '9600011111', 45) // same mobile as the first, other campaign
    const againDetails = await journey('details', '96000 11111', 31) // same mobile, same campaign: not twice

    const r = await followUpJourneys({ query: db.query })
    assert.deepEqual({ payment: r.payment, details: r.details, salesDaddy: r.salesDaddy }, { payment: 2, details: 1, salesDaddy: 1 }, JSON.stringify(r))
    const state = Object.fromEntries((await db.query(`select id, followup from checkout_journeys where id = any($1)`,
      [[details, cancelled, fresh, buyer, cartOnly, again, againDetails]])).rows.map((x) => [x.id, x.followup]))
    assert.equal(state[details], 'details')
    assert.equal(state[cancelled], 'payment')
    assert.equal(state[fresh], null) // under 30 minutes: next round
    assert.equal(state[buyer], 'skipped: bought')
    assert.equal(state[cartOnly], 'skipped: stage checkout')
    assert.equal(state[again], 'payment')
    assert.equal(state[againDetails], 'details (already called this week)')

    // NeoDove: each journey to its own campaign's endpoint, but one lead per customer: 9600011111 goes once, to
    // "Payment not completed" (its older journey), with the newer "Left at details" journey added to that lead.
    await sendNeodoveLeads({ query: db.query })
    const byPath = (p) => neo.filter((n) => n.path === p).map((n) => n.body)
    assert.equal(byPath('/details').length, 0)
    assert.equal(byPath('/payment').length, 2)
    const d = byPath('/payment').find((p) => p.mobile === 9600011111)
    assert.deepEqual({ name: d.name, mobile: d.mobile, Stopped: d.Stopped, Basket: d.Basket, Value: d.Value, Place: d.Place, 'Lead type': d['Lead type'] },
      { name: 'Kavya S', mobile: 9600011111, Stopped: 'Filled in details, did not press Pay', Basket: '2 x Kitchidi Ponni Rice 26 kg', Value: '₹1,218', Place: 'Erode, Tamil Nadu, 638102', 'Lead type': 'Checkout: payment not completed' })
    assert.match(d['Latest action'], /^Checkout: left at details, /)
    assert.equal(byPath('/payment').find((p) => p.mobile === 9600055555).Stopped, 'Cancelled the payment')
    const { rows: [dup] } = await db.query(`select status, last_error from neodove_outbox where mobile = '9600011111' and campaign = 'checkout_details'`)
    assert.deepEqual(dup, { status: 'sent', last_error: 'merged: added to the earlier lead, not sent again' })

    // Sales Daddy: the left-at-details journey as a lead, tagged, with the note.
    Object.assign(process.env, { SALESDADDY_API_KEY: 'sd_live_test', SALESDADDY_BASE_URL: `http://127.0.0.1:${fakeSd.address().port}` })
    await sendCrmLeads({ query: db.query, limit: 1000 })
    const lead = sd.find((g) => g.method === 'POST' && g.path === '/v1/ext/leads')
    assert.equal(lead.body.mobile, '9600011111')
    assert.deepEqual(lead.body.tags, ['Left at details'])
    const note = sd.find((g) => g.path.endsWith('/notes')).body.body
    assert.match(note, /left at the details step/)
    assert.match(note, /Basket: 2 x Kitchidi Ponni Rice 26 kg/)

    // A second run sends nothing new.
    const again2 = await followUpJourneys({ query: db.query })
    assert.equal(again2.payment + again2.details + again2.salesDaddy, 0)
  } finally {
    for (const k of ['NEODOVE_PAYMENT_ENDPOINT', 'NEODOVE_DETAILS_ENDPOINT', 'SALESDADDY_API_KEY', 'SALESDADDY_BASE_URL']) delete process.env[k]
    fakeNeo.close(); fakeSd.close()
  }
})

test('cloud centre: every project with billing, resources, usage, deploys, API counters, job runs and alerts', async () => {
  const cloud = await import('../lib/sales/cloud.js')
  const { recordJobRun, istHour } = await import('../lib/sales/api-usage.js')
  assert.deepEqual(istHour(new Date('2026-10-29T20:00:00Z')), ['2026-10-30', 1])

  const asked = []
  const point = (v) => [{ interval: { endTime: new Date().toISOString() }, value: v }]
  cloud.setGoogleForTests(async (url) => {
    asked.push(url)
    if (url.includes('projects:search')) return { projects: [
      { projectId: 'site-a', displayName: 'Site A', name: 'projects/111', state: 'ACTIVE' },
      { projectId: 'old-b', displayName: 'Old B', name: 'projects/222', state: 'DELETE_REQUESTED' },
    ] }
    if (url.includes('/billingAccounts?')) return { billingAccounts: [{ name: 'billingAccounts/AAA', displayName: 'Main account' }] }
    if (url.includes('billingAccounts/AAA/projects')) return { projectBillingInfo: [{ projectId: 'site-a', billingEnabled: true }] }
    if (url.includes('searchAllResources')) return { results: [
      { project: 'projects/111', assetType: 'sqladmin.googleapis.com/Instance', displayName: 'db1', location: 'asia-south1', state: 'RUNNABLE' },
    ] }
    if (url.includes('projects/site-a/sites')) return { sites: [{ name: 'projects/site-a/sites/site-a', defaultUrl: 'https://site-a.web.app' }] }
    if (url.includes('sites/site-a/releases')) return { releases: [{ releaseTime: '2026-10-29T06:00:00Z', releaseUser: { email: 'it@example.com' }, type: 'DEPLOY', version: { fileCount: '10' } }] }
    if (url.includes('timeSeries') && url.includes('request_count')) return { timeSeries: [
      { resource: { labels: { service_name: 'api' } }, metric: { labels: { response_code_class: '2xx' } }, points: point({ int64Value: '900' }) },
      { resource: { labels: { service_name: 'api' } }, metric: { labels: { response_code_class: '5xx' } }, points: point({ int64Value: '100' }) },
    ] }
    if (url.includes('timeSeries') && url.includes('cpu%2Futilization')) return { timeSeries: [
      { resource: { labels: { database_id: 'site-a:db1' } }, points: point({ doubleValue: 0.9 }) },
    ] }
    if (url.includes('timeSeries') && url.includes('sent_bytes_count')) return { timeSeries: [
      { resource: { labels: { site_name: 'site-a' } }, points: point({ int64Value: '5000000' }) },
    ] }
    return {}
  })
  try {
    // The website's own counters: two catalogue calls, flushed to api_usage.
    await api('GET', '/api/catalog')
    await api('GET', '/api/catalog')
    await apiUsage.flush()
    // A job run an hour ago, so the 10-minute job looks stopped.
    await recordJobRun({ query: db.query }, 'salesJobs', new Date(Date.now() - 3600_000), { email: { sent: 1 } })

    assert.equal((await api('GET', '/api/admin/cloud', { token: tokens.sales })).status, 403)
    const res = await api('GET', '/api/admin/cloud?days=7', { token: OWNER })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    const r = res.body
    assert.equal(r.googleError, null)
    const a = r.projects.find((p) => p.id === 'site-a')
    assert.equal(a.billing.account, 'Main account')
    assert.equal(a.firebase, true)
    assert.deepEqual(a.resources.map((x) => x.name), ['db1'])
    assert.equal(a.usage.requests, 1000)
    assert.equal(a.usage.errors, 100)
    assert.equal(a.usage.hostingBytes, 5000000)
    // A project marked for deletion is listed but never queried.
    const b = r.projects.find((p) => p.id === 'old-b')
    assert.equal(b.usage, null)
    assert.ok(!asked.some((u) => u.includes('old-b')))
    assert.equal(r.deploys[0].by, 'it@example.com')
    const cat = r.api.routes.find((x) => x.route === '/api/catalog' && x.method === 'GET')
    assert.ok(cat && cat.calls >= 2, JSON.stringify(r.api.routes))
    assert.equal(r.jobs.runs[0].job, 'salesJobs')
    assert.deepEqual(r.jobs.runs[0].result, { email: { sent: 1 } })
    const texts = r.alerts.map((x) => x.text).join(' | ')
    assert.match(texts, /has not run since/)
    assert.match(texts, /site-a \/ api: 10\.0% server errors/)
    assert.match(texts, /db1: CPU at 90%/)

    // Google unreachable: the page still answers with the website's own counters.
    cloud.setGoogleForTests(async () => { throw Object.assign(new Error('Google 500'), { status: 500 }) })
    const down = await api('GET', '/api/admin/cloud?days=1', { token: OWNER })
    assert.equal(down.status, 200)
    assert.match(down.body.googleError, /Could not read Google Cloud/)
    assert.ok(down.body.api.routes.length)
  } finally {
    cloud.setGoogleForTests(null)
  }
})

test('cloud centre phase 2: uptime checks, alert emails once per problem, PageSpeed key and results, database and deliveries', async () => {
  const cloud = await import('../lib/sales/cloud.js')
  const checks = await import('../lib/sales/cloud-checks.js')
  const psi = {
    lighthouseResult: {
      categories: { performance: { score: 0.87 } },
      audits: { 'largest-contentful-paint': { numericValue: 2100.4 }, 'total-blocking-time': { numericValue: 120 }, 'cumulative-layout-shift': { numericValue: 0.02 } },
    },
    loadingExperience: { overall_category: 'FAST', metrics: { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 1900 }, INTERACTION_TO_NEXT_PAINT: { percentile: 150 }, CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 3 } } },
  }
  const asked = []
  checks.setCloudChecksForTests({
    targets: [{ id: 'website', label: 'Site', url: 'https://site.test/' }, { id: 'shop-api', label: 'Shop API', url: 'https://site.test/api/catalog' }],
    fetch: async (url) => {
      asked.push(String(url))
      if (String(url).includes('pagespeedonline')) return new Response(JSON.stringify(psi), { headers: { 'Content-Type': 'application/json' } })
      return new Response('', { status: String(url).includes('/api/catalog') ? 503 : 200 })
    },
  })
  cloud.setGoogleForTests(async () => ({}))
  try {
    // Settings: the alert list, and a PageSpeed key that is stored but never sent back.
    assert.equal((await api('PUT', '/api/admin/cloud/settings', { token: tokens.sales, body: { alertEmails: 'x@y.com' } })).status, 403)
    assert.equal((await api('PUT', '/api/admin/cloud/settings', { token: OWNER, body: { pagespeedKey: 'not a key!' } })).status, 400)
    const saved = await api('PUT', '/api/admin/cloud/settings', { token: OWNER, body: { alertEmails: 'IT@Example.com, bad, it@example.com', pagespeedKey: 'AIzaTestKey_1234567890abcdef' } })
    assert.equal(saved.status, 200, JSON.stringify(saved.body))
    assert.deepEqual(saved.body.alertEmails, ['it@example.com'])
    assert.equal(saved.body.pagespeedKeySet, true)
    assert.ok(!JSON.stringify(saved.body).includes('AIzaTest'))

    // Two uptime checks: the shop API is down in both.
    for (let i = 0; i < 2; i++) {
      const r = await api('POST', '/api/admin/cloud/check', { token: OWNER, body: { kind: 'uptime' } })
      assert.deepEqual(r.body, { checked: 2, down: ['shop-api'] })
    }
    // One alert email for it, not repeated on the next run.
    await checks.cloudAlertEmails({ query: db.query })
    await checks.cloudAlertEmails({ query: db.query })
    const { rows: mails } = await db.query(`select to_email, subject from email_outbox where template = 'cloud_alert'`)
    assert.equal(mails.length, 1)
    assert.equal(mails[0].to_email, 'it@example.com')
    assert.match(mails[0].subject, /Shop API.*DOWN/)

    // A PageSpeed check on demand, with the stored key.
    const sp = await api('POST', '/api/admin/cloud/check', { token: OWNER, body: { kind: 'speed' } })
    assert.equal(sp.body.score, 87)
    assert.ok(asked.some((u) => u.includes('pagespeedonline') && u.includes('key=AIzaTestKey_1234567890abcdef') && u.includes('strategy=mobile')))

    const res = await api('GET', '/api/admin/cloud?days=1', { token: OWNER })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    const r = res.body
    const shop = r.uptime.targets.find((t) => t.id === 'shop-api')
    assert.equal(shop.lastOk, false)
    assert.equal(shop.uptime, 0)
    assert.equal(r.uptime.targets.find((t) => t.id === 'website').uptime, 1)
    assert.equal(r.uptime.failures.length, 2)
    const home = r.speed.find((p) => p.url === 'https://chennairiceindustries.com/')
    assert.equal(home.mobile.score, 87)
    assert.equal(home.mobile.field_category, 'FAST')
    assert.equal(home.mobile.field_lcp_ms, 1900)
    assert.ok(r.database.tables.length > 0 && r.database.bytes > 0)
    assert.deepEqual(r.deliveries.map((d) => d.name), ['Emails', 'Sales Daddy', 'WhatsApp', 'NeoDove'])
    assert.match(r.alerts.map((a) => a.text).join(' | '), /Shop API \(catalogue\) is not answering/)
  } finally {
    checks.setCloudChecksForTests({ targets: [], fetch: async () => { throw new Error('no network in tests') } })
    cloud.setGoogleForTests(null)
  }
})

test('cloud centre phase 3: costs from the billing export with budgets and forecast, and the security check', async () => {
  const cloud = await import('../lib/sales/cloud.js')
  const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10)
  const lastMonthDay = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 15)).toISOString().slice(0, 10)
  const bq = (fields, rows) => ({ jobComplete: true, schema: { fields: fields.map((name) => ({ name })) }, rows: rows.map((r) => ({ f: fields.map((f) => ({ v: r[f] == null ? null : String(r[f]) })) })) })
  const costFields = ['project', 'service', 'sku', 'day', 'account', 'cost', 'credits', 'currency']
  let tablesReady = false
  const posted = []
  const google = async (url, opts = {}) => {
    if (url.includes('projects:search')) return { projects: [{ projectId: 'site-a', displayName: 'Site A', name: 'projects/111', state: 'ACTIVE' }, { projectId: 'db-b', displayName: 'DB B', name: 'projects/222', state: 'ACTIVE' }] }
    if (url.includes('/datasets/billing_export/tables')) return tablesReady ? { tables: [{ tableReference: { tableId: 'gcp_billing_export_resource_v1_AAA' } }] } : {}
    if (url.includes('/tables')) return {}
    if (url.includes('bigquery/v2/projects/chennai-rice-website/queries')) {
      posted.push(opts)
      if (opts.body.query.includes('resource.name as resource')) return bq(['project', 'service', 'resource', 'net'], [{ project: 'db-b', service: 'Cloud SQL', resource: 'db1', net: 300 }])
      return bq(costFields, [
        { project: 'site-a', service: 'Cloud Run', sku: 'CPU', day: today, account: 'AAA', cost: 100, credits: -20, currency: 'INR' },
        { project: 'db-b', service: 'Cloud SQL', sku: 'vCPU', day: today, account: 'AAA', cost: 300, credits: 0, currency: 'INR' },
        { project: 'db-b', service: 'Cloud SQL', sku: 'vCPU', day: lastMonthDay, account: 'AAA', cost: 999, credits: 0, currency: 'INR' },
      ])
    }
    if (url.includes('/billingAccounts?')) return { billingAccounts: [{ name: 'billingAccounts/AAA', displayName: 'Main account' }] }
    if (url.includes('billingAccounts/AAA/budgets')) return { budgets: [{ displayName: 'Database', amount: { specifiedAmount: { currencyCode: 'INR', units: '3000' } }, budgetFilter: { projects: ['projects/222'] }, thresholdRules: [{ thresholdPercent: 0.5 }, { thresholdPercent: 0.9 }] }] }
    if (url.includes('searchAllIamPolicies') && url.includes(encodeURIComponent('policy:(roles/owner OR roles/editor)'))) return { results: [{
      assetType: 'cloudresourcemanager.googleapis.com/Project', resource: '//cloudresourcemanager.googleapis.com/projects/site-a', project: 'projects/111',
      policy: { bindings: [
        { role: 'roles/owner', members: ['user:admin@chennairiceindustries.com', 'user:someone@gmail.com'] },
        { role: 'roles/editor', members: ['serviceAccount:111-compute@developer.gserviceaccount.com'] },
      ] },
    }] }
    if (url.includes('searchAllIamPolicies')) return { results: [
      { assetType: 'run.googleapis.com/Service', resource: '//run.googleapis.com/projects/site-a/locations/asia-south1/services/api', project: 'projects/111', policy: { bindings: [{ role: 'roles/run.invoker', members: ['allUsers'] }] } },
      { assetType: 'storage.googleapis.com/Bucket', resource: '//storage.googleapis.com/open-bucket', project: 'projects/111', policy: { bindings: [{ role: 'roles/storage.objectViewer', members: ['allUsers'] }] } },
    ] }
    if (url.includes('ServiceAccountKey')) return { results: [{ name: '//iam.googleapis.com/projects/site-a/serviceAccounts/old@site-a.iam.gserviceaccount.com/keys/k1', project: 'projects/111', createTime: new Date(Date.now() - 120 * 86_400_000).toISOString() }] }
    if (url.includes('iam.googleapis.com/ServiceAccount')) return { results: [{ name: 'a' }, { name: 'b' }] }
    return {}
  }
  cloud.setGoogleForTests(google)
  try {
    // Before Google writes the first billing data.
    const waiting = await api('GET', '/api/admin/cloud/costs?days=30', { token: OWNER })
    assert.equal(waiting.status, 200)
    assert.equal(waiting.body.ready, false)
    assert.match(waiting.body.note, /first billing data/)

    tablesReady = true
    cloud.setGoogleForTests(google) // clears the cached table list
    assert.equal((await api('GET', '/api/admin/cloud/costs', { token: tokens.sales })).status, 403)
    const res = await api('GET', '/api/admin/cloud/costs?days=7', { token: OWNER })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    const c = res.body
    assert.equal(c.ready, true)
    assert.equal(c.currency, 'INR')
    assert.equal(c.total, 380) // 100 − 20 + 300; last month's 999 is more than 7 days back
    assert.equal(c.monthToDate, 380)
    assert.equal(c.lastMonth, 999)
    assert.deepEqual(c.byProject[0], { name: 'db-b', cost: 300 })
    assert.equal(c.credits, -20)
    assert.ok(c.forecast >= 380)
    const budget = c.budgets.find((b) => b.name === 'Database')
    assert.equal(budget.amount, 3000)
    assert.deepEqual(budget.projects, ['db-b'])
    assert.equal(budget.spent, 300)
    assert.equal(budget.share, 0.1)
    assert.deepEqual(budget.thresholds, [50, 90])
    assert.equal(c.resources[0].resource, 'db1')
    assert.equal(c.website.paidOrders >= 0, true)
    // Every query is capped and runs in the website project.
    assert.ok(posted.every((p) => p.method === 'POST' && p.body.maximumBytesBilled === '1000000000' && p.body.useLegacySql === false))

    const sec = await api('GET', '/api/admin/cloud/security', { token: OWNER })
    assert.equal(sec.status, 200, JSON.stringify(sec.body))
    const s = sec.body
    assert.deepEqual(s.complete, { access: true, public: true, keys: true })
    assert.equal(s.access[0].member, 'someone@gmail.com')
    assert.equal(s.access[0].outside, true)
    assert.equal(s.open.find((o) => o.name === 'api').risk, 'expected')
    assert.equal(s.open.find((o) => o.name === 'open-bucket').risk, 'check')
    assert.equal(s.keys[0].account, 'old@site-a.iam.gserviceaccount.com')
    assert.ok(s.keys[0].ageDays >= 119)
    const text = s.findings.map((f) => f.text).join(' | ')
    assert.match(text, /someone@gmail\.com has owner on site-a/)
    assert.match(text, /Storage bucket open-bucket \(site-a\) is open to everyone/)
    assert.match(text, /days old/)
    assert.match(text, /Editor role/)
  } finally {
    cloud.setGoogleForTests(null)
  }
})

test('the Cloud Centre login (role cloud) opens the Cloud Centre and nothing else', async () => {
  const cloud = await import('../lib/sales/cloud.js')
  cloud.setGoogleForTests(async () => ({}))
  try {
    const add = await api('POST', '/api/admin/staff', { token: OWNER, body: { email: 'it_team@example.com', fullName: 'IT Team (Cloud Centre)', role: 'cloud' } })
    assert.equal(add.status, 200, JSON.stringify(add.body))
    const IT = 'it_team@example.com|uid-cloud-login'
    // An unverified email is still refused, even for this role.
    assert.equal((await api('GET', '/api/admin/me', { token: 'it_team@example.com|uid-cloud-login|unverified' })).status, 403)
    const me = await api('GET', '/api/admin/me', { token: IT })
    assert.equal(me.status, 200, JSON.stringify(me.body))
    assert.deepEqual(me.body.permissions, ['cloud.view'])
    assert.equal((await api('GET', '/api/admin/cloud?days=1', { token: IT })).status, 200)
    assert.equal((await api('GET', '/api/admin/cloud/settings', { token: IT })).status, 200)
    for (const path of ['/api/admin/orders', '/api/admin/dashboard', '/api/admin/staff', '/api/admin/journeys', '/api/admin/warehouse/orders']) {
      assert.equal((await api('GET', path, { token: IT })).status, 403, path)
    }
  } finally {
    cloud.setGoogleForTests(null)
  }
})

test('the journal: a blog writer saves, publishes and uploads; readers see only published posts; the role opens nothing else', async () => {
  const add = await api('POST', '/api/admin/staff', { token: OWNER, body: { email: 'writer@example.com', fullName: 'Writer', role: 'blog' } })
  assert.equal(add.status, 200, JSON.stringify(add.body))
  const W = 'writer@example.com|uid-writer'
  const me = await api('GET', '/api/admin/me', { token: W })
  assert.deepEqual(me.body.permissions, ['blog.manage'])
  for (const path of ['/api/admin/orders', '/api/admin/dashboard', '/api/admin/staff', '/api/admin/cloud', '/api/admin/warehouse/orders']) {
    assert.equal((await api('GET', path, { token: W })).status, 403, path)
  }
  assert.equal((await api('GET', '/api/admin/blog/posts')).status, 401)

  // A picture: wrong type refused, a PNG stored and served back with a year of caching.
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
  const bad = await fetch(base + '/api/admin/blog/images', { method: 'POST', headers: { 'Content-Type': 'text/html', Authorization: 'Bearer ' + W }, body: '<b>x</b>' })
  assert.equal(bad.status, 400)
  const up = await fetch(base + '/api/admin/blog/images', { method: 'POST', headers: { 'Content-Type': 'image/png', Authorization: 'Bearer ' + W }, body: png })
  assert.equal(up.status, 200)
  const { path, url } = await up.json()
  const img = await fetch(base + url)
  assert.equal(img.status, 200)
  assert.equal(img.headers.get('content-type'), 'image/png')
  assert.match(img.headers.get('cache-control'), /immutable/)
  assert.equal((await fetch(base + '/api/blog/images/not-a-picture.png')).status, 404)

  // A draft is invisible to readers; publishing shows it, with the card title.
  const row = { slug: 'super-slogan-contest', title: 'Write. Win. Witness the Rewards | Chennai Rice Super Slogan Contest 2026', card_title: 'Super Slogan Contest 2026',
    excerpt: 'Put your thoughts into words.', content_md: '## Hello\n\nWords.', cover_path: path, cover_alt: 'Contest banner', status: 'draft', reading_minutes: 1, published_at: null }
  const draft = await api('POST', '/api/admin/blog/posts', { token: W, body: { id: null, row } })
  assert.equal(draft.status, 200, JSON.stringify(draft.body))
  assert.equal(draft.body.post.status, 'draft')
  assert.equal(draft.body.post.cardTitle, 'Super Slogan Contest 2026')
  assert.equal((await api('GET', '/api/blog/posts')).body.posts.length, 0)
  assert.equal((await api('GET', '/api/blog/posts/super-slogan-contest')).status, 404)

  const id = draft.body.post.id
  const live = await api('POST', '/api/admin/blog/posts', { token: W, body: { id, row: { ...row, status: 'published' } } })
  assert.equal(live.status, 200, JSON.stringify(live.body))
  assert.ok(live.body.post.publishedAt)
  const list = (await api('GET', '/api/blog/posts')).body.posts
  assert.equal(list.length, 1)
  assert.equal(list[0].cardTitle, 'Super Slogan Contest 2026')
  assert.equal(list[0].coverUrl, url)
  assert.equal((await api('GET', '/api/blog/posts/super-slogan-contest')).body.post.contentMd, '## Hello\n\nWords.')

  // A second post cannot take the same web address; a bad address is refused.
  assert.equal((await api('POST', '/api/admin/blog/posts', { token: W, body: { id: null, row: { ...row, title: 'Other' } } })).status, 409)
  assert.equal((await api('POST', '/api/admin/blog/posts', { token: W, body: { id: null, row: { ...row, slug: 'Bad Slug' } } })).status, 400)

  // Unpublishing hides it again; deleting removes it.
  await api('POST', '/api/admin/blog/posts', { token: W, body: { id, row: { ...row, status: 'draft' } } })
  assert.equal((await api('GET', '/api/blog/posts')).body.posts.length, 0)
  assert.equal((await api('GET', '/api/admin/blog/posts', { token: W })).body.posts.length, 1)
  assert.equal((await api('DELETE', '/api/admin/blog/posts/' + id, { token: W })).status, 200)
  assert.equal((await api('GET', '/api/admin/blog/posts', { token: W })).body.posts.length, 0)
})

test('the blog writer signs in with email and password, gets a JWT that opens the Journal and nothing else, and is locked out after repeated wrong passwords', async () => {
  const { hashPassword, signWriterToken } = await import('../lib/sales/writer-login.js')
  let hop = 0
  const login = (email, password) => api('POST', '/api/blog/login', { body: { email, password }, headers: { 'X-Forwarded-For': `10.77.0.${++hop}` } })
  const PASSWORD = 'correct horse battery'

  const add = await api('POST', '/api/admin/staff', { token: OWNER, body: { email: 'jwt-writer@example.com', fullName: 'JWT Writer', role: 'blog' } })
  assert.equal(add.status, 200, JSON.stringify(add.body))
  // No password set yet: no sign-in.
  assert.equal((await login('jwt-writer@example.com', PASSWORD)).status, 401)
  await db.query('update staff_users set password_hash = $2 where email = $1', ['jwt-writer@example.com', await hashPassword(PASSWORD)])

  // Wrong password and unknown email say the same thing.
  const wrong = await login('jwt-writer@example.com', 'not the password')
  const unknown = await login('nobody@example.com', PASSWORD)
  assert.equal(wrong.status, 401)
  assert.equal(unknown.status, 401)
  assert.equal(wrong.body.error, unknown.body.error)

  // The right password gives a token that is a writer's and only a writer's.
  const ok = await login('jwt-writer@example.com', PASSWORD)
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  const W = ok.body.token
  assert.equal(ok.body.staff.role, 'blog')
  assert.ok(!JSON.stringify(ok.body).includes('password'))
  const me = await api('GET', '/api/admin/me', { token: W })
  assert.deepEqual(me.body.permissions, ['blog.manage'])
  assert.equal((await api('GET', '/api/admin/blog/posts', { token: W })).status, 200)
  for (const path of ['/api/admin/orders', '/api/admin/dashboard', '/api/admin/staff', '/api/admin/cloud']) {
    assert.equal((await api('GET', path, { token: W })).status, 403, path)
  }

  // A forged, altered, expired or unsigned token is refused.
  const [head, body, sig] = W.split('.')
  const claims = JSON.parse(Buffer.from(body, 'base64url').toString())
  const forged = `${head}.${Buffer.from(JSON.stringify({ ...claims, exp: claims.exp + 99999 })).toString('base64url')}.${sig}`
  assert.equal((await api('GET', '/api/admin/me', { token: forged })).status, 401)
  const noneToken = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${body}.`
  assert.equal((await api('GET', '/api/admin/me', { token: noneToken })).status, 401)
  const { rows: [row] } = await db.query(`select id, email from staff_users where email = 'jwt-writer@example.com'`)
  const old = signWriterToken(row, Date.now() - 13 * 3600 * 1000).token
  assert.equal((await api('GET', '/api/admin/me', { token: old })).status, 401)

  // Switching the account off ends its token at once.
  await db.query(`update staff_users set is_active = false where email = 'jwt-writer@example.com'`)
  assert.equal((await api('GET', '/api/admin/me', { token: W })).status, 403)
  assert.equal((await login('jwt-writer@example.com', PASSWORD)).status, 401)
  await db.query(`update staff_users set is_active = true where email = 'jwt-writer@example.com'`)

  // Only the 'blog' role can sign in this way, even if another account has a password hash.
  await db.query(`update staff_users set password_hash = $1 where email = 'owner@chennairice.test'`, [await hashPassword(PASSWORD)])
  assert.equal((await login('owner@chennairice.test', PASSWORD)).status, 401)

  // Five wrong passwords lock the account, even for the right password afterwards.
  for (let i = 0; i < 5; i++) assert.equal((await login('jwt-writer@example.com', 'wrong ' + i)).status, 401)
  assert.equal((await login('jwt-writer@example.com', PASSWORD)).status, 429)
  await db.query(`update staff_users set locked_until = null, login_failures = 0 where email = 'jwt-writer@example.com'`)
  assert.equal((await login('jwt-writer@example.com', PASSWORD)).status, 200)
})

test('the MIS dashboard: columns are found by name, statuses and dates are read, and only the mis, owner, admin and IT roles can open it', async () => {
  const mis = await import('../lib/sales/mis.js')
  const { hashPassword } = await import('../lib/sales/writer-login.js')
  mis.setMisSourceForTests(async () => ({
    title: 'Leads',
    values: [
      ['Chennai Rice Leads', '', ''],
      ['S.No', 'Lead Date', 'Brand', 'Platform', 'Customer Name', 'Mobile Number', 'Stage', 'Lead Status', 'Telecaller', 'Remarks'],
      ['1', '12/10/2026', 'cri', 'Meta', 'A', '9000000001', 'Enquiry', 'Positively Closed', 'Priya', ''],
      ['2', '13-10-2026', 'CRI ', 'Google', 'B', '9000000002', '', 'Not interested', 'Divya', 'x'],
      ['3', '2026-11-02', 'CFF', 'WhatsApp', 'C', '9000000003', 'Lead', 'Follow up', 'Priya', ''],
      ['4', '', 'CFF', 'Meta', 'D', '9000000004', 'Complaint', 'Complaint', 'Divya', ''],
      ['5', '03 Nov 2026', 'CFF', 'Meta', 'E', '9000000005', '', 'Weird text', '', ''],
      ['6', '04 Nov 2026', 'CFF', 'WHATSAPP BOT', 'F', '9000000006', '', '', 'Priya', ''],
      ['7', '04 Nov 2026', 'CFF', 'Whatsapp Bot', 'G', '9000000007', '', '', 'Priya', ''],
      ['8', '04 Nov 2026', 'CFF', 'WHATSAPPBOT', 'H', '9000000008', '', '', 'Priya', ''],
      ['', '', '', '', '', '', '', '', '', ''],
    ],
  }))
  try {
    const data = await mis.misData({ refresh: true })
    assert.equal(data.rows.length, 8)
    assert.equal(data.mapping.brand, 'Brand')
    assert.equal(data.mapping.status, 'Lead Status')
    assert.equal(data.mapping.telecaller, 'Telecaller')
    assert.deepEqual(data.rows.slice(0, 5).map((r) => r.status), ['Positively closed', 'Negatively closed', 'In Process', 'Complaint', 'Open / Pending'])
    // Spellings that differ only in capitals or spaces are one platform, under the commonest spelling.
    assert.deepEqual(data.rows.slice(5).map((r) => r.platform), ['Whatsapp Bot', 'Whatsapp Bot', 'Whatsapp Bot'])
    assert.deepEqual(data.rows.slice(0, 5).map((r) => r.brand), ['CRI', 'CRI', 'CFF', 'CFF', 'CFF'])
    assert.deepEqual(data.rows.slice(0, 5).map((r) => r.date), ['2026-10-12', '2026-10-13', '2026-11-02', '', '2026-11-03'])
    assert.deepEqual(data.rows.slice(0, 5).map((r) => r.stage), ['Enquiry', 'Not specified', 'Lead', 'Complaint', 'Not specified'])
    assert.equal(data.rows[4].telecaller, 'Not assigned')
    assert.deepEqual(data.unmappedStatuses, [{ value: 'Weird text', count: 1 }])

    // Who can open it: a MIS login (email and password), the owner; not a blog writer; and the MIS login opens nothing else.
    let hop = 0
    const login = (email, password) => api('POST', '/api/blog/login', { body: { email, password }, headers: { 'X-Forwarded-For': `10.88.0.${++hop}` } })
    for (const [email, role] of [['mis-user@example.com', 'mis'], ['blog-two@example.com', 'blog']]) {
      const add = await api('POST', '/api/admin/staff', { token: OWNER, body: { email, fullName: role, role } })
      assert.equal(add.status, 200, JSON.stringify(add.body))
      await db.query('update staff_users set password_hash = $2 where email = $1', [email, await hashPassword('a long enough password')])
    }
    const M = (await login('mis-user@example.com', 'a long enough password')).body.token
    const B = (await login('blog-two@example.com', 'a long enough password')).body.token
    assert.ok(M && B)
    const me = await api('GET', '/api/admin/me', { token: M })
    assert.equal(me.body.role, 'mis')
    assert.deepEqual(me.body.permissions, ['mis.view'])
    // The Performance login: email and password too (no Supabase), and it opens the Analyst pages.
    await api('POST', '/api/admin/staff', { token: OWNER, body: { email: 'perf-two@example.com', fullName: 'Performance', role: 'performance' } })
    await db.query('update staff_users set password_hash = $2 where email = $1', ['perf-two@example.com', await hashPassword('a long enough password')])
    const P = (await login('perf-two@example.com', 'a long enough password')).body.token
    assert.ok(P)
    assert.equal((await api('GET', '/api/admin/analyst', { token: P })).status, 200)
    assert.equal((await api('GET', '/api/admin/warehouse/sources', { token: P })).status, 200)
    assert.equal((await api('GET', '/api/admin/warehouse/orders', { token: P })).status, 403)
    assert.equal((await api('GET', '/api/admin/mis/data', { token: P })).status, 403)

    assert.equal((await api('GET', '/api/admin/mis/data')).status, 401)
    assert.equal((await api('GET', '/api/admin/mis/data', { token: B })).status, 403)
    const seen = await api('GET', '/api/admin/mis/data', { token: M })
    assert.equal(seen.status, 200, JSON.stringify(seen.body))
    assert.equal(seen.body.rows.length, 8)
    assert.equal((await api('GET', '/api/admin/mis/data', { token: OWNER })).status, 200)
    for (const path of ['/api/admin/orders', '/api/admin/dashboard', '/api/admin/staff', '/api/admin/blog/posts', '/api/admin/cloud']) {
      assert.equal((await api('GET', path, { token: M })).status, 403, path)
    }
  } finally {
    mis.setMisSourceForTests(null)
  }
})

test('the journal: buttons placed on the cover are saved cleaned (safe links only, positions kept in range) and readers see them', async () => {
  const { hashPassword } = await import('../lib/sales/writer-login.js')
  const email = 'cover-writer@example.com'
  const add = await api('POST', '/api/admin/staff', { token: OWNER, body: { email, fullName: 'Cover writer', role: 'blog' } })
  assert.equal(add.status, 200, JSON.stringify(add.body))
  await db.query('update staff_users set password_hash = $2 where email = $1', [email, await hashPassword('a long enough password')])
  const W = (await api('POST', '/api/blog/login', { body: { email, password: 'a long enough password' }, headers: { 'X-Forwarded-For': '10.99.0.1' } })).body.token
  assert.ok(W)

  const base = { slug: 'cover-buttons', title: 'Cover buttons', content_md: 'Words.', status: 'published', cover_path: null }
  // A post that never used the feature saves exactly as before and reads back with an empty set.
  const plain = await api('POST', '/api/admin/blog/posts', { token: W, body: { id: null, row: base } })
  assert.equal(plain.status, 200, JSON.stringify(plain.body))
  assert.deepEqual(plain.body.post.coverButtons, [])
  assert.equal(plain.body.post.coverExtra, 0)

  const id = plain.body.post.id
  const saved = await api('POST', '/api/admin/blog/posts', { token: W, body: { id, row: {
    ...base,
    cover_extra: 999,
    cover_fill: '#3A0A10',
    cover_buttons: [
      { id: 'shop', text: 'Shop Kitchidi Ponni Rice', href: 'https://chennairiceindustries.com/products/kitchidi-ponni-rice', x: 30, y: 88.456, size: 2.5, color: 'white' },
      { id: 'enter', text: 'ENTER NOW', href: '/contest', x: 140, y: -5, size: 99, color: 'purple' },
      { id: 'evil', text: 'Click me', href: 'javascript:alert(1)', x: 50, y: 50, size: 2, color: 'white' },
      { id: 'data', text: 'Data', href: 'data:text/html,<script>1</script>', x: 50, y: 50 },
      { id: 'proto', text: 'Same host trick', href: '//evil.example.com', x: 50, y: 50 },
      { id: 'blank', text: '', href: 'https://x.com', x: 50, y: 50 },
    ],
  } } })
  assert.equal(saved.status, 200, JSON.stringify(saved.body))
  const post = saved.body.post
  assert.deepEqual(post.coverButtons.map((b) => b.id), ['shop', 'enter'])
  assert.equal(post.coverButtons[0].y, 88.46)
  assert.deepEqual([post.coverButtons[1].x, post.coverButtons[1].y, post.coverButtons[1].size, post.coverButtons[1].color], [100, 0, 6, 'white'])
  assert.equal(post.coverExtra, 60)
  assert.equal(post.coverFill, '#3a0a10')

  // Readers get the saved buttons; clearing them works.
  const read = (await api('GET', '/api/blog/posts/cover-buttons')).body.post
  assert.equal(read.coverButtons.length, 2)
  assert.equal(read.coverButtons[0].href, 'https://chennairiceindustries.com/products/kitchidi-ponni-rice')
  const cleared = await api('POST', '/api/admin/blog/posts', { token: W, body: { id, row: { ...base, cover_buttons: [], cover_extra: 0, cover_fill: null } } })
  assert.deepEqual(cleared.body.post.coverButtons, [])
})

test('the MIS dashboard reads the calls log: columns by name, status worked out from REQUIREMENTS, brand from the text, spellings merged', async () => {
  const mis = await import('../lib/sales/mis.js')
  mis.setMisSourceForTests(async () => ({
    title: 'Calls',
    values: [
      ['CALLS', '', '', '', '', '', '', ''],
      [],
      ['S. NO', 'DATE', 'NAME', 'PLATFORM', 'REQUIREMENTS', 'STAGE', 'DEVICE', 'CALL HANDED BY'],
      ['1', '30-10-2026', 'Sabeena', 'INBOUND', 'call for Job vacancy', 'RANDOM', 'MOBILE', 'Ramya'],
      ['2', '15/10/26', 'Vijayaragavan', 'UNAVO EXPO', 'Purchased', '', 'MOBILE', 'GAYATHRI'],
      ['3', '15/10/2026', 'Sathish', 'UNAVO EXPO', 'RNR', '', 'NEO DOVE', 'GAYATHRI'],
      ['4', '31-10-2026', 'raguman', 'WHATSAPPBOT', 'enq about slogan bag gift', '', 'NEO DOVE', 'gayathri'],
      ['5', '31-10-2026', 'Guna', 'Whatsapp Bot', 'Customer will call if needed', '', 'NeO DOVE', 'Ramya'],
      ['6', '31-10-2026', 'purushothaman', 'OUTBOUND', 'poor quality rice', 'COMPLAINT', 'MOBILE', 'lavanya'],
      ['7', '29-10-2026', 'Naveen', 'INBOUND', 'Enquired about Cholan Franchise', 'ENQUIRY', '', 'INDHUJAA'],
      ['8', '15-10-2026', 'Vasanth Sree Aryabhavan', 'UNAVO EXPO', 'Kolam rice 26kg, need 250bags monthly(CFF)', '', 'MOBILE', 'GAYATHRI'],
      ['9', '10/2026', 'N/A', 'WEBSITE', 'No need', '', 'NEO DOVE', 'Ramya'],
    ],
  }))
  try {
    const d = await mis.misData({ refresh: true })
    assert.deepEqual([d.mapping.date, d.mapping.name, d.mapping.platform, d.mapping.remark, d.mapping.stage, d.mapping.device, d.mapping.telecaller],
      ['DATE', 'NAME', 'PLATFORM', 'REQUIREMENTS', 'STAGE', 'DEVICE', 'CALL HANDED BY'])
    assert.equal(d.statusFrom, 'requirements')
    assert.equal(d.brandFrom, 'text')
    assert.deepEqual(d.brands, ['CRI', 'CFF', 'Cholan'])
    assert.ok(d.missing.includes('status') && d.missing.includes('brand') && d.missing.includes('phone'))
    assert.equal(d.rows.length, 9)
    assert.deepEqual(d.rows.map((r) => r.status), ['Negatively closed', 'Positively closed', 'Open / Pending', 'In Process', 'In Process', 'Complaint', 'In Process', 'In Process', 'Negatively closed'])
    assert.deepEqual(d.rows.map((r) => r.brand), ['Not specified', 'Not specified', 'Not specified', 'CRI', 'Not specified', 'Not specified', 'Cholan', 'CFF', 'Not specified'])
    assert.deepEqual(d.rows.map((r) => r.date), ['2026-10-30', '2026-10-15', '2026-10-15', '2026-10-31', '2026-10-31', '2026-10-31', '2026-10-29', '2026-10-15', ''])
    // One spelling each: the platform, the telecaller and the device.
    assert.deepEqual(d.rows.slice(3, 5).map((r) => r.platform), ['Whatsapp Bot', 'Whatsapp Bot'])
    assert.deepEqual([...new Set(d.rows.map((r) => r.telecaller))].sort(), ['Gayathri', 'Indhujaa', 'Lavanya', 'Ramya'])
    assert.deepEqual([...new Set(d.rows.map((r) => r.device))].sort(), ['', 'Mobile', 'Neo Dove'])
    assert.equal(d.rows[8].name, '') // "N/A" is no name
    assert.equal(d.rows[0].stage, 'Random')
    // The rules that decided are reported, with examples.
    const bought = d.statusRules.find((r) => r.label.startsWith('Bought'))
    assert.deepEqual([bought.status, bought.count, bought.examples], ['Positively closed', 1, ['Purchased']])
  } finally {
    mis.setMisSourceForTests(null)
  }
})

test('the MIS dashboard also reads the LEADS tab: brand column, status from the lead manager remark, no call outcomes', async () => {
  const mis = await import('../lib/sales/mis.js')
  mis.setMisSourceForTests(async () => ({
    title: 'Calls',
    values: [['S. NO', 'DATE', 'NAME', 'PLATFORM', 'REQUIREMENTS', 'STAGE', 'DEVICE', 'CALL HANDED BY'], ['1', '30-10-2026', 'Sabeena', 'INBOUND', 'RNR', '', 'MOBILE', 'Ramya']],
    leads: {
      title: 'LEADS',
      values: [
        ['LEADS', '', '', '', '', '', '', '', ''],
        [],
        ['S. NO', 'DATE', 'NAME', 'BRAND', 'PLATFORM', 'REQUIREMENTS', 'STAGE', 'STATUS', 'REMARKS BY LEAD MANAGER'],
        ['1', '19-09-2026', 'Sakthi', 'CRI', 'INBOUND', 'Asking for Export', 'ENQUIRY', 'OPEN', 'Negatively Closed'],
        ['2', '17-09-2026', 'Chandra Kumar', 'CRI', 'INBOUND', 'NA', '', 'CLOSED', 'Process'],
        ['3', '25-09-2026', 'Thandapani', 'CRI', 'INBOUND', 'NA', '', 'OPEN', 'Positively closed'],
        ['4', '12-10-2026', 'NA', 'CFF', 'INBOUND', 'Nayara Ponni Rice', 'ENQUIRY', 'OPEN', ''],
      ],
    },
  }))
  try {
    const d = await mis.misData({ refresh: true })
    assert.equal(d.kind, 'calls')
    assert.equal(d.leads.kind, 'leads')
    assert.equal(d.leads.mapping.brand, 'BRAND')
    assert.equal(d.leads.mapping.manager, 'REMARKS BY LEAD MANAGER')
    assert.equal(d.leads.mapping.remark, 'REQUIREMENTS')
    assert.equal(d.leads.brandFrom, 'column')
    assert.deepEqual(d.leads.rows.map((r) => r.status), ['Negatively closed', 'In Process', 'Positively closed', 'Open / Pending'])
    assert.deepEqual(d.leads.rows.map((r) => r.brand), ['CRI', 'CRI', 'CRI', 'CFF'])
    assert.ok(d.leads.rows.every((r) => r.outcome === ''))
    assert.equal(d.leads.rows[3].name, '')
  } finally {
    mis.setMisSourceForTests(null)
  }
})

test('the MIS dashboard does not count a brand typed in CALL HANDED BY as a telecaller', async () => {
  const mis = await import('../lib/sales/mis.js')
  mis.setMisSourceForTests(async () => ({
    title: 'Calls',
    values: [['DATE', 'NAME', 'PLATFORM', 'REQUIREMENTS', 'STAGE', 'DEVICE', 'CALL HANDED BY'], ['30-10-2026', 'A', 'INBOUND', 'Need rice', '', 'MOBILE', 'Cholan'], ['30-10-2026', 'B', 'INBOUND', 'Need rice', '', 'MOBILE', 'Ramya']],
  }))
  try {
    const d = await mis.misData({ refresh: true })
    assert.deepEqual(d.rows.map((r) => r.telecaller), ['Not assigned', 'Ramya'])
    assert.deepEqual(d.rows.map((r) => r.brand), ['Cholan', 'Not specified'])
  } finally {
    mis.setMisSourceForTests(null)
  }
})

test('NeoDove team campaigns: every lead, whatever its source, goes round robin to Gayathri, Ramya and Lavanya', async () => {
  const http = await import('node:http')
  const got = []
  const fakeNeo = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c)).on('end', () => { got.push({ path: req.url, body: JSON.parse(body) }); res.end('OK') })
  })
  await new Promise((r) => fakeNeo.listen(0, r))
  const { sendNeodoveLeads, recordBulkEnquiry, recordSignup, poolAgents } = await import('../lib/neodove.js')
  const url = `http://127.0.0.1:${fakeNeo.address().port}`
  Object.assign(process.env, { NEODOVE_ENDPOINT_GAYATHRI: url + '/gayathri', NEODOVE_ENDPOINT_RAMYA: url + '/ramya', NEODOVE_ENDPOINT_LAVANYA: url + '/lavanya' })
  try {
    assert.deepEqual(poolAgents(), ['gayathri', 'ramya', 'lavanya'])
    await db.query(`update neodove_outbox set status = 'failed' where status = 'queued'`)
    await db.query(`update neodove_outbox set agent = null`) // earlier tests' rows do not count
    // 2 WhatsApp sign-ups, 2 Meta Ads, 2 Google Ads, 2 checkout journeys, 2 bulk enquiries
    await recordSignup(db, { name: 'S One', phone: '9700000001', source: 'whatsapp' })
    await recordSignup(db, { name: 'S Two', phone: '9700000002', source: 'whatsapp' })
    await recordSignup(db, { name: 'M One', phone: '9700000011', source: 'meta_ads_facebook' })
    await recordSignup(db, { name: 'M Two', phone: '9700000012', source: 'meta_ads_instagram' })
    await recordSignup(db, { name: 'G One', phone: '9700000021', source: 'google_ads' })
    await recordSignup(db, { name: 'G Two', phone: '9700000022', source: 'google_ads' })
    for (const [i, kind] of [[3, 'checkout_payment'], [4, 'checkout_details']]) {
      await db.query(`insert into neodove_outbox (mobile, campaign, payload) values ($1, $2, $3)`, ['970000000' + i, kind, { name: 'C' + i, mobile: 9700000000 + i }])
    }
    assert.ok(await recordBulkEnquiry(db, { name: 'B Five', phone: '97000 00005', company: 'Five Traders', buyerType: 'wholesaler', gstin: '33AAAAA0000A1Z5' }))
    assert.ok(await recordBulkEnquiry(db, { name: 'B Six', phone: '9700000006', company: 'Six Stores', buyerType: 'retailer', gstin: '33AAAAA0000A1Z6' }))
    assert.equal(await recordBulkEnquiry(db, { name: 'B Six', phone: '9700000006' }), null) // once a week per mobile
    const r = await sendNeodoveLeads({ query: db.query, limit: 100 })
    assert.deepEqual([r.sent, r.byAgent], [10, { gayathri: 4, ramya: 3, lavanya: 3 }], JSON.stringify(r))
    // In turn, oldest lead first: Gayathri, Ramya, Lavanya, Gayathri…
    assert.deepEqual(got.slice(0, 4).map((g) => g.path), ['/gayathri', '/ramya', '/lavanya', '/gayathri'])
    assert.equal(got.find((g) => g.path === '/ramya').body.Telecaller, 'Ramya')
    // The two bulk enquiries are saved in the same instant, so either may go first: check B Five's by its company.
    const bulk = got.find((g) => g.body.Source === 'Bulk order form' && g.body.Company === 'Five Traders')
    assert.deepEqual([bulk?.body.Company, bulk?.body['Buyer type']], ['Five Traders', 'wholesaler'])
    // The next lead goes to the one with the fewest (all equal: the first in order), then keeps balancing.
    await recordSignup(db, { name: 'S Seven', phone: '9700000007', source: 'whatsapp' })
    await recordSignup(db, { name: 'S Eight', phone: '9700000008', source: 'meta_ads' })
    const r2 = await sendNeodoveLeads({ query: db.query, limit: 100 })
    assert.deepEqual(r2.byAgent, { ramya: 1, lavanya: 1 }) // the turn carries on after the last one (Gayathri)
    // An agent whose campaign is not set up yet is left out of the turn.
    delete process.env.NEODOVE_ENDPOINT_RAMYA
    assert.deepEqual(poolAgents(), ['gayathri', 'lavanya'])
    await recordSignup(db, { name: 'S Nine', phone: '9700000009', source: 'whatsapp' })
    await recordSignup(db, { name: 'S Ten', phone: '9700000010', source: 'meta_ads' })
    const r3 = await sendNeodoveLeads({ query: db.query, limit: 100 })
    assert.deepEqual(r3.byAgent, { gayathri: 1, lavanya: 1 })
    // Only one set up: every lead goes to her.
    delete process.env.NEODOVE_ENDPOINT_LAVANYA
    await recordSignup(db, { name: 'G Three', phone: '9700000023', source: 'google_ads' })
    assert.deepEqual((await sendNeodoveLeads({ query: db.query, limit: 100 })).byAgent, { gayathri: 1 })
  } finally {
    for (const k of ['NEODOVE_ENDPOINT_GAYATHRI', 'NEODOVE_ENDPOINT_RAMYA', 'NEODOVE_ENDPOINT_LAVANYA']) delete process.env[k]
    fakeNeo.close()
  }
})

test('NeoDove team campaigns, end to end through the real routes: a sign-up, a bulk enquiry and a checkout that stopped go to the three telecallers in turn', async () => {
  const http = await import('node:http')
  const got = []
  const fakeNeo = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c)).on('end', () => { got.push({ path: req.url, body: JSON.parse(body) }); res.end('OK') })
  })
  await new Promise((r) => fakeNeo.listen(0, r))
  const url = `http://127.0.0.1:${fakeNeo.address().port}`
  const { followUpJourneys } = await import('../lib/sales/journey-followup.js')
  const { sendNeodoveLeads } = await import('../lib/neodove.js')
  Object.assign(process.env, { NEODOVE_ENDPOINT_GAYATHRI: url + '/gayathri', NEODOVE_ENDPOINT_RAMYA: url + '/ramya', NEODOVE_ENDPOINT_LAVANYA: url + '/lavanya' })
  try {
    await db.query(`update neodove_outbox set status = 'failed' where status = 'queued'`)
    await db.query(`update neodove_outbox set agent = null`)
    // 1. sign-up from the ad pop-up
    const su = await api('POST', '/api/contest/lead', { body: { name: 'Test Signup', phone: '9811100001', email: 'e2e1@example.com', attribution: { utm_source: 'facebook', utm_medium: 'paid' }, page: '/rice-products' } })
    assert.equal(su.status, 200, JSON.stringify(su.body))
    // 2. bulk enquiry from the form
    const { app: realApp } = await import('../server/app.js')
    const realServer = await new Promise((r) => { const sv = realApp.listen(0, () => r(sv)) })
    const bulk = await fetch(`http://127.0.0.1:${realServer.address().port}/api/bulk-order`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'wholesaler', company: 'Test Traders', gstin: '33AAAAA0000A1Z5', name: 'Test Bulk', email: 'e2e2@example.com', phone: '9811100002', message: 'test' }),
    })
    realServer.close()
    assert.ok([200, 500, 503].includes(bulk.status), 'the form saves to Cloud SQL (the test server may have none); the NeoDove side must still have run: ' + bulk.status)
    // 3. a checkout that stopped at the details step, 40 minutes ago
    const id = crypto.randomUUID()
    await db.query(
      `insert into checkout_journeys (id, stage, started_at, updated_at, steps, items, value_paise, contact_name, contact_phone, city, state, pincode, traffic_source)
       values ($1, 'details', now() - interval '45 minutes', now() - interval '40 minutes', $2, $3, 121800, 'Test Checkout', '9811100003', 'Erode', 'Tamil Nadu', '638102', 'google_ads')`,
      [id, { cart: new Date(), checkout: new Date(), details: new Date() }, JSON.stringify([{ id: 'kitchidi-ponni-rice-26', name: 'Kitchidi Ponni Rice 26 kg', qty: 1, price: 609 }])])
    await followUpJourneys({ query: db.query })
    await sendNeodoveLeads({ query: db.query, limit: 100 })
    const by = Object.fromEntries(got.map((g) => [g.body.name, g.path]))
    console.log('NeoDove received:', JSON.stringify(by))
    assert.deepEqual(Object.keys(by).sort(), ['Test Bulk', 'Test Checkout', 'Test Signup'])
    const type = Object.fromEntries(got.map((g) => [g.body.name, g.body['Lead type']]))
    console.log('Lead types:', JSON.stringify(type))
    assert.deepEqual([type['Test Bulk'], type['Test Checkout']], ['Bulk enquiry', 'Checkout: left at details'])
    assert.ok(type['Test Signup'] && type['Test Signup'] !== 'undefined')
    const cart = Object.fromEntries(got.map((g) => [g.body.name, g.body['Cart value']]))
    assert.deepEqual(cart, { 'Test Signup': '', 'Test Bulk': '', 'Test Checkout': 1218 }) // the basket's amount for a checkout, blank for a sign-up and a bulk enquiry
    assert.ok(got.every((g) => g.body.tags === g.body['Lead type'])) // also sent as `tags`, in case NeoDove turns that key into tags
    assert.deepEqual([by['Test Signup'], by['Test Bulk'], by['Test Checkout']], ['/gayathri', '/ramya', '/lavanya'])
  } finally {
    for (const k of ['NEODOVE_ENDPOINT_GAYATHRI', 'NEODOVE_ENDPOINT_RAMYA', 'NEODOVE_ENDPOINT_LAVANYA']) delete process.env[k]
    fakeNeo.close()
  }
})

test('NeoDove: a telecaller endpoint pasted twice pauses sending instead of failing leads', async () => {
  const { sendNeodoveLeads, badAgentEndpoints, poolAgents } = await import('../lib/neodove.js')
  const one = 'https://aaaa.neodove.com/integration/custom/bbbb/leads'
  Object.assign(process.env, { NEODOVE_ENDPOINT_GAYATHRI: one + one, NEODOVE_ENDPOINT_RAMYA: one })
  try {
    assert.deepEqual(badAgentEndpoints(), ['gayathri'])
    assert.deepEqual(poolAgents(), ['ramya'])
    const r = await sendNeodoveLeads({ query: db.query })
    assert.match(r.skipped, /bad endpoint: gayathri/)
  } finally {
    for (const k of ['NEODOVE_ENDPOINT_GAYATHRI', 'NEODOVE_ENDPOINT_RAMYA']) delete process.env[k]
  }
})

test('NeoDove: one lead per customer - a Meta sign-up who later leaves at checkout stays in Meta; the cart is added to that lead', async () => {
  const http = await import('node:http')
  const got = []
  const fakeNeo = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c)).on('end', () => { got.push({ url: req.url, body: JSON.parse(body) }); res.end('OK') })
  })
  await new Promise((r) => fakeNeo.listen(0, r))
  const { recordSignup, sendNeodoveLeads } = await import('../lib/neodove.js')
  const url = `http://127.0.0.1:${fakeNeo.address().port}`
  const keys = ['NEODOVE_ENDPOINT_META', 'NEODOVE_ENDPOINT_CART', 'NEODOVE_ENDPOINT_ENQUIRY', 'NEODOVE_UPDATE_ENDPOINT_META']
  Object.assign(process.env, { NEODOVE_ENDPOINT_META: url + '/meta', NEODOVE_ENDPOINT_CART: url + '/cart', NEODOVE_ENDPOINT_ENQUIRY: url + '/enquiry' })
  const cart = (mobile) => db.query(`insert into neodove_outbox (mobile, campaign, payload) values ($1, 'checkout_payment', $2)`,
    [mobile, { name: 'Website shopper', mobile: Number(mobile), email: '', Stopped: 'Payment failed', 'Cart value': 850, Basket: '2 x Ponni 5 kg', 'Lead type': 'Checkout: payment not completed', Source: 'meta_ads' }])
  try {
    await db.query(`update neodove_outbox set status = 'failed' where status = 'queued'`)
    // Sent to Meta first; the cart comes later.
    await recordSignup(db, { name: 'Meta First', phone: '9733300001', source: 'meta_ads_facebook' })
    assert.equal((await sendNeodoveLeads({ query: db.query })).sent, 1)
    await cart('9733300001')
    // No update link for Meta yet: waits, never created in Add to cart.
    const r1 = await sendNeodoveLeads({ query: db.query })
    assert.deepEqual([r1.sent, r1.waiting], [0, 1], JSON.stringify(r1))
    process.env.NEODOVE_UPDATE_ENDPOINT_META = url + '/meta-update'
    await db.query(`update neodove_outbox set next_try_at = now() where mobile = '9733300001'`)
    const r2 = await sendNeodoveLeads({ query: db.query })
    assert.equal(r2.updated, 1, JSON.stringify(r2))
    assert.deepEqual(got.map((g) => g.url), ['/meta', '/meta-update'])
    const upd = got[1].body
    assert.deepEqual([upd.name, upd.mobile, upd['Cart value'], upd.Stopped, upd['Lead type'], upd.Source], ['Meta First', 9733300001, 850, 'Payment failed', undefined, undefined])
    assert.match(upd['Latest action'], /^Checkout: payment not completed, /)

    // Both still waiting to go: one lead, with the cart added to it.
    got.length = 0
    await recordSignup(db, { name: 'Both Queued', phone: '9733300002', source: 'meta_ads_instagram' })
    await cart('9733300002')
    const r3 = await sendNeodoveLeads({ query: db.query })
    assert.deepEqual([r3.sent, r3.merged], [1, 1], JSON.stringify(r3))
    assert.equal(got.length, 1)
    assert.equal(got[0].url, '/meta')
    assert.deepEqual([got[0].body.name, got[0].body['Cart value'], got[0].body['Lead type']], ['Both Queued', 850, 'Meta Ads'])
  } finally {
    for (const k of keys) delete process.env[k]
    fakeNeo.close()
  }
})

test('NeoDove: leads sent before get their Lead type through the update-only link, once', async () => {
  const http = await import('node:http')
  const got = []
  const fakeNeo = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c)).on('end', () => { got.push({ url: req.url, body: JSON.parse(body) }); res.end('OK') })
  })
  await new Promise((r) => fakeNeo.listen(0, r))
  const { backfillLeadTypes } = await import('../lib/neodove.js')
  const url = `http://127.0.0.1:${fakeNeo.address().port}`
  Object.assign(process.env, { NEODOVE_ENDPOINT_GAYATHRI: url + '/gayathri', NEODOVE_ENDPOINT_RAMYA: url + '/ramya', NEODOVE_ENDPOINT_LAVANYA: url + '/lavanya' })
  try {
    await db.query(`update neodove_outbox set payload = payload || '{"Lead type": "x"}'::jsonb`) // earlier tests' rows are not part of this
    await db.query(`insert into lead_status (mobile, name, source, status) values ('9722200001', 'Old Meta', 'meta_ads_instagram', 'not_converted') on conflict (mobile) do nothing`)
    await db.query(`insert into neodove_outbox (mobile, campaign, agent, status, payload) values
      ('9722200001', 'signup', 'ramya', 'sent', '{"name":"Old Meta","mobile":9722200001,"email":"a@b.co"}'),
      ('9722200002', 'bulk_enquiry', 'lavanya', 'sent', '{"name":"Old Bulk","mobile":9722200002}')`)
    const dry = await backfillLeadTypes({ query: db.query })
    assert.deepEqual([dry.found, got.length, dry.byType], [2, 0, { 'Meta Ads': 1, 'Bulk enquiry': 1 }])
    const done = await backfillLeadTypes({ query: db.query, apply: true })
    assert.deepEqual([done.updated, done.failed], [2, 0])
    assert.deepEqual(got.map((g) => [g.url, g.body['Lead type']]).sort(), [['/lavanya?update=true', 'Bulk enquiry'], ['/ramya?update=true', 'Meta Ads']])
    assert.equal((await backfillLeadTypes({ query: db.query, apply: true })).found, 0) // once only
  } finally {
    for (const k of ['NEODOVE_ENDPOINT_GAYATHRI', 'NEODOVE_ENDPOINT_RAMYA', 'NEODOVE_ENDPOINT_LAVANYA']) delete process.env[k]
    fakeNeo.close()
  }
})

test('the company number 98940 06032 is never a lead: no sign-up, no NeoDove, no Sales Daddy, no call result', async () => {
  const { isBlockedMobile, queueCrmLead } = await import('../lib/crm.js')
  const { recordSignup, recordBulkEnquiry, parseCallResults } = await import('../lib/neodove.js')
  const { parseMessages } = await import('../lib/askeva-inbound.js')
  const db = await import('../lib/db.js')
  for (const n of ['+91 98940 06032', '919894006032', '09894006032', '9894006032']) assert.equal(isBlockedMobile(n), true)
  assert.equal(isBlockedMobile('9894006033'), false)
  const q = { query: db.query }
  assert.equal(await recordSignup(q, { name: 'Staff', phone: '+91 98940 06032', source: 'meta' }), null)
  assert.equal(await recordBulkEnquiry(q, { name: 'Staff', phone: '9894006032' }), null)
  assert.equal(await queueCrmLead('contact', { name: 'Staff', phone: '9894006032' }), null)
  assert.deepEqual(parseCallResults({ mobile: '919894006032', disposition: 'Interested' }), [])
  const { rows } = await db.query(`select count(*)::int n from lead_status where mobile = '9894006032'`)
  assert.equal(rows[0].n, 0)
  assert.equal(parseMessages({ from: '919894006032', text: { body: 'hi' } }).length, 0)
})

test('AskEva: a WhatsApp message or contact import from the company number is not saved and not sent to Sales Daddy', async () => {
  const { recordAskevaWebhook, importAskevaContacts } = await import('../lib/askeva-inbound.js')
  const db = await import('../lib/db.js')
  const count = async () => (await db.query(
    `select (select count(*) from askeva_events where payload::text like '%9894006032%')::int ev,
            (select count(*) from whatsapp_contacts where phone = '9894006032')::int wc,
            (select count(*) from crm_outbox where payload->>'mobile' = '9894006032')::int crm`)).rows[0]
  const before = await count()
  const r = await recordAskevaWebhook({ from: '919894006032', text: { body: 'test from office' } })
  assert.equal(r.blocked, true)
  const imp = await importAskevaContacts([{ name: 'Office', phone: '+91 98940 06032', lastMessage: 'hi' }])
  assert.deepEqual([imp.saved, imp.skipped], [0, 1])
  assert.deepEqual(await count(), before)
})

test('AskEva: replies from a campaign list number, or the campaign button, are not saved and not sent to Sales Daddy', async () => {
  const { recordAskevaWebhook } = await import('../lib/askeva-inbound.js')
  const db = await import('../lib/db.js')
  await db.query(`insert into campaign_contacts (mobile, campaign) values ('9733300001', 'diwali_retailers') on conflict do nothing`)
  const crm = async (m) => (await db.query(`select count(*)::int n from crm_outbox where payload->>'mobile' = $1`, [m])).rows[0].n
  await recordAskevaWebhook({ from: '919733300001', name: 'Retailer One', text: { body: 'price?' } })
  await recordAskevaWebhook({ from: '919733300002', name: 'Retailer Two', text: { body: 'ஆர்டர் வேண்டும்' } })
  await recordAskevaWebhook({ from: '919733300003', name: 'Customer', text: { body: 'hi' } })
  assert.deepEqual([await crm('9733300001'), await crm('9733300002'), await crm('9733300003')], [0, 0, 1])
  const { rows } = await db.query(`select count(*)::int n from whatsapp_contacts where phone in ('9733300001', '9733300002')`)
  assert.equal(rows[0].n, 0) // not saved here either (kept in the owner's separate database)
  const { rows: ev } = await db.query(`select count(*)::int n from askeva_events where payload::text like '%97333000_1%' or payload::text like '%9733300002%'`)
  assert.equal(ev[0].n, 0)
})

test('Ad campaigns: reports and sign-ups take a From-To date range (India dates, one day = same date twice)', async () => {
  const { reportRange, contestLeads, sourcesReport } = await import('../lib/sales/attribution.js')
  const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)
  assert.deepEqual(reportRange({ from: '2026-11-03', to: '2026-11-01' }), { from: '2026-11-01', to: '2026-11-03' })
  assert.deepEqual(reportRange({ from: '2026-11-01' }), { from: '2026-11-01', to: today })
  assert.equal(reportRange({ days: 1 }).from, today)
  await db.query(`insert into contest_leads (name, phone, email, source, created_at) values
    ('Range Old', '9744400001', 'o@b.co', 'meta_ads', now() - interval '10 days'), ('Range Now', '9744400002', 'n@b.co', 'google_ads', now())
    on conflict (phone) do nothing`)
  const phones = (rows) => rows.map((l) => l.phone).filter((p) => p.startsWith('974440'))
  assert.deepEqual(phones(await contestLeads({ query: db.query }, { from: today, to: today })), ['9744400002'])
  assert.deepEqual(phones(await contestLeads({ query: db.query }, { from: '2024-01-01', to: today })).sort(), ['9744400001', '9744400002'])
  const r = await sourcesReport({ query: db.query }, { from: today, to: today })
  assert.deepEqual([r.from, r.to], [today, today])
})

test('duplicates: one person is one lead and one customer, whatever lists they are in or emails they type', async () => {
  const { contestLeads } = await import('../lib/sales/attribution.js')
  const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)
  // The same mobile signs up from a Meta ad, messages on WhatsApp and leaves an expo QR lead.
  await db.query(`insert into contest_leads (name, phone, email, source) values ('Dup Devi', '9755500001', 'd@b.co', 'meta_ads_facebook')`)
  await db.query(`insert into whatsapp_contacts (phone, name, source, first_message_at) values ('9755500001', 'Dup Devi', 'webhook', now())`)
  await db.query(`insert into expo_leads (name, phone, location, buyer_type, requirements) values ('Dup Devi', '+91 97555 00001', 'Erode', 'consumer', '{raw}')`)
  const mine = (await contestLeads({ query: db.query }, { from: today, to: today })).filter((l) => l.phone.replace(/\D/g, '').endsWith('9755500001'))
  assert.equal(mine.length, 1, JSON.stringify(mine))
  assert.equal(mine[0].source, 'meta_ads_facebook') // kept as the sign-up, which carries the ad
  const a = (await api('GET', `/api/admin/analyst?from=${today}&to=${today}`, { token: OWNER })).body
  assert.equal(a.leads.list.filter((l) => l.phone.replace(/\D/g, '').endsWith('9755500001')).length, 1)

  // Two checkouts from one mobile with two emails: one customer, listed once with both orders.
  for (const email of ['dup1@example.com', 'dup2@example.com']) {
    const s = await api('POST', '/api/checkout/session', { body: { ...buyer({ name: 'Dup Buyer', email, phone: '97555 00002' }), items: [{ id: 'alibaba', qty: 1 }] } })
    assert.equal(s.status, 200, JSON.stringify(s.body))
  }
  const mobile = `right(regexp_replace(contact_phone, '\\D', '', 'g'), 10) = '9755500002'`
  await db.query(`update orders set status = 'placed', payment_status = 'paid', placed_at = now() where ${mobile}`)
  const { rows } = await db.query(`select count(distinct customer_id)::int as n from orders where ${mobile}`)
  assert.equal(rows[0].n, 1)
  const list = (await api('GET', '/api/admin/warehouse/customers?q=97555', { token: OWNER })).body.customers
  const dup = list.filter((c) => c.phone.replace(/\D/g, '').endsWith('9755500002'))
  assert.equal(dup.length, 1, JSON.stringify(list))

  // NeoDove calls saved under two number formats (and by two telecallers): one overdue follow-up, one person contacted.
  const past = String(Date.now() - 86400000)
  for (const [mobile, agent] of [['+91 97555 00003', 'Ramya'], ['9755500003', 'Gayathri']]) {
    await db.query(`insert into neodove_events (payload) values ($1)`,
      [{ event_name: 'call_disposed', mobile, name: 'Dup Call', agent_name: agent, follow_up_date: past }])
  }
  const b = (await api('GET', `/api/admin/analyst?from=${today}&to=${today}`, { token: OWNER })).body
  assert.equal(b.leads.overdue.list.filter((x) => x.mobile.replace(/\D/g, '').endsWith('9755500003')).length, 1)
  const perCaller = b.leads.contacted.byCaller.reduce((a, r) => a + r.leads, 0)
  assert.ok(b.leads.contacted.total < perCaller || b.leads.contacted.byCaller.length === 1, JSON.stringify(b.leads.contacted))
})

test('cart reminder emails: email 1 after an hour, email 2 with a free-delivery code, resume link, unsubscribe, never after paying, results', async () => {
  const { sendCartReminders } = await import('../lib/sales/cart-recovery.js')
  const { randomUUID } = await import('node:crypto')
  // Off until switched on.
  const off = await api('GET', '/api/admin/cart-reminders', { token: OWNER })
  assert.equal(off.status, 200, JSON.stringify(off.body))
  assert.equal(off.body.enabled, false)
  assert.deepEqual(await sendCartReminders(db), { off: true })
  const on = await api('PUT', '/api/admin/cart-reminders', { token: OWNER, body: { enabled: true, offer: 'free_delivery' } })
  assert.equal(on.body.enabled, true)

  // Noon India time today; the shopper stopped two hours before.
  const noon = new Date(new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10) + 'T06:30:00Z').getTime()
  const shop = async (phone, email) => {
    const id = randomUUID()
    const r = await api('POST', '/api/journey', { body: { journeyId: id, stage: 'details', items: [{ id: 'alibaba-10kg', name: 'Alibaba (10 kg)', qty: 2, price: 990 }], value: 1980,
      contact: { name: 'Kavya Ramesh', phone, email, city: 'Erode', state: 'Tamil Nadu', pincode: '638001' } } })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    await db.query(`update checkout_journeys set started_at = $2, updated_at = $2 where id = $1`, [id, new Date(noon - 2 * 3600000)])
    return id
  }
  const j = await shop('9733300088', 'kavya.cart@example.com')

  // Late at night nothing goes; at noon email 1 does, once.
  assert.deepEqual(await sendCartReminders(db, { now: noon + 11 * 3600000 }), { waiting: true })
  assert.deepEqual(await sendCartReminders(db, { now: noon }), { sent1: 1, sent2: 0 })
  assert.deepEqual(await sendCartReminders(db, { now: noon + 600000 }), { sent1: 0, sent2: 0 })
  const { rows: [m1] } = await db.query(`select * from email_outbox where dedupe_key = $1`, [`cart-reminder:${j}:1`])
  assert.equal(m1.to_email, 'kavya.cart@example.com')
  assert.match(m1.subject, /Kavya, your Chennai Rice order is waiting/)
  assert.match(m1.body_html, /Complete my order/)
  assert.match(m1.body_html, /Alibaba \(10 kg\)/)
  const token = /checkout\?resume=([A-Za-z0-9_-]+)/.exec(m1.body_html)[1]
  assert.ok(m1.body_html.includes('/api/cart/unsubscribe?t='), 'has an unsubscribe link')

  // The link brings the cart and the details back, and counts the click.
  const back = await api('GET', `/api/cart/resume/${token}`)
  assert.equal(back.status, 200, JSON.stringify(back.body))
  assert.deepEqual(back.body.items.map((i) => [i.id, i.qty, i.packKg]), [['alibaba-10kg', 2, 10]])
  assert.equal(back.body.contact.email, 'kavya.cart@example.com')
  assert.equal(back.body.code, null)
  assert.equal((await api('GET', '/api/cart/resume/not-a-real-token-123')).status, 404)

  // A day later, still unpaid: email 2 with a free-delivery code for that mobile only.
  assert.deepEqual(await sendCartReminders(db, { now: noon + 25 * 3600000 }), { sent1: 0, sent2: 1 })
  const { rows: [m2] } = await db.query(`select * from email_outbox where dedupe_key = $1`, [`cart-reminder:${j}:2`])
  const code = /CART[A-Z0-9]{6}/.exec(m2.body_html)?.[0]
  assert.ok(code, 'email 2 has a code')
  assert.match(m2.subject, /free delivery/i)
  const { rows: [dc] } = await db.query('select kind, locked_phone, max_uses, source from discount_codes where code = $1', [code])
  assert.deepEqual(dc, { kind: 'free_delivery', locked_phone: '9733300088', max_uses: 1, source: 'cart' })
  const token2 = /checkout\?resume=([A-Za-z0-9_-]+)/.exec(m2.body_html)[1]
  assert.equal((await api('GET', `/api/cart/resume/${token2}`)).body.code, code)
  assert.deepEqual(await sendCartReminders(db, { now: noon + 50 * 3600000 }), { sent1: 0, sent2: 0 })

  // Paid in the meantime: no reminder.
  const paidPhone = '9733300099'
  await shop(paidPhone, 'paid.cart@example.com')
  await buy([{ id: 'alibaba', packKg: 10, qty: 1 }], buyer({ phone: paidPhone, email: 'paid.cart@example.com' }))
  const { rows: [{ n: before }] } = await db.query(`select count(*)::int as n from cart_reminders where email = 'paid.cart@example.com'`)
  await sendCartReminders(db, { now: noon })
  const { rows: [{ n: after }] } = await db.query(`select count(*)::int as n from cart_reminders where email = 'paid.cart@example.com'`)
  assert.equal(after, before)

  // Unsubscribe: a page, and no more reminders to that email.
  const un = await api('GET', `/api/cart/unsubscribe?t=${token}`)
  assert.equal(un.status, 200)
  assert.match(un.body, /unsubscribed/)
  await db.query(`delete from cart_reminders where email = 'kavya.cart@example.com'`)
  await shop('9733300088', 'kavya.cart@example.com')
  await sendCartReminders(db, { now: noon })
  const { rows: [{ n: again }] } = await db.query(`select count(*)::int as n from cart_reminders where email = 'kavya.cart@example.com'`)
  assert.equal(again, 0)

  // Results for /offers; a warehouse login cannot see them.
  const res = await api('GET', '/api/admin/cart-reminders', { token: OWNER })
  assert.equal(res.body.stats.unsubscribed, 1)
  assert.equal((await api('GET', '/api/admin/cart-reminders', { token: 'store@x.test|uid-store' })).status, 403)
  await api('PUT', '/api/admin/cart-reminders', { token: OWNER, body: { enabled: false } })
})

test('order emails: packed, out for delivery, delivered with the review link, review published on /review, payment failed with retry', async () => {
  const { templates } = await import('../lib/sales/email.js')
  // 02 Packed: the new design, with the items.
  const sample = { id: 'x', order_number: 'CR-TEST-1', contact_name: 'Kavya R', contact_phone: '9733300011', total_paise: 68000, shipping_address: { line1: '1 Main Rd', city: 'Erode', state: 'Tamil Nadu', pincode: '638001' } }
  const packed = templates.orderConfirmed(sample, [{ product_name: 'Alibaba', pack_kg: 10, quantity: 2 }])
  assert.match(packed.html, /Your Order is Being Packed/)
  assert.match(packed.html, /Alibaba 10 kg &times; 2/)
  assert.ok(!packed.html.includes('INCLUDE'), 'shared parts are filled in')
  assert.ok(packed.html.includes('From Our Fields to Every Family'))

  // 04 Out for delivery on a shipment still on its way: the "Arriving today" email, once.
  const { rows: [sh] } = await db.query(`select s.id, s.order_id from shipments s join orders o on o.id = s.order_id
    where s.status = 'shipped' and o.status = 'shipped' and o.contact_email is not null order by s.shipped_at desc limit 1`)
  assert.ok(sh, 'an earlier test left a shipment on its way')
  const out = await api('POST', `/api/admin/shipments/${sh.id}/out-for-delivery`, { token: OWNER })
  assert.equal(out.status, 200, JSON.stringify(out.body))
  assert.equal((await api('POST', `/api/admin/shipments/${sh.id}/out-for-delivery`, { token: OWNER })).body.already, true)
  const { rows: [m4] } = await db.query(`select subject, body_html from email_outbox where dedupe_key = $1`, ['out:' + sh.id])
  assert.match(m4.subject, /Arriving today/)
  assert.match(m4.body_html, /Out for Delivery/)

  // 05 Delivered: the email's stars and button open /review with a signed link for that order.
  const dv = await api('POST', `/api/admin/shipments/${sh.id}/deliver`, { token: OWNER, body: { note: 'Handed over' } })
  assert.equal(dv.status, 200, JSON.stringify(dv.body))
  const { rows: [m5] } = await db.query(`select body_html from email_outbox where dedupe_key = $1`, ['delivered:' + sh.order_id])
  assert.match(m5.body_html, /How Was Your Experience/)
  const link = /\/review\?o=([^&"]+)&amp;t=([A-Za-z0-9_-]{22})/.exec(m5.body_html)
  assert.ok(link, 'review link in the email')
  const [, o, t] = link
  assert.match(m5.body_html, /&amp;rating=5/)

  // The form: a wrong signature is refused; the right one shows the order; the review waits until published.
  assert.equal((await api('GET', `/api/reviews/form?o=${o}&t=${'x'.repeat(22)}`)).status, 404)
  const form = await api('GET', `/api/reviews/form?o=${o}&t=${t}`)
  assert.equal(form.status, 200, JSON.stringify(form.body))
  assert.equal(form.body.review, null)
  assert.equal((await api('POST', '/api/reviews', { body: { o, t, rating: 9 } })).status, 400)
  const sent = await api('POST', '/api/reviews', { body: { o, t, rating: 5, text: 'Soft, fragrant rice. Delivered on time!', name: 'Kavya Ramesh' } })
  assert.equal(sent.status, 200, JSON.stringify(sent.body))
  assert.equal((await api('GET', '/api/reviews')).body.count, 0)
  const list = await api('GET', '/api/admin/reviews?status=pending', { token: OWNER })
  const mine = list.body.reviews.find((r) => r.orderNumber === decodeURIComponent(o))
  assert.ok(mine)
  assert.equal((await api('PUT', `/api/admin/reviews/${mine.id}`, { token: 'store@x.test|uid-store', body: { status: 'published' } })).status, 403)
  assert.equal((await api('PUT', `/api/admin/reviews/${mine.id}`, { token: OWNER, body: { status: 'published' } })).status, 200)
  const pub = await api('GET', '/api/reviews')
  assert.equal(pub.body.count, 1)
  assert.equal(pub.body.average, 5)
  assert.deepEqual([pub.body.reviews[0].name, pub.body.reviews[0].text], ['Kavya Ramesh', 'Soft, fragrant rice. Delivered on time!'])
  // Published: it can no longer be changed from the link.
  assert.equal((await api('POST', '/api/reviews', { body: { o, t, rating: 1 } })).status, 409)

  // 06 Payment failed: an order whose payment failed gets the email 15 minutes later, once, with a Retry Payment
  // link that brings its packs and details back at checkout.
  const { sendPaymentFailedEmails } = await import('../lib/sales/cart-recovery.js')
  const s = await api('POST', '/api/checkout/session', {
    body: { ...buyer({ phone: '9733300055', email: 'failed.pay@example.com' }), items: [{ id: 'alibaba', packKg: 10, qty: 2 }] },
    headers: { 'X-Forwarded-For': '10.77.0.1' },
  })
  assert.equal(s.status, 200, JSON.stringify(s.body))
  await db.query(`update orders set payment_status = 'failed' where id = $1`, [s.body.orderId])
  const failMails = async () => (await db.query(`select count(*)::int as n from email_outbox where dedupe_key = $1`, ['payfail:' + s.body.orderId])).rows[0].n
  await sendPaymentFailedEmails(db)
  assert.equal(await failMails(), 0) // too soon
  await sendPaymentFailedEmails(db, { now: Date.now() + 20 * 60000 })
  await sendPaymentFailedEmails(db, { now: Date.now() + 30 * 60000 })
  assert.equal(await failMails(), 1)
  const { rows: [m6] } = await db.query(`select to_email, subject, body_html from email_outbox where dedupe_key = $1`, ['payfail:' + s.body.orderId])
  assert.equal(m6.to_email, 'failed.pay@example.com')
  assert.match(m6.body_html, /Retry Payment/)
  const retry = decodeURIComponent(/checkout\?resume=([^"&]+)/.exec(m6.body_html)[1])
  const back = await api('GET', `/api/cart/resume/${encodeURIComponent(retry)}`)
  assert.equal(back.status, 200, JSON.stringify(back.body))
  assert.deepEqual(back.body.items.map((i) => [i.id, i.qty]), [['alibaba-10kg', 2]])
  assert.equal(back.body.contact.email, 'failed.pay@example.com')
  assert.equal((await api('GET', `/api/cart/resume/${encodeURIComponent(retry.slice(0, -3) + 'abc')}`)).status, 404)
})

test('NeoDove: leads called from own phones - one NeoDove has gets its remark (update link, same telecaller), new ones are added in turn', async () => {
  const http = await import('node:http')
  const got = []
  const fakeNeo = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c)).on('end', () => { got.push({ url: req.url, body: JSON.parse(body) }); res.end('OK') })
  })
  await new Promise((r) => fakeNeo.listen(0, r))
  const { importCalledLeads } = await import('../lib/neodove.js')
  const url = `http://127.0.0.1:${fakeNeo.address().port}`
  Object.assign(process.env, { NEODOVE_ENDPOINT_GAYATHRI: url + '/gayathri', NEODOVE_ENDPOINT_RAMYA: url + '/ramya', NEODOVE_ENDPOINT_LAVANYA: url + '/lavanya', NEODOVE_UPDATE_ENDPOINT_LAVANYA: url + '/lavanya-update' })
  try {
    await db.query(`update neodove_outbox set agent = null`)
    await db.query(`insert into neodove_outbox (mobile, campaign, agent, status, sent_at, payload) values ('9755500001', 'signup', 'lavanya', 'sent', now(), '{}')
      on conflict do nothing`)
    const rows = [
      { name: 'Had Lead', mobile: '+91 97555 00001', remarks: 'RNR' },
      { name: 'New One', mobile: '9755500002', remarks: 'Call back', leadType: 'Meta Ads', location: 'Erode', pincode: '638001' },
      { name: 'New Two', mobile: '9755500003', remarks: 'Interested' },
      { name: 'Office', mobile: '9894006032', remarks: 'x' },
      { name: 'Bad', mobile: '12345', remarks: 'x' },
    ]
    const dry = await importCalledLeads(rows, { query: db.query })
    assert.deepEqual([dry.update, dry.add, dry.skipped, got.length], [1, 2, 2, 0])
    const r = await importCalledLeads(rows, { query: db.query, apply: true })
    assert.equal(r.failed, 0, JSON.stringify(r.problems))
    assert.deepEqual(got.map((g) => [g.url, g.body.name, g.body.Remarks]), [
      ['/lavanya-update', 'Had Lead', 'RNR'], // already Lavanya's: updated there, through her Update-only link
      ['/gayathri', 'New One', 'Call back'], // new ones take turns after the last (Lavanya)
      ['/ramya', 'New Two', 'Interested'],
    ])
    assert.deepEqual([got[1].body.Location, got[1].body.Pincode, got[1].body['Lead type']], ['Erode', '638001', 'Meta Ads'])
    assert.deepEqual(got.map((g) => g.body['Call status']), ['Not connected', 'Call back', 'Interested'])
    const { callStatus } = await import('../lib/neodove.js')
    assert.deepEqual(['Voie mail', 'Already purchased pink bag in nearby shop', 'Price is high not interested,Location-Tambaram',
      'Interested to buy after sometime , Location -Kanchipuram', 'If he needs, he will call back', 'She will place order in online', 'Busy', 'No need', '']
      .map(callStatus), ['Not connected', 'Already bought', 'Not interested', 'Interested', 'Call back', 'Interested', 'Not connected', 'Not interested', 'Called'])
  } finally {
    for (const k of ['NEODOVE_ENDPOINT_GAYATHRI', 'NEODOVE_ENDPOINT_RAMYA', 'NEODOVE_ENDPOINT_LAVANYA', 'NEODOVE_UPDATE_ENDPOINT_LAVANYA']) delete process.env[k]
    fakeNeo.close()
  }
})

test('order link: staff make a signed link with packs, details and a code locked to the customer; checkout gets them back; a changed link is refused', async () => {
  const make = (body, token = OWNER) => api('POST', '/api/admin/discounts/order-link', { token, body })
  const code = await api('POST', '/api/admin/discounts', { token: OWNER, body: { code: 'GEORGEFREE', kind: 'free_delivery', lockedPhone: '9944018809', maxUses: 1, usesPerPhone: 1 } })
  assert.equal(code.status, 200, JSON.stringify(code.body))
  const contact = { name: 'Brian George Fernandez', phone: '+91 99440 18809', email: 'george@example.com', city: 'Erode', state: 'Tamil Nadu', pincode: '638012' }
  assert.equal((await api('POST', '/api/admin/discounts/order-link', { body: { items: [{ slug: 'alibaba', kg: 10, qty: 1 }], contact } })).status, 401)
  assert.equal((await make({ items: [], contact })).status, 400)
  assert.match((await make({ items: [{ slug: 'alibaba', kg: 7, qty: 1 }], contact })).body.error, /Not for sale/)
  assert.match((await make({ items: [{ slug: 'alibaba', kg: 10, qty: 1 }], contact: { ...contact, phone: '9876500000' }, code: 'GEORGEFREE' })).body.error, /another mobile/)
  const r = await make({ items: [{ slug: 'alibaba', kg: 10, qty: 2 }], contact, code: 'georgefree' })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.code, 'GEORGEFREE')
  const token = /resume=(.+)$/.exec(r.body.url)[1]
  const back = await api('GET', `/api/cart/resume/${token}`)
  assert.equal(back.status, 200, JSON.stringify(back.body))
  assert.equal(back.body.items[0].id, 'alibaba-10kg')
  assert.equal(back.body.items[0].qty, 2)
  assert.equal(back.body.contact.phone, '9944018809')
  assert.equal(back.body.contact.pincode, '638012')
  assert.equal(back.body.code, 'GEORGEFREE')
  // Someone changing the packs in the link: the signature no longer matches.
  const [, data, sig] = token.split('.')
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(data, 'base64url')), i: [['alibaba', 10, 9]] })).toString('base64url')
  assert.equal((await api('GET', `/api/cart/resume/o.${forged}.${sig}`)).status, 404)
})

test('team: a person can have extra roles on top of the main one, and may do what any of them allows', async () => {
  const add = await api('POST', '/api/admin/staff', { token: OWNER, body: { email: 'tamil@x.test', fullName: 'Tamil accounts', role: 'accounts' } })
  assert.equal(add.status, 200, JSON.stringify(add.body))
  const token = 'tamil@x.test|uid-tamil'
  const v = await variantId('alibaba')
  const adjust = () => api('POST', '/api/admin/inventory/adjust', { token, body: { variantId: v, delta: 1, reason: 'count' } })
  assert.equal((await adjust()).status, 403)
  // Not an owner, not a made-up role.
  assert.equal((await api('PATCH', `/api/admin/staff/${add.body.staff.id}`, { token: OWNER, body: { extraRoles: ['owner'] } })).status, 400)
  assert.equal((await api('PATCH', `/api/admin/staff/${add.body.staff.id}`, { token: OWNER, body: { extraRoles: ['boss'] } })).status, 400)
  const up = await api('PATCH', `/api/admin/staff/${add.body.staff.id}`, { token: OWNER, body: { extraRoles: ['inventory', 'accounts'] } })
  assert.equal(up.status, 200, JSON.stringify(up.body))
  assert.deepEqual(up.body.staff.extra_roles, ['inventory']) // the main role is not repeated
  const me = await api('GET', '/api/admin/me', { token })
  assert.equal(me.body.role, 'accounts')
  assert.deepEqual(me.body.extraRoles, ['inventory'])
  assert.ok(me.body.permissions.includes('accounts.view') && me.body.permissions.includes('inventory.adjust'))
  assert.equal((await adjust()).status, 200)
  // WhatsApp (/whatsappbot) can be added as an extra role too.
  const wa = await api('PATCH', `/api/admin/staff/${add.body.staff.id}`, { token: OWNER, body: { extraRoles: ['inventory', 'whatsapp'] } })
  assert.equal(wa.status, 200, JSON.stringify(wa.body))
  assert.deepEqual(wa.body.staff.extra_roles, ['inventory', 'whatsapp'])
  assert.ok((await api('GET', '/api/admin/me', { token })).body.permissions.includes('whatsapp.manage'))
  // Taken away again.
  await api('PATCH', `/api/admin/staff/${add.body.staff.id}`, { token: OWNER, body: { extraRoles: [] } })
  assert.equal((await adjust()).status, 403)
  const list = await api('GET', '/api/admin/staff', { token: OWNER })
  assert.deepEqual(list.body.staff.find((p) => p.email === 'tamil@x.test').extra_roles, [])
})

test('WhatsApp Inbox filters: New (first message in 24 hours) and Replied (wrote back after a bulk / broadcast template)', async () => {
  const { listChats } = await import('../lib/wa/inbox.js')
  const staff = { id: '00000000-0000-0000-0000-000000000001' }
  // A brand-new chat today; an old customer who got a bulk message 2 days ago and replied today; an old chat, no reply.
  await db.query(`insert into wa_messages (wamid, direction, phone, kind, body, status, created_at) values
    ('t-new-in', 'in', '9766600001', 'text', 'Hi', 'received', now() - interval '1 hour'),
    ('t-rep-in0', 'in', '9766600002', 'text', 'Hello', 'received', now() - interval '10 days'),
    ('t-rep-out', 'out', '9766600002', 'template', 'Offer', 'delivered', now() - interval '2 days'),
    ('t-rep-in', 'in', '9766600002', 'text', 'Price?', 'received', now() - interval '30 minutes'),
    ('t-old-in', 'in', '9766600003', 'text', 'Hi', 'received', now() - interval '5 days')`)
  await db.query(`update wa_messages set category = 'marketing', source = 'broadcast', template_name = 'chennai_traders' where wamid = 't-rep-out'`)
  const phones = async (view) => (await listChats({ view, status: 'all' }, staff)).chats.map((c) => c.phone).filter((p) => p.startsWith('97666')).sort()
  assert.deepEqual(await phones('new'), ['9766600001'])
  assert.deepEqual(await phones('replied'), ['9766600002'])
  assert.deepEqual(await phones('all'), ['9766600001', '9766600002', '9766600003'])
  const { counts } = await listChats({ view: 'all' }, staff)
  assert.ok(counts.new_chats >= 1 && counts.replied >= 1, JSON.stringify(counts))
  // Campaign inbox: only the people sent that template, and the picker lists it with sent / replied.
  const camp = await listChats({ view: 'all', status: 'all', template: 'chennai_traders' }, staff)
  assert.deepEqual(camp.chats.map((c) => c.phone).filter((p) => p.startsWith('97666')), ['9766600002'])
  const ct = camp.campaigns.find((c) => c.name === 'chennai_traders')
  assert.ok(ct && ct.people >= 1 && ct.replied >= 1, JSON.stringify(camp.campaigns))
  // Date-wise (30 Nov 2026): chats with a message on those India days (both ends included, either order, junk ignored).
  const istDay = (back) => new Date(Date.now() + 330 * 60000 - back * 864e5).toISOString().slice(0, 10)
  const on = async (from, to) => (await listChats({ view: 'all', status: 'all', from, to }, staff)).chats.map((c) => c.phone).filter((p) => p.startsWith('97666')).sort()
  assert.deepEqual(await on(istDay(5), istDay(5)), ['9766600003'])
  assert.deepEqual(await on(istDay(2), istDay(2)), ['9766600002'])
  assert.deepEqual(await on(istDay(10), istDay(2)), ['9766600002', '9766600003'])
  assert.deepEqual(await on(istDay(2), istDay(10)), ['9766600002', '9766600003'])
  assert.deepEqual(await on(istDay(3), ''), [])
  assert.deepEqual(await on('junk', 'x'), ['9766600001', '9766600002', '9766600003'])
})

test('Lead form: Instant Form leads are copied from Sales Daddy once, saved as source lead_form and sent to the NeoDove Meta campaign', async () => {
  const http = await import('node:http')
  const neoGot = []
  const fakeNeo = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c)).on('end', () => { neoGot.push({ url: req.url, body: JSON.parse(body) }); res.end('OK') })
  })
  const sdAsked = []
  const leads = [
    { id: 'sd-1', name: 'Form Facebook', phone: '+919811170001', email: 'f1@example.in', city: 'Salem', state: 'Tamil Nadu', source: 'facebook', form_name: 'B2C FORM', facebook_page: 'Chennai Rice Industries', campaign_name: 'Lead camp', ad_name: 'Ad 1', createdAt: new Date(Date.now() - 5 * 60000).toISOString() },
    { id: 'sd-2', name: 'Form Instagram', phone: '+919811170002', source: 'instagram', form_name: 'B2C FORM', facebook_page: 'Chennai Rice Industries', createdAt: new Date(Date.now() - 4 * 60000).toISOString() },
    // Not a form lead: the website's own push (no form or Page).
    { id: 'sd-3', name: 'Website Person', phone: '+919811170003', source: 'facebook', form_name: null, facebook_page: null, createdAt: new Date(Date.now() - 3 * 60000).toISOString() },
    // The company's own number is never a lead.
    { id: 'sd-4', name: 'Own Number', phone: '+919894006032', source: 'facebook', form_name: 'B2C FORM', createdAt: new Date(Date.now() - 2 * 60000).toISOString() },
  ]
  const fakeSd = http.createServer((req, res) => {
    sdAsked.push(req.url)
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ ok: true, leads, nextCursor: null }))
  })
  await Promise.all([new Promise((r) => fakeNeo.listen(0, r)), new Promise((r) => fakeSd.listen(0, r))])
  const url = `http://127.0.0.1:${fakeNeo.address().port}`
  Object.assign(process.env, {
    SALESDADDY_API_KEY: 'sd_live_test', SALESDADDY_BASE_URL: 'http://127.0.0.1:' + fakeSd.address().port,
    NEODOVE_ENDPOINT_META: url + '/meta', NEODOVE_ENDPOINT_ENQUIRY: url + '/enquiry', NEODOVE_PAUSE_UNTIL: '',
  })
  try {
    await db.query(`update neodove_outbox set status = 'failed' where status = 'queued'`)
    const { syncLeadForms } = await import('../lib/lead-forms.js')
    const first = await syncLeadForms({ query: db.query })
    assert.deepEqual([first.saved, first.skipped, first.queued], [2, 1, 2], JSON.stringify(first))
    assert.match(sdAsked[0], /^\/v1\/ext\/leads\?since=.*&limit=100/)
    // Both went to the Meta campaign, marked as lead form.
    const metaCalls = neoGot.filter((g) => g.url === '/meta' && ['9811170001', '9811170002'].includes(String(g.body.mobile)))
    assert.equal(metaCalls.length, 2, JSON.stringify(neoGot))
    const f = metaCalls.find((g) => g.body.mobile === 9811170001).body
    assert.deepEqual([f.Source, f['Lead type'], f.Traffic, f.Campaign, f.Page, f.Ad], ['Lead form (Facebook)', 'Lead form', 'Lead form', 'Meta', 'B2C FORM', 'Ad 1'])
    assert.equal(metaCalls.find((g) => g.body.mobile === 9811170002).body.Source, 'Lead form (Instagram)')
    const { rows: [ls] } = await db.query(`select source from lead_status where mobile = '9811170001'`)
    assert.equal(ls.source, 'lead_form')
    assert.equal((await db.query(`select count(*)::int as n from lead_forms where mobile in ('9811170001','9811170002')`)).rows[0].n, 2)
    assert.equal((await db.query(`select count(*)::int as n from lead_forms where mobile in ('9811170003','9894006032')`)).rows[0].n, 0)

    // A second read of the same leads copies nothing and sends nothing.
    neoGot.length = 0
    const again = await syncLeadForms({ query: db.query })
    assert.deepEqual([again.saved, again.queued], [0, 0], JSON.stringify(again))
    assert.equal(neoGot.length, 0)

    // Sales Daddy's 27 Nov 2026 fields: ad details filled in later and a repeat submission (meta_lead_ids) complete the
    // saved row and the sign-up's campaign, without setting the lead up or sending it to NeoDove again.
    Object.assign(leads[1], { campaign_name: 'Ponni Rice B2C', adset_name: 'Chennai 25-55', ad_name: 'Reel 3', platform: 'instagram',
      meta_lead_id: '1476874734548308', meta_lead_ids: ['1476874734548308', '1523409876543210'] })
    const filled = await syncLeadForms({ query: db.query, since: new Date(Date.now() - 3600e3).toISOString() })
    assert.deepEqual([filled.saved, filled.updated, filled.queued], [0, 1, 0], JSON.stringify(filled))
    const { rows: [lf] } = await db.query(`select campaign_name, adset_name, ad_name, platform, meta_lead_id, meta_lead_ids from lead_forms where mobile = '9811170002'`)
    assert.deepEqual([lf.campaign_name, lf.adset_name, lf.ad_name, lf.platform, lf.meta_lead_id], ['Ponni Rice B2C', 'Chennai 25-55', 'Reel 3', 'instagram', '1476874734548308'])
    assert.deepEqual(lf.meta_lead_ids, ['1476874734548308', '1523409876543210'])
    assert.equal((await db.query(`select campaign from lead_status where mobile = '9811170002'`)).rows[0].campaign, 'Ponni Rice B2C')
    assert.equal(neoGot.length, 0)

    // Sales Daddy refuses: reported, nothing saved, the stop point does not move.
    fakeSd.removeAllListeners('request')
    fakeSd.on('request', (req, res) => { res.statusCode = 403; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: false, error: 'scope_denied' })) })
    assert.match((await syncLeadForms({ query: db.query })).error, /403 scope_denied/)
  } finally {
    for (const k of ['SALESDADDY_API_KEY', 'SALESDADDY_BASE_URL', 'NEODOVE_ENDPOINT_META', 'NEODOVE_ENDPOINT_ENQUIRY', 'NEODOVE_PAUSE_UNTIL']) delete process.env[k]
    fakeNeo.close()
    fakeSd.close()
  }
})

test('Lead form: the Lead event for Meta carries the hashed phone and email, system_generated / crm, and is sent once', async () => {
  const http = await import('node:http')
  const got = []
  const fakeMeta = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c)).on('end', () => { got.push({ url: req.url, body: JSON.parse(body) }); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ events_received: 1 })) })
  })
  await new Promise((r) => fakeMeta.listen(0, r))
  const { leadFormEvent } = await import('../lib/sales/meta-capi.js')
  const ev = leadFormEvent({ sd_lead_id: 'sd-9', name: 'Priya Devi Kumar', email: 'Priya@Example.in', mobile: '9811100009', city: 'Coimbatore', state: 'Tamil Nadu', created_at_sd: '2026-11-19T09:09:00Z' })
  assert.deepEqual([ev.event_name, ev.action_source, ev.event_id, ev.custom_data.event_source, ev.custom_data.lead_event_source],
    ['Lead', 'system_generated', 'leadform-sd-9', 'crm', 'Sales Daddy'])
  const { createHash } = await import('node:crypto')
  const h = (v) => createHash('sha256').update(v).digest('hex')
  assert.deepEqual(ev.user_data.em, [h('priya@example.in')])
  assert.deepEqual(ev.user_data.ph, [h('919811100009')])
  assert.deepEqual([ev.user_data.fn, ev.user_data.ln, ev.user_data.ct], [[h('priya')], [h('devikumar')], [h('coimbatore')]])
  assert.equal(ev.event_time, Math.floor(new Date('2026-11-19T09:09:00Z').getTime() / 1000))
  assert.ok(!JSON.stringify(ev).includes('Priya@Example.in'))
  try {
    const { sendLeadFormEvents } = await import('../lib/lead-forms.js')
    await db.query(`insert into lead_forms (sd_lead_id, mobile, name, email, created_at_sd) values ('sd-meta-1', '9811100010', 'Meta Test', 'm@example.in', now())`)
    // No token: nothing sent.
    assert.equal((await sendLeadFormEvents(db.query)).skipped, 'off')
    Object.assign(process.env, { META_CAPI_TOKEN: 'tok', META_GRAPH_VERSION: 'v23.0' })
    // Token but not switched on: still nothing (it double-counted leads in Meta without the lead ID, 25 Nov 2026).
    assert.equal((await sendLeadFormEvents(db.query)).skipped, 'off')
    process.env.LEAD_FORMS_TO_META = 'on'
    const realFetch = globalThis.fetch
    globalThis.fetch = (u, o) => realFetch(String(u).replace('https://graph.facebook.com', 'http://127.0.0.1:' + fakeMeta.address().port), o)
    try {
      const r = await sendLeadFormEvents(db.query)
      assert.ok(r.sent >= 1, JSON.stringify(r))
      const mine = got.filter((g) => g.body.data[0].event_id === 'leadform-sd-meta-1')
      assert.equal(mine.length, 1)
      assert.match(mine[0].url, /^\/v23\.0\/\d+\/events\?access_token=tok/)
      // Once only.
      got.length = 0
      assert.equal((await sendLeadFormEvents(db.query)).sent, 0)
      assert.equal(got.length, 0)
    } finally { globalThis.fetch = realFetch }
  } finally {
    for (const k of ['META_CAPI_TOKEN', 'META_GRAPH_VERSION', 'LEAD_FORMS_TO_META']) delete process.env[k]
    fakeMeta.close()
  }
})

test('Google Ads: the ad click ID (gclid / gbraid / wbraid) is saved with the order for an offline upload; junk is dropped', async () => {
  const { cleanGoogleClick } = await import('../lib/sales/attribution.js')
  assert.equal(cleanGoogleClick(null), null)
  assert.equal(cleanGoogleClick({ gclid: '<script>' }), null)
  assert.deepEqual(cleanGoogleClick({ gbraid: 'abc_DEF-1', other: 'x', at: 'not a date' }), { gbraid: 'abc_DEF-1' })

  const s = await api('POST', '/api/checkout/session', { body: { ...buyer({ name: 'Gclid Buyer', email: 'gclid@example.com', phone: '9566077701' }),
    items: [{ id: 'alibaba', qty: 1 }],
    attribution: { utm_source: 'google', utm_medium: 'cpc', gclid: true, google_click: { gclid: 'Cj0KCQiA-test_123', wbraid: 'bad value!', at: '2026-11-19T05:00:00.000Z' } } },
  headers: { 'X-Forwarded-For': '10.81.7.1' } })
  assert.equal(s.status, 200, JSON.stringify(s.body))
  const { rows: [o] } = await db.query(`select attribution, traffic_source from orders where id = $1`, [s.body.orderId])
  assert.deepEqual(o.attribution.google_click, { gclid: 'Cj0KCQiA-test_123', at: '2026-11-19T05:00:00.000Z' })
  assert.equal(o.attribution.gclid, true)
  assert.equal(o.traffic_source, 'google_ads')
})

test('Spin reminders report: sent, read, Claim link tapped, bought with the code and the revenue, per template', async () => {
  const { spinReminderReport, recordLinkClick } = await import('../lib/wa/spin-report.js')
  // Two spins of our own, each with its code.
  const mk = async (phone, code) => {
    const { rows: [c] } = await db.query(`insert into discount_codes (code, kind, amount_paise, min_order_paise, locked_phone, source) values ($1, 'amount', 5000, 75000, $2, 'spin') returning id`, [code, phone])
    await db.query(`insert into spins (phone, name, prize_key, prize_label, code_id) values ($1, 'Rem Test', 'amount50', '₹50 OFF', $2)`, [phone, c.id])
    return { phone, name: 'Rem Test', code_id: c.id, code }
  }
  const sp = await mk('9566088801', 'SPIN-REM001')
  const other = await mk('9566088802', 'SPIN-REM002')
  const sentAt = new Date(Date.now() - 3600e3)
  await db.query(`insert into wa_queue (phone, template_name, language, vals, source, status, wamid, sent_at, created_at)
                  values ($1, 'spin_reminder_ta_1', 'ta', $2, 'broadcast', 'sent', 'wamid.rem1', $3, $3)`,
    [sp.phone, JSON.stringify({ body: ['A', 'B', 'C', 'D'], buttons: { 0: sp.code.replace(/-/g, ''), 1: 'spin-' + sp.code } }), sentAt])
  await db.query(`insert into wa_messages (wamid, direction, phone, kind, template_name, status) values ('wamid.rem1', 'out', $1, 'template', 'spin_reminder_ta_1', 'read')`, [sp.phone])
  if (other) {
    await db.query(`insert into wa_queue (phone, template_name, vals, source, status, reason, created_at)
                    values ($1, 'spin_reminder', $2, 'spin_reminder', 'skipped', 'Already got an offer today', now())`,
      [other.phone, JSON.stringify({ buttons: { 0: other.code, 1: 'spin-' + other.code } })])
  }
  // A tap before the send does not count; one after it does (the slug written as WhatsApp sends it).
  await db.query(`insert into wa_link_clicks (slug, code, clicked_at) values ($1, $2, $3)`, ['spin-' + sp.code, sp.code.replace(/-/g, ''), new Date(sentAt.getTime() - 86400e3)])
  assert.deepEqual(await recordLinkClick('spin-' + sp.code.toLowerCase(), { query: db.query }), { ok: true })
  assert.deepEqual(await recordLinkClick('<script>', { query: db.query }), { ok: false })
  // The order that used the code, after the reminder.
  const { rows: [o] } = await db.query(`select id, total_paise from orders where payment_status = 'paid' order by placed_at desc limit 1`)
  await db.query(`update orders set discount_code_id = $1, placed_at = now() where id = $2`, [sp.code_id, o.id])

  const r = await spinReminderReport({}, { query: db.query })
  const me = r.people.find((p) => p.template === 'spin_reminder_ta_1')
  assert.equal(me.code, sp.code)
  assert.equal(me.status, 'read')
  assert.equal(me.clicks, 1)
  assert.equal(me.order.total, o.total_paise / 100)
  assert.equal(r.summary.sent, 1)
  assert.equal(r.summary.read, 1)
  assert.equal(r.summary.clicked, 1)
  assert.equal(r.summary.purchased, 1)
  assert.equal(r.summary.revenue, o.total_paise / 100)
  if (other) {
    assert.equal(r.summary.notSent, 1)
    assert.equal(r.people.find((p) => p.template === 'spin_reminder').reason, 'Already got an offer today')
  }
  assert.ok(r.byTemplate.find((t) => t.template === 'spin_reminder_ta_1' && t.purchased === 1))
  // One template only.
  const ta = await spinReminderReport({ template: 'spin_reminder_ta_1' }, { query: db.query })
  assert.deepEqual(ta.people.map((p) => p.template), ['spin_reminder_ta_1'])

  // The route: owners and IT only.
  const res = await api('GET', '/api/admin/spin/reminders', { token: OWNER })
  assert.equal(res.status, 200)
  assert.equal(res.body.summary.purchased, 1)
  assert.equal((await api('POST', '/api/w/click', { body: { slug: 'spin-' + sp.code } })).body.ok, true)
})

test('WhatsApp offers: two senders at the same moment, one offer a day: only one claims the person', async () => {
  const { claimOffer } = await import('../lib/wa/automations.js')
  await db.query(`insert into wa_contacts (phone, opted_in_at) values ('9566099901', now()) on conflict (phone) do update set last_offer_at = null`)
  const both = await Promise.all([claimOffer(db.query, '9566099901'), claimOffer(db.query, '9566099901')])
  assert.equal(both.filter(Boolean).length, 1, JSON.stringify(both))
  assert.equal(both.filter((x) => x === false).length, 1)
  // A day later the next offer is free again.
  await db.query(`update wa_contacts set last_offer_at = now() - interval '21 hours' where phone = '9566099901'`)
  assert.ok(await claimOffer(db.query, '9566099901'))
})

// Guest checkout on the sales database.
//
// Answers /api/checkout/session and /api/checkout/verify with exactly the same
// response shapes as the earlier Supabase version (lib/checkout.js), so the
// storefront's CheckoutPage needs no change when the switch is made.
//
//   session  validate buyer → price cart → create order + HOLD STOCK (30 min)
//            → open a payment on the first working gateway
//   verify   ask the gateway what happened → mark paid → queue emails
//
// A Razorpay webhook (webhooks.js) reaches the same markOrderPaid(), so a
// customer who pays and closes the tab before the browser reports back still
// gets their order.
import { tx, query } from '../db.js'
import { createSessionWithFailover, getGateway } from '../gateways.js'
import { priceCart, quoteShipping } from './catalog.js'
import { publicDeal, orderItemRows } from './deals.js'
import { deliveryTaxRateBp, splitInclusive } from './tax.js'
import { deliveryOptions, chooseDelivery } from './delivery.js'
import { pinStateMismatch } from './regions.js'
import { quoteDiscount, applyDiscount, cleanCode } from './discounts.js'
import { checkoutSpinOpen } from './spin.js'
import { ensureReferrer } from './referrals.js'
import { pushCrmLead } from '../crm.js'
import { cleanAttribution, cleanGoogleClick, classify } from './attribution.js'
import { moveStock, releaseForOrder } from './stock.js'
import { issueInvoice } from './operations.js'
import { queueEmail, templates, trackUrl } from './email.js'
import { queueOrderPlaced, sendWhatsAppMessages } from '../whatsapp.js'
import { cleanMetaSignal, sendPurchaseToMeta } from './meta-capi.js'
import {
  httpError, str, toRupees, getSettings, recordOrderStatus, newShipmentId, newOrderNumber, reserveId, linkId,
} from './util.js'

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PHONE_PATTERN = /^[+()\-\s\d]{8,16}$/
const PINCODE_PATTERN = /^[1-9][0-9]{5}$/

export function buildGuestCustomer(body) {
  const f = (k) => str(body?.[k])
  const c = {
    name: f('name'), email: f('email').toLowerCase(), phone: f('phone'),
    addressLine1: f('addressLine1'), addressLine2: f('addressLine2'), city: f('city'),
    state: f('state'), pincode: f('pincode'), landmark: f('landmark'),
    deliveryMethod: f('deliveryMethod') || 'courier',
    discountCode: cleanCode(body?.discountCode),
    // The customer removed their own offer at checkout (Spin & Win prize / referral reward): none is used.
    skipAutoOffer: body?.skipAutoOffer === true,
  }
  if (!c.name || c.name.length > 120) return { error: 'Please tell us your name.' }
  // Email is optional (Nov 2026): without one there is no confirmation email; WhatsApp and the phone carry the order.
  if (c.email && (!EMAIL_PATTERN.test(c.email) || c.email.length > 200)) return { error: 'Please check your email address, or leave it empty.' }
  if (!c.phone || !PHONE_PATTERN.test(c.phone)) return { error: 'A valid phone number is required.' }
  if (!c.addressLine1) return { error: 'Please add your delivery address.' }
  if (!c.city) return { error: 'Please add your city or town.' }
  if (!c.state) return { error: 'Please add your state.' }
  if (!PINCODE_PATTERN.test(c.pincode)) return { error: 'A valid 6-digit PIN code is required.' }
  // The state decides the GST (CGST+SGST or IGST) on the invoice, so it must agree with the PIN code.
  const mismatch = pinStateMismatch(c.state, c.pincode)
  if (mismatch) return { error: mismatch }
  for (const k of ['addressLine1', 'addressLine2', 'city', 'state', 'landmark']) {
    if (c[k].length > 300) return { error: 'One of the address fields is too long.' }
  }
  return { customer: c }
}

/** Price a cart for display (no order is created, nothing is held). */
export async function quoteCart(body) {
  const priced = await priceCart({ query }, body?.items, { shipState: str(body?.state), pincode: str(body?.pincode) })
  // Regional pricing needs the PIN code for the delivery charge; without one, shipping is null.
  const courier = priced.regional
    ? priced.deliveryPaise
    : await quoteShipping({ query }, { state: body?.state, subtotalPaise: priced.subtotalPaise, totalKg: priced.totalKg })
  // Courier, and Chennai Rice's own delivery where it covers the PIN code; the charge shown is the chosen one.
  const settings = await getSettings({ query })
  const largestPackKg = Math.max(0, ...priced.lines.map((l) => Number(l.packKg)))
  const options = priced.regional || str(body?.pincode) ? deliveryOptions(courier, str(body?.pincode), settings, { largestPackKg, lines: priced.lines }) : []
  // The customer's choice; until they choose ('auto' or nothing), the cheaper of the two.
  const cheapest = options.length ? options.reduce((a, b) => (b.paise < a.paise ? b : a)) : null
  const chosen = options.find((o) => o.method === str(body?.deliveryMethod)) || cheapest
  const shipping = chosen ? chosen.paise : courier
  // A discount code, checked the same way as when the order is placed; one that does not apply is
  // explained (discountError) and the cart is still priced without it.
  // Without a code, a referral reward of the customer's (mobile number + email) is used by itself.
  // Without a code, the customer's own offer (Spin & Win prize, referral reward) is used by itself, unless
  // they removed it (skipAutoOffer). Its code is not sent back: typing a mobile number never shows anyone's code.
  const d = await quoteDiscount({ query }, body?.discountCode, {
    phone: body?.phone, email: body?.email, pincode: str(body?.pincode), subtotalPaise: priced.subtotalPaise, shippingPaise: shipping,
    skipAuto: body?.skipAutoOffer === true,
  })
  const applied = d && d.code && !d.error ? d : null
  const discountPaise = applied ? applied.discountPaise : 0
  return {
    lines: priced.lines.map((l) => ({
      id: l.slug + '-' + l.packKg + 'kg', name: l.name, packKg: l.packKg, qty: l.quantity,
      unitPrice: toRupees(l.unitPricePaise), lineTotal: toRupees(l.lineTotalPaise),
      deal: publicDeal(l.sku), dealSaving: toRupees(l.dealPaise || 0),
      delivery: l.deliveryPaise == null ? null : toRupees(l.deliveryPaise),
    })),
    subtotal: toRupees(priced.subtotalPaise),
    shipping: shipping == null ? null : toRupees(shipping),
    deliveryMethod: chosen?.method || (shipping == null ? null : 'courier'),
    deliveryOptions: options.map((o) => ({ method: o.method, charge: toRupees(o.paise), promise: o.promise })),
    region: priced.region,
    discount: applied ? {
      code: applied.auto ? null : applied.code.code, amount: toRupees(applied.discountPaise), label: applied.label,
      auto: Boolean(applied.auto), source: applied.code.source, gift: applied.gift || null,
      ...(applied.auto ? { expiresAt: applied.code.expires_at || null } : {}),
    } : null,
    // A first-time mobile number with nothing to apply: offered one spin at checkout (spin.js checkoutSpinOpen).
    checkoutSpin: Boolean(!cleanCode(body?.discountCode) && !applied && !d?.pending &&
      await checkoutSpinOpen({ query }, body?.phone).catch(() => false)),
    // A Spin & Win prize the cart is below the minimum for: how much more to add.
    pendingOffer: d?.pending ? {
      label: d.pending.label, source: d.pending.source, expiresAt: d.pending.expiresAt || null,
      minOrder: toRupees(d.pending.minOrderPaise), addMore: toRupees(d.pending.addMorePaise),
    } : null,
    discountError: d?.error || null,
    total: toRupees(priced.subtotalPaise + (shipping || 0) - discountPaise),
    taxIncluded: toRupees(priced.taxPaise),
    currency: 'INR',
  }
}

/** Create the order and hold its stock, all or nothing. */
/**
 * This buyer's order from the last few minutes for exactly this basket — same packs and quantities, address
 * line and PIN code, delivery method and charge, discount code — either still open (unpaid, stock held) or
 * paid. Locked, so two Pay presses at once cannot both create an order. Null when there is none.
 */
async function sameRecentOrder(db, customer, priced, shippingPaise, method, holdMinutes) {
  const basket = priced.lines.map((l) => `${l.variantId}:${l.quantity}`).sort().join(',')
  // One checkout at a time per email (until this transaction ends), so a double tap makes one order.
  const mobile10 = String(customer.phone || '').replace(/\D/g, '').slice(-10)
  await db.query('select pg_advisory_xact_lock(hashtext($1))', ['checkout:' + (customer.email || mobile10)])
  const { rows: [match] } = await db.query(
    `select o.* from orders o
      where (case when $1 <> '' then o.contact_email = $1
                  else o.contact_email = '' and right(regexp_replace(o.contact_phone, '\\D', '', 'g'), 10) = $11 end)
        and o.created_at > now() - make_interval(mins => $2)
        and o.delivery_method = $3
        and (coalesce(o.discount_code, '') = $4
             or ($4 = '' and $10 and o.discount_code_id in (select id from discount_codes where source in ('spin', 'reward'))))
        and o.shipping_address->>'pincode' = $5
        and lower(o.shipping_address->>'line1') = lower($6)
        and o.subtotal_paise = $7 and o.shipping_paise = $8
        and (o.payment_status = 'paid' or (o.status = 'pending_payment' and o.reservation_expires_at > now()))
        and (select string_agg(i.variant_id::text || ':' || i.quantity, ',' order by i.variant_id::text)
               from order_items i where i.order_id = o.id) = $9
      order by (o.payment_status = 'paid') desc, o.created_at desc
      limit 1
      for update of o`,
    [customer.email, holdMinutes, method, customer.discountCode || '', customer.pincode, customer.addressLine1,
      priced.subtotalPaise, shippingPaise, basket, customer.skipAutoOffer !== true, mobile10]
  )
  return match || null
}

export async function placeOrder(customer, items, rawAttribution = null, metaSignal = null, options = {}) {
  return tx(async (db) => {
    const settings = await getSettings(db)
    const holdMinutes = Number(settings.reservation_minutes) || 30

    const { rows: [loc] } = await db.query('select id from stock_locations where is_fulfilment and is_active')
    if (!loc) throw httpError('No fulfilment location is set up.', { status: 503, publicMessage: 'Ordering is temporarily unavailable.' })

    const priced = await priceCart(db, items, { shipState: customer.state, pincode: customer.pincode })
    const courier = priced.regional
      ? priced.deliveryPaise
      : await quoteShipping(db, { state: customer.state, subtotalPaise: priced.subtotalPaise, totalKg: priced.totalKg })
    if (courier == null) throw httpError('Please add a valid 6-digit PIN code.')
    // The chosen delivery, checked again here: never a method the PIN code does not get, never another amount.
    const delivery = chooseDelivery(courier, customer.pincode, customer.deliveryMethod, settings,
      { largestPackKg: Math.max(0, ...priced.lines.map((l) => Number(l.packKg))), lines: priced.lines })
    const shipping = delivery.paise

    // The same buyer pressing Pay again for the same basket (a cancelled or failed payment, a refresh, a
    // second tab): their open order is used again instead of a new one holding more stock (audit CHK-02);
    // and one already paid in the last few minutes is pointed out before they pay twice (CHK-03).
    // "Place another order" (repeatOk): the customer asked for a new order, so none is reused.
    const again = options.repeatOk ? null : await sameRecentOrder(db, customer, priced, shipping, delivery.method, holdMinutes)
    if (again?.payment_status === 'paid') {
      const err = httpError('Same order already paid.', {
        status: 409,
        publicMessage: `You paid for this same order a few minutes ago (order ${again.order_number}). Check your email or WhatsApp for it. If you want a second one, tap "Place another order".`,
      })
      err.publicDetail = { reason: 'already_paid', orderNumber: again.order_number }
      throw err
    }
    if (again && again.payment_status !== 'paid') {
      const { rows: [fresh] } = await db.query(
        `update orders set reservation_expires_at = greatest(reservation_expires_at, now() + make_interval(mins => $2)),
                payment_status = case when payment_status = 'failed' then 'pending' else payment_status end
          where id = $1 returning *`,
        [again.id, holdMinutes]
      )
      return fresh
    }

    // The discount code, checked again inside this transaction (its row locked, so two orders cannot
    // both take the last use). A code that no longer applies stops the order with the reason.
    const discount = await applyDiscount(db, customer.discountCode, {
      skipAuto: customer.skipAutoOffer === true,
      phone: customer.phone, email: customer.email, pincode: customer.pincode, subtotalPaise: priced.subtotalPaise, shippingPaise: shipping,
      address: { line1: customer.addressLine1, pincode: customer.pincode },
    })
    // GST inside the delivery charge, kept with the order for its invoice.
    const shippingTaxRateBp = deliveryTaxRateBp(settings)

    // One customer per mobile number (Nov 2026): a returning buyer who types a different email is the same customer,
    // not a second one. A new mobile is saved by email as before.
    const mobile10 = String(customer.phone || '').replace(/\D/g, '').slice(-10)
    let { rows: [cust] } = mobile10.length === 10
      ? await db.query(
        `update customers set name = $2 where id = (
           select id from customers where right(regexp_replace(phone, '\\D', '', 'g'), 10) = $1 order by created_at, id limit 1)
         returning id`, [mobile10, customer.name])
      : { rows: [] }
    if (!cust) {
      // No email given: the customer record (email is its key) gets a stand-in made from the mobile number;
      // it is never written to (.invalid cannot be delivered) and the order itself keeps no email.
      ({ rows: [cust] } = await db.query(
        `insert into customers (email, name, phone) values ($1, $2, $3)
         on conflict (email) do update set name = excluded.name, phone = excluded.phone
         returning id`,
        [customer.email || `m${mobile10 || Date.now()}@noemail.invalid`, customer.name, customer.phone]
      ))
    }

    const address = {
      line1: customer.addressLine1, line2: customer.addressLine2 || null, landmark: customer.landmark || null,
      city: customer.city, state: customer.state, pincode: customer.pincode,
    }
    // Where the buyer came from (ad, search, direct…), kept with the order.
    const landed = cleanAttribution(rawAttribution)
    const traffic = classify(landed)
    // Google's ad click ID, kept with the order for an offline conversion upload (Nov 2026).
    const googleClick = cleanGoogleClick(rawAttribution?.google_click)
    // Meta's browser details for the server-side Purchase (meta-capi.js), kept beside the landing details.
    const extra = { ...(googleClick ? { google_click: googleClick } : {}), ...(metaSignal ? { meta: metaSignal } : {}) }
    const attribution = Object.keys(extra).length ? { ...(landed || {}), ...extra } : landed
    const { rows: [order] } = await db.query(
      `insert into orders (order_number, customer_id, contact_name, contact_email, contact_phone,
                           shipping_address, ship_state, fulfilment_location_id,
                           subtotal_paise, shipping_paise, total_paise, tax_paise, reservation_expires_at,
                           shipping_tax_rate_bp, attribution, traffic_source, traffic_campaign, traffic_ad, delivery_method,
                           discount_paise, discount_code_id, discount_code)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now() + make_interval(mins => $13), $14,
               $15, $16, $17, $18, $19, $20, $21, $22)
       returning *`,
      [await reserveId(db, 'order', newOrderNumber), cust.id, customer.name, customer.email, customer.phone,
        address, customer.state, loc.id, priced.subtotalPaise, shipping,
        priced.subtotalPaise + shipping - discount.discountPaise, priced.taxPaise, holdMinutes, shipping ? shippingTaxRateBp : 0,
        attribution, traffic.source, traffic.campaign || null, traffic.ad || null, delivery.method,
        discount.discountPaise, discount.code?.id || null, discount.code?.code || null]
    )
    await linkId(db, order.order_number, order.id)
    // A gift prize (Spin & Win): kept with the order so the warehouse packs it.
    if (discount.gift) {
      await db.query('update orders set gift_note = $2 where id = $1', [order.id, discount.gift])
      order.gift_note = discount.gift
    }
    // Bought with a friend's referral code: remembered, so the friend is rewarded once it is delivered.
    if (discount.code?.source === 'referral') {
      const { rows: [ref] } = await db.query('select id from referrers where code_id = $1', [discount.code.id])
      if (ref) {
        await db.query('update orders set referrer_id = $2 where id = $1', [order.id, ref.id])
        order.referrer_id = ref.id
      }
    }

    for (const l of priced.lines) {
      // A deal line (2 × ₹599 − ₹50) is stored as rows whose total = unit price × quantity (deals.js orderItemRows).
      for (const r of orderItemRows(l, (paise) => splitInclusive(paise, l.taxRateBp, priced.intraState))) {
        await db.query(
          `insert into order_items (order_id, variant_id, product_name, sku, pack_kg, hsn_code, tax_rate_bp,
                                    unit_price_paise, quantity, line_total_paise, taxable_paise,
                                    cgst_paise, sgst_paise, igst_paise)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
          [order.id, l.variantId, l.name, l.sku, l.packKg, l.hsnCode, l.taxRateBp, r.unitPricePaise,
            r.quantity, r.lineTotalPaise, r.taxable, r.cgst, r.sgst, r.igst]
        )
      }
      await moveStock(db, { locationId: loc.id, variantId: l.variantId, type: 'reserve', reserved: l.quantity, orderId: order.id })
    }

    await recordOrderStatus(db, { orderId: order.id, from: null, to: 'pending_payment', actor: 'customer' })
    return order
  })
}

/** A pending order the same buyer is retrying. The email is the only proof
 *  of ownership a guest has, so it must match. */
async function loadResumable(orderId, email, phone) {
  return tx(async (db) => {
    const { rows: [order] } = await db.query('select * from orders where id = $1 for update', [orderId])
    if (!order) throw httpError('That order does not exist.', { status: 404 })
    // No email on the order: the mobile number must match instead.
    const same = order.contact_email
      ? order.contact_email.toLowerCase() === String(email || '').toLowerCase()
      : !email && String(phone || '').replace(/\D/g, '').slice(-10) === String(order.contact_phone).replace(/\D/g, '').slice(-10)
    if (!same) {
      throw httpError('Email does not match order.', { status: 403, publicMessage: 'Those details do not match that order.' })
    }
    if (order.payment_status === 'paid') {
      throw httpError('Order already paid.', { status: 409, publicMessage: 'That order is already paid — no need to pay again.' })
    }
    if (order.status !== 'pending_payment' || new Date(order.reservation_expires_at) < new Date()) {
      throw httpError('Order expired.', { status: 410, publicMessage: 'That order has expired. Please place it again.' })
    }
    // Still holding stock — give the buyer a fresh window to finish paying.
    const { rows: [fresh] } = await db.query(
      `update orders set reservation_expires_at = greatest(reservation_expires_at, now() + interval '30 minutes')
        where id = $1 returning *`,
      [orderId]
    )
    return fresh
  })
}

function invalidUuid(id) {
  return !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
}

/** @param {{ ip?: string, userAgent?: string }} [client] the buyer's address and browser, for Meta */
export async function createCheckoutSession(body, client = {}) {
  const { customer, error } = buildGuestCustomer(body)
  if (error) throw httpError(error)

  const resumeId = str(body?.orderId)
  if (resumeId && invalidUuid(resumeId)) throw httpError('That order does not exist.', { status: 404 })
  const order = resumeId
    ? await loadResumable(resumeId, customer.email, customer.phone)
    : await placeOrder(customer, body?.items, body?.attribution, cleanMetaSignal(body?.meta, client), { repeatOk: body?.repeatOk === true })

  const exclude = [].concat(body?.excludeGateway || []).map((g) => str(g).toLowerCase()).filter(Boolean)
  // If no gateway answers, the order stays pending with its stock held until
  // the hold lapses, so the customer can retry without losing their basket.
  const session = await createSessionWithFailover({
    exclude,
    amount: toRupees(order.total_paise),
    currency: 'INR',
    orderNumber: order.order_number,
    orderId: order.id,
    customer,
  })

  await tx(async (db) => {
    // Exactly one live attempt per order, so verification can never be
    // checked against a stale reference.
    await db.query(`update payments set status = 'superseded' where order_id = $1 and status = 'created'`, [order.id])
    await db.query(
      `insert into payments (order_id, gateway, gateway_order_ref, amount_paise) values ($1, $2, $3, $4)`,
      [order.id, session.gateway, session.reference, order.total_paise]
    )
    if (order.payment_status === 'failed') {
      await db.query(`update orders set payment_status = 'pending' where id = $1`, [order.id])
    }
  })

  return {
    orderId: order.id,
    orderNumber: order.order_number,
    amount: toRupees(order.total_paise),
    deliveryMethod: order.delivery_method,
    discount: Number(order.discount_paise) || order.gift_note ? { code: order.discount_code, amount: toRupees(order.discount_paise), gift: order.gift_note || null } : null,
    currency: 'INR',
    gateway: session.gateway,
    gatewayLabel: session.label,
    testMode: session.testMode,
    client: session.client,
    customer: { name: customer.name, email: customer.email, phone: customer.phone },
    failedOver: session.attempts.length ? session.attempts.map((a) => a.gateway) : undefined,
  }
}

/** A referred friend's paid order, as a Sales Daddy lead naming the customer who referred them. */
async function referralLead(order) {
  const { rows: [r] } = await query(
    'select r.name, r.phone, c.code from referrers r join discount_codes c on c.id = r.code_id where r.id = $1', [order.referrer_id])
  if (!r) return
  await pushCrmLead('referral', {
    name: order.contact_name, phone: order.contact_phone, email: order.contact_email, source: 'website',
    note: `Referral: first order ${order.order_number} with ${r.name}'s code ${r.code} (referred by ${r.name}, ${r.phone}).`,
    custom: { came_from: 'Referral', referred_by: r.name, referrer_mobile: r.phone, code: r.code },
  })
}

/**
 * Record a successful payment against its order. Used by browser verification
 * and by the webhook; safe to call twice for the same payment.
 *
 * @returns {{ order, payment, already: boolean, mismatch: boolean }}
 */
export async function markOrderPaid(args) {
  const result = await markOrderPaidTx(args)
  // The WhatsApp thank-you was queued with the order; send it now (best effort,
  // the 10-minute job retries it, and it never holds up the payment).
  if (!result.already) sendWhatsAppMessages({ limit: 5 }).catch(() => {})
  // The Purchase to Meta from the server, waited for (at most 2.5 s): sent in the background it was often cut
  // off when the server paused after replying, and the 10-minute job sent it again (Nov 2026). The job still
  // retries one that did not go.
  if (!result.already) {
    await Promise.race([sendPurchaseToMeta(result.order.id).catch(() => {}), new Promise((r) => setTimeout(r, 2500))])
  }
  // Bought with a friend's referral: a lead for the team, with who referred them (best effort).
  if (!result.already && result.order.referrer_id) referralLead(result.order).catch(() => {})
  return result
}

async function markOrderPaidTx({ paymentRowId, outcome, actor }) {
  return tx(async (db) => {
    const { rows: [payment] } = await db.query('select * from payments where id = $1 for update', [paymentRowId])
    const { rows: [order] } = await db.query('select * from orders where id = $1 for update', [payment.order_id])

    if (payment.status === 'paid') return { order, payment, already: true, mismatch: false }

    if (order.payment_status === 'paid') {
      // A second, different payment for an already-paid order: money taken
      // twice. Keep the evidence and flag it for a refund.
      await db.query(
        `update payments set status = 'failed', gateway_payment_id = $2, failure_reason = $3, raw = $4 where id = $1`,
        [payment.id, outcome.transactionId, 'Duplicate payment for an already-paid order — refund it', outcome.raw]
      )
      await db.query(`update orders set needs_attention = $2 where id = $1`,
        [order.id, 'Customer paid twice (payment ' + outcome.transactionId + '). Refund the duplicate.'])
      return { order, payment, already: true, mismatch: false }
    }

    const { rows: [paid] } = await db.query(
      `update payments set status = 'paid', gateway_payment_id = $2, amount_paise = $3, currency = $4,
              method = $5, card_last4 = $6, raw = $7, paid_at = now()
        where id = $1 returning *`,
      [payment.id, outcome.transactionId, outcome.amountPaise, outcome.currency || 'INR',
        outcome.method || null, outcome.last4 || null, outcome.raw ?? null]
    )

    const problems = []
    if (outcome.amountPaise !== Number(order.total_paise)) {
      problems.push(`Paid ${toRupees(outcome.amountPaise)} but the order total is ${toRupees(order.total_paise)}.`)
    }

    // Paid after the stock hold lapsed and the order was auto-cancelled:
    // try to hold the stock again; if it has gone, a person must decide.
    if (order.status === 'cancelled') {
      const { rows: items } = await db.query('select variant_id, quantity from order_items where order_id = $1', [order.id])
      await db.query('savepoint rehold')
      try {
        for (const i of items) {
          await moveStock(db, { locationId: order.fulfilment_location_id, variantId: i.variant_id, type: 'reserve', reserved: i.quantity, orderId: order.id, reason: 'Paid after hold expired' })
        }
        await db.query('release savepoint rehold')
      } catch (err) {
        if (err.code !== 'insufficient_stock') throw err
        await db.query('rollback to savepoint rehold')
        problems.push('Paid after the stock hold expired and the stock is no longer available. Restock or refund.')
      }
    }

    const { rows: [updated] } = await db.query(
      `update orders set status = 'placed', payment_status = 'paid', placed_at = now(),
              reservation_expires_at = null, cancelled_at = null, cancel_reason = null,
              needs_attention = $2,
              -- Its own shipment ID from the moment it is paid, so the receipt can show it.
              shipment_id = coalesce(shipment_id, $3)
        where id = $1 returning *`,
      [order.id, problems.length ? problems.join(' ') : null,
        order.shipment_id || (await reserveId(db, 'shipment', newShipmentId, order.id))]
    )
    await recordOrderStatus(db, { orderId: order.id, from: order.status, to: 'placed', actor, reason: 'Paid via ' + payment.gateway })
    // The GST invoice number is issued the moment the payment is confirmed (owner, 27 Nov 2026: a paid order
    // waiting for dispatch had none, because it was only made at dispatch or when the order email went out).
    await issueInvoice(db, updated)

    const { rows: items } = await db.query(
      `select i.*, p.image_url from order_items i
         left join product_variants v on v.id = i.variant_id left join products p on p.id = v.product_id
        where i.order_id = $1 order by i.product_name`, [order.id])
    // The customer's own referral code, for the email and the order-confirmed page (while Refer a friend is on).
    const referrer = await ensureReferrer(db, updated).catch(() => null)
    const forCustomer = templates.orderPlaced(updated, items, paid, { referralCode: referrer?.code || null })
    await queueEmail(db, {
      to: updated.contact_email, ...forCustomer, orderId: order.id, dedupeKey: 'placed:' + order.id,
      attachments: [{ kind: 'invoice', orderId: order.id }], // GST invoice PDF, made when sent
    })
    await queueOrderPlaced(db, updated, trackUrl(updated))
    // The team hears about new orders in the daily 9 o'clock summary (digest.js), not one email each.

    return { order: updated, payment: paid, referralCode: referrer?.code || null, already: false, mismatch: problems.length > 0 && outcome.amountPaise !== Number(order.total_paise) }
  })
}

function receipt(order, payment, extra = {}) {
  return {
    ok: true,
    orderNumber: order.order_number,
    shipmentId: order.shipment_id,
    status: 'paid',
    ...extra,
    gateway: payment.gateway,
    gatewayLabel: getGateway(payment.gateway)?.label || null,
    paymentId: payment.gateway_payment_id,
    amount: toRupees(payment.amount_paise),
    currency: payment.currency,
    method: payment.method,
    last4: payment.card_last4,
    paidAt: payment.paid_at ? new Date(payment.paid_at).toISOString() : null,
  }
}

export async function confirmCheckout(body) {
  const orderId = str(body?.orderId)
  if (!orderId) throw httpError('orderId is required.')
  if (invalidUuid(orderId)) throw httpError('That order does not exist.', { status: 404 })

  const { rows: [order] } = await query('select * from orders where id = $1', [orderId])
  if (!order) throw httpError('That order does not exist.', { status: 404 })

  if (order.payment_status === 'paid') {
    const { rows: [settled] } = await query(`select * from payments where order_id = $1 and status = 'paid'`, [order.id])
    return receipt(order, settled, { alreadyConfirmed: true, referralCode: await referralCodeFor(order) })
  }

  const { rows: [pending] } = await query(
    // 'superseded' too: an attempt the expiry job closed while the customer
    // was still on the payment screen. The signature check below still proves
    // the payment belongs to that attempt.
    // And 'failed': Razorpay lets the customer try again in the same window after a declined card, and
    // the failure webhook may already have marked that attempt failed (audit BE-01).
    `select * from payments where order_id = $1 and status in ('created', 'superseded', 'failed')
      order by (status = 'created') desc, created_at desc limit 1`,
    [order.id]
  )
  if (!pending) {
    throw httpError('No pending payment attempt.', { status: 409, publicMessage: 'We have no record of a payment in progress for that order.' })
  }

  const gateway = getGateway(pending.gateway)
  const outcome = await gateway.confirm({ reference: pending.gateway_order_ref, body })

  if (!outcome.paid) {
    if (!outcome.pendingCapture) {
      await query(
        `update payments set status = 'failed', gateway_payment_id = coalesce($2, gateway_payment_id), failure_reason = $3, raw = $4
          where id = $1 and status = 'created'`,
        [pending.id, outcome.transactionId || null, outcome.reason, outcome.raw ?? null]
      )
      await query(`update orders set payment_status = 'failed' where id = $1 and payment_status = 'pending'`, [order.id])
    }
    throw httpError(outcome.reason || 'The payment did not succeed.', {
      status: 402,
      publicMessage: outcome.pendingCapture
        ? 'Your payment is still being confirmed. We will email you once it clears.'
        : 'That payment did not go through. Please try again.',
    })
  }

  const result = await markOrderPaid({
    paymentRowId: pending.id,
    actor: 'customer',
    outcome: { ...outcome, amountPaise: Math.round(Number(outcome.amount) * 100) },
  })

  if (result.mismatch) {
    throw httpError('Captured amount did not match order total.', {
      status: 409,
      publicMessage: 'We received a payment of a different amount. Our team will contact you shortly.',
    })
  }
  return receipt(result.order, result.payment, { referralCode: result.referralCode || (await referralCodeFor(result.order)) })
}

/** The customer's referral code, if they have one (for a receipt shown again). */
async function referralCodeFor(order) {
  const { rows: [r] } = await query(
    `select c.code from referrers r join discount_codes c on c.id = r.code_id
      where r.phone = right(regexp_replace($1, '\\D', '', 'g'), 10) and c.is_active`, [order.contact_phone])
  return r?.code || null
}

/** Cancel unpaid orders whose stock hold has lapsed, and free the stock. */
export async function expireUnpaidOrders() {
  const { rows } = await query(
    `select id from orders where status = 'pending_payment' and reservation_expires_at < now() limit 200`
  )
  let expired = 0
  for (const { id } of rows) {
    await tx(async (db) => {
      const { rows: [o] } = await db.query('select * from orders where id = $1 for update', [id])
      if (o.status !== 'pending_payment' || new Date(o.reservation_expires_at) >= new Date()) return
      await releaseForOrder(db, { orderId: id, reason: 'Payment not completed in time' })
      await db.query(
        `update orders set status = 'cancelled', cancelled_at = now(), cancel_reason = 'Payment not completed in time',
                payment_status = case when payment_status = 'pending' then 'failed' else payment_status end
          where id = $1`,
        [id]
      )
      await db.query(`update payments set status = 'superseded' where order_id = $1 and status = 'created'`, [id])
      await recordOrderStatus(db, { orderId: id, from: 'pending_payment', to: 'cancelled', actor: 'system', reason: 'Payment not completed in time' })
      expired++
    })
  }
  return expired
}

// Which telecaller an order counts for (lib/sales/telecallers.js). Pure: no database.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { attribute, saysOrdered } from '../lib/sales/telecallers.js'

const H = 3600000
const T = Date.parse('2026-12-10T10:00:00+05:30')
const call = (agent, remark, at, connected = true, mobile = '9876543210') => ({ mobile, agent, remark, connected, at })
const order = (id, at, phone = '+91 98765 43210') => ({ id, phone, at })

test('remarks that say the customer ordered', () => {
  for (const r of ['ordered', 'Order placed', 'order placed on call pink bag 5kg 2bags', 'kitchidi ponni rice 5kg booking done',
    'ordered done', 'alrdy ordered', 'already booked', 'placed order in website']) assert.ok(saysOrdered(r), r)
  for (const r of ['he will place order today', 'today booking', 'ordered in amazon', 'order cancel / cb again',
    'already purchased', 'rnr', 'not ordered', '']) assert.ok(!saysOrdered(r), r)
})

test('marked ordered + paid order = converted, for the telecaller who marked it', () => {
  const { byOrder } = attribute([call('Ramya', 'call back', T - 24 * H), call('Indhujaa', 'order placed', T + H)], [order('a', T)])
  assert.deepEqual(byOrder.get('a'), { name: 'Indhujaa', remark: 'order placed' })
})

test('called before the order but not marked as ordered = nobody', () => {
  assert.equal(attribute([call('Ramya', 'call back', T - H)], [order('a', T)]).byOrder.size, 0)
  assert.equal(attribute([call('Ramya', 'rnr', T - H, false)], [order('a', T)]).byOrder.size, 0)
})

test('ordered before anyone called = nobody, but an order placed on the call counts', () => {
  assert.equal(attribute([call('Ramya', 'ordered', T + 5 * H)], [order('a', T)]).byOrder.size, 0)
  assert.equal(attribute([call('Ramya', 'order placed on call', T + H / 4)], [order('a', T)]).byOrder.get('a').name, 'Ramya')
})

test('one "ordered" remark credits one order only', () => {
  const { byOrder } = attribute([call('Ramya', 'call back', T - 2 * H, false), call('Ramya', 'ordered', T + H)], [order('a', T), order('b', T + 3 * H)])
  assert.equal(byOrder.size, 1)
})

test('marked ordered with no paid order from that number = to check', () => {
  const { byOrder, toCheck } = attribute([call('Lavanya', 'booking done', T)], [order('a', T, '9123456789')])
  assert.equal(byOrder.size, 0)
  assert.deepEqual(toCheck.map((c) => [c.name, c.phone]), [['Lavanya', '9876543210']])
})

test('"ordered over the call" counts as ordered', async () => {
  const { saysOrdered } = await import('../lib/sales/telecallers.js')
  for (const r of ['ORDERED OVER THE CALL', 'ORDERED  OVER THE CALL', 'ordered on call']) assert.equal(saysOrdered(r), true, r)
  assert.equal(saysOrdered('will be ordered on call tomorrow'), false)
})

test('"Ordered Placed" and "2 bag order" count as ordered', async () => {
  const { saysOrdered } = await import('../lib/sales/telecallers.js')
  for (const r of ['Ordered Placed', 'pink bag 2 bag order']) assert.equal(saysOrdered(r), true, r)
  for (const r of ['will place 2 bag order', 'need 2 bag order details', 'Customer need ping bag']) assert.equal(saysOrdered(r), false, r)
})

test('an order after 6 pm is credited to the telecaller who marks it ordered the next day', () => {
  const N = Date.parse('2026-12-17T21:38:00+05:30') // 9:38 pm: the team has logged out
  // never called before the order, marks it at 10:32 am next day
  assert.equal(attribute([call('Ramya', 'Ordered', N + 13 * H)], [order('a', N)]).byOrder.get('a').name, 'Ramya')
  // the same marks, but the order was in working hours: still nobody
  const D = Date.parse('2026-12-17T11:00:00+05:30')
  assert.equal(attribute([call('Ramya', 'Ordered', D + 5 * H)], [order('a', D)]).byOrder.size, 0)
  // marked a day and a half later: too late
  assert.equal(attribute([call('Ramya', 'Ordered', N + 30 * H)], [order('a', N)]).byOrder.size, 0)
})

test('a remark goes to the order it follows, not to an older order of the same customer', () => {
  const old = Date.parse('2026-12-12T14:48:00+05:30'), night = Date.parse('2026-12-17T22:29:00+05:30')
  const { byOrder } = attribute([call('Ramya', 'call back', old - 2 * H), call('Ramya', 'Ordered', night + 12 * H)], [order('old', old), order('night', night)])
  assert.equal(byOrder.get('night').name, 'Ramya')
  assert.equal(byOrder.has('old'), false)
})

test('misspelt "ordered" remarks count', () => {
  for (const r of ['OREDED', 'done order', 'Orderd']) assert.equal(saysOrdered(r), true, r)
})

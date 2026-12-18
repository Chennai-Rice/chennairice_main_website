// Orders that count as a WhatsApp campaign sale (owner, 17 Dec 2026), in one place for every page and report:
// a paid order, placed within 3 days after a broadcast message reached the buyer's mobile, that did not come through
// another tagged link (an order placed from a Meta or Google ad link stays with Meta or Google).
export const WA_CAMPAIGN_SOURCE = 'whatsapp_campaign'
export const WA_CAMPAIGN_DAYS = 3

const ten = (c) => `right(regexp_replace(coalesce(${c}, ''), '[^0-9]', '', 'g'), 10)`

/** SQL boolean: is the order under alias `o` a WhatsApp campaign sale? False when there is no order (left joins). */
// ARRAY(subquery) is evaluated once per statement (an InitPlan), however many rows or joins use it; a plain IN (subquery)
// was re-run per row inside the big report queries and held the database for minutes (18 Dec 2026).
export const isWaCampaign = (o = 'o') => `coalesce(${o}.id = any(array(
  select wo.id from orders wo
    join (select ${ten('q.phone')} as p, q.sent_at
            from wa_queue q join wa_messages m on m.wamid = q.wamid
           where q.broadcast_id is not null and q.status = 'sent' and m.status in ('delivered', 'read')) r
      on r.p = ${ten('wo.contact_phone')}
     and coalesce(wo.placed_at, wo.created_at) >= r.sent_at
     and coalesce(wo.placed_at, wo.created_at) < r.sent_at + interval '${WA_CAMPAIGN_DAYS} days'
   where wo.payment_status in ('paid', 'partially_refunded') and wo.status not in ('cancelled', 'returned')
     and coalesce(nullif(wo.traffic_source, ''), 'direct') ~ '^(direct|whatsapp)')), false)`

/** SQL text: the order's source for reports — 'whatsapp_campaign' for a campaign sale, else its own link's source. */
export const orderSource = (o = 'o') => `(case when ${isWaCampaign(o)} then '${WA_CAMPAIGN_SOURCE}' else coalesce(nullif(${o}.traffic_source, ''), 'direct') end)`

import React from "react";
import { formatRupees } from "../utils/format.js";
import { hasFreeDelivery, linePrice } from "../utils/deal.js";
import "./packoffer.css";

/**
 * The pack's offer, in plain sums (owner, 2 Dec 2026): "Free delivery" and, for a multi-bag deal,
 * "2 bags: ₹599 × 2 = ₹1,198 − ₹50 = ₹1,148 · Save ₹50". Nothing when the pack has neither.
 * compact: the product card's one-line version.
 */
export default function PackOffer({ size, compact = false }) {
  if (!size || size.price == null) return null;
  const free = hasFreeDelivery(size);
  const deal = size.deal;
  if (!free && !deal) return null;
  const n = deal?.qty;
  const full = deal ? size.price * n : 0;
  const offer = deal ? linePrice(size.price, n, deal) : 0;

  if (compact) {
    return (
      <p className="pack-offer pack-offer--compact">
        {/* One line (owner, 3 Dec 2026): "Free delivery · Buy 2 & save ₹50". */}
        <span className="pack-offer-line">
          {free && <span className="pack-offer-free">Free delivery</span>}
          {free && deal && <span className="pack-offer-dot" aria-hidden="true">·</span>}
          {deal && <span className="pack-offer-deal">Buy {n} &amp; save {formatRupees(deal.save)}</span>}
        </span>
      </p>
    );
  }
  return (
    <div className="pack-offer" role="note" aria-label="Offer on this pack">
      <p className="pack-offer-head">
        <span className="pack-offer-badge">Offer</span>
        {formatRupees(size.price)} a bag{free ? " · Free delivery included" : ""}
      </p>
      {deal && (
        <p className="pack-offer-sum">
          {n} bags: {formatRupees(size.price)} × {n} = <s>{formatRupees(full)}</s> − {formatRupees(deal.save)} ={" "}
          <strong>{formatRupees(offer)}</strong>
          <span className="pack-offer-save">Save {formatRupees(deal.save)}</span>
        </p>
      )}
    </div>
  );
}

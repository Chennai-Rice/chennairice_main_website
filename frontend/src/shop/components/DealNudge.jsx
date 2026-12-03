import React from "react";
import { useCart } from "../hooks/useCart.jsx";
import { formatRupees } from "../utils/format.js";
import { dealSaving } from "../utils/deal.js";
import "./packoffer.css";

/**
 * The multi-bag deal, said where the customer is deciding (owner, 3 Dec 2026):
 *   short of a full set → highlighted "Add 1 more bag and save ₹50 · Free delivery" with a one-tap "+ Add 1 bag";
 *   a full set → "2-bag offer applied: you save ₹50 · Free delivery".
 * variant "row": inside a cart line; "bar": above the "Proceed to cart" bar.
 */
export default function DealNudge({ item, variant = "row" }) {
  const { setQty } = useCart();
  const deal = item?.deal;
  if (!deal || !(deal.qty > 1)) return null;
  const short = (deal.qty - (item.qty % deal.qty)) % deal.qty; // bags still needed for the next set
  const saved = dealSaving(deal, item.qty);
  const free = item.freeDelivery ? " · Free delivery" : "";

  if (short === 0) {
    if (variant === "bar") return null; // the bar itself says what was saved
    return (
      <p className="deal-nudge deal-nudge--done" role="status">
        <span className="deal-nudge-icon" aria-hidden="true">✓</span>
        <span>{deal.qty}-bag offer applied: <strong>you save {formatRupees(saved)}</strong>{free}</span>
      </p>
    );
  }
  const bags = short === 1 ? "1 more bag" : `${short} more bags`;
  return (
    <div className={`deal-nudge deal-nudge--${variant}`} role="status">
      <span className="deal-nudge-icon" aria-hidden="true">🎁</span>
      <span className="deal-nudge-text">
        Add {bags} and <strong>save {formatRupees(deal.save)}</strong>{free}
      </span>
      <button
        type="button"
        className="deal-nudge-btn"
        onClick={() => setQty(item.id, item.qty + short)}
        aria-label={`Add ${bags} of ${item.name} and save ${formatRupees(deal.save)}`}
      >
        + Add {short === 1 ? "1 bag" : `${short} bags`}
      </button>
    </div>
  );
}

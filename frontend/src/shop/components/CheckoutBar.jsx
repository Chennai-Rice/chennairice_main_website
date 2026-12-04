import React, { useCallback, useState } from "react";
import { Link } from "react-router-dom";
import { useCart } from "../hooks/useCart.jsx";
import BarDealStrip from "./BarDealStrip.jsx";
import { dealSaving } from "../utils/deal.js";
import { formatRupees } from "../utils/format.js";

const BagGlyph = () => (
  <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
    <path
      d="M6 8h12l-1 12H7z"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinejoin="round"
    />
    <path d="M9 8V6a3 3 0 0 1 6 0v2" fill="none" stroke="currentColor" strokeWidth="1.8" />
  </svg>
);

const ChevronRight = () => (
  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false">
    <path d="M9 5l7 7-7 7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

/**
 * Floating pill, fixed to the bottom of the viewport, that only renders once
 * something is in the cart — a shortcut to /cart from anywhere on the page
 * without scrolling back up to the header's cart icon.
 */
export default function CheckoutBar() {
  const { items, count, lastAdded, setQty } = useCart();
  // The deal just completed from the strip: kept on screen in green until its animation tucks it away.
  const [won, setWon] = useState(null);
  const endWon = useCallback(() => setWon(null), []);

  if (count === 0) return null;

  // The multi-bag deal (Dec 2026): a pack short of its set gets the strip behind the bar ("Add 1 more bag · save
  // ₹50 · Free delivery", one-tap add); what the deals saved and free delivery are said on the bar itself.
  const shortOfDeal = items.find((i) => i.deal?.qty > 1 && i.qty % i.deal.qty !== 0);
  const saved = items.reduce((t, i) => t + dealSaving(i.deal, i.qty), 0);
  const allFree = items.every((i) => i.freeDelivery);
  const strip = won ? won.item : shortOfDeal;
  const add = (short) => {
    setWon({ item: shortOfDeal, save: shortOfDeal.deal.save });
    setQty(shortOfDeal.id, shortOfDeal.qty + short);
  };

  return (
    <div className="checkout-bar" role="status">
      {strip && <BarDealStrip key={strip.id} item={strip} done={won ? won.save : 0} onAdd={add} onDone={endWon} />}
      {/* To the cart, so the basket can be reviewed before paying; the cart
          page carries on to checkout. */}
      <Link className="checkout-bar-link" to="/cart">
        {/* The pack added last, small; the plain bag icon when it has no picture. */}
        <span className={`checkout-bar-icon${lastAdded?.image ? " has-thumb" : ""}`} aria-hidden="true">
          {lastAdded?.image ? <img src={lastAdded.image} alt="" width="40" height="40" /> : <BagGlyph />}
        </span>
        <span className="checkout-bar-text">
          <strong>Proceed to cart</strong>
          <span className="checkout-bar-count">
            {count} {count === 1 ? "item" : "items"} in cart
            {saved > 0 && <span key={saved} className={`checkout-bar-saved${won ? " is-pop" : ""}`}> · {formatRupees(saved)} saved</span>}
            {allFree && <span className="checkout-bar-saved"> · Free delivery in TN</span>}
          </span>
        </span>
        <span className="checkout-bar-chevron" aria-hidden="true">
          <ChevronRight />
        </span>
      </Link>
    </div>
  );
}

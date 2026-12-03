import React from "react";
import { formatRupees } from "../utils/format.js";
import "./deliverychoice.css";

/**
 * Checkout: how the order should reach the customer, once the PIN code is known. Shown only where
 * Chennai Rice's own team delivers (the server lists the options); elsewhere the courier is the only
 * way, so nothing is shown.
 *
 * The courier is the highlighted choice, "Safest delivery" (owner, 3 Dec 2026: Kitchidi Ponni 26 kg,
 * courier ₹350 a bag): sealed and tracked to the door, its charge shown large. Our own team stays beside
 * it as the faster, cheaper choice, with what it saves worked out from the two real charges.
 * bags: how many bags the charge covers ("₹700 · ₹350 × 2 bags").
 */
const LABEL = { courier: "Courier", in_house: "Chennai Rice delivery" };

function TruckIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 6.5h10.5v9H3z" /><path d="M13.5 10h3.8l2.7 3v2.5h-6.5" /><circle cx="7" cy="17.5" r="1.8" /><circle cx="17" cy="17.5" r="1.8" />
    </svg>
  );
}
function ShieldIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 3 5 6v5.5c0 4.3 3 7.9 7 9.5 4-1.6 7-5.2 7-9.5V6z" /><path d="m8.8 12 2.3 2.3 4.2-4.6" />
    </svg>
  );
}

export default function DeliveryChoice({ options, value, onChange, disabled, bags = 0 }) {
  const courier = options.find((o) => o.method === "courier");
  const own = options.find((o) => o.method === "in_house");
  if (!courier || !own) return null;
  const saves = Math.round((courier.charge - own.charge) * 100) / 100;
  // The charge a bag, when it divides evenly ("₹350 × 2 bags"); else just how many bags it covers.
  const perBag = (charge) => {
    if (!(bags > 1)) return "";
    const each = (charge * 100) / bags;
    return Number.isInteger(Math.round(each * 1000) / 1000) ? `${formatRupees(each / 100)} × ${bags} bags` : `for ${bags} bags`;
  };

  return (
    <fieldset className="delivery-choice" disabled={disabled}>
      <legend className="delivery-choice-title">How should we deliver?</legend>
      {[courier, own].map((o) => {
        const isOwn = o.method === "in_house";
        return (
          <label
            key={o.method}
            className={"delivery-option" + (isOwn ? " delivery-option--own" : " delivery-option--safe") + (value === o.method ? " is-selected" : "")}
          >
            <input type="radio" name="deliveryMethod" value={o.method} checked={value === o.method} onChange={() => onChange(o.method)} />
            <span className="delivery-option-icon">{isOwn ? <TruckIcon /> : <ShieldIcon />}</span>
            <span className="delivery-option-text">
              <span className="delivery-option-name">
                {LABEL[o.method]}
                {isOwn
                  ? <span className="delivery-option-tag delivery-option-tag--own">Our own team</span>
                  : <span className="delivery-option-tag delivery-option-tag--safe">Safest delivery</span>}
              </span>
              {!isOwn && <span className="delivery-option-note">Sealed bag, tracked to your door</span>}
              {/* No delivery days or hours here (owner, 3 Dec 2026). */}
              {isOwn && saves > 0 && <span className="delivery-option-gain">{formatRupees(saves)} less than courier</span>}
            </span>
            <span className="delivery-option-price">
              <span className="delivery-option-amount">{formatRupees(o.charge)}</span>
              {perBag(o.charge) && <span className="delivery-option-per">{perBag(o.charge)}</span>}
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}

import React, { useEffect, useState } from "react";
import { formatRupees } from "../utils/format.js";
import "./discountcode.css";

/**
 * Checkout → order summary: "Have a code?". The server checks the code (useCartQuote) and the page
 * shows what it takes off, or why it does not apply. Spin & Win and Refer a friend fill it in
 * (sessionStorage, CheckoutPage). One code per order.
 * The customer's own offer (Spin & Win prize, referral reward) is used by itself once their mobile number is
 * typed, without its code being shown; pendingOffer is a Spin & Win prize the cart is below the minimum for.
 */
const validTill = (d) => (d ? new Date(d).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" }) : "");
// The server's "Enter your mobile number above to use this code.": not an error before the number is typed.
const NEEDS_PHONE = /mobile number above/i;
const SHOW_CODE_BOX = true; // back on (owner, 17 Dec 2026) for WhatsApp campaign codes

export default function DiscountCode({
  applied, discount, error, checking, onApply, onRemove, disabled,
  phoneReady = true, pendingOffer = null, total = null, autoRemoved = false, onRemoveAuto, onRestoreAuto,
}) {
  const [open, setOpen] = useState(true); // the box shows straight away, as in the owner's sample
  const [text, setText] = useState(applied || "");
  useEffect(() => {
    if (applied) { setOpen(true); setText(applied); }
  }, [applied]);

  // The customer's Spin & Win prize, used by itself (no code typed).
  if (discount?.auto && !applied && discount.source === "spin") {
    return (
      <div className="summary-row discount-row discount-auto">
        <dt>
          Spin &amp; Win prize applied <span className="discount-code-chip">{discount.gift ? discount.gift : discount.label}</span>
          {onRemoveAuto && <button type="button" className="discount-remove" onClick={onRemoveAuto} disabled={disabled}>Remove</button>}
          {discount.expiresAt && <span className="discount-auto-note">Valid till {validTill(discount.expiresAt)}</span>}
        </dt>
        <dd>{discount.gift ? "FREE" : "−" + formatRupees(discount.amount)}</dd>
        {discount.gift && <p className="discount-gift">🎁 {discount.gift}, packed with your order</p>}
      </div>
    );
  }

  // The customer's referral reward: used by itself (no code typed), nothing to remove.
  if (discount?.auto && !applied) {
    return (
      <div className="summary-row discount-row">
        <dt>Referral reward <span className="discount-code-chip">Thank you!</span></dt>
        <dd>−{formatRupees(discount.amount)}</dd>
      </div>
    );
  }

  if (applied && discount) {
    // After Apply (owner, 17 Dec 2026): say plainly what was saved and the final price before payment.
    const success = discount.amount > 0 && (
      <div className="summary-row discount-success" role="status">
        <dt><span className="discount-success-tick" aria-hidden="true">✓</span> {discount.code} applied! You saved {formatRupees(discount.amount)}</dt>
        {total != null && <dd><span className="discount-success-label">Final price</span> {formatRupees(total)}</dd>}
      </div>
    );
    return (
      <>
      <div className="summary-row discount-row">
        <dt>
          Discount <span className="discount-code-chip">{discount.code}</span>
          <button type="button" className="discount-remove" onClick={() => { onRemove(); setText(""); }} disabled={disabled}>Remove</button>
        </dt>
        <dd>{discount.gift ? "FREE" : "−" + formatRupees(discount.amount)}</dd>
        {discount.gift && <p className="discount-gift">🎁 {discount.gift}, packed with your order</p>}
      </div>
      {success}
      </>
    );
  }

  // A Spin & Win prize waiting for a bigger cart, or one the customer removed: said above the code box.
  const offerNote = !applied && pendingOffer ? (
    <p className="discount-pending" role="status">
      Add {formatRupees(pendingOffer.addMore)} more to use your Spin &amp; Win prize ({pendingOffer.label}).
    </p>
  ) : !applied && autoRemoved && onRestoreAuto ? (
    <p className="discount-pending">
      Your offer is not applied.{" "}
      <button type="button" className="discount-remove" onClick={onRestoreAuto} disabled={disabled}>Use it again</button>
    </p>
  ) : null;

  // The box for typing a code is hidden (owner, 4 Dec 2026). Codes that arrive by themselves still work:
  // Spin & Win prizes, referral rewards and referral links (shown above). Set SHOW_CODE_BOX to bring it back.
  if (!SHOW_CODE_BOX && !applied) return offerNote ? <div className="discount-open">{offerNote}</div> : null;

  if (!open) {
    return (
      <div className="discount-open">
        {offerNote}
        <button type="button" className="discount-link" onClick={() => setOpen(true)} disabled={disabled}>Have an offer code?</button>
      </div>
    );
  }

  function apply(e) {
    e.preventDefault();
    const code = text.trim().toUpperCase().replace(/\s+/g, "");
    if (code) onApply(code);
  }

  return (
    <div className="discount-box">
      {offerNote}
      <label className="discount-label" htmlFor="discount-code">
        Have an offer code?
        <span className="discount-sub">Apply it here and save more on this order</span>
      </label>
      {/* A ticket (owner's sample, 17 Dec 2026): notched ends, a double edge, the % ticket icon, a line, the box and a round Apply. */}
      <div className="discount-ticket-edge"><div className="discount-ticket">
      <div className="discount-ticket-line"><div className="discount-entry">
        <span className="discount-tag" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z" />
            <path d="M9 9h.01" /><path d="m15 9-6 6" /><path d="M15 15h.01" />
          </svg>
        </span>
        <span className="discount-divider" aria-hidden="true" />
        <input
          id="discount-code"
          className="discount-input"
          value={text}
          onChange={(e) => setText(e.target.value.toUpperCase())}
          onKeyDown={(e) => { if (e.key === "Enter") apply(e); }}
          placeholder="Enter code"
          autoComplete="off"
          autoCapitalize="characters"
          maxLength={24}
          disabled={disabled}
          aria-invalid={Boolean(applied && error)}
          aria-describedby={applied && error ? "discount-error" : undefined}
        />
        <button type="button" className="discount-apply" onClick={apply} disabled={disabled || !text.trim()}>
          {checking ? "Checking…" : "Apply"}
        </button>
      </div></div>
      </div></div>
      {applied && error && !phoneReady && NEEDS_PHONE.test(error) && (
        <p className="discount-hint" role="status">Enter your mobile number above to use this code.</p>
      )}
      {applied && error && !(!phoneReady && NEEDS_PHONE.test(error)) && (
        <p id="discount-error" className="discount-error" role="alert">
          {error}{" "}
          <button type="button" className="discount-remove" onClick={() => { onRemove(); setText(""); }}>Remove code</button>
        </p>
      )}
    </div>
  );
}

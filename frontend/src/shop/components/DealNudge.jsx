import React, { useLayoutEffect, useRef } from "react";
import gsap from "gsap";
import { useCart } from "../hooks/useCart.jsx";
import { formatRupees } from "../utils/format.js";
import { dealSaving } from "../utils/deal.js";
import "./packoffer.css";

const reduced = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/**
 * The multi-bag deal in a cart line, quick-commerce style (owner, 3 Dec 2026), the same feel as the strip on the
 * "Proceed to cart" bar (BarDealStrip): one slim card that never jumps between layouts.
 *   short of a set → "Add 1 more bag · save ₹50 · Free delivery", a "+ Add" button and a track (1 of 2 bags);
 *   a full set     → the track fills, the card turns green, the tick pops and "₹50 saved" counts up.
 * It slides open when it first shows; going back (a bag removed) the track drains and it turns amber again.
 * GSAP; no motion when the phone asks for reduced motion.
 */
export default function DealNudge({ item }) {
  const { setQty } = useCart();
  const root = useRef(null);
  const fill = useRef(null);
  const num = useRef(null);
  const deal = item?.deal;
  const valid = !!deal && deal.qty > 1;
  const have = valid ? item.qty % deal.qty : 0;
  const done = valid && have === 0;
  const short = valid ? (done ? 0 : deal.qty - have) : 0;
  const saved = valid ? dealSaving(deal, item.qty) : 0;
  const ratio = valid ? (done ? 1 : have / deal.qty) : 0;
  const first = useRef(true);

  useLayoutEffect(() => {
    if (!root.current) return undefined;
    const still = reduced();
    const ctx = gsap.context(() => {
      if (first.current) {
        // In: slide open, then the track fills to where the cart is.
        first.current = false;
        if (still) { gsap.set(fill.current, { scaleX: ratio }); return; }
        gsap.fromTo(root.current, { height: 0, opacity: 0, y: -8 }, { height: "auto", opacity: 1, y: 0, duration: 0.45, ease: "power3.out", clearProps: "height" });
        gsap.fromTo(fill.current, { scaleX: 0 }, { scaleX: ratio, duration: 0.6, delay: 0.25, ease: "power3.out" });
        return;
      }
      if (still) { gsap.set(fill.current, { scaleX: ratio }); return; }
      const tl = gsap.timeline();
      tl.to(fill.current, { scaleX: ratio, duration: 0.4, ease: "power2.out" });
      if (done) {
        // Won: the message pops in, the tick spins in, the saving counts up, the card gives a little bounce.
        const counter = { v: 0 };
        tl.fromTo(".dn-msg", { y: 10, opacity: 0 }, { y: 0, opacity: 1, duration: 0.35, ease: "back.out(2)" }, "<0.1")
          .fromTo(".dn-tick", { scale: 0, rotate: -120 }, { scale: 1, rotate: 0, duration: 0.45, ease: "back.out(2.5)" }, "<")
          .to(counter, { v: saved, duration: 0.6, ease: "power2.out", onUpdate: () => { if (num.current) num.current.textContent = formatRupees(Math.round(counter.v)); } }, "<")
          .fromTo(root.current, { scale: 1 }, { scale: 1.025, duration: 0.15, yoyo: true, repeat: 1, ease: "power1.inOut" }, "<");
      } else {
        tl.fromTo(".dn-msg", { y: -8, opacity: 0 }, { y: 0, opacity: 1, duration: 0.3, ease: "power2.out" }, "<");
      }
    }, root);
    return () => ctx.kill(); // keep where the track got to; the next change animates on from there
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [done, have]);

  if (!valid) return null;
  const free = item.freeDelivery ? <span className="dn-sub"> · Free delivery in TN</span> : null;
  const bags = short === 1 ? "1 more bag" : `${short} more bags`;

  const tap = (e) => {
    if (!reduced()) gsap.fromTo(e.currentTarget, { scale: 0.88 }, { scale: 1, duration: 0.35, ease: "back.out(3)" });
    setQty(item.id, item.qty + short);
  };

  return (
    <div ref={root} className={`deal-nudge dn${done ? " deal-nudge--done dn--won" : ""}`} role="status" aria-live="polite">
      <div className="dn-row">
        {done ? (
          <p className="dn-msg dn-text">
            <span className="dn-tick" aria-hidden="true">✓</span>
            <span><strong><span ref={num}>{formatRupees(saved)}</span> saved</strong> · {deal.qty}-bag offer applied{free}</span>
          </p>
        ) : (
          <p className="dn-msg dn-text">
            Add {bags} · <strong>save {formatRupees(deal.save)}</strong>{free}
          </p>
        )}
        {!done && (
          <button type="button" className="dn-add" onClick={tap} aria-label={`Add ${bags} of ${item.name} and save ${formatRupees(deal.save)}`}>
            <span aria-hidden="true">+</span> Add
          </button>
        )}
      </div>
      <div className="dn-track" aria-hidden="true">
        <span ref={fill} className="dn-fill" />
      </div>
      <span className="dn-count" aria-hidden="true">{done ? deal.qty : have} of {deal.qty} bags</span>
    </div>
  );
}

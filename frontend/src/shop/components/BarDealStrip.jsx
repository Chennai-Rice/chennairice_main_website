import React, { useLayoutEffect, useRef } from "react";
import gsap from "gsap";
import { formatRupees } from "../utils/format.js";
import "./bardealstrip.css";

const reduced = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/**
 * The multi-bag deal on the floating "Proceed to cart" bar, quick-commerce style (owner, 3 Dec 2026): a slim strip
 * tucked behind the top of the bar. It slides up with "Add 1 more bag · save ₹50", a progress track (1 of 2 bags)
 * and a "+ Add" button; on tap the track fills, the strip turns green ("₹50 saved · Free delivery"), then it tucks
 * back behind the bar (onDone). GSAP; no motion when the phone asks for reduced motion.
 *
 * item: the cart line short of its set; done: the saving just won (rupees) — the green state; onAdd; onDone.
 */
export default function BarDealStrip({ item, done = 0, onAdd, onDone }) {
  const root = useRef(null);
  const fill = useRef(null);
  const deal = item?.deal;
  const have = deal ? (done ? deal.qty : item.qty % deal.qty) : 0;
  const short = deal ? deal.qty - have : 0;

  // In: slide up from behind the bar, then the track fills to where the cart is.
  useLayoutEffect(() => {
    if (!root.current) return undefined;
    const ctx = gsap.context(() => {
      if (reduced()) { gsap.set(fill.current, { scaleX: have / deal.qty }); return; }
      gsap.fromTo(root.current, { yPercent: 70, opacity: 0 }, { yPercent: 0, opacity: 1, duration: 0.45, ease: "back.out(1.6)" });
      gsap.fromTo(fill.current, { scaleX: 0 }, { scaleX: have / deal.qty, duration: 0.6, delay: 0.2, ease: "power3.out" });
    }, root);
    return () => ctx.revert();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Won: fill the track, pop the strip green, then tuck it away behind the bar.
  useLayoutEffect(() => {
    if (!done || !root.current) return undefined;
    if (reduced()) { const t = setTimeout(() => onDone?.(), 1600); return () => clearTimeout(t); }
    const ctx = gsap.context(() => {
      gsap.timeline({ onComplete: () => onDone?.() })
        .to(fill.current, { scaleX: 1, duration: 0.35, ease: "power2.out" })
        .fromTo(".bds-won", { y: 10, opacity: 0, scale: 0.9 }, { y: 0, opacity: 1, scale: 1, duration: 0.35, ease: "back.out(2)" }, "<0.1")
        .fromTo(root.current, { scale: 1 }, { scale: 1.03, duration: 0.15, yoyo: true, repeat: 1, ease: "power1.inOut" }, "<")
        .to(root.current, { yPercent: 80, opacity: 0, duration: 0.4, ease: "power2.in" }, "+=1.3");
    }, root);
    return () => ctx.revert();
  }, [done, onDone]);

  if (!deal) return null;

  const tap = (e) => {
    if (!reduced()) gsap.fromTo(e.currentTarget, { scale: 0.88 }, { scale: 1, duration: 0.35, ease: "back.out(3)" });
    onAdd?.(short);
  };

  return (
    <div ref={root} className={`bds${done ? " bds--won" : ""}`} role="status" aria-live="polite">
      <div className="bds-row">
        {done ? (
          <p className="bds-text bds-won">
            <span className="bds-tick" aria-hidden="true">✓</span>
            <strong>{formatRupees(done)} saved</strong>
            {item.freeDelivery && <span className="bds-sub"> · Free delivery in TN</span>}
          </p>
        ) : (
          <p className="bds-text">
            Add {short === 1 ? "1 more bag" : `${short} more bags`} · <strong>save {formatRupees(deal.save)}</strong>
            {item.freeDelivery && <span className="bds-sub"> · Free delivery in TN</span>}
          </p>
        )}
        {!done && (
          <button type="button" className="bds-add" onClick={tap} aria-label={`Add ${short} more and save ${formatRupees(deal.save)}`}>
            <span aria-hidden="true">+</span> Add
          </button>
        )}
      </div>
      <div className="bds-track" aria-hidden="true">
        <span ref={fill} className="bds-fill" />
      </div>
      <span className="bds-count" aria-hidden="true">{have} of {deal.qty} bags</span>
    </div>
  );
}

import React, { useLayoutEffect, useRef } from "react";
import gsap from "gsap";
import { formatRupees } from "../utils/format.js";
import { dealSaving, hasFreeDelivery, linePrice } from "../utils/deal.js";
import "./packoffer.css";

const reduced = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/**
 * The pack's offer: "Free delivery" and, for a multi-bag deal, "Buy 2 · save ₹50".
 * compact: the product card's one-line version (two chips).
 * Otherwise the product page's "Available offers" (owner, 4 Dec 2026, minimal like Flipkart / Amazon): a white card
 * under the price, one row per offer with a line icon. The deal row has "Pick 2 bags"; once 2 bags are picked it
 * reads "Applied · ₹50 saved" with a soft green wash. GSAP: rows fade up; no motion on reduced-motion phones.
 */
export default function PackOffer({ size, compact = false, qty = 1, onPickQty }) {
  if (!size || size.price == null) return null;
  const free = hasFreeDelivery(size);
  const deal = size.deal;
  if (!free && !deal) return null;

  if (compact) {
    const n = deal?.qty;
    return (
      <p className="pack-offer pack-offer--compact">
        {/* One line (owner, 3 Dec 2026): "Free delivery" and "Buy 2 & save ₹50" as two chips. */}
        <span className="pack-offer-line">
          {free && <span className="pack-offer-free">Free delivery in TN</span>}
          {deal && <span className="pack-offer-deal">Buy {n} &amp; save {formatRupees(deal.save)}</span>}
        </span>
      </p>
    );
  }
  return <OfferTicket size={size} free={free} deal={deal} qty={qty} onPickQty={onPickQty} />;
}

function OfferTicket({ size, free, deal, qty, onPickQty }) {
  const root = useRef(null);
  const savedNum = useRef(null);
  const first = useRef(true);
  const n = deal?.qty || 0;
  const won = Boolean(deal) && qty >= n;
  const full = deal ? size.price * n : 0;
  const offer = deal ? linePrice(size.price, n, deal) : 0;
  const saved = deal ? dealSaving(deal, qty) : 0;

  // In: the rows fade up one after the other.
  useLayoutEffect(() => {
    if (!root.current || reduced()) return undefined;
    const ctx = gsap.context(() => {
      gsap.fromTo(".po-row", { y: 8, opacity: 0 }, { y: 0, opacity: 1, duration: 0.45, stagger: 0.08, ease: "power2.out", delay: 0.1 });
    }, root);
    return () => ctx.revert();
  }, []);

  // The offer applied (or undone): a soft green wash over the deal row, the tick pops, the saving counts up.
  useLayoutEffect(() => {
    if (first.current) { first.current = false; return undefined; }
    if (!root.current || !deal || reduced()) return undefined;
    const ctx = gsap.context(() => {
      if (won) {
        const c = { v: 0 };
        gsap.timeline()
          .fromTo(".po-row--deal", { backgroundColor: "rgba(56, 142, 60, 0.18)" }, { backgroundColor: "rgba(56, 142, 60, 0)", duration: 1.2, ease: "power2.out" })
          .fromTo(".po-applied", { x: 8, opacity: 0 }, { x: 0, opacity: 1, duration: 0.35, ease: "power2.out" }, "<")
          .fromTo(".po-check", { scale: 0 }, { scale: 1, duration: 0.4, ease: "back.out(3)" }, "<0.05")
          .to(c, { v: saved, duration: 0.6, ease: "power2.out", onUpdate: () => { if (savedNum.current) savedNum.current.textContent = formatRupees(Math.round(c.v)); } }, "<");
      } else {
        gsap.fromTo(".po-pick", { opacity: 0 }, { opacity: 1, duration: 0.3 });
      }
    }, root);
    return () => ctx.kill();
  }, [won]); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = () => onPickQty?.(n);

  return (
    <section ref={root} className={`po${won ? " po--won" : ""}`} aria-label="Available offers">
      <h3 className="po-heading">Available offers</h3>
      <ul className="po-list">
        {deal && (
          <li className="po-row po-row--deal">
            <TagIcon />
            <div className="po-text">
              <p className="po-line"><strong>Buy {n} bags, save {formatRupees(deal.save)}.</strong> {n} bags for {formatRupees(offer)} <s>{formatRupees(full)}</s></p>
            </div>
            {won ? (
              <span className="po-applied" role="status">
                <span className="po-check" aria-hidden="true">
                  <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M2.5 6.2 5 8.6 9.6 3.6" /></svg>
                </span>
                Applied · <span ref={savedNum}>{formatRupees(saved)}</span> saved
              </span>
            ) : (
              <button type="button" className="po-pick" onClick={pick} disabled={!onPickQty}>Pick {n} bags</button>
            )}
          </li>
        )}
        {free && (
          <li className="po-row">
            <TruckIcon />
            <div className="po-text">
              <p className="po-line"><strong>Free delivery in Tamil Nadu.</strong> <span className="po-muted">Other states: courier charge at checkout.</span></p>
            </div>
          </li>
        )}
      </ul>
    </section>
  );
}

const TagIcon = () => (
  <svg className="po-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 12.2V4.5A1.5 1.5 0 0 1 4.5 3h7.7l8.8 8.8a1.5 1.5 0 0 1 0 2.1l-7.1 7.1a1.5 1.5 0 0 1-2.1 0z" />
    <circle cx="8" cy="8" r="1.4" />
  </svg>
);
const TruckIcon = () => (
  <svg className="po-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 6h11v10H3zM14 9h4l3 3v4h-7z" />
    <circle cx="7" cy="17" r="1.8" />
    <circle cx="17" cy="17" r="1.8" />
  </svg>
);

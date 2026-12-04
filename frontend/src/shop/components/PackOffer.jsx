import React, { useLayoutEffect, useRef } from "react";
import gsap from "gsap";
import { formatRupees } from "../utils/format.js";
import { dealSaving, hasFreeDelivery, linePrice } from "../utils/deal.js";
import "./packoffer.css";

const reduced = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/**
 * The pack's offer: "Free delivery" and, for a multi-bag deal, "Buy 2 · save ₹50".
 * compact: the product card's one-line version (two chips).
 * Otherwise the product page's coupon card (owner, 4 Dec 2026, Blinkit / Zepto / Flipkart style): a ticket with a
 * gift tile, the deal in big type, the 2-bag sum, and one tap to pick 2 bags. It follows the bags picked (qty):
 * short of a set it is amber with "Pick 2 bags"; with a full set it turns green, the tick pops and the price counts
 * down to the offer price. GSAP: slides in, a shine sweeps across now and then; no motion on reduced-motion phones.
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
  const priceNum = useRef(null);
  const first = useRef(true);
  const n = deal?.qty || 0;
  const won = Boolean(deal) && qty >= n;
  const full = deal ? size.price * n : 0;
  const offer = deal ? linePrice(size.price, n, deal) : 0;
  const saved = deal ? dealSaving(deal, qty) : 0;

  // In: the card rises, the gift tile pops, the lines follow; a shine sweeps across every few seconds.
  useLayoutEffect(() => {
    if (!root.current || reduced()) return undefined;
    const ctx = gsap.context(() => {
      const tl = gsap.timeline();
      tl.fromTo(root.current, { y: 14, opacity: 0, scale: 0.98 }, { y: 0, opacity: 1, scale: 1, duration: 0.5, ease: "power3.out" })
        .fromTo(".po-tile", { scale: 0, rotate: -25 }, { scale: 1, rotate: 0, duration: 0.55, ease: "back.out(2.6)" }, "-=0.25")
        .fromTo(".po-anim", { y: 10, opacity: 0 }, { y: 0, opacity: 1, duration: 0.4, stagger: 0.07, ease: "power2.out" }, "-=0.35");
      gsap.fromTo(".po-shine", { xPercent: -120 }, { xPercent: 420, duration: 1.1, ease: "power2.inOut", repeat: -1, repeatDelay: 3.2, delay: 0.9 });
      gsap.to(".po-tile-icon", { rotate: 12, duration: 0.18, yoyo: true, repeat: 3, ease: "sine.inOut", delay: 1.1, repeatDelay: 0 });
    }, root);
    return () => ctx.revert();
  }, []);

  // A full set picked (or given back): colour change, tick pop, the 2-bag price counts down to the offer price.
  useLayoutEffect(() => {
    if (first.current) { first.current = false; return undefined; }
    if (!root.current || !deal || reduced()) return undefined;
    const ctx = gsap.context(() => {
      const tl = gsap.timeline();
      if (won) {
        const c = { v: full };
        tl.fromTo(root.current, { scale: 1 }, { scale: 1.03, duration: 0.16, yoyo: true, repeat: 1, ease: "power1.inOut" })
          .fromTo(".po-won", { y: 10, opacity: 0 }, { y: 0, opacity: 1, duration: 0.35, ease: "back.out(2)" }, "<")
          .fromTo(".po-tick", { scale: 0, rotate: -140 }, { scale: 1, rotate: 0, duration: 0.5, ease: "back.out(2.5)" }, "<")
          .to(c, { v: offer, duration: 0.7, ease: "power2.out", onUpdate: () => { if (priceNum.current) priceNum.current.textContent = formatRupees(Math.round(c.v)); } }, "<")
          .fromTo(".po-burst i", { scale: 0, opacity: 1, x: 0, y: 0 }, {
            scale: 1, opacity: 0, duration: 0.7, ease: "power2.out", stagger: 0.02,
            x: (i) => Math.cos((i / 8) * Math.PI * 2) * 34, y: (i) => Math.sin((i / 8) * Math.PI * 2) * 22,
          }, "<");
      } else {
        tl.fromTo(".po-pick", { scale: 0.85, opacity: 0 }, { scale: 1, opacity: 1, duration: 0.35, ease: "back.out(2.2)" });
      }
    }, root);
    return () => ctx.kill();
  }, [won]); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = (e) => {
    if (!reduced()) gsap.fromTo(e.currentTarget, { scale: 0.9 }, { scale: 1, duration: 0.35, ease: "back.out(3)" });
    onPickQty?.(n);
  };

  return (
    <div ref={root} className={`po${won ? " po--won" : ""}`} role="note" aria-label="Offer on this pack">
      <span className="po-shine" aria-hidden="true" />
      <span className="po-ribbon" aria-hidden="true">OFFER</span>

      <div className="po-top">
        <span className="po-tile" aria-hidden="true">
          <span className="po-tile-icon">{won ? "🎉" : "🎁"}</span>
        </span>
        <div className="po-head">
          {deal ? (
            <p className="po-title po-anim">Buy {n} bags · <span className="po-title-save">Save {formatRupees(deal.save)}</span></p>
          ) : (
            <p className="po-title po-anim">Free delivery in Tamil Nadu</p>
          )}
          <p className="po-sub po-anim">
            {formatRupees(size.price)} a bag
            {free && (
              <span className="po-free">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3 6h11v10H3zM14 9h4l3 3v4h-7z" />
                  <circle cx="7" cy="17" r="1.8" />
                  <circle cx="17" cy="17" r="1.8" />
                </svg>
                Free delivery in Tamil Nadu
              </span>
            )}
          </p>
        </div>
      </div>

      {deal && (
        <>
          <div className="po-cut" aria-hidden="true" />
          <div className="po-bottom po-anim">
            <p className="po-sum">
              <span className="po-sum-label">{n} bags</span>
              <s>{formatRupees(full)}</s>
              <strong ref={priceNum}>{formatRupees(offer)}</strong>
            </p>
            <div className="po-action">
              <span className="po-burst" aria-hidden="true">{Array.from({ length: 8 }, (_, i) => <i key={i} />)}</span>
              {won ? (
                <span className="po-won" role="status">
                  <span className="po-tick" aria-hidden="true">✓</span>
                  {formatRupees(saved)} saved
                </span>
              ) : (
                <button type="button" className="po-pick" onClick={pick} disabled={!onPickQty}>
                  Pick {n} bags
                </button>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

import React, { useEffect, useRef, useState } from "react";

/**
 * Only real photos are ever shown — the thumbnail row simply doesn't render
 * when a product has nothing to switch between. Images flagged `scene` are
 * full-bleed photographs rather than pack cutouts, so they crop to fill the
 * frame instead of floating inside it.
 *
 * `peek` (used on the Kitchidi Ponni pack, which carries the contest coupon):
 * hovering the pack brings the mascot out from behind its left side, leaning
 * and waving, with a "Coupon code inside!" bubble by his head. Touch screens
 * have no hover, so a tap does the same; the tap version folds away again
 * after a few seconds, or on the next tap. On phones and tablets he also pops
 * out and back by himself every 2 seconds, so the coupon is noticed without a
 * tap (not when the visitor has asked for reduced motion).
 *
 * Several photos (owner, 4 Dec 2026): every photo is a slide in one track. On a computer only the chosen
 * slide shows, picked from the thumbnails. On phones the track swipes sideways (scroll-snap) with dots
 * under it, like the big shopping apps; the thumbnails are hidden there.
 */
const PEEK_MS = 6000;
const AUTO_PEEK_MS = 2000;
const AUTO_PEEK_MEDIA = "(hover: none), (max-width: 900px)";

export default function ProductGallery({ images, alt, peek = false }) {
  const [active, setActive] = useState(0);
  const [peeking, setPeeking] = useState(false);
  const hasMultiple = images.length > 1;
  const track = useRef(null);
  // The mascot peeks from behind the front of the pack (the first photo) only.
  const canPeek = peek && !images[0].scene;

  // Phones: the swipe sets the dot; a dot or thumbnail scrolls the track to its photo.
  const onScroll = () => {
    const t = track.current;
    if (!t || !t.clientWidth) return;
    const i = Math.round(t.scrollLeft / t.clientWidth);
    if (i !== active && i >= 0 && i < images.length) setActive(i);
  };
  const show = (i) => {
    setActive(i);
    const t = track.current;
    if (t && t.scrollWidth > t.clientWidth) t.scrollTo({ left: i * t.clientWidth, behavior: "smooth" });
  };

  const [auto, setAuto] = useState(false);

  // Phones and tablets: already out when the page opens, then in for 2
  // seconds, out for 2 seconds, on repeat.
  useEffect(() => {
    if (!canPeek || typeof window === "undefined" || !window.matchMedia) return undefined;
    const touch = window.matchMedia(AUTO_PEEK_MEDIA);
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setAuto(touch.matches && !calm.matches);
    update();
    touch.addEventListener?.("change", update);
    calm.addEventListener?.("change", update);
    return () => {
      touch.removeEventListener?.("change", update);
      calm.removeEventListener?.("change", update);
    };
  }, [canPeek]);

  useEffect(() => {
    if (!auto) return undefined;
    // He starts out (peeking as the page opens), then goes in, and so on.
    setPeeking(true)
    const t = window.setInterval(() => {
      if (document.visibilityState === "visible") setPeeking((p) => !p);
    }, AUTO_PEEK_MS);
    return () => window.clearInterval(t);
  }, [auto]);

  useEffect(() => {
    if (!peeking || auto) return undefined;
    const t = window.setTimeout(() => setPeeking(false), PEEK_MS);
    return () => window.clearTimeout(t);
  }, [peeking, auto]);

  const slide = (img, i) => {
    const pk = canPeek && i === 0;
    const first = i === 0;
    return (
      <div key={img.src} className={`pdp-gallery-slide${i === active ? " is-active" : ""}`} aria-hidden={hasMultiple && i !== active ? "true" : undefined}>
        <figure className={`pdp-gallery-main${pk ? " is-peekable" : ""}${pk && peeking ? " is-peeking" : ""}`}>
          {pk && (
            // The mascot sits behind the pack; the bubble is its own layer in
            // front of it, placed by his head, so the pack never covers it.
            <>
              <span className="pdp-peek" aria-hidden="true">
                <img className="pdp-peek-mascot" src="/assets/mascot-peek.webp" width="560" height="650" alt="" loading="lazy" decoding="async" />
              </span>
              <span className="pdp-peek-bubble" aria-hidden="true">Coupon code inside!</span>
            </>
          )}
          {pk ? (
            <button
              type="button"
              className="pdp-bag-btn"
              aria-pressed={peeking}
              aria-label="Kitchidi Ponni pack: coupon code inside"
              onClick={() => setPeeking((p) => !p)}
            >
              <img src={img.src} alt={img.alt || alt} loading="eager" fetchpriority="high" />
            </button>
          ) : (
            <img
              className={img.scene ? "is-scene" : undefined}
              src={img.src}
              alt={img.alt || alt}
              loading={first ? "eager" : "lazy"}
              fetchpriority={first ? "high" : undefined}
            />
          )}
        </figure>
      </div>
    );
  };

  return (
    <div className={`pdp-gallery${hasMultiple ? " has-many" : ""}`}>
      <div className="pdp-gallery-stage">
        <div className="pdp-gallery-track" ref={track} onScroll={hasMultiple ? onScroll : undefined}>
          {images.map(slide)}
        </div>
        {/* Computers (owner, 4 Dec 2026): left / right arrows over the photo; they wrap round at the ends. */}
        {hasMultiple && (
          <>
            <button type="button" className="pdp-gallery-arrow pdp-gallery-arrow--prev" aria-label="Previous photo" onClick={() => show((active - 1 + images.length) % images.length)}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg>
            </button>
            <button type="button" className="pdp-gallery-arrow pdp-gallery-arrow--next" aria-label="Next photo" onClick={() => show((active + 1) % images.length)}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 5l7 7-7 7" /></svg>
            </button>
          </>
        )}
      </div>

      {hasMultiple && (
        <div className="pdp-gallery-dots" aria-hidden="true">
          {images.map((img, i) => (
            <button key={img.src} type="button" tabIndex={-1} className={`pdp-gallery-dot${i === active ? " is-active" : ""}`} onClick={() => show(i)} />
          ))}
        </div>
      )}

      {hasMultiple && (
        <div className="pdp-gallery-thumbs" role="tablist" aria-label="Product images">
          <div className="pdp-gallery-thumb-track">
            {images.map((img, i) => (
              <button
                key={img.src}
                type="button"
                role="tab"
                aria-selected={i === active}
                className={`pdp-gallery-thumb${i === active ? " is-active" : ""}`}
                onClick={() => show(i)}
              >
                <img
                  className={img.scene ? "is-scene" : undefined}
                  src={img.src}
                  alt={img.alt || ""}
                  loading="lazy"
                />
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

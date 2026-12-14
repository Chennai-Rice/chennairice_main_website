import React, { useEffect, useRef } from "react";
import { Link, Navigate } from "react-router-dom";
import SiteLayout from "../layouts/SiteLayout.jsx";
import CartRow from "../components/CartRow.jsx";
import { useCart } from "../hooks/useCart.jsx";
import { formatRupees } from "../utils/format.js";
import usePageMeta from "../hooks/usePageMeta.js";
import useCartQuote from "../hooks/useCartQuote.js";
import { trackGoogleEcommerce, gaItem, splitLineId } from "../../services/googleAnalytics.js";
import { isCheckoutEnabled } from "../../config.js";

// Which note appears under the button depends on whether payments are live —
// promising "you'll pay securely on the next step" while /checkout shows Coming
// Soon would read as a broken site rather than an unfinished one.
const FREE_DELIVERY_NOTE = "Free delivery on this offer. The delivery for your PIN code is confirmed at checkout. You'll pay securely on the next step.";
const CHECKOUT_NOTE ="The delivery charge is added at checkout from your PIN code. You'll pay securely on the next step.";
const COMING_SOON_NOTE = "Online payment is opening shortly — tap through to see where we are.";

export default function CartPage() {
  const { items, count } = useCart();
  const { subtotal, shipping, total, error } = useCartQuote();
  // Every pack in the cart has the offer's free delivery (Tamil Nadu only, but the labels don't say so: owner, 4 Dec
  // 2026): "Free" before any PIN code; the quote shows the real charge once there is one.
  const allFree = items.length > 0 && items.every((i) => i.freeDelivery);

  usePageMeta("Shopping Cart | Chennai Rice", "Review your selected Chennai Rice products and continue to checkout when you are ready.", { noindex: true });

  const isEmpty = items.length === 0;

  // GA4 view_cart, once per visit to the cart page, with what is in it (Nov 2026).
  const cartSent = useRef(false);
  useEffect(() => {
    if (cartSent.current || isEmpty) return;
    cartSent.current = true;
    trackGoogleEcommerce("view_cart", {
      items: items.map((i, index) => { const l = splitLineId(i.id); return gaItem({ slug: l.slug, kg: i.packKg ?? l.kg, name: i.name, price: i.price, qty: i.qty, index }); }),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEmpty]);

  // An empty cart has nothing to show: go straight to the products page (owner, 12 Dec 2026).
  if (isEmpty) return <Navigate to="/rice-products" replace />;

  return (
    <SiteLayout skipTo="cart-heading" skipLabel="Skip to cart" cartIsCurrent>
      <section className="cart-page">
        <p className="eyebrow">Order review</p>
        <h1 id="cart-heading">Your Chennai Rice Shopping Cart</h1>
        <p className="cart-intro">
          Review the Chennai Rice products you have selected before proceeding to checkout. Check product
          quantities, pack sizes and order total to ensure everything is correct.
        </p>

        {/* Rendering one branch or the other replaces the original's
            hidden-attribute toggle, so the summary can never appear beside the
            empty-cart message. */}
        {isEmpty ? (
          <div className="cart-empty">
            <p className="cart-empty-title">Your cart is empty</p>
            <p>Pick a pack from the range and it will show up here.</p>
            <Link className="checkout-btn checkout-btn--link" to="/rice-products">
              Browse the packs
            </Link>
          </div>
        ) : (
          <div className="cart-layout">
            <div className="cart-main">
              <ul className="cart-items" aria-label="Items in your cart">
                {items.map((item) => (
                  <CartRow key={item.id} item={item} />
                ))}
              </ul>
              {/* The combo offer poster (owner, 8 Dec 2026): computers only, under the items, as wide as them and ending level with the order summary card; not shown on phones. */}
              <Link className="cart-offer-poster" to="/products/kitchidi-ponni-rice" aria-label="Kitchidi Ponni Rice combo offer">
                <img src="/assets/combo-offer-poster-wide.webp" width="1504" height="343" alt="Athiradi combo offer: Kitchidi Ponni Rice 5 kg packs" loading="lazy" decoding="async" />
              </Link>
            </div>

            <aside className="cart-summary" aria-label="Order summary">
              <h2>Order summary</h2>
              <dl className="summary-rows">
                <div className="summary-row">
                  <dt>Subtotal</dt>
                  <dd>{formatRupees(subtotal)}</dd>
                </div>
                <div className="summary-row">
                  <dt>Packs</dt>
                  <dd>{count}</dd>
                </div>
                <div className="summary-row summary-row--muted">
                  <dt>Delivery charge</dt>
                  <dd>{shipping === 0 || (shipping == null && allFree) ? "Free" : shipping == null ? "At checkout" : formatRupees(shipping)}</dd>
                </div>
                <div className="summary-row summary-row--total">
                  <dt>Total {shipping == null && <span className="summary-sub">(before delivery)</span>}</dt>
                  <dd>{formatRupees(total)}</dd>
                </div>
              </dl>

              <Link className="checkout-btn checkout-btn--link" to="/checkout">
                Proceed to checkout
              </Link>
              <p className="summary-note" role="status">
                {error || (!isCheckoutEnabled ? COMING_SOON_NOTE : allFree ? FREE_DELIVERY_NOTE : CHECKOUT_NOTE)}
              </p>
            </aside>
          </div>
        )}
      </section>
    </SiteLayout>
  );
}

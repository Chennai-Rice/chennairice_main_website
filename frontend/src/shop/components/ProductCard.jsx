import React, { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import CardQuantityControl from "./CardQuantityControl.jsx";
import PackOffer from "./PackOffer.jsx";
import { hasFreeDelivery } from "../utils/deal.js";
import { useRipple } from "../hooks/useRipple.js";
import { useWishlist } from "../hooks/useWishlist.jsx";
import { formatRupees } from "../utils/format.js";
import { showCardPrices } from "../../config.js";
import { PRODUCT_SEO, productPath } from "../../seo.js";
import { trackGoogleEcommerce, gaItem } from "../../services/googleAnalytics.js";
import "./productcard-contest.css";
import "./productcard-offer.css";
import { CARD_OFFER, bundleTotal } from "../data/offers.js";

// The pack that carries the Super Slogan Contest coupon gets its own card
// treatment: a contest ribbon, a gold frame and a glow behind the pack.
const CONTEST_ID = "kitchidi-ponni-rice";

export default function ProductCard({ product }) {
  const spawnRipple = useRipple();
  const wishlist = useWishlist();

  // Keyed on the product, not on the cart line: saving a pack saves the
  // pack, not one particular size of it. That also keeps the card, the
  // product page and the header count showing the same thing.
  const saved = wishlist.has(product.id);
  const offerCard = CARD_OFFER.show && product.id === CARD_OFFER.productId;
  // The offer card carries its own ribbon in place of the contest one.
  const contest = product.id === CONTEST_ID && !offerCard;

  const sizes = product.packSizes || [{ kg: 10, price: product.price }];
  // Open on the 10 kg pack when it can be bought, else the first size that
  // can, so a card never opens on a sold-out size when another is available.
  const buyable = sizes.filter((s) => s.inStock !== false);
  const defaultSize = buyable.find((s) => s.kg === 10) || buyable[0] || sizes.find((s) => s.kg === 10) || sizes[0];
  const [selectedKg, setSelectedKg] = useState(defaultSize.kg);
  const selected = sizes.find((s) => s.kg === selectedKg) || defaultSize;
  // inStock is only known when the catalog comes from the sales backend;
  // undefined (Supabase / bundled packs) means "assume available".
  const soldOut = selected.inStock === false;
  const allSoldOut = product.inStock === false;
  const offer = offerCard && selected.kg === CARD_OFFER.kg && !soldOut;

  // The cart line item needs a unique id per size and the size's own price,
  // so switching pack size never overwrites a different size already in cart.
  // GA4 (Nov 2026): a card opened (select_item) and a pack size picked on the card (select_pack_size).
  const gaPack = (kg, price) => gaItem({ slug: product.id, kg, name: product.name, price });
  const opened = () => trackGoogleEcommerce("select_item", { items: [gaPack(selected.kg, selected.price)], item_list_name: "Rice products" });
  const pickSize = (size) => {
    if (size.kg === selectedKg) return;
    setSelectedKg(size.kg);
    trackGoogleEcommerce("select_pack_size", { items: [gaPack(size.kg, size.price)], pack_size: `${size.kg} kg` });
  };

  const cartProduct = useMemo(
    () => ({
      ...product,
      id: `${product.id}-${selected.kg}kg`,
      name: `${product.name} (${selected.kg} kg)`,
      price: selected.price,
      deal: selected.deal || null,
      freeDelivery: hasFreeDelivery(selected),
    }),
    [product, selected]
  );

  return (
    <article className={`card card--${product.variant}${contest ? " card--contest" : ""}${offerCard ? " card--offer" : ""}`}>
      {contest && (
        <Link className="card-contest-ribbon" to="/contest" tabIndex={-1}>
          <span className="card-contest-orn" aria-hidden="true">&#10022;</span>
          <span className="card-contest-text">
            <span className="card-contest-title">Super Slogan Contest</span>
            <span className="card-contest-sub">Coupon inside</span>
          </span>
          <span className="card-contest-orn" aria-hidden="true">&#10022;</span>
        </Link>
      )}
      <figure className="card-media">
        {offerCard ? (
          <span className="offer-ribbon"><span aria-hidden="true">&#9733;</span>{CARD_OFFER.ribbon}</span>
        ) : product.flag && <span className="premium-flag">{product.flag}</span>}
        {allSoldOut && <span className="stock-flag">Out of stock</span>}

        {/* Pinned opposite the premium flag so the two never collide. The
            label carries the product name because a grid of cards would
            otherwise announce several identical "Save to wishlist" buttons. */}
        <button
          type="button"
          className={`card-wishlist${saved ? " is-active" : ""}`}
          aria-pressed={saved}
          aria-label={
            saved
              ? `Remove ${product.name} from saved items`
              : `Save ${product.name} to saved items`
          }
          onClick={() => wishlist.toggle(product.id)}
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill={saved ? "currentColor" : "none"}
            aria-hidden="true"
          >
            <path
              d="M12 20s-7-4.35-9.5-8.5C1 8 2.5 4.5 6 4c2-.3 3.8.8 6 3 2.2-2.2 4-3.3 6-3 3.5.5 5 4 3.5 7.5C19 15.65 12 20 12 20z"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinejoin="round"
            />
          </svg>
        </button>

        {/* The pack photo opens this product's page, like "View more". It is
            left out of the tab order since that button already leads there. */}
        <Link className="card-media-link" to={productPath(product.id)} tabIndex={-1} onClick={opened}>
          <img
            src={product.image}
            alt={product.alt}
            width={product.width}
            height={product.height}
            loading="lazy"
          />
        </Link>
      </figure>
      <div className="card-body">
        <p className="card-tag">{offerCard ? CARD_OFFER.tag : product.tag}</p>
        <h3 className="card-title">{offerCard ? CARD_OFFER.title : PRODUCT_SEO[product.id]?.name || product.name}</h3>
        <p className="card-desc">{offerCard ? CARD_OFFER.line : PRODUCT_SEO[product.id]?.line || product.description}</p>

        {offer && (
          <>
            <p className="offer-price">
              <span className="offer-price-now">{formatRupees(CARD_OFFER.price)}</span>
              <s aria-label={`Was ${formatRupees(CARD_OFFER.was)}`}>{formatRupees(CARD_OFFER.was)}</s>
              <span className="offer-delivery">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3 6h11v10H3zM14 9h4l3 3v4h-7z" />
                  <circle cx="7" cy="17" r="1.8" />
                  <circle cx="17" cy="17" r="1.8" />
                </svg>
                Delivery Included
              </span>
            </p>
            <p className="offer-bundle">
              <span><span aria-hidden="true">&#127873; </span>Buy {CARD_OFFER.bundleQty} Bags &amp; Get <strong>Extra {CARD_OFFER.bundlePercent}% OFF</strong></span>
              <small>{CARD_OFFER.bundleQty} bags: <s>{formatRupees(CARD_OFFER.price * CARD_OFFER.bundleQty)}</s> {formatRupees(bundleTotal())}</small>
            </p>
          </>
        )}

        <div className="pack-size-group" role="group" aria-label={`Pack size for ${product.name}`}>
          {sizes.map((size) => (
            <button
              key={size.kg}
              type="button"
              className={`pack-size-pill${size.kg === selectedKg ? " is-selected" : ""}${size.inStock === false ? " is-soldout" : ""}`}
              aria-pressed={size.kg === selectedKg}
              onClick={() => pickSize(size)}
            >
              {size.kg} kg
              {size.inStock === false && <span className="visually-hidden"> (out of stock)</span>}
            </button>
          ))}
        </div>

        {/* With prices off the card becomes a catalogue entry: the pack sizes
            above still say what exists, and the price and the cart give way to
            a route to the sales team. */}
        <div className={`card-foot${showCardPrices ? "" : " card-foot--enquiry"}`}>
          {offer ? null : showCardPrices && soldOut && selected.price == null ? (
            <p className="price-enquiry">
              <span className="price-enquiry-label price-soldout">{product.offline ? "Price unavailable" : "Out of stock"}</span>
              <span className="price-unit">{selected.kg} kg pack</span>
            </p>
          ) : showCardPrices && soldOut ? (
            // Sold out still shows what the pack costs; the stock is a note.
            <p className="price">
              {selected.mrp && <s className="price-mrp" aria-label={`Was ${formatRupees(selected.mrp)}`}>{formatRupees(selected.mrp)}</s>}
              <span className="price-amount">{formatRupees(selected.price)}</span>{" "}
              <span className="price-unit">/ {selected.kg} kg</span>
              <span className="price-stock-note">Out of stock</span>
            </p>
          ) : showCardPrices ? (
            <div className="price-block">
              <p className="price">
                {selected.mrp && <s className="price-mrp" aria-label={`Was ${formatRupees(selected.mrp)}`}>{formatRupees(selected.mrp)}</s>}
                <span className="price-amount">{formatRupees(selected.price)}</span>{" "}
                <span className="price-unit">/ {selected.kg} kg</span>
              </p>
              <PackOffer size={selected} compact />
            </div>
          ) : (
            <p className="price-enquiry">
              <span className="price-enquiry-label">Price on request</span>
              <span className="price-unit">{selected.kg} kg pack</span>
            </p>
          )}
          <div className="card-actions">
            <Link className="view-btn" to={productPath(product.id)} onClick={(e) => { spawnRipple(e); opened(); }}>
              View more
            </Link>
            {showCardPrices && soldOut ? (
              <button className="add-btn add-btn--soldout" type="button" disabled>
                <span className="add-label">Out of stock</span>
              </button>
            ) : showCardPrices ? (
              <CardQuantityControl product={cartProduct} />
            ) : (
              <Link
                className="add-btn contact-sales-btn"
                to="/contact-us"
                onClick={spawnRipple}
                aria-label={`Contact sales about ${product.name}`}
              >
                Contact sales
              </Link>
            )}
          </div>
        </div>
      </div>
    </article>
  );
}

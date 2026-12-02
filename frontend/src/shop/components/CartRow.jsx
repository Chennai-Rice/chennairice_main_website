import React from "react";
import { useCart } from "../hooks/useCart.jsx";
import { formatRupees } from "../utils/format.js";
import { dealSaving, linePrice } from "../utils/deal.js";
import "./packoffer.css";

export default function CartRow({ item }) {
  const { setQty, remove } = useCart();
  const saving = dealSaving(item.deal, item.qty);

  return (
    <li className="cart-item">
      <figure className="cart-item-media">
        <img src={item.image} alt={`${item.name} pack`} loading="lazy" />
      </figure>

      <div className="cart-item-body">
        <p className="cart-item-tag">{item.tag}</p>
        <h2 className="cart-item-name">{item.name}</h2>
        {/* The basis follows the pack. Detail-page lines carry packKg; lines
            added straight off a card fall back to the product's only size. */}
        <p className="cart-item-unit">
          {formatRupees(item.price)} / {item.packKg ?? item.packSizes?.[0]?.kg ?? "—"} kg
        </p>
      </div>

      <div className="cart-item-actions">
        <div className="qty" role="group" aria-label={`Quantity for ${item.name}`}>
          {/* Dropping below 1 removes the line, as the original setQty did. */}
          <button
            className="qty-btn"
            type="button"
            aria-label="Decrease quantity"
            onClick={() => setQty(item.id, item.qty - 1)}
          >
            &minus;
          </button>
          <span className="qty-value">{item.qty}</span>
          <button
            className="qty-btn"
            type="button"
            aria-label="Increase quantity"
            onClick={() => setQty(item.id, item.qty + 1)}
          >
            +
          </button>
        </div>

        <p className="cart-item-total">
          {saving > 0 && <s className="cart-item-was">{formatRupees(item.price * item.qty)}</s>}
          {formatRupees(linePrice(item.price, item.qty, item.deal))}
        </p>
        {saving > 0 && <p className="cart-item-deal">{item.deal.qty} bag offer: you save {formatRupees(saving)}</p>}
        {saving === 0 && item.deal && (
          <p className="cart-item-deal cart-item-deal--hint">Add {item.deal.qty - (item.qty % item.deal.qty)} more to save {formatRupees(item.deal.save)}</p>
        )}
        <button className="remove-btn" type="button" onClick={() => remove(item.id)}>
          Remove
        </button>
      </div>
    </li>
  );
}

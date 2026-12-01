import React from "react";

const DEFAULT_DISHES = ["Curd Rice", "Sambar Rice", "Idly"];

// One photo per dish (owner's new dish photos, 1 Dec 2026: 21 photos, one for every dish on the rice pages), matched by name — the
// more specific names first (Sakkarai before Pongal, Kuzhambu before Rice).
const D = "/assets/dishes/";
const PHOTOS = [
  { match: /sakkarai/i, image: D + "sakkarai-pongal.webp" },
  { match: /ven pongal|pongal/i, image: D + "ven-pongal.webp" },
  { match: /kitchadi|kichadi|khichdi/i, image: D + "nei-kitchadi.webp" },
  { match: /kara kuzhambu/i, image: D + "kara-kuzhambu-rice.webp" },
  { match: /mor kuzhambu/i, image: D + "mor-kuzhambu-rice.webp" },
  { match: /vathal kuzhambu|vatha kuzhambu/i, image: D + "vathal-kuzhambu-rice.webp" },
  { match: /kuzhambu/i, image: D + "kuzhambu-rice.webp" },
  { match: /sambar/i, image: D + "sambar-rice.webp" },
  { match: /rasam/i, image: D + "rasam-rice.webp" },
  { match: /curd/i, image: D + "curd-rice.webp" },
  { match: /lemon/i, image: D + "lemon-rice.webp" },
  { match: /tamarind|puli/i, image: D + "tamarind-rice.webp" },
  { match: /uthappam/i, image: D + "uthappam.webp" },
  { match: /dosa/i, image: D + "dosa.webp" },
  { match: /idl/i, image: D + "idli.webp" },
  { match: /lunch box/i, image: D + "lunch-box.webp" },
  { match: /pooja|function/i, image: D + "pooja-function.webp" },
  { match: /banana leaf/i, image: D + "banana-leaf-feast.webp" },
  { match: /festival|feast/i, image: D + "festival-feast.webp" },
  { match: /gathering|joint family|family meal/i, image: D + "family-meal.webp" },
  { match: /saapadu|daily/i, image: D + "tamil-saapadu.webp" },
];
const FALLBACK_PHOTO = "/assets/shop/gallery/rice-bowl-cooked.jpg";

export const photoFor = (dish) => PHOTOS.find((p) => p.match.test(dish))?.image || FALLBACK_PHOTO;

/**
 * "Best Dishes to Cook with <name> Rice": three dishes per pack, from the SEO
 * sheet. There is no per-recipe content yet, so each card goes to the same
 * honest "coming soon" /recipes page rather than inventing recipe copy.
 */
export default function RecipeTeaser({ dishes }) {
  const list = dishes?.length ? dishes : DEFAULT_DISHES;
  return (
    <div className="pdp-recipe-track">
      {list.map((dish) => (
        // Not a link (25 Nov 2026): every card led to the empty "Recipes – coming soon" page. Link each card to
        // its recipe again once the recipes are published.
        <div className="pdp-recipe-card" key={dish}>
          <div className="pdp-recipe-media">
            <img src={photoFor(dish)} alt={dish} loading="lazy" />
          </div>
          <h3>{dish}</h3>
        </div>
      ))}
    </div>
  );
}

import React, { useEffect, useMemo, useRef, useState, useCallback } from "react";
import { Link, Navigate, useLocation, useNavigate } from "react-router-dom";
import SiteLayout from "../layouts/SiteLayout.jsx";
import { useCart } from "../hooks/useCart.jsx";
import useCartQuote from "../hooks/useCartQuote.js";
import useDeliveryPin from "../hooks/useDeliveryPin.js";
import { currentAttribution } from "../../services/attribution.js";
import { trackEvent } from "../../services/events.js";
import { recordJourney, endJourney, journeyItems, journeyValue } from "../../services/journey.js";
import { formatRupees } from "../utils/format.js";
import { linePrice, dealSaving } from "../utils/deal.js";
import usePageMeta from "../hooks/usePageMeta.js";
import PaymentReceipt from "../components/PaymentReceipt.jsx";
import DeliveryChoice from "../components/DeliveryChoice.jsx";
import DiscountCode from "../components/DiscountCode.jsx";
import CheckoutSpin from "../components/CheckoutSpin.jsx";
import SuggestInput from "../components/SuggestInput.jsx";
import { matchTowns } from "../data/indianTowns.js";
import ReferralShare from "../components/ReferralShare.jsx";

// The discount code for this visit (sessionStorage): typed here, or filled in by Spin & Win or a referral.
export const DISCOUNT_CODE_KEY = "cr.checkout.code";
// Offers at checkout (owner, 4 Dec 2026): off. No code box, no Spin & Win wheel, and no code or own offer
// (Spin & Win prize, referral reward, referral link) is sent, so nothing is taken off and nothing is shown.
// Set true to bring them all back.
const CHECKOUT_OFFERS = false;
// The "Offer code" box by itself (owner, 17 Dec 2026), for codes sent in WhatsApp campaigns such as RICE1111.
// The Spin & Win wheel, own offers and referral rewards stay off with CHECKOUT_OFFERS.
const CODE_BOX = true;
function readDiscountCode() {
  try { return window.sessionStorage.getItem(DISCOUNT_CODE_KEY) || ""; } catch { return ""; }
}
function saveDiscountCode(code) {
  try {
    if (code) window.sessionStorage.setItem(DISCOUNT_CODE_KEY, code);
    else window.sessionStorage.removeItem(DISCOUNT_CODE_KEY);
  } catch { /* private mode: kept for this page only */ }
}

// The delivery method the customer picked on this visit (sessionStorage); until they choose, 'auto':
// the server preselects the cheaper of courier and our own team.
const DELIVERY_CHOICE_KEY = "cr.checkout.delivery";
function readDeliveryChoice() {
  try {
    const v = window.sessionStorage.getItem(DELIVERY_CHOICE_KEY);
    return v === "courier" || v === "in_house" ? v : "auto";
  } catch {
    return "auto";
  }
}
import { metaCheckoutSignal, trackMetaEvent, trackMetaPurchase } from "../../services/metaPixel.js";
import { trackGooglePurchase, trackGoogleEcommerce, gaItem, splitLineId } from "../../services/googleAnalytics.js";
import {
  initiatePayment,
  openPaymentWidget,
  confirmPayment,
  GatewayUnavailableError,
  PaymentCancelledError,
} from "../../services/payments.service.js";

/**
 * Guest checkout — delivery details, then whichever gateway's widget the server
 * chose (Razorpay by default, Zoho Payments as the fallback).
 *
 * The totals shown here are the cart's own arithmetic, for display only. What
 * the customer is actually charged is priced again on the server from the
 * catalog (api/_lib/checkout.js), so a tampered localStorage cart changes what
 * is bought, never what it costs. If the two ever disagree, the server wins and
 * the amount in the widget is the server's — which is also the amount printed
 * on the receipt afterwards.
 */

const EMPTY_FORM = {
  name: "",
  email: "",
  phone: "",
  addressLine1: "",
  addressLine2: "",
  city: "",
  // No default: the state comes from the PIN code (it decides CGST+SGST or IGST on the invoice).
  state: "",
  pincode: "",
  landmark: "",
};

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_PATTERN = /^[+()\-\s\d]{8,16}$/;
const PINCODE_PATTERN = /^[1-9][0-9]{5}$/;

// The form's fields in page order, with the names the error summary uses.
const FIELD_LABELS = {
  name: "Full name", phone: "Phone", email: "Email", addressLine1: "Address",
  city: "City / town", state: "State", pincode: "PIN code",
};

// Mirrors the server (regions.js pinStateMismatch): PIN codes 60–64 are Tamil Nadu or Puducherry,
// and no other PIN code is Tamil Nadu.
const stateKey = (s) => String(s || "").toLowerCase().replace(/[^a-z]/g, "");
function pinStateMismatch(state, pincode) {
  const pin = String(pincode || "").trim();
  const key = stateKey(state);
  if (!PINCODE_PATTERN.test(pin) || !key) return null;
  const inCircle = /^6[0-4]/.test(pin);
  const tn = key === "tamilnadu" || key === "tn";
  const py = ["puducherry", "pondicherry", "pondy"].includes(key);
  if (!inCircle && tn) return `PIN code ${pin} is not in Tamil Nadu. Please check the PIN code, or choose the state it is in.`;
  if (inCircle && !tn && !py) return `PIN code ${pin} is in Tamil Nadu. Please check the PIN code, or set the state to Tamil Nadu.`;
  return null;
}

/** Mirrors the server's checks so a typo is caught before an order row exists. */
function validate(form) {
  const errors = {};
  if (!form.name.trim()) errors.name = "Please tell us your name.";
  // Email is optional (Nov 2026); when given it must look like one.
  if (form.email.trim() && !EMAIL_PATTERN.test(form.email.trim())) errors.email = "Please check your email address, or leave it empty.";
  // A 10-digit Indian mobile (details saved before Nov 2026 may still carry +91 or 0 in front).
  if (!PHONE_PATTERN.test(form.phone.trim()) || !/^[6-9]\d{9}$/.test(form.phone.replace(/\D/g, "").replace(/^(91|0)(?=\d{10}$)/, "")))
    errors.phone = "Enter a valid 10-digit mobile number.";
  if (!form.addressLine1.trim()) errors.addressLine1 = "Please add your delivery address.";
  if (!form.city.trim()) errors.city = "Please add your city or town.";
  if (!form.state.trim()) errors.state = "Please add your state.";
  if (!PINCODE_PATTERN.test(form.pincode.trim())) errors.pincode = "A valid 6-digit PIN code is required.";
  const mismatch = !errors.state && !errors.pincode && pinStateMismatch(form.state, form.pincode);
  if (mismatch) errors.state = mismatch;
  return errors;
}

export default function CheckoutPage() {
  const { items, count, clear, replace: replaceCart } = useCart();
  const navigate = useNavigate();
  const location = useLocation();
  // The PIN code already given on a product page or the cart starts the form (and its state and city).
  const [savedPin, savePin] = useDeliveryPin();
  const [form, setForm] = useState(() => ({ ...EMPTY_FORM, pincode: savedPin }));
  useEffect(() => { savePin(form.pincode); }, [form.pincode, savePin]);
  // Courier, or Chennai Rice's own team where it delivers (offered once the PIN code is known, and only
  // when it costs less than the courier). Our team is the default: where it is not offered, the server's
  // quote answers with the courier, and that answer (deliveryMethod) is what is shown and paid. The
  // choice is kept for the visit, so it is still there if the customer goes back to the cart and returns.
  const [deliveryChoice, setDeliveryChoiceState] = useState(readDeliveryChoice);
  const setDeliveryChoice = useCallback((method) => {
    setDeliveryChoiceState(method);
    try { window.sessionStorage.setItem(DELIVERY_CHOICE_KEY, method); } catch { /* private mode: kept for this page only */ }
  }, []);
  const [savedCode, setDiscountCodeState] = useState(readDiscountCode);
  const discountCode = CHECKOUT_OFFERS || CODE_BOX ? savedCode : "";
  const setDiscountCode = useCallback((code) => { setDiscountCodeState(code); saveDiscountCode(code); }, []);
  // The customer's own offer (Spin & Win prize, referral reward) is used by itself once the mobile number is
  // typed; "Remove" turns that off for this number (a new number starts with it on again).
  const mobile10 = String(form.phone).replace(/\D/g, "").slice(-10);
  const [skipAutoFor, setSkipAutoFor] = useState("");
  const skipAutoOffer = !CHECKOUT_OFFERS || (Boolean(mobile10) && skipAutoFor === mobile10);
  // Bumped after a spin at checkout, so the quote is asked again and the new prize applies.
  const [quoteRefresh, setQuoteRefresh] = useState(0);
  const {
    subtotal, shipping, region, total, hasPin, deliveryOptions, deliveryMethod, discount, discountError, pendingOffer, checkoutSpin, error: quoteError,
  } = useCartQuote(form.pincode, deliveryChoice, { discountCode, phone: form.phone, email: form.email, skipAutoOffer, refresh: quoteRefresh });
  // Google Analytics: a Spin & Win prize used by itself, or waiting for a bigger cart (once per number each).
  const offerSeen = useRef(new Set());
  useEffect(() => {
    const spin = discount?.auto && discount.source === "spin";
    const what = spin ? "spin_code_auto_applied" : pendingOffer?.source === "spin" ? "spin_code_min_not_met" : "";
    if (!what || !mobile10 || offerSeen.current.has(what + mobile10)) return;
    offerSeen.current.add(what + mobile10);
    trackGoogleEcommerce(what, { value: spin ? discount.amount : 0, ...(spin ? {} : { add_more: pendingOffer.addMore }) });
  }, [discount, pendingOffer, mobile10]);
  const ownDelivery = deliveryMethod === "in_house";
  const [errors, setErrors] = useState({});
  // After payment the receipt moves to /order-confirmed (a page of its own
  // for ad and Tag Manager conversion tracking). The receipt rides in the
  // browser history, so a refresh there still shows it.
  const onConfirmedPage = location.pathname === "/order-confirmed";
  const fromHistory = onConfirmedPage ? location.state?.confirmed ?? null : null;
  const [status, setStatus] = useState(fromHistory ? "done" : "idle"); // idle | paying | done
  const [failure, setFailure] = useState("");
  const failureRef = useRef(null);
  // The same basket was paid for minutes ago (server answer "already_paid"): its order number, and the
  // customer's "Place another order" choice for the next press of Pay.
  const [alreadyPaid, setAlreadyPaid] = useState("");
  const repeatOk = useRef(false);
  // A payment the gateway took but this page could not confirm: Pay stays off so it is not paid twice.
  const [unconfirmed, setUnconfirmed] = useState("");
  // A message from the server (a code that no longer applies, a payment not completed…) is brought into view.
  useEffect(() => {
    if (failure) failureRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [failure]);
  // Phones: a Pay bar fixed to the bottom of the screen while the summary's own Pay button is out of view.
  const [payInView, setPayInView] = useState(true);
  const payWatch = useRef(null);
  const payButtonRef = useCallback((button) => {
    payWatch.current?.disconnect();
    payWatch.current = null;
    if (!button || typeof IntersectionObserver === "undefined") return;
    payWatch.current = new IntersectionObserver(([entry]) => setPayInView(entry.isIntersecting));
    payWatch.current.observe(button);
  }, []);
  const [confirmed, setConfirmed] = useState(fromHistory);

  // Google Analytics / Google Ads and Meta: the sale, once, when the order-confirmed page opens (it only
  // shows for a payment the server has confirmed), with the amount the gateway captured. A refresh of the
  // page is de-duplicated by the order number.
  useEffect(() => {
    if (!onConfirmedPage || status !== "done" || !confirmed) return;
    trackMetaPurchase({ orderNumber: confirmed.orderNumber, value: confirmed.amount, items: confirmed.items || [] });
    trackGooglePurchase({
      transactionId: confirmed.orderNumber,
      value: Number(confirmed.amount),
      shipping: confirmed.shipping,
      coupon: confirmed.coupon,
      items: confirmed.items || [],
      // Enhanced conversions (hashed before sending).
      email: confirmed.customerEmail,
      phone: confirmed.customerPhone,
    });
  }, [onConfirmedPage, status, confirmed]);

  usePageMeta(
    onConfirmedPage ? "Order confirmed — Chennai Rice" : "Checkout — Chennai Rice",
    onConfirmedPage ? "Your Chennai Rice order is confirmed." : "Complete your Chennai Rice order.",
    { noindex: true }
  );

  const set = (key) => (event) => {
    let { value } = event.target;
    // Phone: a 10-digit mobile, digits only (a pasted or autofilled +91 / 0 in front is dropped). PIN code: 6 digits.
    if (key === "phone") {
      let d = value.replace(/\D/g, "");
      if (d.length > 10 && d.startsWith("91")) d = d.slice(2);
      else if (d.length > 10 && d.startsWith("0")) d = d.slice(1);
      value = d.slice(0, 10);
    }
    if (key === "pincode") value = value.replace(/\D/g, "").slice(0, 6);
    setForm((current) => ({ ...current, [key]: value }));
    // Clear a field's error as soon as it is touched, rather than leaving a
    // stale complaint under a field the customer is actively fixing.
    setErrors((current) => (current[key] ? { ...current, [key]: undefined } : current));
  };

  // A cart reminder email's "Complete my order" link (/checkout?resume=…): the cart, the details and email 2's
  // code come back, so the customer only presses Pay. The link is then dropped from the address bar.
  const [resumeNote, setResumeNote] = useState("");
  useEffect(() => {
    const token = new URLSearchParams(location.search).get("resume");
    if (!token) return undefined;
    let gone = false;
    fetch(`/api/cart/resume/${encodeURIComponent(token)}`)
      .then(async (r) => ({ ok: r.ok, body: await r.json().catch(() => ({})) }))
      .then(({ ok, body }) => {
        if (gone) return;
        if (!ok) { setResumeNote(body.error || "This link has expired."); return; }
        if (body.items?.length) replaceCart(body.items);
        const c = body.contact || {};
        setForm((current) => {
          const next = { ...current };
          for (const k of ["name", "email", "phone", "addressLine1", "addressLine2", "city", "state", "pincode"]) if (c[k]) next[k] = c[k];
          return next;
        });
        if (body.code && CHECKOUT_OFFERS) setDiscountCode(body.code);
        setResumeNote(body.code && CHECKOUT_OFFERS ? `Welcome back! Your cart is ready, and code ${body.code} is applied.` : "Welcome back! Your cart and details are ready. Just check and press Pay.");
      })
      .catch(() => {})
      .finally(() => { if (!gone) navigate(location.pathname, { replace: true }); });
    return () => { gone = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Fill several address fields at once (a picked suggestion), clearing their errors.
  const fill = (values) => {
    setForm((current) => ({ ...current, ...values }));
    setErrors((current) => {
      const next = { ...current };
      Object.keys(values).forEach((k) => { next[k] = undefined; });
      return next;
    });
  };

  // Address suggestions (India Post directory through our server): a full PIN gives its city, state and areas;
  // three letters of an area give matching areas with their PIN.
  const [pinInfo, setPinInfo] = useState(null);
  const [areaHits, setAreaHits] = useState([]);
  useEffect(() => {
    const pin = String(form.pincode || "").replace(/\D/g, "");
    if (!PINCODE_PATTERN.test(pin)) { setPinInfo(null); return undefined; }
    let gone = false;
    fetch(`/api/places/pin/${pin}`).then((r) => (r.ok ? r.json() : null)).then((info) => {
      if (gone || !info?.pin) return;
      setPinInfo(info);
      // The PIN code's state replaces whatever was typed: it is what the GST is worked out from.
      setForm((current) => ({ ...current, city: current.city || info.city, state: info.state || current.state }));
      if (info.state) setErrors((current) => (current.state ? { ...current, state: undefined } : current));
    }).catch(() => {});
    return () => { gone = true; };
  }, [form.pincode]);
  useEffect(() => {
    const q = String(form.addressLine2 || "").trim();
    if (q.length < 3) { setAreaHits([]); return undefined; }
    let gone = false;
    const t = window.setTimeout(() => {
      fetch(`/api/places/areas?${new URLSearchParams({ q, state: form.state || "" })}`)
        .then((r) => (r.ok ? r.json() : null)).then((d) => { if (!gone) setAreaHits(d?.areas || []); }).catch(() => {});
    }, 350);
    return () => { gone = true; window.clearTimeout(t); };
  }, [form.addressLine2, form.state]);
  const citySuggestions = useMemo(() => {
    const typed = String(form.city || "").trim().toLowerCase();
    const list = matchTowns(form.city, form.state);
    return list.length === 1 && list[0].name.toLowerCase() === typed ? [] : list.map((t) => ({ key: t.name + t.state, label: t.name, sub: t.state, city: t.name, state: t.state }));
  }, [form.city, form.state]);
  const areaSuggestions = useMemo(() => {
    const typed = String(form.addressLine2 || "").trim().toLowerCase();
    const fromPin = (pinInfo?.areas || [])
      .filter((a) => !typed || a.toLowerCase().includes(typed))
      .map((a) => ({ key: "p" + a, label: a, sub: `${pinInfo.city} ${pinInfo.pin}`, area: a }));
    const fromSearch = areaHits.map((h) => ({ key: h.area + h.pin, label: h.area, sub: `${h.city}, ${h.state} ${h.pin}`, area: h.area, city: h.city, state: h.state, pin: h.pin }));
    const all = [...fromPin, ...fromSearch.filter((h) => !fromPin.some((p) => p.label === h.label))].slice(0, 8);
    return all.length === 1 && all[0].label.toLowerCase() === typed ? [] : all;
  }, [form.addressLine2, pinInfo, areaHits]);

  const isEmpty = items.length === 0;

  // Meta: the customer reached checkout with something in the cart (once).
  const startedCheckout = !isEmpty && status === "idle";
  const [checkoutTracked, setCheckoutTracked] = useState(false);
  useEffect(() => {
    if (!startedCheckout || checkoutTracked) return;
    setCheckoutTracked(true);
    // Checkout journey, step 2: proceeded to checkout.
    recordJourney("checkout", { items: journeyItems(items), value: journeyValue(items) });
    trackMetaEvent("InitiateCheckout", {
      content_ids: items.map((i) => i.id), content_type: "product",
      num_items: items.reduce((n, i) => n + i.qty, 0),
      value: subtotal, currency: "INR",
    });
    // GA4 begin_checkout, at the same moment as Meta's InitiateCheckout (once per checkout) (Nov 2026).
    trackGoogleEcommerce("begin_checkout", {
      value: subtotal,
      items: items.map((i, index) => { const l = splitLineId(i.id); return gaItem({ slug: l.slug, kg: i.packKg ?? l.kg, name: i.name, price: i.price, qty: i.qty, index }); }),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startedCheckout]);
  const busy = status === "paying";
  // Pay is off while a taken payment is unconfirmed (until the customer says it failed).
  const payBlocked = busy || Boolean(unconfirmed);
  const payLabel = busy ? "Opening payment…" : shipping == null ? "Continue to payment" : "Pay " + formatRupees(total);
  // Fields still wrong after Pay was pressed (each clears as it is edited), named beside the Pay button.
  const toFix = Object.keys(FIELD_LABELS).filter((k) => errors[k]).map((k) => FIELD_LABELS[k]);

  // Checkout journey, step 3 as the form is filled: once there is a 10-digit
  // mobile number, the details are saved (and again after each change, a
  // moment after typing stops), so the team can help someone who stops before
  // paying. The form says so, with a link to the Privacy Policy.
  const sentDetails = useRef("");
  useEffect(() => {
    if (isEmpty || status !== "idle") return undefined;
    if (String(form.phone).replace(/\D/g, "").length < 10) return undefined;
    const contact = { name: form.name, phone: form.phone, email: form.email, city: form.city, state: form.state, pincode: form.pincode };
    const key = JSON.stringify(contact);
    if (key === sentDetails.current) return undefined;
    const t = window.setTimeout(() => {
      sentDetails.current = key;
      recordJourney("details", { items: journeyItems(items), value: journeyValue(items), contact });
    }, 1500);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.name, form.phone, form.email, form.city, form.state, form.pincode, status, isEmpty]);

  const lines = useMemo(
    () => items.map((item) => ({
      ...item,
      lineTotal: linePrice(item.price, item.qty, item.deal),
      fullPrice: Number(item.price) * Number(item.qty),
      dealOff: dealSaving(item.deal, item.qty),
    })),
    [items]
  );
  // Summary (owner, 4 Dec 2026): items at the normal price, then each pack offer as its own "−₹50" line.
  const dealOff = lines.reduce((t, l) => t + l.dealOff, 0);
  const offerLines = lines.filter((l) => l.dealOff > 0);
  const saved = dealOff + (discount?.amount > 0 ? discount.amount : 0);

  async function handleSubmit(event) {
    event.preventDefault();
    if (unconfirmed) return; // a taken payment is still being checked: never a second one from here
    setFailure("");

    const nextErrors = validate(form);
    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      // On a phone the Pay button sits below the form, out of sight of the fields: take the customer to
      // the first one to fix, and say beside the button what needs fixing.
      const wrong = Object.keys(FIELD_LABELS).filter((k) => nextErrors[k]);
      window.requestAnimationFrame(() => {
        const field = document.getElementById("checkout-form")?.elements?.namedItem(wrong[0]);
        if (!field) return;
        field.scrollIntoView({ block: "center", behavior: "smooth" });
        field.focus({ preventScroll: true });
      });
      return;
    }

    // A code that does not apply (wrong mobile number, minimum not met…) is explained in the summary;
    // the order is not started until it is fixed or removed, so nobody pays without the discount they expected.
    if (discountCode && discountError) {
      setFailure(`Your code ${discountCode} cannot be used: ${discountError} Remove it to continue without it.`);
      return;
    }

    setStatus("paying");
    // WhatsApp: agreed to by continuing (the line beside the button, the Terms and the Privacy Policy), recorded
    // for the WhatsApp dashboard (/whatsappbot → Contacts). STOP still stops offers.
    fetch("/api/whatsapp/optin", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: form.phone, name: form.name, source: "checkout" }),
    }).catch(() => {});
    // Checkout journey, step 3: details filled (the form passed its checks).
    recordJourney("details", {
      items: journeyItems(items), value: journeyValue(items),
      contact: { name: form.name, phone: form.phone, email: form.email, city: form.city, state: form.state, pincode: form.pincode },
    });

    // Browser-side failover. The server already skips a gateway whose API is
    // down; this covers what only the browser can see — a checkout script that
    // will not load, or a widget that refuses to open. Each pass asks for a
    // session on a gateway we have not already ruled out, reusing the same
    // order so a retry never leaves a second order behind.
    const excludeGateway = [];
    let session = null;
    let widgetResult = null;
    let orderId;

    // At most one retry: with two gateways, a second failure means neither is
    // usable and looping again would only repeat it.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        session = await initiatePayment({
          ...form,
          deliveryMethod: deliveryMethod || "courier",
          ...(discountCode ? { discountCode } : {}),
          ...(!discountCode && skipAutoOffer ? { skipAutoOffer: true } : {}),
          items: items.map((item) => ({ id: item.id, qty: item.qty })),
          attribution: currentAttribution(),
          meta: metaCheckoutSignal(),
          ...(orderId ? { orderId } : {}),
          ...(excludeGateway.length ? { excludeGateway } : {}),
          ...(repeatOk.current ? { repeatOk: true } : {}),
        });
        repeatOk.current = false;
        setAlreadyPaid("");
        orderId = session.orderId;
        // Checkout journey, step 4: continued to payment (the order exists now).
        recordJourney("payment", { orderId });
      } catch (error) {
        recordJourney("failed", { error: error.message || "Could not start the order" });
        setStatus("idle");
        repeatOk.current = false;
        setAlreadyPaid(error.detail?.reason === "already_paid" ? error.detail.orderNumber || "yes" : "");
        setFailure(error.message || "We could not start your order. Please try again.");
        return;
      }

      try {
        widgetResult = await openPaymentWidget(session);
        break;
      } catch (error) {
        if (error instanceof GatewayUnavailableError) {
          // This gateway is unusable in this browser — try the other one.
          excludeGateway.push(error.gateway);
          continue;
        }
        // Checkout journey, step 5: payment cancelled by the shopper, or failed.
        recordJourney(error instanceof PaymentCancelledError ? "cancelled" : "failed", {
          orderId,
          error: error instanceof PaymentCancelledError ? "Cancelled by the customer" : error.message || "Payment failed",
        });
        setStatus("idle");
        setFailure(
          error instanceof PaymentCancelledError
            ? "Payment was cancelled. Your cart is still here if you want to try again."
            : "Payment was not completed: " + (error.message || "please try again.")
        );
        return;
      }
    }

    if (!widgetResult) {
      recordJourney("failed", { orderId, error: "The payment window could not open" });
      setStatus("idle");
      setFailure("We could not open a payment window. Please try again in a few minutes, or contact us to order by phone.");
      return;
    }

    try {
      const result = await confirmPayment({
        orderId: session.orderId,
        paymentId: widgetResult.paymentId,
        signature: widgetResult.signature,
      });
      // Every figure on the receipt comes from the server's verified result,
      // not from what this page sent — the amount in particular is the one the
      // gateway actually captured.
      const receipt = {
        orderId: session.orderId,
        orderNumber: result.orderNumber,
        amount: result.amount ?? session.amount,
        paidAt: result.paidAt,
        gatewayLabel: result.gatewayLabel,
        method: result.method,
        last4: result.last4,
        customerName: form.name,
        customerEmail: form.email,
        customerPhone: form.phone,
        // What was bought, kept on the receipt (the cart is emptied below) for the Google purchase event
        // sent when the order-confirmed page opens.
        shipping: shipping || 0,
        discount: session.discount?.amount || 0,
        coupon: session.discount?.code || "",
        deliveryMethod: session.deliveryMethod || deliveryMethod || "courier",
        // The customer's own referral code (while Refer a friend is on), to share from the receipt.
        referralCode: result.referralCode || null,
        items: items.map((i) => ({ id: i.id, name: i.name, price: i.price, packKg: i.packKg, qty: i.qty })),
      };
      setConfirmed(receipt);
      // The code is used: the next order starts without it.
      saveDiscountCode("");
      // The Meta Purchase event is sent when /order-confirmed opens (below the receipt state).
      // Checkout journey: purchased (the server checks the order really is paid).
      recordJourney("purchased", { orderId: session.orderId });
      endJourney();
      setStatus("done");
      navigate("/order-confirmed", { replace: true, state: { confirmed: receipt } });
      // The funnel's "Paid" step (/admin). Only for visitors who accepted
      // analytics cookies; best effort, never in the way of the receipt.
      trackEvent("purchase", { orderRef: result.orderNumber, valueInr: Number(result.amount ?? session.amount) }).catch(() => {});
      clear();
    } catch (error) {
      // The money may well have left the customer's account here, so never
      // suggest they simply pay again — give them the reference instead.
      setStatus("idle");
      setUnconfirmed(session.orderNumber);
      setFailure(
        (error.message || "We could not confirm your payment.") +
          " Please contact us quoting order " +
          session.orderNumber +
          " before paying again."
      );
    }
  }

  // /order-confirmed opened without a receipt (a shared or bookmarked link).
  if (onConfirmedPage && !(status === "done" && confirmed)) {
    return <Navigate to="/track-order" replace />;
  }

  if (status === "done" && confirmed) {
    return (
      <SiteLayout skipTo="checkout-heading" skipLabel="Skip to confirmation">
        <section className="cart-page cart-page--receipt">
          <p className="eyebrow">Order confirmed</p>
          <h1 id="checkout-heading" className="receipt-page-title">
            Thank you
          </h1>

          <PaymentReceipt receipt={confirmed}>
            {/* No confirmation email is sent yet — nothing in this app sends
                mail — so this says to keep the reference rather than promising
                a message that will never arrive. */}
            {confirmed.deliveryMethod === "in_house" && (
              <p className="receipt-own-delivery">
                <strong>Chennai Rice delivery:</strong> our own team will bring your order. We will call before we come.
              </p>
            )}
            {CHECKOUT_OFFERS && confirmed.referralCode && <ReferralShare code={confirmed.referralCode} compact />}
            <p>
              Keep your order number safe — quote it if you need to ask us anything about this
              order.
            </p>
            {/* Opens the GST invoice in a new tab, which offers its own
                "Download PDF" (the browser's Save as PDF). Needs the order id
                this browser was given at checkout plus the order number. */}
            <a
              className="checkout-btn checkout-btn--link checkout-btn--outline"
              href={`/api/orders/${confirmed.orderId}/invoice?n=${encodeURIComponent(confirmed.orderNumber)}`}
              target="_blank"
              rel="noopener"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <path d="M12 3v12m0 0l-5-5m5 5l5-5M4 17v3h16v-3" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              Download invoice
            </a>
            {/* The private order id lets the tracking page show the status
                at once, without asking for the phone number. */}
            <Link
              className="checkout-btn checkout-btn--link checkout-btn--outline"
              to={`/track-order?order=${encodeURIComponent(confirmed.orderNumber)}&id=${confirmed.orderId}`}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <path d="M3 7h11v9H3zM14 10h4l3 3v3h-7M7 19a2 2 0 100-4 2 2 0 000 4zM17 19a2 2 0 100-4 2 2 0 000 4z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
              </svg>
              Track order
            </Link>
            <Link className="checkout-btn checkout-btn--link" to="/rice-products">
              Continue shopping
            </Link>
          </PaymentReceipt>
        </section>
      </SiteLayout>
    );
  }

  return (
    <SiteLayout skipTo="checkout-heading" skipLabel="Skip to checkout">
      <section className="cart-page">
        <p className="eyebrow">Checkout</p>
        <h1 id="checkout-heading">Delivery &amp; payment</h1>

        {isEmpty ? (
          <div className="cart-empty">
            <p className="cart-empty-title">Your cart is empty</p>
            <p>Add a pack before checking out.</p>
            <Link className="checkout-btn checkout-btn--link" to="/rice-products">
              Browse the packs
            </Link>
          </div>
        ) : (
          <div className="cart-layout">
            {/* The pay button lives in the summary aside, not inside this
                form, so it is associated by id instead of by nesting. */}
            <form id="checkout-form" className="checkout-form" onSubmit={handleSubmit} noValidate>
              <h2 className="checkout-form-title">Where should we deliver?</h2>
              {resumeNote && <p className="checkout-resume-note" role="status">{resumeNote}</p>}
              <p className="checkout-form-note">
                We save these details as you fill them in, so our team can help if you can't finish your order.{" "}
                <Link to="/privacy">Privacy Policy</Link>
              </p>

              <label className="field">
                <span className="field-label">Full name</span>
                <input
                  type="text"
                  value={form.name}
                  name="name"
                  onChange={set("name")}
                  placeholder="Your full name"
                  autoComplete="name"
                  aria-invalid={!!errors.name}
                  aria-describedby={errors.name ? "err-name" : undefined}
                  disabled={busy}
                />
                {errors.name && <span className="field-error" id="err-name">{errors.name}</span>}
              </label>

              <div className="checkout-field-row">
                <label className="field">
                  <span className="field-label">Phone</span>
                  <input
                    type="tel"
                    inputMode="numeric"
                    value={form.phone}
                    name="phone"
                    onChange={set("phone")}
                    placeholder="10-digit mobile number"
                    autoComplete="tel"
                    aria-invalid={!!errors.phone}
                    aria-describedby={errors.phone ? "err-phone" : undefined}
                    disabled={busy}
                  />
                  {errors.phone && <span className="field-error" id="err-phone">{errors.phone}</span>}
                  {/* A plain hint for everyone; the prize line only for a buyer whose number has a prize waiting
                      (it was on every checkout, audit 25 Nov 2026). */}
                  {!errors.phone && (
                    <span className="field-hint">
                      {CHECKOUT_OFFERS && (discount?.source === "spin" || pendingOffer?.source === "spin")
                        ? "Your Spin & Win prize applies by itself for this number."
                        : "We send your order updates to this number."}
                    </span>
                  )}
                </label>
                <label className="field">
                  <span className="field-label">Email <span className="field-optional">(optional)</span></span>
                  <input
                    type="email"
                    value={form.email}
                    name="email"
                  onChange={set("email")}
                    placeholder="you@example.com"
                    autoComplete="email"
                    aria-invalid={!!errors.email}
                  aria-describedby={errors.email ? "err-email" : undefined}
                    disabled={busy}
                  />
                  {errors.email && <span className="field-error" id="err-email">{errors.email}</span>}
                </label>
              </div>

              <label className="field">
                <span className="field-label">Address</span>
                <input
                  type="text"
                  value={form.addressLine1}
                  name="addressLine1"
                  onChange={set("addressLine1")}
                  placeholder="Flat / house no., street"
                  autoComplete="address-line1"
                  aria-invalid={!!errors.addressLine1}
                  aria-describedby={errors.addressLine1 ? "err-addressLine1" : undefined}
                  disabled={busy}
                />
                {errors.addressLine1 && <span className="field-error" id="err-addressLine1">{errors.addressLine1}</span>}
              </label>

              <label className="field">
                <span className="field-label">
                  Area, landmark <span className="field-optional">(optional)</span>
                </span>
                <SuggestInput
                  value={form.addressLine2}
                  onChange={set("addressLine2")}
                  items={areaSuggestions}
                  onPick={(it) => fill(it.pin ? { addressLine2: it.area, city: it.city, state: it.state, pincode: it.pin } : { addressLine2: it.area })}
                  inputProps={{ placeholder: "Area, nearby landmark", autoComplete: "off", disabled: busy }}
                />
              </label>

              <div className="checkout-field-row">
                <label className="field">
                  <span className="field-label">City / town</span>
                  <SuggestInput
                    value={form.city}
                    onChange={set("city")}
                    items={citySuggestions}
                    onPick={(it) => fill({ city: it.city, state: it.state })}
                    inputProps={{ placeholder: "Chennai", autoComplete: "off", name: "city", "aria-invalid": !!errors.city, "aria-describedby": errors.city ? "err-city" : undefined, disabled: busy }}
                  />
                  {errors.city && <span className="field-error" id="err-city">{errors.city}</span>}
                </label>

                <label className="field">
                  <span className="field-label">State</span>
                  <input
                    type="text"
                    value={form.state}
                    name="state"
                  onChange={set("state")}
                    placeholder="Tamil Nadu"
                    autoComplete="address-level1"
                    aria-invalid={!!errors.state}
                  aria-describedby={errors.state ? "err-state" : undefined}
                    disabled={busy}
                  />
                  {errors.state && <span className="field-error" id="err-state">{errors.state}</span>}
                </label>

                <label className="field">
                  <span className="field-label">PIN code</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={form.pincode}
                    name="pincode"
                  onChange={set("pincode")}
                    placeholder="600001"
                    autoComplete="postal-code"
                    aria-invalid={!!errors.pincode}
                  aria-describedby={errors.pincode ? "err-pincode" : undefined}
                    disabled={busy}
                  />
                  {errors.pincode && <span className="field-error" id="err-pincode">{errors.pincode}</span>}
                  {!errors.pincode && <span className="field-hint">The delivery charge is worked out from your PIN code.</span>}
                </label>
              </div>

              <DeliveryChoice options={deliveryOptions} value={deliveryMethod || deliveryChoice} onChange={setDeliveryChoice} disabled={busy} bags={items.reduce((n, i) => n + i.qty, 0)} />

              {(failure || quoteError) && (
                <p className="field-error checkout-failure" role="alert" ref={failureRef}>
                  {failure || quoteError}
                  {failure && alreadyPaid && (
                    <span className="checkout-failure-actions">
                      <button type="button" className="checkout-failure-btn" onClick={() => {
                        repeatOk.current = true;
                        setAlreadyPaid("");
                        document.getElementById("checkout-form")?.requestSubmit();
                      }}>
                        Place another order
                      </button>
                    </span>
                  )}
                  {failure && unconfirmed && (
                    <span className="checkout-failure-actions">
                      <Link className="checkout-failure-btn" to="/track-order">Check order {unconfirmed}</Link>
                      <button type="button" className="checkout-failure-link" onClick={() => { setUnconfirmed(""); setFailure(""); }}>
                        No money was taken. Let me pay again
                      </button>
                    </span>
                  )}
                </p>
              )}
            </form>

            <aside className="cart-summary" aria-label="Order summary">
              <h2>Order summary</h2>

              <ul className="checkout-lines">
                {lines.map((line) => (
                  <li key={line.id} className="checkout-line">
                    <span className="checkout-line-name">
                      {line.name}
                      {line.qty > 1 && <span className="checkout-line-qty"> × {line.qty}</span>}
                    </span>
                    <span className="checkout-line-price">{formatRupees(line.fullPrice)}</span>
                  </li>
                ))}
              </ul>

              <dl className="summary-rows">
                <div className="summary-row">
                  <dt>Subtotal</dt>
                  <dd>{formatRupees(subtotal == null ? subtotal : Number(subtotal) + dealOff)}</dd>
                </div>
                {offerLines.map((l) => (
                  <div key={l.id} className="summary-row discount-row summary-offer">
                    <dt>
                      Offer{offerLines.length > 1 ? ` (${l.name})` : ""}{" "}
                      <span className="discount-code-chip">Buy {l.deal.qty}, save {formatRupees(l.deal.save)}</span>
                    </dt>
                    <dd>−{formatRupees(l.dealOff)}</dd>
                  </div>
                ))}
                <div className="summary-row">
                  <dt>Packs</dt>
                  <dd>{count}</dd>
                </div>
                <div className="summary-row">
                  <dt>
                    {ownDelivery ? "Chennai Rice delivery" : "Delivery charge"}
                    {region && !ownDelivery && <span className="summary-sub"> ({region.name})</span>}
                  </dt>
                  <dd>{shipping == null ? (hasPin ? "—" : "Enter PIN code") : formatRupees(shipping)}</dd>
                </div>
                {CHECKOUT_OFFERS && <CheckoutSpin
                  available={checkoutSpin && !discountCode && !busy}
                  phone={form.phone}
                  name={form.name}
                  subtotal={subtotal}
                  onWon={() => { setSkipAutoFor(""); setQuoteRefresh((n) => n + 1); }}
                  disabled={busy}
                />}
                {(CHECKOUT_OFFERS || CODE_BOX) && <DiscountCode
                  applied={discountCode}
                  discount={discount}
                  error={discountError}
                  checking={Boolean(discountCode && !discount && !discountError)}
                  onApply={setDiscountCode}
                  onRemove={() => setDiscountCode("")}
                  phoneReady={mobile10.length === 10}
                  total={total}
                  pendingOffer={CHECKOUT_OFFERS ? pendingOffer : null}
                  autoRemoved={CHECKOUT_OFFERS && skipAutoOffer && !discountCode}
                  onRemoveAuto={() => {
                    setSkipAutoFor(mobile10);
                    if (discount?.source === "spin") trackGoogleEcommerce("spin_code_removed", { value: discount.amount });
                  }}
                  onRestoreAuto={CHECKOUT_OFFERS ? () => setSkipAutoFor("") : undefined}
                  disabled={busy}
                />}
                <div className="summary-row summary-row--total">
                  <dt>Total</dt>
                  <dd>
                    {saved > 0 && total != null && <s className="summary-was">{formatRupees(total + saved)}</s>}
                    {formatRupees(total)}
                  </dd>
                </div>
                {saved > 0 && (
                  <div className="summary-row summary-saving">
                    <dt>You save</dt>
                    <dd>{formatRupees(saved)}</dd>
                  </div>
                )}
              </dl>

              {toFix.length > 0 && (
                <p className="checkout-fix-list" role="alert">
                  Please check {toFix.length === 1 ? "this detail" : "these details"} above: <strong>{toFix.join(", ")}</strong>
                </p>
              )}

              <button className="checkout-btn" type="submit" form="checkout-form" disabled={payBlocked} ref={payButtonRef}>
                <strong>{payLabel}</strong>
              </button>

              {/* Which gateway handles the payment is the server's call, and
                  can change mid-attempt if one is unavailable — so the copy
                  here names neither. */}
              <p className="checkout-note">
                Prices include GST. You will be asked to pay securely on the next step.
              </p>
              {/* WhatsApp (owner, Nov 2026): no tick box; placing the order agrees to it, as the Terms and the
                  Privacy Policy say, shown here beside the button so it is seen. */}
              <p className="checkout-note checkout-terms">
                By continuing, you agree to our <Link to="/terms">Terms &amp; Conditions</Link> and{" "}
                <Link to="/privacy">Privacy Policy</Link>, including order updates and occasional offers on WhatsApp.
                Reply STOP any time to stop offers.
              </p>

              <button
                className="checkout-back"
                type="button"
                onClick={() => navigate("/cart")}
                disabled={busy}
              >
                Back to cart
              </button>
            </aside>

            {/* Phones: the total and Pay stay on screen while the customer fills the form above. */}
            {!payInView && (
              <div className="checkout-paybar">
                <span className="checkout-paybar-total">
                  <small>Total</small>
                  <strong>{formatRupees(total)}</strong>
                </span>
                <button className="checkout-btn" type="submit" form="checkout-form" disabled={payBlocked}>
                  <strong>{payLabel}</strong>
                </button>
              </div>
            )}
          </div>
        )}
      </section>
    </SiteLayout>
  );
}

import { MOVED_PAGES } from './seo.js'
import { lazy, Suspense, useEffect, useState } from 'react'
import { Routes, Route, Navigate, useLocation } from 'react-router-dom'
import { CartProvider } from './shop/hooks/useCart.jsx'
import { WishlistProvider } from './shop/hooks/useWishlist.jsx'
import { CookieConsentProvider } from './hooks/useCookieConsent.jsx'
import { useVisitorTracking } from './hooks/useVisitorTracking.jsx'
import { useMetaPixel } from './hooks/useMetaPixel.js'
import { useGoogleAnalytics } from './hooks/useGoogleAnalytics.js'
import { installAdClickEvents } from './services/adEvents.js'
import { useTagManagerConsent } from './hooks/useTagManagerConsent.js'
import './shop/styles/styles.scoped.css'
import './styles/shop-bridge.css'

import Navbar from './components/Navbar.jsx'
import Footer from './components/Footer.jsx'
import CookieBanner from './components/CookieBanner.jsx'

import HomePage from './pages/HomePage.jsx'
import { LANDING_PAGES } from './data/landing.js'
import { isCheckoutEnabled } from './config.js'

/* Every page except the home page is fetched when it is first opened, so a visitor landing on the home
   page downloads only what it needs. */
const ComingSoonPage = lazy(() => import('./pages/ComingSoonPage.jsx'))
const ContactPage = lazy(() => import('./pages/ContactPage.jsx'))
const TrackOrderPage = lazy(() => import('./pages/TrackOrderPage.jsx'))
const BulkOrderPage = lazy(() => import('./pages/BulkOrderPage.jsx'))
const LandingPage = lazy(() => import('./pages/LandingPage.jsx'))
const PrivacyPolicyPage = lazy(() => import('./pages/PrivacyPolicyPage.jsx'))
const PolicyPage = lazy(() => import('./pages/PolicyPage.jsx'))
const TermsPage = lazy(() => import('./pages/TermsPage.jsx'))
const ProductsPage = lazy(() => import('./shop/pages/ProductsPage.jsx'))
const ProductDetailPage = lazy(() => import('./shop/pages/ProductDetailPage.jsx'))
const AboutPage = lazy(() => import('./shop/pages/AboutPage.jsx'))
const ContestPage = lazy(() => import('./shop/pages/ContestPage.jsx'))
const FounderPage = lazy(() => import('./shop/pages/FounderPage.jsx'))
const CartPage = lazy(() => import('./shop/pages/CartPage.jsx'))
const CheckoutPage = lazy(() => import('./shop/pages/CheckoutPage.jsx'))
// const ReferPage = lazy(() => import('./shop/pages/ReferPage.jsx'))
const ReviewPage = lazy(() => import('./shop/pages/ReviewPage.jsx'))
const WishlistPage = lazy(() => import('./shop/pages/WishlistPage.jsx'))
const InfrastructurePage = lazy(() => import('./pages/infrastructure/InfrastructurePage.jsx'))

/* Lazily loaded so the dashboard and the staff sign-in code it pulls in stay
   out of the bundle every ordinary shopper downloads — only someone who
   actually opens /admin pays for it. */
const AdminPage = lazy(() => import('./pages/admin/AdminPage.jsx'))
// Staff-only order screen for the mill; loaded only when visited.
const WarehousePage = lazy(() => import('./pages/warehouse/WarehousePage.jsx'))
// Staff-only offers dashboard (Spin & Win, Refer a friend, discount codes).
const OffersPage = lazy(() => import('./pages/offers/OffersPage.jsx'))
const CloudPage = lazy(() => import('./pages/CloudPage.jsx'))
const WhatsAppPage = lazy(() => import('./pages/whatsapp/WhatsAppPage.jsx'))
const ShortLink = lazy(() => import('./pages/whatsapp/ShortLink.jsx'))
// Local test only (npm run dev): the journal on a local test database. Not part of any production build.
// Trader delivery prototype on demo data: local test only (npm run dev), not in a production build yet.
const TradersPage = import.meta.env.DEV ? lazy(() => import('./pages/traders/TradersPage.jsx')) : null
const DevJournalPage = import.meta.env.DEV ? lazy(() => import('./pages/DevJournalPage.jsx')) : null

/* The journal is split out too. It carries its own Markdown renderer, and
   most visitors come for the packs — there is no reason for every one of
   them to download an article reader they never open. */
const BlogListPage = lazy(() => import('./pages/blog/BlogListPage.jsx'))
const BlogPostPage = lazy(() => import('./pages/blog/BlogPostPage.jsx'))
const NotFoundPage = lazy(() => import('./pages/NotFoundPage.jsx'))
// The floating helpers (chat, Spin & Win, contest and expo popups) are their own files, loaded once the page has
// finished loading and the browser is idle: they were in the main file of every page and slowed the first taps
// (Core Web Vitals INP 321 ms on phones, 26 Nov 2026).
const SoruKutty = lazy(() => import('./components/chatbot/SoruKutty.jsx'))
const SpinWheel = lazy(() => import('./components/SpinWheel.jsx'))
const ContestPopup = lazy(() => import('./components/ContestPopup.jsx'))
const ExpoPopup = lazy(() => import('./components/ExpoPopup.jsx'))

/** True once the page has loaded and the browser had a quiet moment (or 3 s at the latest). */
function useAfterLoad() {
  const [ready, setReady] = useState(false)
  useEffect(() => {
    let idle, timer
    const go = () => {
      const ric = window.requestIdleCallback
      if (ric) idle = ric(() => setReady(true), { timeout: 3000 })
      else timer = window.setTimeout(() => setReady(true), 1200)
    }
    if (document.readyState === 'complete') go()
    else window.addEventListener('load', go, { once: true })
    return () => {
      window.removeEventListener('load', go)
      if (idle && window.cancelIdleCallback) window.cancelIdleCallback(idle)
      window.clearTimeout(timer)
    }
  }, [])
  return ready
}

/* Routes that exist in the navigation and footer but whose copy is still
   being written. Listed here so no link in the footer ever 404s. */
const PLACEHOLDER_PAGES = [
  { path: '/our-team', title: 'Our Team', blurb: 'Profiles of the people who run the mill are being put together and will appear here shortly.' },
  { path: '/careers', title: 'Careers', blurb: 'Open roles across our mills, logistics and sales will be listed here. Write to us in the meantime and we will keep your details on file.' },
  { path: '/quality', title: 'Quality', blurb: 'Our sorting, grading and testing process is being documented and will be published here shortly.' },
  { path: '/packaging', title: 'Packaging', blurb: 'Pack sizes, materials and our move to recyclable packaging are being written up for this page.' },
  { path: '/recipes', title: 'Recipes', blurb: 'Family recipes for biryani, pongal, idli and more are being collected and will be shared here.' },
  { path: '/csr', title: 'CSR', blurb: 'Our work with farming families and the community around Erode is being written up for this page.' },
  { path: '/downloads', title: 'Downloads', blurb: 'Product sheets, certifications and trade catalogues will be available to download here.' },
]

/** Client routing keeps scroll position between pages; always open at the top,
 *  or at the section a link names (/#faqs). The home page's pinned sections
 *  settle their height after load, so the jump is repeated once they have. */
function ScrollToTop() {
  const { pathname, hash } = useLocation()
  useEffect(() => {
    if (!hash) {
      window.scrollTo(0, 0)
      return undefined
    }
    const go = () => document.getElementById(decodeURIComponent(hash.slice(1)))?.scrollIntoView({ block: 'start' })
    const timers = [60, 600, 1400].map((ms) => window.setTimeout(go, ms))
    return () => timers.forEach(window.clearTimeout)
  }, [pathname, hash])
  return null
}

/** Visitor analytics — gated on cookie consent inside the hook itself. */
function VisitorTracking() {
  useVisitorTracking()
  return null
}

/** Meta Pixel — only after the visitor accepts marketing cookies. */
function MetaPixel() {
  useMetaPixel()
  return null
}

/** Google Analytics and Google Tag Manager (Consent Mode advanced), plus the WhatsApp / call events for GTM. */
function GoogleAnalytics() {
  useTagManagerConsent()
  useGoogleAnalytics()
  useEffect(() => { installAdClickEvents() }, [])
  return null
}

/* The heatmap panel in /admin loads the real site into an iframe so click
   positions can be drawn on top of the layout they were recorded against.
   That embedded copy must not be counted as a visit — the dashboard would
   otherwise appear in its own numbers — and the decorative chrome only
   obscures the overlay, so both are suppressed whenever the app is framed.
   Navigation and footer stay, because clicks landed on them too. */
const isEmbedded = typeof window !== 'undefined' && window.self !== window.top

export default function App() {
  const { pathname } = useLocation()
  /* The dashboard is an internal tool, not part of the storefront. It gets
     none of the marketing chrome, and — importantly — no visitor tracking:
     the analyst reading the numbers must not be counted inside them. */
  /* The one staff portal — analytics and the journal both live behind it.
     It gets no marketing chrome and, importantly, no visitor tracking:
     whoever is reading the numbers or writing the posts must not appear
     inside them. */
  const isTool = pathname.startsWith('/admin') || pathname.startsWith('/warehouse') || pathname.startsWith('/offers') || pathname.startsWith('/cloud') || pathname.startsWith('/whatsapp') || pathname.startsWith('/w/') || pathname.startsWith('/dev/') || pathname.startsWith('/traders')
  const isStorefront = !isTool && !isEmbedded
  const afterLoad = useAfterLoad()
  const helpers = isStorefront && afterLoad

  return (
    <CookieConsentProvider>
    <CartProvider>
      <WishlistProvider>
      <ScrollToTop />
      {isStorefront && <VisitorTracking />}
      {isStorefront && <MetaPixel />}
      {isStorefront && <GoogleAnalytics />}
      {!isTool && <Navbar />}
      {/* A full screen while a page's code loads, so the footer never shows at the top and then jumps away (mobile layout shift, audit 25 Nov 2026). */}
      <Suspense fallback={<div style={{ minHeight: '100vh' }} />}>
      <Routes>
        {/* Must be declared before the "*" catch-all below, which would
            otherwise redirect /admin straight back to the home page. */}
        <Route
          path="/admin"
          element={
            <Suspense fallback={null}>
              <AdminPage />
            </Suspense>
          }
        />
        <Route
          path="/offers"
          element={
            <Suspense fallback={null}>
              <OffersPage />
            </Suspense>
          }
        />
        <Route
          path="/warehouse"
          element={
            <Suspense fallback={null}>
              <WarehousePage />
            </Suspense>
          }
        />
        {/* The Cloud Centre on its own, for the IT team's email-and-password login. */}
        <Route
          path="/cloud"
          element={
            <Suspense fallback={null}>
              <CloudPage />
            </Suspense>
          }
        />
        {/* The WhatsApp dashboard (Cloud API), and the short links its messages carry (/w/spin-…, /w/ref-…). */}
        <Route
          path="/whatsappbot"
          element={
            <Suspense fallback={null}>
              <WhatsAppPage />
            </Suspense>
          }
        />
        <Route path="/whatsapp" element={<Navigate to="/whatsappbot" replace />} />
        <Route path="/w/:slug" element={<ShortLink />} />
        {DevJournalPage && <Route path="/dev/journal" element={<DevJournalPage />} />}
        {TradersPage && <Route path="/traders" element={<TradersPage />} />}
        <Route path="/" element={<HomePage />} />
        {/* The FAQs live on the home page. */}
        <Route path="/faqs" element={<Navigate to="/#faqs" replace />} />
        <Route path="/rice-products" element={<ProductsPage />} />
        <Route path="/products/:id" element={<ProductDetailPage />} />
        {/* The Super Slogan Contest page, opened from the nav's Contest button. */}
        <Route path="/contest" element={<ContestPage />} />
        <Route path="/contact-us" element={<ContactPage />} />
        <Route path="/track-order" element={<TrackOrderPage />} />
        <Route path="/bulk-order" element={<BulkOrderPage />} />
        {/* The QR code at an expo opens /expo: the visit is tagged (services/attribution.js) and the site's
            home page opens with the expo lead popup (ExpoPopup). */}
        <Route path="/expo" element={<Navigate to="/" replace />} />
        {/* Topic landing pages and the Tamil pages (SEO sheet Phase 2). */}
        {LANDING_PAGES.map(({ path, key }) => (
          <Route key={path} path={path} element={<LandingPage key={key} id={key} />} />
        ))}
        <Route path="/about-us" element={<AboutPage />} />
        {/* Old addresses (and /home) still land on the right page; firebase.json
            also answers them with a permanent 301 for search engines. */}
        {Object.entries(MOVED_PAGES).map(([from, to]) => (
          <Route key={from} path={from} element={<Navigate to={to} replace />} />
        ))}
        <Route path="/founder" element={<FounderPage />} />
        <Route path="/infrastructure" element={<InfrastructurePage />} />
        <Route path="/privacy" element={<PrivacyPolicyPage />} />

        {/* Writing now lives in the one staff portal at /admin. This
            redirect keeps any saved link working, and must stay declared
            before /blog/:slug, which would otherwise swallow it as a post
            called "studio". */}
        <Route path="/blog/studio" element={<Navigate to="/admin" replace />} />
        <Route
          path="/blog"
          element={
            <Suspense fallback={null}>
              <BlogListPage />
            </Suspense>
          }
        />
        <Route
          path="/blog/:slug"
          element={
            <Suspense fallback={null}>
              <BlogPostPage />
            </Suspense>
          }
        />
        <Route path="/terms" element={<TermsPage />} />
        <Route path="/shipping" element={<PolicyPage kind="shipping" />} />
        <Route path="/refund" element={<PolicyPage kind="refund" />} />
        {PLACEHOLDER_PAGES.map(page => (
          <Route
            key={page.path}
            path={page.path}
            element={<ComingSoonPage title={page.title} blurb={page.blurb} />}
          />
        ))}
        <Route path="/cart" element={<CartPage />} />
        {/* Refer a friend: a customer's code and rewards. */}
        {/* Hidden (owner, 4 Dec 2026: checkout offers are off): old links go to the products page. Was <ReferPage />. */}
        <Route path="/refer" element={<Navigate to="/products" replace />} />
        <Route path="/review" element={<ReviewPage />} />
        <Route path="/reviews" element={<ReviewPage />} />
        {/* Checkout is built and working, but stays behind VITE_CHECKOUT_ENABLED
            until payments go live. Gating the route (not just the cart button)
            means typing /checkout directly lands on Coming Soon too. */}
        <Route
          path="/checkout"
          element={
            isCheckoutEnabled ? (
              <CheckoutPage />
            ) : (
              <ComingSoonPage
                title="Checkout"
                blurb="Online ordering and payment are almost ready. In the meantime, call or write to us and we will take your order directly."
              />
            )
          }
        />
        <Route
          path="/order-confirmed"
          element={
            isCheckoutEnabled ? (
              <CheckoutPage />
            ) : (
              <ComingSoonPage
                title="Checkout"
                blurb="Online ordering and payment are almost ready. In the meantime, call or write to us and we will take your order directly."
              />
            )
          }
        />
        <Route path="/wishlist" element={<WishlistPage />} />
        {/* legacy deep links from the product-page repo */}
        <Route path="/index.html" element={<Navigate to="/rice-products" replace />} />
        <Route path="/about.html" element={<Navigate to="/about-us" replace />} />
        <Route path="/cart.html" element={<Navigate to="/cart" replace />} />
        {/* Unknown address: a "Page not found" page (hosting also answers it with HTTP 404). It used to send
            every wrong address to the home page, which search engines read as duplicate home pages. */}
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
      </Suspense>
      {!isTool && <Footer />}
      {isStorefront && <CookieBanner />}
      {/* After the page has loaded: the chat helper; Spin & Win (only while switched on in Warehouse → Settings);
          the contest popup (8 seconds into the visit, once a day); the expo popup (visitors from the expo QR code). */}
      {helpers && <Suspense fallback={null}><SoruKutty /><SpinWheel /><ContestPopup /><ExpoPopup /></Suspense>}
      </WishlistProvider>
    </CartProvider>
    </CookieConsentProvider>
  )
}

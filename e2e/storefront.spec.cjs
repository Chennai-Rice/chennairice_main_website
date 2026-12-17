const { test, expect, answerCookies } = require('./fixtures.cjs')

test('home page loads and the footer WhatsApp button opens our number', async ({ page, tracking }) => {
  void tracking
  await page.goto('/')
  await expect(page.locator('h1').first()).toBeVisible()
  const wa = page.locator('a.foot-wa')
  await expect(wa).toHaveAttribute('href', /^https:\/\/wa\.me\/917066646667\?text=/)
  await expect(wa).toHaveAttribute('target', '_blank')
})

test('product page: pick a pack size, add to cart, cart shows that pack and price', async ({ page, tracking }) => {
  void tracking
  await page.goto('/products/kitchidi-ponni-rice')
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Kitchidi Ponni')
  await page.locator('.pdp-pack-pill', { hasText: '26 KG' }).click()
  await expect(page.locator('.pdp-pack-pill', { hasText: '26 KG' })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('.pdp-price').first()).toContainText('2,499')
  await page.locator('.pdp-add-btn').click()
  await page.goto('/cart')
  await expect(page.getByText(/Kitchidi Ponni Rice \(26 kg\)/).first()).toBeVisible()
  await expect(page.getByText(/2,499/).first()).toBeVisible()
})

test('"Bulk Order Enquiry" opens the bulk form with the product and size filled in', async ({ page, tracking }) => {
  void tracking
  await page.goto('/products/kitchidi-ponni-rice')
  await page.locator('.pdp-pack-pill', { hasText: '26 KG' }).click()
  await page.locator('.pdp-bulk-link').click()
  await expect(page).toHaveURL(/\/bulk-order\?product=Kitchidi(%20|\+)Ponni(%20|\+)Rice&size=26$/)
  const message = page.locator('textarea')
  await expect(message).toHaveValue(/^Bulk enquiry: Kitchidi Ponni Rice \(26 kg packs\)\. Quantity needed: $/)
})

test('bulk form ignores odd characters in the link', async ({ page, tracking }) => {
  void tracking
  await page.goto('/bulk-order?product=%3Cscript%3Ealert(1)%3C%2Fscript%3E&size=5x')
  await expect(page.locator('textarea')).toHaveValue('Bulk enquiry: scriptalert(1)script (5 kg packs). Quantity needed: ')
})

test('Meta Pixel sends nothing before the cookie banner is answered, and loads after Accept', async ({ page, tracking }) => {
  await page.goto('/')
  await page.waitForLoadState('networkidle')
  await page.goto('/products/kitchidi-ponni-rice')
  await page.waitForLoadState('networkidle')
  expect(tracking.meta, 'no Meta request before consent').toEqual([])
  await answerCookies(page, 'Accept')
  await expect.poll(() => tracking.meta.some((u) => u.includes('fbevents.js')), { message: 'Pixel script requested after Accept' }).toBe(true)
})

test('Meta Pixel never loads when cookies are rejected', async ({ page, tracking }) => {
  await page.goto('/')
  await answerCookies(page, 'Reject')
  await page.goto('/products/kitchidi-ponni-rice')
  await page.waitForLoadState('networkidle')
  expect(tracking.meta).toEqual([])
})

test('a wrong product address shows "Product not found"', async ({ page, tracking }) => {
  void tracking
  await page.goto('/products/zzz-not-a-rice')
  await expect(page.getByRole('heading', { name: 'Product not found' })).toBeVisible()
})

// Home "What Our Customers Say": real published reviews only (test data below, not real customers).
const REVIEWS = {
  average: 5, count: 4, reviews: [
    { name: 'Test Buyer', city: 'Chennai', rating: 5, text: 'Soft rice, cooks well every time.', products: 'Kitchidi Ponni Rice' },
    { name: 'Stars Only', city: 'Madurai', rating: 5, text: '', products: 'Kitchidi Ponni Rice' },
    { name: 'LONG WRITER', city: 'TIRUVALLUR', rating: 4, text: 'Very good rice. '.repeat(30).trim(), products: 'Kitchidi Ponni Rice' },
    { name: 'Third Person', city: 'Erode', rating: 5, text: 'Good taste and fast delivery.', products: 'Special Rajabhogam' },
  ],
}

test('home reviews: real reviews only, star-only skipped, long one has Read more', async ({ page, tracking }) => {
  void tracking
  await page.route('**/api/reviews', (route) => route.fulfill({ json: REVIEWS }))
  await page.goto('/')
  const section = page.locator('section.testi')
  await section.scrollIntoViewIfNeeded()
  await expect(section.locator('.testi-card')).toHaveCount(3)
  // Highest rating first, fuller review first within it; the 4-star one last.
  await expect(section.locator('.testi-name')).toHaveText(['Test Buyer', 'Third Person', 'Long Writer'])
  await expect(section.getByText('Stars Only')).toHaveCount(0)
  await expect(section.getByText('Gopal Reddy')).toHaveCount(0)
  await expect(section.getByText('Long Writer')).toHaveCount(1)
  await expect(section.getByText('Tiruvallur')).toHaveCount(1)
  const long = section.locator('.testi-card', { hasText: 'Long Writer' })
  await expect(long.locator('.testi-quote')).toHaveClass(/is-folded/)
  await long.getByRole('button', { name: 'Read more' }).click()
  await expect(long.locator('.testi-quote')).not.toHaveClass(/is-folded/)
  await expect(long.getByRole('button', { name: 'Show less' })).toBeVisible()
  await expect(section.locator('.testi-card', { hasText: 'Test Buyer' }).getByRole('button', { name: 'Read more' })).toHaveCount(0)
})

test('home reviews: section hidden when no written review is published', async ({ page, tracking }) => {
  void tracking
  await page.route('**/api/reviews', (route) => route.fulfill({ json: { average: 5, count: 1, reviews: [{ name: 'A', city: 'B', rating: 5, text: '' }] } }))
  await page.goto('/')
  await page.waitForLoadState('networkidle')
  await expect(page.locator('section.testi')).toHaveCount(0)
  await expect(page.getByText('What Our Customers Say')).toHaveCount(0)
})

// Audit fixes, 25 Nov 2026.
test('a wrong address shows "Page not found" (not the home page)', async ({ page, tracking }) => {
  void tracking
  await page.goto('/this-page-does-not-exist')
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible()
  await expect(page).toHaveURL(/\/this-page-does-not-exist$/)
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/)
})

test('footer links the rice guides; no Recipes link', async ({ page, tracking }) => {
  void tracking
  await page.goto('/')
  const foot = page.locator('footer')
  for (const path of ['/how-much-rice-per-month', '/how-to-cook-ponni-rice', '/ponni-rice-price', '/ponni-rice-vs-basmati-rice', '/buy-ponni-rice-online', '/bulk-rice-suppliers-tamil-nadu']) {
    await expect(foot.locator(`a[href="${path}"]`)).toHaveCount(1)
  }
  await expect(foot.locator('a[href="/recipes"]')).toHaveCount(0)
})

test('product page: no recipe dead ends, no "being confirmed" nutrition, out-of-stock packs not suggested, breadcrumb to hub', async ({ page, tracking }) => {
  void tracking
  await page.goto('/products/kitchidi-ponni-rice')
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Kitchidi Ponni')
  await expect(page.locator('a[href="/recipes"]')).toHaveCount(0)
  await expect(page.getByText('View Recipe')).toHaveCount(0)
  await expect(page.getByText(/Nutrition values for this pack are being confirmed/)).toHaveCount(0)
  const related = page.locator('.pdp-related-track')
  await expect(related.getByText('Special Rajabhogam').first()).toBeVisible()
  await expect(related.getByText('Rudra')).toHaveCount(0)
  await expect(page.locator('nav a[href="/ponni-rice"]').first()).toBeVisible()
})

test('Ponni hub page does not promote a pack that is out of stock', async ({ page, tracking }) => {
  void tracking
  await page.goto('/ponni-rice')
  await page.waitForLoadState('networkidle')
  await expect(page.locator('.lp a[href="/products/rudra-ponni-rice"]')).toHaveCount(0)
})

// The chat helper and popups load after the page (26 Nov 2026): they must still appear.
test('chat helper appears after the page has loaded, and is not in the first paint', async ({ page, tracking }) => {
  void tracking
  await page.goto('/')
  await expect(page.locator('.sk-launcher-btn')).toBeAttached({ timeout: 10000 }) // a tab tucked into the edge on phones
})

// Hero film (26 Nov 2026): phones held upright get the 1.5 MB centre cut, larger screens the full film.
test('hero video: phone gets the small centre cut, desktop the full film', async ({ page, tracking }, info) => {
  void tracking
  await page.goto('/')
  const video = page.locator('video.hero-video')
  // Desktop: full HD on a fast connection, the lighter 1280 film otherwise (27 Nov 2026).
  await expect(video).toHaveAttribute('data-film', info.project.name === 'phone' ? /hero-phone-v3\.mp4$/ : /hero-(v5|md-v2)\.mp4$/, { timeout: 10000 })
  // Phone and lighter films play from memory (downloaded whole first; owner, 27 Nov 2026: still buffering).
  if (info.project.name === 'phone') {
    await expect(video).toHaveAttribute('src', /^blob:/, { timeout: 20000 })
    await expect(video).toHaveClass(/is-ready/, { timeout: 20000 })
  }
})

// The film fades in only once it can play to the end without stopping; a slow connection on desktop gets the
// lighter film (Chrome's reported speed, emulated here).
test('hero video: hidden until it can play through; slow connection gets the lighter film', async ({ page, tracking }, info) => {
  void tracking
  test.skip(info.project.name === 'phone', 'desktop choice')
  await page.addInitScript(() => Object.defineProperty(navigator, 'connection', { value: { downlink: 1.5, effectiveType: '4g', saveData: false } }))
  await page.goto('/')
  const video = page.locator('video.hero-video')
  await expect(video).toHaveAttribute('data-film', /hero-md-v2\.mp4$/, { timeout: 10000 })
  await expect(video).toHaveAttribute('src', /^blob:/, { timeout: 20000 })
  await expect(video).toHaveClass(/is-ready/, { timeout: 20000 })
})

// Bestsellers (26 Nov 2026): phones get a swipe carousel (no pinned scroll animation), larger screens keep the pin.
test('bestsellers: swipe carousel on phones, pinned animation on desktop', async ({ page, tracking }, info) => {
  void tracking
  await page.goto('/')
  const section = page.locator('#products')
  await section.scrollIntoViewIfNeeded()
  if (info.project.name === 'phone') {
    await expect(section).toHaveClass(/is-carousel/)
    await expect(page.locator('.pin-spacer')).toHaveCount(0)
    await page.locator('.showcase-page', { hasText: '02' }).click()
    await expect(page.locator('.showcase-page.is-active')).toHaveText('02')
    await page.locator('.showcase-track').evaluate((t) => t.scrollTo({ left: t.clientWidth * 3 }))
    await expect(page.locator('.showcase-page.is-active')).toHaveText('04')
  } else {
    await expect(section).not.toHaveClass(/is-carousel/)
    await expect(page.locator('.pin-spacer')).toHaveCount(1)
  }
})

test('product page: real reviews of this rice only, shown on the page and as stars in its Product data', async ({ page, tracking }) => {
  void tracking
  await page.goto('/products/kitchidi-ponni-rice')
  const section = page.locator('.pdp-reviews')
  await expect(section).toBeVisible()
  await expect(section).toContainText('4.5 out of 5')
  await expect(section).toContainText('rated by 2 verified customers')
  await expect(section).toContainText('Test review text one.')
  await expect(section).not.toContainText('Mixed order review.')
  const data = JSON.parse(await page.locator('#product-schema').textContent())
  expect(data.name).toBe('Kitchidi Ponni Rice')
  expect(data.aggregateRating).toMatchObject({ ratingValue: 4.5, ratingCount: 2, reviewCount: 1 })
  expect(data.review).toHaveLength(1)
  expect(data.offers[0]).toMatchObject({ '@type': 'Offer', priceCurrency: 'INR', hasMerchantReturnPolicy: { merchantReturnDays: 7 } })
})

test('product page: a long review is cut short with Read more, which opens and closes it', async ({ page, tracking }) => {
  void tracking
  const long = 'Very good taste of rice and all my family members loved it. '.repeat(8).trim()
  await page.route('**/api/reviews', (route) => route.fulfill({ json: { average: 5, count: 2, reviews: [
    { name: 'Long Writer', city: 'Chennai', rating: 5, text: long, products: 'Kitchidi Ponni Rice' },
    { name: 'Short Writer', city: 'Erode', rating: 5, text: 'Soft rice.', products: 'Kitchidi Ponni Rice' },
  ] } }))
  await page.goto('/products/kitchidi-ponni-rice')
  const longCard = page.locator('.pdp-review', { hasText: 'Long Writer' })
  const text = longCard.locator('.pdp-review-text')
  await expect(text).toHaveClass(/is-clamped/)
  const clamped = (await text.boundingBox()).height
  await longCard.getByRole('button', { name: 'Read more' }).click()
  await expect(text).not.toHaveClass(/is-clamped/)
  expect((await text.boundingBox()).height).toBeGreaterThan(clamped)
  await longCard.getByRole('button', { name: 'Read less' }).click()
  await expect(text).toHaveClass(/is-clamped/)
  await expect(page.locator('.pdp-review', { hasText: 'Short Writer' }).getByRole('button')).toHaveCount(0)
})

test('From Paddy to Pack: Packing shows this rice\'s own bag and Customer its own dish, also after moving to another rice', async ({ page, tracking }) => {
  void tracking
  await page.goto('/products/kitchidi-ponni-rice')
  const pack = page.locator('.jr-step', { hasText: 'Packing' })
  await expect(pack.locator('img')).toHaveAttribute('src', /\/assets\/shop\/packs\/kitchidi-ponni-rice-v3\.(png|webp)$/)
  await expect(pack).toContainText('Finished Kitchidi Ponni Rice is checked once more')
  const kitchidiDish = await page.locator('.jr-step', { hasText: 'Customer' }).locator('img').getAttribute('src')
  expect(kitchidiDish).toMatch(/^\/assets\/dishes\//)
  await page.goto('/products/special-rajabhogam')
  await expect(pack.locator('img')).toHaveAttribute('src', /\/assets\/shop\/packs\/special-rajabhogam-v2\.(png|webp)$/)
  await expect(page.locator('.jr-step', { hasText: 'Customer' }).locator('img')).toHaveAttribute('src', /^\/assets\/dishes\//)
})

test('Kitchidi Ponni 5 kg offer: ₹599 with free delivery, 2 bags ₹1,198 − ₹50 = ₹1,148 on the page and in the cart', async ({ page, tracking }) => {
  void tracking
  const free = { TN: 0, SOUTH: 0, NORTH: 0, NE: 0 }
  await page.route('**/api/catalog', (route) => route.fulfill({ json: { products: [{
    slug: 'kitchidi-ponni-rice', name: 'Kitchidi Ponni Rice', tag: '1 Year Aged',
    variants: [{ packKg: 5, price: 599, mrp: null, delivery: free, deal: { qty: 2, save: 50 }, inStock: true }],
  }] } }))
  await page.route('**/api/checkout/quote', (route) => {
    const qty = route.request().postDataJSON().items[0].qty
    const total = 599 * qty - 50 * Math.floor(qty / 2)
    return route.fulfill({ json: { lines: [{ id: 'kitchidi-ponni-rice-5kg', packKg: 5, qty, unitPrice: 599, lineTotal: total, deal: { qty: 2, save: 50 }, dealSaving: 50 * Math.floor(qty / 2) }],
      subtotal: total, shipping: null, deliveryOptions: [], total, currency: 'INR' } })
  })
  await page.goto('/products/kitchidi-ponni-rice')
  // Available offers (owner, 4 Dec 2026): the deal row and TN free delivery; one tap picks 2 bags and it reads Applied.
  const offer = page.locator('.po').first()
  await expect(offer).toContainText('Buy 2 bags, save ₹50.')
  await expect(offer).toContainText('Free delivery')
  await expect(offer).toContainText('2 bags for ₹1,148')
  await expect(offer.locator('s')).toHaveText('₹1,198')
  await expect(page.locator('.pdp-price-mrp')).toHaveCount(0) // no MRP beside the offer
  await offer.getByRole('button', { name: 'Pick 2 bags' }).click()
  await expect(page.locator('.pdp-price')).toHaveText('₹1,148')
  await expect(page.locator('.po.po--won')).toContainText('Applied · ₹50 saved')
  await page.getByRole('button', { name: /decrease/i }).first().click()
  await expect(page.locator('.po.po--won')).toHaveCount(0)
  await page.locator('.pdp-add-btn').click()
  await page.goto('/cart')
  // One bag: the highlighted nudge, one tap adds the second bag.
  const nudge = page.locator('.cart-item .deal-nudge')
  await expect(nudge).toContainText('Add 1 more bag · save ₹50 · Free delivery')
  await expect(nudge).toContainText('1 of 2 bags')
  await nudge.getByRole('button', { name: /Add 1 more bag/ }).click()
  await expect(page.locator('.cart-item .qty-value')).toHaveText('2')
  await expect(page.locator('.cart-item-total')).toContainText('₹1,148')
  await expect(page.locator('.cart-item .deal-nudge--done')).toContainText('₹50 saved · 2-bag offer applied · Free delivery')
  const summary = page.locator('.cart-summary')
  await expect(summary).toContainText('Free')
  await expect(summary.locator('.summary-row--total')).toContainText('₹1,148')
})

test('Proceed to cart bar: the 2-bag strip, one tap adds the bag, turns green and tucks away', async ({ page, tracking }) => {
  void tracking
  await page.addInitScript(() => localStorage.setItem('chennai-rice-cart', JSON.stringify([
    { id: 'kitchidi-ponni-rice-5kg', name: 'Kitchidi Ponni Rice (5 kg)', tag: '1 Year Aged', price: 599, packKg: 5, deal: { qty: 2, save: 50 }, freeDelivery: true, qty: 1 }])))
  await page.goto('/rice-products')
  await answerCookies(page, 'Reject')
  const strip = page.locator('.checkout-bar .bds')
  await expect(strip).toContainText('Add 1 more bag · save ₹50')
  await strip.getByRole('button', { name: /Add 1 more/ }).click()
  await expect(strip).toContainText('₹50 saved')
  await expect(strip).toHaveCount(0, { timeout: 5000 }) // tucked away after the green moment
  await expect(page.locator('.checkout-bar')).toContainText('2 items in cart · ₹50 saved · Free delivery')
})

test('checkout: the "Have an offer code?" box applies SAVE87 (₹37 off, final ₹1,111) and a wrong code says why', async ({ page, tracking }) => {
  void tracking
  await page.addInitScript(() => localStorage.setItem('chennai-rice-cart', JSON.stringify([
    { id: 'kitchidi-ponni-rice-5kg', name: 'Kitchidi Ponni Rice (5 kg)', tag: '1 Year Aged', price: 599, packKg: 5, deal: { qty: 2, save: 50 }, freeDelivery: true, qty: 2 }])))
  const sent = []
  await page.route('**/api/checkout/quote', (route) => {
    const b = route.request().postDataJSON()
    sent.push(b.discountCode || '')
    const ok = b.discountCode === 'SAVE87'
    const off = ok ? 37 : 0
    return route.fulfill({ json: { lines: [{ id: 'kitchidi-ponni-rice-5kg', packKg: 5, qty: 2, unitPrice: 599, lineTotal: 1148, deal: { qty: 2, save: 50 }, dealSaving: 50 }],
      subtotal: 1148, shipping: b.pincode ? 0 : null, deliveryOptions: b.pincode ? [{ method: 'courier', charge: 0 }] : [], region: b.pincode ? { code: 'TN', name: 'Tamil Nadu' } : null,
      ...(ok ? { discount: { code: 'SAVE87', amount: off, label: '₹37 off' } } : {}),
      ...(b.discountCode && !ok ? { discountError: 'This code is not valid.' } : {}),
      total: 1148 - off, currency: 'INR' } })
  })
  await page.goto('/checkout')
  await page.locator('input[name=pincode]').fill('621005')
  const box = page.locator('.discount-box')
  await expect(box).toContainText('Have an offer code?')
  await page.screenshot({ path: 'test-results/offer-code-1-box.png', fullPage: false })
  await box.locator('#discount-code').fill('WRONG1')
  await box.getByRole('button', { name: 'Apply' }).click()
  await expect(page.locator('.discount-error')).toContainText('This code is not valid.')
  await page.locator('.discount-error .discount-remove').click()
  await page.locator('#discount-code').fill('save87')
  await page.getByRole('button', { name: 'Apply' }).click()
  const row = page.locator('.discount-row:not(.summary-offer)')
  await expect(row).toContainText('SAVE87')
  await expect(row).toContainText('−₹37')
  await expect(page.locator('.summary-row--total')).toContainText('₹1,111')
  const ok = page.locator('.discount-success')
  await expect(ok).toContainText('SAVE87 applied! You saved ₹37')
  await expect(ok).toContainText('Final price ₹1,111')
  expect(sent).toContain('SAVE87') // typed in small letters, sent in capitals
  await page.screenshot({ path: 'test-results/offer-code-2-applied.png', fullPage: false })
  // No Spin & Win wheel or "offer not applied" note: those stay off.
  await expect(page.locator('.discount-pending')).toHaveCount(0)
})

test('checkout, Kitchidi Ponni 26 kg: courier ₹350 a bag highlighted as Safest delivery, our own team ₹100 a bag', async ({ page, tracking }) => {
  void tracking
  await page.addInitScript(() => localStorage.setItem('chennai-rice-cart', JSON.stringify([
    { id: 'kitchidi-ponni-rice-26kg', name: 'Kitchidi Ponni Rice (26 kg)', tag: '1 Year Aged', price: 2499, packKg: 26, qty: 2 }])))
  await page.route('**/api/checkout/quote', (route) => {
    const b = route.request().postDataJSON()
    const opts = b.pincode ? [{ method: 'courier', charge: 700, promise: '3–5 days' }, { method: 'in_house', charge: 200, promise: 'Within 48 hours' }] : []
    const ship = !opts.length ? null : b.deliveryMethod === 'courier' ? 700 : 200
    return route.fulfill({ json: { lines: [{ id: 'kitchidi-ponni-rice-26kg', packKg: 26, qty: 2, unitPrice: 2499, lineTotal: 4998 }],
      subtotal: 4998, shipping: ship, deliveryMethod: ship == null ? null : ship === 700 ? 'courier' : 'in_house', deliveryOptions: opts,
      region: b.pincode ? { code: 'TN', name: 'Tamil Nadu' } : null, total: 4998 + (ship || 0), currency: 'INR' } })
  })
  await page.goto('/checkout')
  await page.locator('input[name=pincode]').fill('641001')
  const safe = page.locator('.delivery-option--safe')
  await expect(safe).toContainText('Courier')
  await expect(safe).toContainText('Safest delivery')
  await expect(safe).toContainText('₹700')
  await expect(safe).toContainText('₹350 × 2 bags')
  const own = page.locator('.delivery-option--own')
  await expect(own).toContainText('₹100 × 2 bags')
  // No delivery days or hours, and no "less than courier" (owner, 3 Dec 2026).
  await expect(page.locator('.delivery-choice')).not.toContainText(/days|hours|less than courier/)
  await safe.click()
  await expect(page.locator('.delivery-option--safe input')).toBeChecked()
  // Nothing runs off a phone screen.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})

test('product page with no reviews: no review section and no stars', async ({ page, tracking }) => {
  void tracking
  await page.goto('/products/special-rajabhogam-rice')
  await expect(page.locator('h1').first()).toBeVisible()
  await expect(page.locator('.pdp-reviews')).toHaveCount(0)
  const data = JSON.parse(await page.locator('#product-schema').textContent())
  expect(data.aggregateRating).toBeUndefined()
})

// The test server (vite preview) does not map /refund to refund/index.html as Firebase does, so the files are asked for directly.
test('pre-rendered pages: full policy text, one aged-rice guide link, titles within 60 characters', async ({ request }) => {
  const refund = await (await request.get('/refund/index.html')).text()
  expect(refund).toContain('Problems we cover')
  expect(refund).not.toContain('About Chennai Rice Industries</h2>')
  const infra = await (await request.get('/infrastructure/index.html')).text()
  expect(infra).toContain('10 processing stages, then dispatch and delivery')
  const home = await (await request.get('/')).text()
  expect(home).toContain('/blog/what-is-aged-rice')
  expect(home).not.toContain('href="/what-is-aged-rice"')
  for (const path of ['/', '/raw-rice-vs-boiled-rice', '/bulk-rice-suppliers-tamil-nadu', '/products/kitchidi-ponni-rice']) {
    const title = (await (await request.get(path === '/' ? '/' : path + '/index.html')).text()).match(/<title>([^<]*)<\/title>/)[1].replace(/&amp;/g, '&')
    expect(title.length, path).toBeLessThanOrEqual(60)
  }
})

// Spin & Win switched on (as on the live site): pages still render (a hook after an early return in SpinWheel crashed
// every page once the offer loaded, caught 26 Nov 2026), and the emblem's × hides it for the visit.
test('Spin & Win on: product page renders, and the × hides the emblem', async ({ page, tracking }) => {
  void tracking
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/api/spin', (route) => route.fulfill({ json: { enabled: true, prizes: [{ key: 't1', label: 'Test prize', kind: 'amount' }], validDays: 30 } }))
  await page.goto('/products/kitchidi-ponni-rice')
  await expect(page.locator('h1').first()).toBeVisible()
  await answerCookies(page, 'Reject')
  await page.waitForTimeout(800)
  expect(errors).toEqual([])
  const close = page.locator('button.spin-fab-hide')
  if (await close.count()) {
    await close.click()
    await expect(page.locator('button.spin-fab')).toHaveCount(0)
  }
})

// The order_invoice WhatsApp button: /w/invoice-<order>.<id> opens that order's GST invoice page (served by the server).
test('WhatsApp invoice link opens the customer invoice page', async ({ page, tracking }) => {
  void tracking
  const id = '6f1c2e8a-1b2c-4d3e-8f9a-0b1c2d3e4f5a'
  const asked = page.waitForRequest((r) => r.url().includes(`/api/orders/${id}/invoice`))
  await page.goto(`/w/invoice-CR-20261127-4MK9C.${id}`)
  const req = await asked
  expect(new URL(req.url()).searchParams.get('n')).toBe('CR-20261127-4MK9C')
})

test('WhatsApp Join Contest link opens the contest page, credited to WhatsApp', async ({ page, tracking }) => {
  void tracking
  await page.goto('/w/contest-bot')
  await expect(page).toHaveURL(/\/contest\?utm_source=whatsapp&utm_medium=message&utm_campaign=wa_contest/)
  await expect(page.locator('h1').first()).toBeVisible()
})

// The phones' bottom bar (call · Buy now · Order on WhatsApp) was removed (owner, 27 Nov 2026).
test('no bottom call / Buy now / WhatsApp bar on the home page', async ({ page, tracking }) => {
  void tracking
  await page.goto('/')
  await expect(page.locator('h1').first()).toBeVisible()
  await expect(page.locator('.site-actionbar')).toHaveCount(0)
  await expect(page.getByText('Order on WhatsApp', { exact: true })).toHaveCount(0)
})

// Bulk order form (owner, 27 Nov 2026): mobile number digits only, 10 at most; no GSTIN for "Others".
test('bulk order form: mobile number takes 10 digits only; GSTIN hidden for Others', async ({ page, tracking }) => {
  void tracking
  await page.goto('/bulk-order')
  const phone = page.getByLabel('Mobile number')
  await phone.fill('98a76-54 3210999')
  await expect(phone).toHaveValue('9876543210')
  await phone.fill('+91 98765 43210') // pasted with the country code
  await expect(phone).toHaveValue('9876543210')
  await expect(page.getByLabel('GSTIN')).toBeVisible()
  await page.getByRole('button', { name: 'Others', exact: true }).click()
  await expect(page.getByLabel('GSTIN')).toHaveCount(0)
})

// NeoDove dashboard (owner, 27 Nov 2026): the Performance login sees it, with Sales Daddy and our database apart.
test('NeoDove dashboard: Performance login sees Sales Daddy and our database input side by side', async ({ page, tracking }, info) => {
  void tracking
  const perf = (pushed, called, qualified, converted) => ({ pushed, called, notCalled: pushed - called, qualified, notQualified: 1, converted, revenue: converted * 1250, callRate: 50, qualifiedRate: 40, conversionRate: 10, medianHoursToCall: 1.5 })
  const split = (a, b) => ({ all: perf(a + b, a, 1, 1), salesdaddy: perf(a, a, 1, 1), website: perf(b, 0, 0, 0) })
  const data = {
    period: { from: '2026-11-21', to: '2026-11-27', days: 7 },
    input: {
      salesdaddy: { received: 42, queued: 30, pushed: 28, already: 9, waiting: 1, failed: 1, notQueued: 3, buyers: 2 },
      website: { queued: 57, pushed: 50, already: 4, waiting: 2, failed: 1, byType: [{ type: 'Meta Ads', queued: 40, pushed: 37, already: 2, waiting: 1, failed: 0 }] },
    },
    performance: { salesdaddy: perf(28, 20, 8, 3), website: perf(50, 31, 12, 5), all: perf(78, 51, 20, 8) },
    byCampaign: [{ name: 'Meta', ...split(28, 37) }],
    byCaller: [{ name: 'Test Caller', ...split(20, 31) }],
    byType: [{ name: 'Meta lead form (Sales Daddy)', ...split(28, 0) }],
    trend: [{ day: '2026-11-27', sdReceived: 5, sdPushed: 4, webQueued: 8, webPushed: 7, called: 9 }],
    waiting: { groups: [] }, // "Why leads are waiting" (28 Nov 2026): none in this test
    health: { queued: 3, failed: 2, oldestQueuedMinutes: 12, lastPush: new Date().toISOString(), lastSalesDaddyCopy: new Date().toISOString(), lastCall: new Date().toISOString(), problems: [{ reason: 'NeoDove HTTP 500', leads: 2 }] },
  }
  await page.addInitScript(() => sessionStorage.setItem('cr.writer.token', JSON.stringify({ token: 'test', expiresAt: new Date(Date.now() + 3600e3).toISOString() })))
  await page.route('**/api/admin/me', (r) => r.fulfill({ json: { email: 'performance@test', role: 'performance', permissions: ['analyst.view'] } }))
  await page.route('**/api/admin/neodove-dashboard**', (r) => r.fulfill({ json: data }))
  // Firebase serves /admin from app.html (firebase.json); vite preview would fall back to the storefront page.
  const appHtml = require('fs').readFileSync(require('path').join(__dirname, '..', 'dist', 'app.html'), 'utf8')
  await page.route('**/admin', (r) => r.fulfill({ contentType: 'text/html', body: appHtml }))
  // The admin styles @import a Google font; a blocked import fails the whole stylesheet (and the admin app), so
  // fonts get an empty answer here.
  await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.fulfill({ contentType: 'text/css', body: '' }))
  // The login opens on Analyst first; its data is not part of this test (answered with an error, shown as such).
  await page.route(/\/api\/admin\/analyst(\/|\?|$)/, (r) => r.fulfill({ status: 503, json: { error: 'Not in this test.' } }))
  await page.goto('/admin')
  // Phones: the menu sits behind the ☰ button.
  if (info.project.name === 'phone') await page.getByRole('button', { name: 'Toggle navigation' }).click()
  await page.getByRole('button', { name: 'NeoDove', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Input from Sales Daddy' })).toBeVisible({ timeout: 15000 })
  await expect(page.getByRole('heading', { name: 'Input from our database' })).toBeVisible()
  await expect(page.getByText('Received from Sales Daddy')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Sales Daddy vs our database' })).toBeVisible()
  await expect(page.getByRole('cell', { name: 'Test Caller' })).toBeVisible()
  await page.getByRole('button', { name: 'From Sales Daddy', exact: true }).click()
  await expect(page.getByRole('cell', { name: 'Test Caller' })).toBeVisible()
  // Nothing wider than the screen on a phone.
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(wide, info.project.name).toBeLessThanOrEqual(1)
})

// Google Ads "Contact" goal (27 Nov 2026): a sent contact form pushes contact_form_submit for GTM (nothing personal).
test('contact form: a sent enquiry pushes contact_form_submit for Google Ads, with no personal data', async ({ page, tracking }) => {
  void tracking
  await page.goto('/contact')
  await page.getByLabel('Name').fill('Test Person')
  await page.getByLabel('Email').fill('test@example.com')
  await page.getByLabel('Phone').fill('9876543210')
  await page.getByLabel('Enquiry').fill('Test enquiry')
  await page.getByRole('button', { name: 'Send Enquiry' }).click()
  await expect.poll(() => page.evaluate(() => (window.dataLayer || []).filter((x) => x && x.event === 'contact_form_submit').length)).toBe(1)
  const pushed = await page.evaluate(() => JSON.stringify((window.dataLayer || []).find((x) => x && x.event === 'contact_form_submit')))
  expect(pushed).not.toContain('9876543210')
  expect(pushed).not.toContain('test@example.com')
  expect(pushed).not.toContain('Test Person')
})

// Refund requests (owner, 28 Nov 2026): Accounts → Refunds shows requests waiting for approval with reason and remark;
// approving refunds and issues the credit note, and a new request is raised by order number. Test data only.
test('Accounts refunds: approve or not approve a refund request, raise a new one with reason and remark', async ({ page, tracking }, info) => {
  void tracking
  const request = {
    id: '11111111-1111-4111-8111-111111111111', status: 'requested', amount: 1134, reason: 'Stock not available at the warehouse',
    remark: 'Out of stock this week; customer informed', cancelOrder: true, orderId: '22222222-2222-4222-8222-222222222222',
    orderNumber: 'CR-20261107-TEST1', customer: 'Test Customer', orderStatus: 'placed', orderTotal: 1134, invoiceNumber: 'CRI/2026-27/000123',
    requestedAt: new Date().toISOString(), requestedBy: 'Accounts person', decidedAt: null, decidedBy: '', decisionNote: '', lastError: '',
    refundStatus: '', refundId: '', creditNoteId: '', creditNoteNumber: '',
  }
  let approved = false
  const summary = { from: '2026-11-01', to: '2026-11-28', invoices: 1, invoiced: 1134, received: 1134, refunded: 0, refunds: 0, openRefunds: 0, net: 1134, paidWithoutInvoice: 0, invoicesNotSent: 0, invoicesNotSentNoEmail: 0, refundRequestsWaiting: 1, byOffer: [], byMethod: [] }
  await page.addInitScript(() => sessionStorage.setItem('cr.writer.token', JSON.stringify({ token: 'test', expiresAt: new Date(Date.now() + 3600e3).toISOString() })))
  await page.route(/\/api\/admin\//, (r) => {
    const url = new URL(r.request().url())
    const p = url.pathname.replace('/api/admin', '')
    if (p === '/me') return r.fulfill({ json: { email: 'accounts@test', fullName: 'Accounts person', role: 'accounts', permissions: ['accounts.view', 'refund.request', 'refund.approve', 'money.view'] } })
    if (p === '/accounts/summary') return r.fulfill({ json: { ...summary, refundRequestsWaiting: approved ? 0 : 1 } })
    if (p === '/accounts/refunds') return r.fulfill({ json: { refunds: [] } })
    if (p === '/refund-requests/check') return r.fulfill({ json: { orderId: '33333333-3333-4333-8333-333333333333', orderNumber: 'CR-20261128-TEST2', customer: 'Second Customer', status: 'confirmed', paymentStatus: 'paid', total: 540, paid: 540, refundable: 540, invoiceNumber: 'CRI/2026-27/000124', openRequest: false, canCancel: true } })
    if (p === '/refund-requests' && r.request().method() === 'POST') return r.fulfill({ json: { request: { id: 'x' } } })
    if (p.endsWith('/approve')) { approved = true; return r.fulfill({ json: { request: { ...request, status: 'approved' }, creditNote: { id: 'c', credit_note_number: 'CRI/CN/2026-27/000001' }, cancelled: true } }) }
    if (p === '/refund-requests') {
      const want = url.searchParams.get('status')
      const row = approved ? { ...request, status: 'approved', decidedBy: 'Accounts person', decidedAt: new Date().toISOString(), refundId: 'rfnd_TEST', creditNoteId: '44444444-4444-4444-8444-444444444444', creditNoteNumber: 'CRI/CN/2026-27/000001' } : request
      return r.fulfill({ json: { counts: { requested: approved ? 0 : 1, approved: approved ? 1 : 0, not_approved: 0 }, requests: !want || want === row.status ? [row] : [], reasons: ['Stock not available at the warehouse', 'Order cancelled by the customer'] } })
    }
    if (p === '/locations') return r.fulfill({ json: { locations: [] } })
    if (p.startsWith('/warehouse/orders')) return r.fulfill({ json: { orders: [], total: 0, counts: {} } })
    return r.fulfill({ json: {} })
  })
  const appHtml = require('fs').readFileSync(require('path').join(__dirname, '..', 'dist', 'app.html'), 'utf8')
  await page.route('**/warehouse', (r) => r.fulfill({ contentType: 'text/html', body: appHtml }))
  await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.fulfill({ contentType: 'text/css', body: '' }))
  await page.goto('/warehouse')
  if (info.project.name === 'phone') await page.getByRole('button', { name: 'Open menu' }).click()
  await page.getByRole('navigation').or(page.locator('.wh-side')).getByRole('button', { name: 'Accounts', exact: true }).first().click()
  await expect(page.getByText('1 refund request is waiting for approval')).toBeVisible({ timeout: 15000 })
  await page.getByRole('button', { name: 'Approve or not approve' }).click()
  await expect(page.getByText('Remark: Out of stock this week; customer informed')).toBeVisible()
  await expect(page.getByText('Waiting for approval', { exact: true })).toBeVisible()

  // Approve: a confirmation first, then the credit note appears.
  await page.getByRole('button', { name: 'Approve', exact: true }).click()
  await expect(page.getByText(/This sends the money back and cannot be undone/)).toBeVisible()
  await page.getByRole('button', { name: 'Yes, refund and issue credit note' }).click()
  await expect(page.getByText(/credit note CRI\/CN\/2026-27\/000001 issued and emailed/)).toBeVisible()
  await page.getByRole('button', { name: /Approved \(1\)/ }).click()
  await expect(page.getByRole('button', { name: 'Credit note' })).toBeVisible()

  // A new request by order number, with reason and remark.
  await page.getByRole('button', { name: '+ New refund request' }).click()
  await page.getByPlaceholder('CR-20261107-AS7TP').fill('CR-20261128-TEST2')
  await page.getByRole('button', { name: 'Find order' }).click()
  await expect(page.getByText('Second Customer')).toBeVisible()
  await page.getByPlaceholder(/Rice not in stock/).fill('Test remark')
  await expect(page.getByText(/Also cancel the order when approved/)).toBeVisible()
  await page.getByRole('button', { name: 'Raise refund request' }).click()
  await expect(page.getByText('Refund request for CR-20261128-TEST2 raised. It now waits for approval.')).toBeVisible()
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(wide, info.project.name).toBeLessThanOrEqual(1)
})

// MIS → Nearby parties (owner, 5 Dec 2026): a PIN code or area gives the nearest parties with the distance.
test('MIS dashboard: Nearby parties searches a PIN code and lists every party nearest first', async ({ page, tracking }, info) => {
  void tracking
  // The real search code (nearby.js, no database) on made-up parties, so the screen gets what the API would send. It runs
  // in its own Node process: Playwright's loader stalls on the large PIN location file.
  const path = require('path')
  const nearbyUrl = require('url').pathToFileURL(path.join(__dirname, '..', 'backend', 'lib', 'sales', 'nearby.js')).href
  const search = (q) => JSON.parse(require('child_process').execFileSync(process.execPath, ['--input-type=module', '-e', `
    const { parseParties, nearbyParties } = await import(${JSON.stringify(nearbyUrl)})
    const rows = [['Koyambedu', '600107'], ['Anna Nagar', '600040'], ['Vadapalani', '600026'], ['Tambaram', '600045'], ['Salem', '636001']]
      .map(([area, pin], i) => [String(i + 1), 'Sample Traders ' + (i + 1) + ', ' + area, 'Rajan', (i + 10) + ', Main Bazaar, ' + area + ' - ' + pin, 'Sample', '9000020000' .slice(0, 9) + i, ''])
    const { parties } = parseParties([['Sl No.', 'Particulars', 'Salesman', 'Address', 'Contact Person', 'Contact Number-1', 'Contact Number-2'], ...rows])
    process.stdout.write(JSON.stringify(nearbyParties(parties, { q: ${JSON.stringify(q)} })))`], { encoding: 'utf8' }))
  const parties = { length: 5 }
  const data = {
    fetchedAt: new Date().toISOString(), kind: 'calls', sheetTitle: 'Sample', rows: [], brands: ['CRI'], mapping: {}, headers: ['Date'], missing: [],
    unmappedStatuses: [], datesRead: 0, leads: null, leadsError: '', sales: [],
    partiesInfo: { tab: 'PARTIES', found: true, count: parties.length, placed: parties.length, error: '' },
  }
  await page.addInitScript(() => sessionStorage.setItem('cr.writer.token', JSON.stringify({ token: 'test', expiresAt: new Date(Date.now() + 3600e3).toISOString() })))
  await page.route('**/api/admin/me', (r) => r.fulfill({ json: { email: 'mis@test', role: 'mis', permissions: ['mis.view'] } }))
  await page.route('**/api/admin/mis/data**', (r) => r.fulfill({ json: data }))
  let asked = null
  await page.route('**/api/admin/mis/nearby**', (r) => {
    const u = new URL(r.request().url())
    asked = Object.fromEntries(u.searchParams)
    return r.fulfill({ json: { ...search(asked.pin || asked.q), info: data.partiesInfo } })
  })
  const appHtml = require('fs').readFileSync(path.join(__dirname, '..', 'dist', 'app.html'), 'utf8')
  await page.route('**/admin', (r) => r.fulfill({ contentType: 'text/html', body: appHtml }))
  await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.fulfill({ contentType: 'text/css', body: '' }))
  await page.goto('/admin')
  if (info.project.name === 'phone') await page.getByRole('button', { name: 'Open menu' }).click()
  await page.getByRole('button', { name: 'Nearby parties' }).click()
  await expect(page.getByRole('heading', { name: 'Nearby parties', level: 1 })).toBeVisible({ timeout: 15000 })
  await page.getByLabel('PIN code or area').fill('600107')
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  await expect(page.getByRole('heading', { name: /Nearest parties to 600107/ })).toBeVisible()
  expect(asked).toMatchObject({ q: '600107', limit: '50' })
  await expect(page.getByLabel('Within')).toHaveCount(0) // no distance filter (owner)
  const rows = page.locator('.mis-table tbody tr')
  await expect(rows).toHaveCount(5) // every party, however far
  await expect(rows.first()).toContainText('Sample Traders 1, Koyambedu')
  await expect(rows.first()).toContainText('< 1 km')
  await expect(rows.last()).toContainText('Sample Traders 5, Salem')
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(wide, info.project.name).toBeLessThanOrEqual(1)
})

// Dispatch: Order date filter (owner, 7 Dec 2026), as on the Orders page; the list and the pick list use the same dates.
test('Dispatch: Order date filter sends the chosen dates to the list and the pick list', async ({ page, tracking }, info) => {
  void tracking
  const asked = []
  const ist = (d) => new Date(Date.now() + 330 * 60000 + d * 86400000).toISOString().slice(0, 10)
  await page.addInitScript(() => sessionStorage.setItem('cr.writer.token', JSON.stringify({ token: 'test', expiresAt: new Date(Date.now() + 3600e3).toISOString() })))
  await page.route(/\/api\/admin\//, (r) => {
    const url = new URL(r.request().url())
    const p = url.pathname.replace('/api/admin', '')
    if (p === '/me') return r.fulfill({ json: { email: 'warehouse@test', fullName: 'Warehouse person', role: 'warehouse', permissions: ['warehouse.view'] } })
    if (p.startsWith('/warehouse/orders') || p.startsWith('/warehouse/pick-list')) {
      asked.push({ path: p, from: url.searchParams.get('from'), to: url.searchParams.get('to') })
      if (p.startsWith('/warehouse/pick-list')) return r.fulfill({ json: { lines: [] } })
      return r.fulfill({ json: { orders: [], total: 0, counts: {}, tabCount: 0 } })
    }
    if (p === '/locations') return r.fulfill({ json: { locations: [] } })
    return r.fulfill({ json: {} })
  })
  const appHtml = require('fs').readFileSync(require('path').join(__dirname, '..', 'dist', 'app.html'), 'utf8')
  await page.route(/\/warehouse(\?|$)/, (r) => r.fulfill({ contentType: 'text/html', body: appHtml }))
  await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.fulfill({ contentType: 'text/css', body: '' }))
  // Straight to Dispatch (?view=dispatch): the Dashboard is not part of this test.
  await page.goto('/warehouse?view=dispatch')
  const date = page.getByLabel('Order date')
  await expect(date).toBeVisible({ timeout: 15000 })
  const last = () => asked.filter((a) => a.path.startsWith('/warehouse/orders')).at(-1)

  await date.selectOption('today')
  await expect.poll(() => last()).toMatchObject({ from: ist(0), to: ist(0) })

  await date.selectOption('custom')
  await page.getByLabel('From', { exact: true }).fill(ist(-5))
  await page.getByLabel('To', { exact: true }).fill(ist(-2))
  await expect.poll(() => last()).toMatchObject({ from: ist(-5), to: ist(-2) })

  await page.getByRole('button', { name: 'Pick List' }).click()
  await expect.poll(() => asked.filter((a) => a.path.startsWith('/warehouse/pick-list')).at(-1)).toMatchObject({ from: ist(-5), to: ist(-2) })

  await date.selectOption('')
  await expect.poll(() => last()).toMatchObject({ from: null, to: null })
  // Nothing wider than the screen on a phone.
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(wide, info.project.name).toBeLessThanOrEqual(1)
})

// Merchant Center (owner, 7 Dec 2026): the purchase's item_id must be the feed's g:id (CR-<PRODUCT>-<KG>KG), or
// Merchant Center cannot tie a sale to its product. The order's lines carry the cart line id, which already ends
// in the pack size; it came out as CR-KITCHIDI-PONNI-RICE-5KG-5KG.
test('purchase: the item id sent to Google matches the Merchant Center feed id', async ({ page, tracking }) => {
  void tracking
  await page.goto('/rice-products')
  await answerCookies(page, 'Accept')
  await page.evaluate(() => {
    const confirmed = { orderNumber: 'TEST-E2E-0001', amount: 1148, shipping: 0, items: [{ id: 'kitchidi-ponni-rice-5kg', name: 'Kitchidi Ponni Rice (5 kg)', price: 574, packKg: 5, qty: 2 }], customerEmail: 'test@example.com', customerPhone: '9000000000' }
    history.pushState({ usr: { confirmed }, key: 'e2e', idx: 1 }, '', '/order-confirmed')
    dispatchEvent(new PopStateEvent('popstate', { state: history.state }))
  })
  const purchaseIds = () => page.evaluate(() => (window.dataLayer || []).filter((x) => x && x[0] === 'event' && x[1] === 'purchase').map((x) => x[2].items.map((i) => i.item_id).join(',')))
  await expect.poll(purchaseIds).toEqual(['CR-KITCHIDI-PONNI-RICE-5KG'])
})

// Reports → the Google card (owner, 8 Dec 2026): paid Google Ads and free Merchant Center listings shown apart,
// so the card's 9 orders read as 2 + 7 and not as one Google Ads number.
test('Reports: the Google card splits Google Ads from Merchant Center', async ({ page, tracking }) => {
  void tracking
  await page.addInitScript(() => sessionStorage.setItem('cr.writer.token', JSON.stringify({ token: 'test', expiresAt: new Date(Date.now() + 3600e3).toISOString() })))
  const row = (source, campaign, label, visits, orders, revenue) => ({ source, campaign, ad: '', label, visits, checkouts: orders, orders, revenue })
  await page.route(/\/api\/admin\//, (r) => {
    const p = new URL(r.request().url()).pathname.replace('/api/admin', '')
    if (p === '/me') return r.fulfill({ json: { email: 'owner@test', fullName: 'Owner', role: 'admin', permissions: ['warehouse.view', 'money.view'] } })
    if (p === '/warehouse/sources') {
      return r.fulfill({ json: { campaigns: [
        row('google_shopping', 'Merchant Center', 'Merchant Center (free listings)', 424, 7, 6356),
        row('google_ads', '', 'Google Ads', 14, 1, 2028),
        row('google_ads', 'cri_kitchidi_ponni_pmax_dec26', 'Google Ads', 762, 1, 599),
        row('meta_ads_instagram', 'Sales campaign 3/12/26', 'Meta ad · Instagram', 900, 3, 1797),
      ] } })
    }
    // The rest of the Reports page is not part of this test (answered with an error, shown as such).
    return r.fulfill({ status: 503, json: { error: 'Not in this test.' } })
  })
  const appHtml = require('fs').readFileSync(require('path').join(__dirname, '..', 'dist', 'app.html'), 'utf8')
  await page.route(/\/warehouse(\?|$)/, (r) => r.fulfill({ contentType: 'text/html', body: appHtml }))
  await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.fulfill({ contentType: 'text/css', body: '' }))
  await page.goto('/warehouse?view=reports')
  const card = page.locator('.src-card', { hasText: 'Google' }).first()
  await expect(card).toContainText('9 orders')
  const split = card.locator('.src-card-split')
  await expect(split).toContainText('Google Ads₹2,6272 orders')
  await expect(split).toContainText('Merchant Center (free)₹6,3567 orders')
  // The campaign rows: the PMax tag by its Google Ads name, and a Google ad link without a campaign said so.
  await expect(page.getByText("CRI | PMax | Kitchidi Ponni | Sales | 4 Dec'26").first()).toBeVisible()
  await expect(page.getByText('Google Ads · campaign not in the link').first()).toBeVisible()
})

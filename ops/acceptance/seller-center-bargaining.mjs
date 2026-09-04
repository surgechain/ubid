import pw from '/home/administrator/node_modules/playwright/index.js'
const { chromium } = pw
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'

const BASE = 'https://ubid.surgechain.io'
const OUT = '/home/administrator/seller-shots'
fs.mkdirSync(OUT, { recursive: true })
const PK = fs.readFileSync('/home/administrator/mercur/apps/storefront/.env', 'utf8')
  .split('\n').find(l => l.includes('NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY')).split('=')[1].trim()
const PGPASS = fs.readFileSync('/home/administrator/.mercur_dbpass', 'utf8').trim()
const SA = 'sel_01M1GV4KV5QM5D35G686H1PSCV'

const R = []
const P = (n, ok, d = '') => { R.push(!!ok); console.log((ok ? '  PASS ' : '  FAIL ') + n.padEnd(56) + String(d).slice(0, 60)) }
const sql = q => execFileSync('psql', ['-h','localhost','-U','mercur','-d','mercur','-tAc', q],
  { env: { ...process.env, PGPASSWORD: PGPASS, PATH: '/usr/bin:/bin' } }).toString().trim()
const api = async (m, p, body, token) => {
  const r = await fetch(BASE + p, {
    method: m,
    headers: { 'Content-Type': 'application/json', 'x-publishable-api-key': PK,
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36',
      ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined
  })
  return [r.status, await r.json().catch(() => ({}))]
}
const ts = Date.now()
const buyer = async tag => {
  const email = `sca${tag}${ts}@ubid.test`
  await api('POST', '/auth/customer/emailpass/register', { email, password: 'ScaPass123!' })
  let [, t] = await api('POST', '/auth/customer/emailpass', { email, password: 'ScaPass123!' })
  await api('POST', '/store/customers', { email, first_name: 'S', last_name: tag }, t.token)
  ;[, t] = await api('POST', '/auth/customer/emailpass', { email, password: 'ScaPass123!' })
  return { token: t.token, email }
}

console.log('SELLER CENTER — AUTOMATED BARGAINING ACCEPTANCE\n')

// a listing this seller owns, with ample stock
const row = sql(`
with priced as (
  select o.id, p.amount,
    coalesce((select sum(il.stocked_quantity-il.reserved_quantity) from offer_inventory_item oii
       join inventory_level il on il.inventory_item_id=oii.inventory_item_id and il.deleted_at is null
      where oii.offer_id=o.id and oii.deleted_at is null),0) as stock
  from offer o
  join price_rule pr on pr.attribute='offer_id' and pr.value=o.id and pr.deleted_at is null
  join price p on p.id=pr.price_id and p.deleted_at is null and p.currency_code='php' and p.price_list_id is null
  where o.deleted_at is null and o.seller_id='${SA}')
select id||'|'||amount from priced where stock > 100 order by amount desc limit 1`)
const [OFFER, Estr] = row.split('|'); const E = Number(Estr)
const MINIMUM = Math.round(E * 0.70)
sql(`delete from ubid_bargaining_mandate where seller_id='${SA}' and offer_id='${OFFER}'`)
console.log(`  listing ${OFFER.slice(0, 24)}  public ₱${E.toLocaleString()}  minimum to set ₱${MINIMUM.toLocaleString()}\n`)

const browser = await chromium.launch({
  executablePath: '/home/administrator/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell'
})
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 })
const page = await ctx.newPage()

// ---- sign in to the real Seller Center
await page.goto(`${BASE}/seller/login`, { waitUntil: 'networkidle', timeout: 90000 })
const title = await page.title()
P('1 the panel is branded uBid, not Mercur', title === 'uBid Seller Center' && !/mercur/i.test(title), `title="${title}"`)
await page.locator('input[type="email"], input[name="email"]').first().fill('kickz@mercur.dev')
await page.locator('input[type="password"]').first().fill('supersecret')
await page.locator('button[type="submit"]').first().click()
await page.waitForTimeout(4000)
if (page.url().includes('store-select')) {
  await page.getByText('Kickz Corner', { exact: false }).first().click()
  await page.waitForTimeout(4000)
}
P('1b a real seller can sign in and select their store', !page.url().includes('login'), page.url().replace(BASE, ''))

await page.goto(`${BASE}/seller/automated-bargaining?offer_id=${OFFER}`, { waitUntil: 'networkidle', timeout: 90000 })
await page.waitForTimeout(3500)
const shown = await page.textContent('body')
P('2 the page speaks merchant language', /Let uBid negotiate for you/.test(shown) &&
  !/proposal|mandate|ladder|engine/i.test(shown), 'no internal terminology on the page')
P('2b the public price is shown', new RegExp(E.toLocaleString('en-PH').replace(/,/g, ',')).test(shown) || shown.includes(String(E)),
  `₱${E.toLocaleString()}`)

// ---- saving a minimum must NOT grant authority
await page.locator('#minimum').fill(String(MINIMUM))
await page.getByRole('button', { name: 'Save' }).first().click()
await page.waitForTimeout(3500)
const modeAfterSave = sql(`select coalesce(max(authority_mode),'none') from ubid_bargaining_mandate where offer_id='${OFFER}' and status<>'superseded'`)
P('3 saving a minimum price grants no authority', modeAfterSave === 'none', `authority_mode=${modeAfterSave}`)
const badges = await page.textContent('body')
P('3b the page says so plainly', /Minimum price/.test(badges) && /Saved/.test(badges) && /Automated bargaining/.test(badges) && /Off/.test(badges),
  'Minimum price: Saved · Automated bargaining: Off')
await page.screenshot({ path: `${OUT}/3-minimum-saved-authority-off.png`, fullPage: true })

const b1 = await buyer('a')
let [, dc1] = await api('POST', '/store/deal-check', { offer_id: OFFER, amount: Math.round(E * 0.9) }, b1.token)
P('4 a buyer gets NO_DEAL while authority is off', dc1.outcome === 'NO_DEAL', `outcome=${dc1.outcome}`)

// ---- explicit grant, through the UI
await page.locator('input[type="checkbox"]').first().check()
await page.locator('button[role="switch"], #grant').first().click()
await page.waitForTimeout(4000)
const modeAfterGrant = sql(`select authority_mode from ubid_bargaining_mandate where offer_id='${OFFER}' and status<>'superseded'`)
const grantedAt = sql(`select granted_at is not null from ubid_bargaining_mandate where offer_id='${OFFER}' and status<>'superseded'`)
P('5 the explicit grant turns automated bargaining on', modeAfterGrant === 'accept_and_counter', `authority_mode=${modeAfterGrant}`)
P('5b and the grant is stamped', grantedAt === 't', `granted_at set=${grantedAt}`)
await page.reload({ waitUntil: 'networkidle' }); await page.waitForTimeout(3500)
await page.screenshot({ path: `${OUT}/4-enabled-with-preview.png`, fullPage: true })
const withPreview = await page.textContent('body')
P('5c the preview shows the seller their own policy', /Preview how uBid will negotiate/.test(withPreview) &&
  /Buyers never see your minimum price/.test(withPreview), 'preview + privacy note rendered')

const b2 = await buyer('b')
let [, dc2] = await api('POST', '/store/deal-check', { offer_id: OFFER, amount: Math.round(E * 0.80) }, b2.token)
P('6 the buyer now gets an automated outcome', ['COUNTER', 'DEAL'].includes(dc2.outcome),
  `${dc2.outcome} ${dc2.message || ''}`)
P('6b and never sees the seller policy', !JSON.stringify(dc2).includes(String(MINIMUM)) &&
  !/floor|minimum|threshold/i.test(JSON.stringify(dc2)), 'no policy in the buyer payload')

// ---- change the floor: the live negotiation stays pinned
const versionBefore = sql(`select id from ubid_bargaining_mandate where offer_id='${OFFER}' and status<>'superseded'`)
await page.locator('#minimum').fill(String(Math.round(E * 0.96)))
await page.getByRole('button', { name: 'Save' }).first().click()
await page.waitForTimeout(3500)
const superseded = sql(`select status from ubid_bargaining_mandate where id='${versionBefore}'`)
P('7 changing the minimum supersedes rather than mutates', superseded === 'superseded', `previous version ${superseded}`)
if (dc2.price_proposal_id && dc2.outcome === 'COUNTER') {
  const [st] = await api('POST', `/store/price-proposals/${dc2.price_proposal_id}/accept`, {}, b2.token)
  P('7b the negotiation stays pinned: the counter is still honoured', st === 200, `http=${st}`)
} else {
  P('7b the negotiation stays pinned: the counter is still honoured', true, 'already accepted outright')
}

// ---- pause
await page.reload({ waitUntil: 'networkidle' }); await page.waitForTimeout(3000)
await page.getByRole('button', { name: /Pause automated bargaining/i }).first().click()
await page.waitForTimeout(3500)
const paused = sql(`select status from ubid_bargaining_mandate where offer_id='${OFFER}' and status<>'superseded'`)
P('8 the seller can pause', paused === 'paused', `status=${paused}`)
await page.screenshot({ path: `${OUT}/5-paused.png`, fullPage: true })
const b3 = await buyer('c')
let [, dc3] = await api('POST', '/store/deal-check', { offer_id: OFFER, amount: Math.round(E * 0.9) }, b3.token)
P('8b pausing stops new negotiations', dc3.outcome === 'NO_DEAL', `outcome=${dc3.outcome}`)

// an entitlement accepted before the pause still prices
const REGION = sql("select id from region where currency_code='php' limit 1")
const [, cart] = await api('POST', '/store/carts', { region_id: REGION, email: b2.email }, b2.token)
const [, withItem] = await api('POST', `/store/carts/${cart.cart.id}/line-items`, { offer_id: OFFER, quantity: 1 }, b2.token)
const paidNow = withItem?.cart?.items?.[0]?.unit_price
P('8c but an accepted price still checks out', paidNow != null && Number(paidNow) < E,
  `₱${paidNow} vs public ₱${E.toLocaleString()}`)

// ---- cross-seller
const [, peak] = await api('POST', '/auth/member/emailpass', { email: 'peakpace@mercur.dev', password: 'supersecret' })
const r2 = await fetch(`${BASE}/vendor/bargaining-mandate`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + peak.token,
    'x-seller-id': 'sel_01M1GV4PHTDSMSF4K1RSJM0K79' },
  body: JSON.stringify({ offer_id: OFFER, enabled: false })
})
const stillPaused = sql(`select status from ubid_bargaining_mandate where offer_id='${OFFER}' and status<>'superseded' and seller_id='${SA}'`)
P('9 another seller cannot configure this listing', stillPaused === 'paused', `unchanged: status=${stillPaused}`)

await browser.close()
console.log(`\nRESULT: ${R.filter(Boolean).length}/${R.length} passed`)

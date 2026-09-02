import { chromium } from 'playwright';
import fs from 'fs';

const BASE='https://ubid.surgechain.io';
// Supplied by the operator, never committed: this harness signs in as a real
// seller and the repo is not the place for that password.
const SELLER_PASSWORD = process.env.SELLER_PASSWORD
if (!SELLER_PASSWORD) { console.error('SELLER_PASSWORD is required'); process.exit(2) }
const META=JSON.parse(fs.readFileSync(process.env.HOME+'/ubid-fixture.json','utf8'));
const R=[]; const P=(n,ok,d='')=>{R.push(ok);console.log((ok?'  PASS ':'  FAIL ')+n.padEnd(46)+String(d).slice(0,80))};

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport:{width:1440,height:1000} });
const page = await ctx.newPage();
const shots = process.env.HOME+'/ubid-shots/';

// ---- seller login through the real panel ----
await page.goto(BASE+'/seller/login',{waitUntil:'networkidle',timeout:90000});
await page.fill('input[name="email"]', process.env.SELLER_EMAIL);
await page.fill('input[name="password"]', SELLER_PASSWORD);
await page.click('button:has-text("Log in")');
await page.waitForTimeout(6000);
// A member may belong to several stores; pick the first one offered.
if (page.url().includes('store-select')) {
  const store = page.locator('button, a').filter({ hasText: process.env.SELLER_STORE || 'Kickz' }).first();
  if (await store.count()) { await store.click(); await page.waitForTimeout(5000); }
}
P('seller signed in to Seller Center', !page.url().includes('/login'), page.url().replace(BASE,''));

// ---- Inventory > Import products ----
await page.goto(BASE+'/seller/inventory/import',{waitUntil:'networkidle',timeout:90000});
await page.waitForTimeout(2000);
const landing = await page.textContent('body');
P('landing screen renders', landing.includes('Bring your inventory to uBid'));
const cards = ['Upload spreadsheet','Connect Shopee','Connect Shopify','Connect WooCommerce','Scan physical store with AI'];
P('all five source cards present', cards.every(c=>landing.includes(c)), cards.filter(c=>!landing.includes(c)).join(',')||'all');
P('unbuilt sources marked coming soon', (landing.match(/Coming soon/gi)||[]).length>=4);
await page.screenshot({path:shots+'ui-1-landing.png', fullPage:true});

// ---- upload the Golden Slice CSV ----
await page.setInputFiles('input[type="file"]', process.env.CSV_PATH);
await page.waitForTimeout(9000);
const review = await page.textContent('body');
P('review screen reached', review.includes('Review your import'), review.slice(0,60).replace(/\s+/g,' '));
P('real counts shown', /Matched|Needs review|New products|Invalid/.test(review));
P('merchant-facing wording, not internals', review.includes('We found this product already on uBid') || review.includes('New to uBid'));
P('invalid rows show their reason', review.includes('missing price') || review.includes('missing quantity'));
await page.screenshot({path:shots+'ui-2-review.png', fullPage:true});

// ---- Why this match? disclosure ----
const why = page.locator('button:has-text("Why this match?")').first();
if (await why.count()) {
  await why.click(); await page.waitForTimeout(600);
  const t = await page.textContent('body');
  P('why-this-match explains in plain words',
    /Barcode exact match|You already use this SKU|Product name is very similar/.test(t));
  await page.screenshot({path:shots+'ui-3-why.png', fullPage:true});
} else { P('why-this-match explains in plain words', false, 'control not found'); }

// ---- accept everything reviewable, then confirm ----
const acceptBtns = page.locator('button:has-text("Accept"), button:has-text("Add as new")');
const n = await acceptBtns.count();
for (let i=0;i<n;i++){ try{ await acceptBtns.nth(i).click(); await page.waitForTimeout(350);}catch{} }
await page.waitForTimeout(1500);
P('seller resolved exceptions in the UI', n>0, `${n} rows actioned`);

const confirm = page.locator('button:has-text("Import ")').first();
P('confirm button enabled after decisions', await confirm.isEnabled());
await confirm.click();
await page.waitForTimeout(12000);
const results = await page.textContent('body');
P('results screen shows real outcome', results.includes('Import complete'), results.replace(/\s+/g,' ').slice(0,90));
await page.screenshot({path:shots+'ui-4-results.png', fullPage:true});

// ---- repeat import creates no duplicates ----
await page.goto(BASE+'/seller/inventory/import',{waitUntil:'networkidle'});
await page.waitForTimeout(1500);
await page.setInputFiles('input[type="file"]', process.env.CSV_PATH);
await page.waitForTimeout(9000);
const second = await page.textContent('body');
const alreadyYours = (second.match(/Already yours/g)||[]).length>0;
P('repeat import flags rows as already yours', alreadyYours);
await page.screenshot({path:shots+'ui-5-repeat.png', fullPage:true});

console.log(`\nUI RESULT: ${R.filter(Boolean).length}/${R.length} passed`);
await browser.close();

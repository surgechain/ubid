import { chromium } from 'playwright';
const BASE='https://ubid.surgechain.io';
// Supplied by the operator, never committed: this harness signs in as a real
// seller and the repo is not the place for that password.
const SELLER_PASSWORD = process.env.SELLER_PASSWORD
if (!SELLER_PASSWORD) { console.error('SELLER_PASSWORD is required'); process.exit(2) }
const R=[]; const P=(n,ok,d='')=>{R.push(ok);console.log((ok?'  PASS ':'  FAIL ')+n.padEnd(50)+String(d).slice(0,70))};
const TAG=process.env.TAG||'x';
const browser = await chromium.launch();
const page = await (await browser.newContext({viewport:{width:1440,height:1100}})).newPage();

await page.goto(BASE+'/seller/login',{waitUntil:'networkidle',timeout:90000});
await page.fill('input[name="email"]', process.env.SELLER_EMAIL);
await page.fill('input[name="password"]', SELLER_PASSWORD);
await page.click('button:has-text("Log in")');
await page.waitForTimeout(6000);
if (page.url().includes('store-select')) {
  const st = page.locator('button, a').filter({hasText: process.env.SELLER_STORE}).first();
  if (await st.count()) { await st.click(); await page.waitForTimeout(5000) }
}
P(`${TAG}: signed in to Seller Center`, !page.url().includes('/login'), page.url().replace(BASE,''));

await page.goto(BASE+'/seller/inventory/import',{waitUntil:'networkidle',timeout:90000});
await page.waitForTimeout(2000);
await page.setInputFiles('input[type="file"]', process.env.CSV_PATH);
await page.waitForTimeout(10000);
const review = await page.textContent('body');
P(`${TAG}: review screen reached`, review.includes('Review your import'));

// The claim under test: seller B's row must be recognised as an EXISTING uBid
// product (seller A's), not offered as a brand new one.
if (process.env.EXPECT === 'match') {
  P('B row recognised as an existing uBid product',
    review.includes('We found this product already on uBid'),
    review.includes('New to uBid') ? 'shown as NEW - cross-seller match failed' : '');
  const why = page.locator('button:has-text("Why this match?")').first();
  if (await why.count()) { await why.click(); await page.waitForTimeout(700);
    const t = await page.textContent('body');
    P('match reason is the barcode', /Barcode exact match/.test(t), (t.match(/Barcode exact match[^<]{0,40}/)||[''])[0]);
  }
}
await page.screenshot({path:process.env.HOME+`/ubid-shots/two-${TAG}-review.png`, fullPage:true});

for (let pass=0; pass<3; pass++) {
  const btns = page.locator('button:has-text("Accept"), button:has-text("Add as new")');
  const n = await btns.count(); if (!n) break;
  for (let i=0;i<n;i++){ try{ await btns.nth(i).click(); await page.waitForTimeout(300);}catch{} }
  await page.waitForTimeout(1200);
}
const confirm = page.locator('button:has-text("Import ")').first();
await confirm.click();
await page.waitForTimeout(15000);
const results = await page.textContent('body');
P(`${TAG}: import completed`, results.includes('Import complete'), results.replace(/\s+/g,' ').match(/Products imported (\d+)/)?.[0]||'');
await page.screenshot({path:process.env.HOME+`/ubid-shots/two-${TAG}-results.png`, fullPage:true});
console.log(`\n${TAG} RESULT: ${R.filter(Boolean).length}/${R.length} passed`);
await browser.close();
process.exit(R.every(Boolean)?0:1);

import { chromium } from 'playwright';
const BASE='https://ubid.surgechain.io';
// Supplied by the operator, never committed: this harness signs in as a real
// seller and the repo is not the place for that password.
const SELLER_PASSWORD = process.env.SELLER_PASSWORD
if (!SELLER_PASSWORD) { console.error('SELLER_PASSWORD is required'); process.exit(2) }
const R=[]; const P=(n,ok,d='')=>{R.push(ok);console.log((ok?'  PASS ':'  FAIL ')+n.padEnd(44)+String(d).slice(0,70))};
const browser = await chromium.launch();
const page = await (await browser.newContext({viewport:{width:1440,height:900}})).newPage();
await page.goto(BASE+'/seller/login',{waitUntil:'networkidle',timeout:90000});
await page.fill('input[name="email"]', process.env.SELLER_EMAIL);
await page.fill('input[name="password"]', SELLER_PASSWORD);
await page.click('button:has-text("Log in")');
await page.waitForTimeout(6000);
if (page.url().includes('store-select')) {
  const st = page.locator('button, a').filter({hasText: process.env.SELLER_STORE}).first();
  if (await st.count()) { await st.click(); await page.waitForTimeout(5000) }
}
P('seller B signed in', !page.url().includes('/login'), page.url().replace(BASE,''));
// B asks the API for A's job while authenticated as B
const res = await page.evaluate(async (jobId) => {
  const r = await fetch(`/vendor/imports/${jobId}`, { credentials:'include' });
  return { status: r.status };
}, process.env.OTHER_JOB_ID);
P('B cannot read A job through the panel session', res.status===404, `http=${res.status}`);
const items = await page.evaluate(async (jobId) => {
  const r = await fetch(`/vendor/imports/${jobId}/items`, { credentials:'include' });
  return { status: r.status };
}, process.env.OTHER_JOB_ID);
P('B cannot read A items through the panel', items.status===404, `http=${items.status}`);
await page.goto(BASE+'/seller/inventory/import',{waitUntil:'networkidle'});
await page.waitForTimeout(2000);
P('B sees the import screen as their own', (await page.textContent('body')).includes('Bring your inventory to uBid'));
console.log(`\nISOLATION: ${R.filter(Boolean).length}/${R.length} passed`);
await browser.close();

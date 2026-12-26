RESTART mercur-storefront — 2026-12-26 01:27 UTC — reason: load UBID_WELCOME_WHEEL_DEMO_PREVIEW=true (owner: put the demo wheel on the ubid domain). No build, no API restart.
RESTART mercur-storefront — 2026-12-26 03:38 UTC — reason: stage 1 of the demo wheel polish (popup + spin-wheel engine, commit 739e2d76). Storefront only; mercur-api untouched.
RESTART mercur-storefront — 2026-12-26 03:56 UTC — reason: fix the demo wheel's invisible canvas (CSS vars unreadable by canvas) and reduced-motion no-spin; wider popup. Storefront only.
RESTART mercur-storefront — 2026-12-26 04:01 UTC — reason: demo wheel canvas measured 7x6px (percentage height against aspect-ratio); fixed pixel box. Storefront only.
RESTART mercur-storefront — 2026-12-26 04:04 UTC — reason: demo wheel canvas still 0px high (tilt wrapper had auto height). Storefront only.
RESTART mercur-storefront — 2026-12-26 04:09 UTC — reason: edge lights were stacked at the centre (percentage translate), pointer reattached to the rim, landing instrumentation. Storefront only.
RESTART mercur-storefront — 2026-12-26 04:13 UTC — reason: keep the static 3D tilt under prefers-reduced-motion. Storefront only.
RESTART mercur-storefront — 2026-12-26 04:20 UTC — reason: stage 2, bonus second wheel and confetti. Storefront only.
RESTART mercur-storefront — 2026-12-26 04:24 UTC — reason: popup taller than the phone viewport with body scroll locked; bounded height + scrolling body. Storefront only.
RESTART mercur-storefront — 2026-12-26 04:46 UTC — reason: demo wheel visual direction (dark immersive column, bronze rim, upright labels, pin pointer). Storefront only.
RESTART mercur-storefront — 2026-12-26 04:51 UTC — reason: spin button pulsed its size and was never a stable click target; pulse the glow instead. Storefront only.
RESTART mercur-storefront — 2026-12-26 04:55 UTC — reason: two buttons labelled No thanks did different things; vertical centring. Storefront only.
RESTART mercur-storefront — 2026-12-26 05:17 UTC — reason: remove the inline wheel card from the home page, add the ?wheel override, widen the SIMULATED banner to ubid.surgechain.io. Storefront only.
RESTART mercur-storefront — 2026-12-26 07:40 UTC — reason: Similar items relevance rail + product breadcrumb. Storefront only; no API, ledger, flag or migration change.
RESTART mercur-storefront — 2026-12-26 08:01 UTC — reason: review fixes to Similar items (ring 0 = anchor subtree, per-ring fetch). Storefront only.
RESTART mercur-storefront — 2026-12-26 08:29 UTC — reason: category pages returned 0 listings; drop unsupported seller_id, omit empty filters, surface search errors. Storefront only.
RESTART mercur-storefront — 2026-12-26 08:36 UTC — reason: unknown URL params (utm/fbclid/gclid) were treated as attribute filters and emptied every category page. Storefront only.
RESTART mercur-storefront — 2026-12-26 08:43 UTC — reason: filter chips restricted to real facets. Storefront only.
RESTART mercur-api — 2026-12-26 09:44 UTC — ANNOUNCED AND OWNER-APPROVED (one restart for the wheel fixes).
  Contents: (1) a shut wheel no longer hides a past winner's recorded spin and credit;
            (2) a spin recorded but never paid is now settled on the read path, because the
                POST repair was unreachable once the Spin button is hidden;
            (3) the honesty check now fails when an undeliverable COUPON prize is on the wheel.
  Scope: apps/api/src/api/store/ubid/wheel/**, lib/ubid-engagement/wheel.ts,
         lib/ubid-honesty/acknowledged.ts. Nothing in checkout, orders or payouts.
  Pre-restart: spins=0, ledger=4, welcome_wheel=true, COUPON prizes=0.
  Rollback: git checkout d99cfd66 -- apps/api/src/api/store/ubid/wheel apps/api/src/lib/ubid-engagement/wheel.ts apps/api/src/lib/ubid-honesty/acknowledged.ts  && sudo systemctl restart mercur-api
RESTART mercur-storefront — 2026-12-26 09:55 UTC — reason: serve apps/storefront/public/seed/ (66 product images pulled off cdn.jsdelivr.net/gh/mercurjs). Next maps public/ at boot, so new files need a restart. Storefront only; no API, ledger, flag or migration change.
RESTART mercur-storefront — 2026-12-26 09:58 UTC — reason: clear the stale Next data cache after repointing 50 products off cdn.jsdelivr.net/gh/mercurjs onto local /seed images. Storefront only.

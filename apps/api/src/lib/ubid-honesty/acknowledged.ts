/**
 * The hand-maintained half, kept as small as it can be and stated plainly.
 *
 * ── ACKNOWLEDGED_HITS ────────────────────────────────────────────────────
 * Every static hit is a VIOLATION unless it appears here, keyed by a digest of
 * the rule, the file and the line's own normalised text. Editing an
 * acknowledged line changes its digest and the gate asks for it again. That is
 * the whole anti-rot mechanism, taken from ACKNOWLEDGED_STATEMENTS in
 * apps/api/src/lib/ubid-schema-guard/declared.ts: coverage can be DECLINED, but
 * it cannot be silently LOST.
 *
 * A reason here is a claim a person is making. "It is fine" is not a reason;
 * what makes it fine is.
 *
 * ── FLAG_BACKING ─────────────────────────────────────────────────────────
 * What each ubid_engagement_flag needs the database to hold before it may be
 * on. A flag with NO entry here is COULD_NOT_CHECK, never a pass — adding a
 * flag therefore cannot quietly add an unaudited buyer-visible surface.
 */

import type { Acknowledgement, FlagBacking } from "./live-types"

export const ACKNOWLEDGED_HITS: readonly Acknowledgement[] = [
  // ── MATH_RANDOM ────────────────────────────────────────────────────────
  {
    digest: "0641ecfce6779a4f",
    where: "apps/api/src/lib/ubid-alerts/repo.ts:46",
    why: "An alert-subscription row id. Nothing a buyer is shown is derived from it, and the welcome wheel — the one place randomness decides an outcome — uses crypto.randomInt in ubid-engagement/wheel.ts, not this.",
  },

  // ── DISPLAY_FLOOR · thresholds, not displayed counts ───────────────────
  {
    digest: "d7ca2622a26681b2",
    where: "apps/api/src/lib/ubid-engagement/badges.ts:42",
    why: "Floors the social-proof THRESHOLD, not the count. It suppresses true numbers and can never publish one: a configured min_sold_24h of 0 would make `0 >= 0` true and print \"0 sold\" on every product in the catalogue.",
  },
  {
    digest: "9b8877009e3123b4",
    where: "apps/api/src/lib/ubid-engagement/badges.ts:43",
    why: "The same floor on min_carts, for the same reason: it raises the bar a real count must clear, never the count.",
  },
  {
    digest: "d3280b7d2974dc47",
    where: "apps/api/src/api/store/ubid/events/view.ts:108",
    why: "A rate limit on how many views one actor may REPORT per hour. It gates writes into ubid_engagement_event; no buyer sees it, and a floor of 1 only stops a zero cap from refusing every view.",
  },

  // ── DISPLAY_FLOOR · page sizes ─────────────────────────────────────────
  {
    digest: "0933af3d8e4520eb",
    where: "apps/api/src/lib/ubid-calendar/conversion.ts:310",
    why: "Clamps a requested page size between 1 and MAX_DEALS. It decides how many real rows come back, not what any of them says.",
  },
  {
    digest: "4966d3e97ca7e578",
    where: "apps/api/src/lib/ubid-merchandising/flash-deals.ts:619",
    why: "A page-size clamp, 1..200. Same reasoning.",
  },
  {
    digest: "9ab4ed61c1ac2971",
    where: "apps/api/src/lib/ubid-trending/best-deals.ts:121",
    why: "A shelf-length clamp against the flag's configured limit. The shelf shows however many substantiated deals exist, up to this; it never pads to reach it.",
  },
  {
    digest: "adb78ef3b0d2a5e1",
    where: "apps/api/src/lib/ubid-trending/trending.ts:309",
    why: "The same shelf-length clamp on the trending shelf, against the same flag config. It bounds how many rows are returned, never what one says.",
  },

  // ── DISPLAY_FLOOR · durations clamped at zero ──────────────────────────
  {
    digest: "9d80294d69f6ef7e",
    where: "apps/api/src/lib/ubid-calendar/calendar.ts:100",
    why: "starts_in_ms is the gap between two instants the server states. Clamped at zero so a deal that has already begun reports 0 rather than a negative countdown; it cannot extend a window, because ends_at comes from the row.",
  },
  {
    digest: "3cb87b4b78873eb3",
    where: "apps/api/src/lib/ubid-calendar/calendar.ts:101",
    why: "The same clamp on ends_in_ms. Zero means over, and the surface renders \"ended\" rather than a timer.",
  },
  {
    digest: "11917ffacf41209c",
    where: "apps/api/src/lib/ubid-calendar/conversion.ts:203",
    why: "Elapsed milliseconds inside an already-bounded window, clamped at zero. A negative elapsed time is a clock artefact, not a measurement.",
  },
  {
    digest: "a9dbf60898d0c7c7",
    where: "apps/storefront/src/components/ubid-scarcity/DealCountdown/DealCountdown.tsx:69",
    why: "Clamps the server's own remaining_ms at zero. The number is the server's; this only refuses to render a negative one, and zero is final — the interval is cleared and \"Deal ended\" replaces the timer.",
  },
  {
    digest: "039d6219e468e0c4",
    where: "apps/storefront/src/components/ubid-scarcity/DealCountdown/DealCountdown.tsx:73",
    why: "The fallback path: ends_at minus server_now, two instants the server stated, clamped at zero. Date.now() appears nowhere in this file.",
  },
  {
    digest: "62c5a5f5690d8944",
    where: "apps/storefront/src/components/ubid-scarcity/DealCountdown/DealCountdown.tsx:78",
    why: "Formatting only: seconds ceiling-rounded from a non-negative duration, so 00:00 is reached only when the deal is actually over.",
  },
  {
    digest: "d9b5a2ec1664e3ab",
    where: "apps/storefront/src/components/ubid-rewards/CouponWallet/CouponCountdown.tsx:52",
    why: "Clamps the coupon's remaining seconds at zero so an expired coupon counts down to nothing rather than upward. The deadline itself is the promotion campaign's real ends_at.",
  },

  // ── DISPLAY_FLOOR · figures bounded by other real figures ──────────────
  {
    digest: "ecd40790ea016dc5",
    where: "apps/api/src/lib/ubid-engagement/scarcity.ts:50",
    why: "Clamps the inventory sum at zero. Over-reserved stock is negative sellable stock, which is a true state of the warehouse but not a sayable \"only -2 left\"; unknown stock already returned null three lines above, so this cannot turn an unknown into a figure.",
  },
  {
    digest: "3310b09267a3b251",
    where:
      "apps/api/src/lib/ubid-groupbuy/join.ts:99 (also :144, :158 — identical text, one digest)",
    why: "\"N more to unlock\" is target_count minus a counted headcount, floored at zero so an over-subscribed team says 0 rather than a negative. Both operands are real rows, and an unknown headcount short-circuits to null before reaching it.",
  },
  {
    digest: "38fba9a1f0dae1e6",
    where: "apps/api/src/lib/ubid-groupbuy/join.ts:107",
    why: "The same subtraction against the headcount as it was BEFORE this join, used to decide whether the tier changed. Same null short-circuit.",
  },
  {
    digest: "317fcb026fdb73d8",
    where: "apps/api/src/lib/ubid-groupbuy/teams.ts:204",
    why: "The same \"needed\" figure on the team-listing path.",
  },
  {
    digest: "455568e970c232c9",
    where: "apps/api/src/lib/ubid-missions/claim.ts:104",
    why: "Remaining daily reward headroom: the configured cap minus what was really claimed today, floored at zero. Both come from rows; a buyer sees it as \"you have reached today's cap\".",
  },
  {
    digest: "917a0bf5920db04f",
    where: "apps/storefront/src/components/ubid-rewards/MissionList/MissionList.tsx:90",
    why: "A progress-BAR width in percent, from the server's own progress_count over target_count, capped at 100 so a bar cannot overflow its track. Not a discount percentage, and the mission row prints the two counts themselves beside it.",
  },
  {
    digest: "cd40a75744f7a618",
    where: "apps/api/src/lib/ubid-engagement/checkin.ts:57",
    why: "Indexes the published seven-day streak reward table. The 7 is the table's length, not a floor on anything shown; a longer streak keeps paying day 7's amount, which is the published rule.",
  },
  {
    digest: "5149fc3c51c96582",
    where: "apps/api/src/lib/ubid-engagement/checkin.ts:67",
    why: "Caps the streak day at 7, the length of the published reward table. Day N exists only because a check-in row for day N-1 does.",
  },
  {
    digest: "b42a32cc33c84d68",
    where: "apps/api/src/lib/ubid-engagement/checkin.ts:84",
    why: "The same cap on the replay path, so a repeated check-in reports the amount the original one paid.",
  },

  // ── ZERO_FOR_UNKNOWN · count(*) cannot be null ─────────────────────────
  {
    digest: "d5293a7ae54b4363",
    where: "apps/api/src/lib/ubid-engagement/events.ts:74",
    why: "`count(*)::int AS c` over a single-row aggregate. count(*) returns 0, never null, and an aggregate with no GROUP BY always returns exactly one row — so the ?? 0 is unreachable, not a default.",
  },
  {
    digest: "8e69329abaa38c6c",
    where:
      "apps/api/src/lib/ubid-missions/progress.ts:50 (also :78, :111 — identical text, one digest)",
    why: "The same ungrouped `count(DISTINCT …)::int AS c` shape. Unreachable for the same reason, and a genuinely failed read is caught in countProgress, which returns measurable:false rather than a zero.",
  },
  {
    digest: "985cc0ec340d3f1c",
    where: "apps/api/src/lib/ubid-groupbuy/close.ts:200",
    why: "`count(*)::int AS open`, ungrouped. Unreachable.",
  },
  {
    digest: "2afbc8c83c375a8e",
    where: "apps/api/src/lib/ubid-groupbuy/close.ts:138",
    why: "obligations_written is a correlated `(SELECT count(*)…)` in the CTE above. Unreachable, and it is an operational figure on the close path, not something a buyer is shown.",
  },
  {
    digest: "3024101eedb62719",
    where: "apps/api/src/lib/ubid-trending/activity.ts:72",
    why: "`count(*) FILTER (WHERE type = 'PRODUCT_VIEW')::int AS views`. A FILTER that matches nothing counts 0, never null. This figure also only orders the shelf; no view count reaches a buyer.",
  },
  {
    digest: "68221fb48050d0ad",
    where: "apps/api/src/lib/ubid-trending/activity.ts:73",
    why: "The same FILTER count for ADD_TO_CART events, with the same guarantee: a filter matching nothing counts 0, never null.",
  },
  {
    digest: "328a088a95fddfc5",
    where: "apps/api/src/lib/ubid-trending/activity.ts:123",
    why: "`count(DISTINCT o.id)::int AS orders` inside a GROUP BY — a group exists only because a row in it does.",
  },

  // ── ZERO_FOR_UNKNOWN · COALESCE already in the SQL ─────────────────────
  {
    digest: "1185d625e42a1673",
    where: "apps/api/src/lib/ubid-engagement/scarcity.ts:88",
    why: "The query is `COALESCE(sum(oi.quantity), 0)::bigint AS sold`, so the column is never null. A FAILED read on this function returns null, not 0 — that distinction is the whole reason soldSince was rewritten, and it is made in the catch, not here.",
  },
  {
    digest: "4f3e17d325220ca7",
    where: "apps/api/src/lib/ubid-calendar/conversion.ts:123",
    why: "Also `COALESCE(sum(oi.quantity), 0)`, with the same catch returning null so a seller is never shown \"0 sold\" by a broken query.",
  },
  {
    digest: "eae74e04e0a365f3",
    where: "apps/api/src/lib/ubid-trending/activity.ts:122",
    why: "`COALESCE(sum(oi.quantity), 0)::bigint AS units`, deliberately the same predicate as soldSince so the shelf and a product card report the same number.",
  },

  // ── ZERO_FOR_UNKNOWN · zero is the true answer ─────────────────────────
  {
    digest: "24f5f289041fb0a9",
    where: "apps/api/src/lib/ubid-engagement/scarcity.ts:48",
    why: "Reads the LEVEL COUNT to decide whether stock is knowable at all, and the branch it guards returns null. This is the line that turns \"no inventory rows\" into unknown rather than into zero stock.",
  },
  {
    digest: "598b23b7b44796b3",
    where: "apps/api/src/lib/ubid-engagement/scarcity.ts:49",
    why: "Reached only when at least one inventory level exists; stocked_quantity and reserved_quantity are NOT NULL, so the sum is a number. Non-finite still falls to null on the next line.",
  },
  {
    digest: "f3966cb1c752480f",
    where: "apps/api/src/lib/ubid-engagement/scarcity.ts:119",
    why: "`count(DISTINCT cli.cart_id)::int AS carts`, ungrouped. Zero live carts is a true fact, and the social-proof minimum suppresses the badge long before it could print it.",
  },
  {
    digest: "f1bcadc27a0248ba",
    where: "apps/api/src/lib/ubid-engagement/checkin.ts:130",
    why: "No check-in row for today or yesterday means the streak really is 0 — the streak is defined by the rows, so their absence is the answer, not a stand-in for one.",
  },
  {
    digest: "9c449ddac299245a",
    where: "apps/api/src/lib/ubid-missions/claim.ts:98",
    why: "No ubid_mission_daily_total row means nothing has been claimed today, so 0 claimed is exact. A failed read takes the catch, which reports the cap as fully consumed — fail closed for the money.",
  },
  {
    digest: "940f5720498614da",
    where: "apps/api/src/lib/ubid-missions/claim.ts:135",
    why: "Builds a REFUSAL, where reward_minor is 0 and granted is false. A refusal that could not establish progress reports 0 progress and pays nothing; the claim path never reads this figure back.",
  },
  {
    digest: "e0131c57b14b9687",
    where: "apps/api/src/lib/ubid-missions/claim.ts:136",
    why: "The same refusal shape. A target of 0 appears only when the mission is not in the catalogue at all, which is the refusal being reported.",
  },
  {
    digest: "69e42cabccfc2033",
    where: "apps/api/src/lib/ubid-engagement/cart-nudges.ts:135",
    why: "cart_line_item.quantity is NOT NULL; the nudge quotes the buyer's own line back to them and nothing is aggregated across shoppers.",
  },
  {
    digest: "efe44dc2ccb0aa48",
    where: "apps/api/src/api/store/ubid/referral/route.ts:80",
    why: "Sums reward_referrer_minor across the referrer's own qualification rows. Null means that referral has not paid yet, which contributes nothing to \"earned so far\" — the true contribution, not a filler.",
  },
  {
    digest: "e598b63984fe6e4c",
    where: "apps/api/src/lib/ubid-trending/best-deals.ts:99",
    why: "A SORT COMPARATOR. An offer with no substantiated discount sorts last; the 0 never leaves the comparison, and the card renders discount_pct only when the guard returned one.",
  },
  {
    digest: "c63da41b61210e9e",
    where: "apps/api/src/lib/ubid-groupbuy/obligations.ts:71",
    why: "⚠️ THE WEAKEST ENTRY HERE. payable_minor is computed by the ubid_groupbuy_refund_obligation view, and every caller of rowToObligation reads that view — so the column is always present and the 0 is unreachable today. It is not unreachable BY CONSTRUCTION: pointing one of those reads at the base table would silently tell a buyer they are owed ₱0. If that read ever changes, this should become a refusal, not a default.",
  },

  // ── CATCH_RETURNS_ZERO · the zero is inert, or it is the safe direction ──
  {
    digest: "a78fbd969d615177",
    where: "apps/api/src/lib/ubid-missions/progress.ts:158",
    why: "The 0 travels beside measurable:false, and every consumer reads that first: the claim path refuses to pay and the mission row renders \"we could not check\" rather than \"0 of 5\". This is the shape scarcity.ts's soldSince was rewritten INTO — the unknown is carried, not erased — it just carries it in a field instead of a null.",
  },
  {
    digest: "7758cbea8c8756a8",
    where: "apps/api/src/lib/ubid-missions/claim.ts:106",
    why: "An unreadable daily total reports the cap as FULLY CONSUMED: claimed_minor = cap_minor, remaining 0. The zero is the fail-closed direction for money — it pays nothing — and a buyer is told they have reached today's cap rather than being quietly paid twice.",
  },
  {
    digest: "6fa2277690c2e356",
    where: "apps/api/src/lib/ubid-alerts/dispatch.ts:128",
    why: "A dispatch lane that threw reports claimed:0, sent:[] and a `failed` string, logged at error. Nothing here is shown to a buyer — it is the operator's count of what one pass managed — and the presence of `failed` is what distinguishes a broken lane from a quiet one.",
  },
  {
    digest: "8857e593bbf262ba",
    where: "apps/storefront/src/components/ubid-rewards/actions.ts:63",
    why: "An HTTP STATUS of 0, the conventional \"the request never completed\", returned with ok:false and a sentence for the buyer. Not a count and not a price; the caller branches on ok, never on the number.",
  },

  // ── DISCOUNT_OUTSIDE_GUARD ─────────────────────────────────────────────
  {
    digest: "ce1b4b4544dacef7",
    where: "apps/api/src/lib/ubid-alerts/message.ts:87",
    why: "No percentage is computed here: it renders alert.discount_pct and alert.was_minor, which exist only because substantiateDiscount returned them (ubid-alerts/price-drop.ts refuses the branch otherwise). The arithmetic the rule saw is string concatenation between the two template literals that quote them.",
  },
  {
    digest: "e2d08743ad14c661",
    where: "apps/api/src/lib/ubid-trending/best-deals.ts:99",
    why: "Subtraction between two already-substantiated percentages, inside a sort comparator. It orders the shelf and produces no figure of its own.",
  },

  // ── CLIENT_CLOCK_TIMER ─────────────────────────────────────────────────
  {
    digest: "14a0680bfe64e7c3",
    where: "apps/storefront/src/components/ubid-rewards/CouponWallet/CouponCountdown.tsx:42",
    why: "Parses the server's expires_at — the promotion campaign's real ends_at — into an absolute deadline. An absolute moment, not a stored duration, so a reload recomputes the same deadline instead of restarting the clock.",
  },
  {
    digest: "b038f1928dc4f772",
    where: "apps/storefront/src/components/ubid-rewards/CouponWallet/CouponCountdown.tsx:43",
    why: "Parses the server_now the wallet route returned beside it. Needed to measure the device's error against uBid's clock.",
  },
  {
    digest: "1c80b6e4b1333a0c",
    where: "apps/storefront/src/components/ubid-rewards/CouponWallet/CouponCountdown.tsx:46",
    why: "Takes the server/client skew ONCE on mount. This is the correction, not the dependency: without it a phone two days fast would show a live coupon as expired.",
  },
  {
    digest: "3e96b859a7088e1d",
    where: "apps/storefront/src/components/ubid-rewards/CouponWallet/CouponCountdown.tsx:51",
    why: "Each tick recomputes from the absolute deadline with the skew subtracted, so the device clock is corrected onto uBid's rather than trusted. The sibling DealCountdown uses performance.now() instead; both are re-derived from a fixed baseline every tick, which is what makes a restart unrepresentable.",
  },
]

export const acknowledgementFor = (digest: string): Acknowledgement | null =>
  ACKNOWLEDGED_HITS.find((a) => a.digest === digest) ?? null

/**
 * Mission keys that `COUNTERS` in apps/api/src/lib/ubid-missions/progress.ts has
 * a counting query for. Restated here rather than imported because COUNTERS is
 * module-private; the unit spec beside this file reads progress.ts and fails if
 * the two ever disagree, which is the only thing that keeps the restatement
 * honest.
 */
export const MEASURABLE_MISSION_KEYS = [
  "browse_5",
  "cart_1",
  "profile_complete",
  "review_order",
  "wishlist_1",
] as const

/** The wheel the store route spins. Cross-checked against the route by the spec. */
export const WELCOME_WHEEL_KEY = "welcome"

/** Odds are integers in parts per million and must total exactly this. */
export const ODDS_TOTAL_PPM = 1_000_000

export const FLAG_BACKING: readonly FlagBacking[] = [
  {
    key: "low_stock_badge",
    requires: [
      "offer_inventory_item",
      "inventory_level.stocked_quantity",
      "inventory_level.reserved_quantity",
    ],
    why:
      '"Only N left" is stockForOffer\'s sum of stocked minus reserved across an ' +
      "offer's inventory levels. With either relation absent the read fails, the " +
      "signal is null and the badge is correctly suppressed — but the flag is then " +
      "advertising a figure this database cannot produce, which is what being on " +
      "is a claim about.",
  },
  {
    key: "social_proof",
    requires: [
      "order_order_line_item_offer_offer",
      "order_item.quantity",
      "cart_line_item_offer_offer",
      "cart_line_item",
      "cart.updated_at",
    ],
    why:
      '"N sold in 24h" and "N people have this in their cart" are counts over ' +
      "these joins. The quantity lives on order_item, not order_line_item — reading " +
      "the wrong one is the exact defect that made soldSince silently zero, so the " +
      "column is named here and not just the table.",
  },
  {
    key: "deal_countdown",
    requires: ["price_list.ends_at", "price_list.status"],
    why:
      "A countdown renders a price list's own ends_at and nothing else. No " +
      "duration is stored anywhere, so there is no row content to check: either " +
      "the column is there and the timer is the real end time, or it is not and no " +
      "deal is returned.",
  },
  {
    key: "deals_ending_shelf",
    requires: ["price_list.ends_at", "price.price_list_id", "price_rule.attribute"],
    why:
      "The shelf is dealWindowsEndingWithin: active price lists with a real " +
      "ends_at, joined to the offer through price_rule. An empty shelf is an " +
      "honest shelf, so only the relations are asserted, not a row count.",
  },
  {
    key: "cart_nudges",
    requires: ["cart", "cart_line_item.unit_price", "cart_line_item_offer_offer"],
    why:
      "Nudges quote the buyer's own cart lines back to them. Nothing is " +
      "aggregated across shoppers, so the only backing needed is that the cart " +
      "lines are readable.",
  },
  {
    key: "welcome_wheel",
    requires: [
      "ubid_engagement_prize.weight_ppm",
      "ubid_engagement_spin",
      "ubid_engagement_ledger_entry",
    ],
    assertion: {
      name: "welcome_wheel odds total exactly 1,000,000 ppm and every prize is deliverable",
      sql: `SELECT count(*)::int AS prizes,
                   COALESCE(sum(weight_ppm), 0)::bigint AS total_ppm,
                   count(*) FILTER (WHERE prize_type = 'COUPON')::int AS undeliverable,
                   string_agg(label, ', ') FILTER (WHERE prize_type = 'COUPON')
                     AS undeliverable_labels
              FROM ubid_engagement_prize
             WHERE wheel_key = '${WELCOME_WHEEL_KEY}'`,
      verdict: (row) => {
        const prizes = Number(row.prizes)
        const total = Number(row.total_ppm)
        if (!Number.isFinite(prizes) || !Number.isFinite(total)) {
          return "the odds query returned something that is not a number"
        }
        if (prizes === 0) {
          return `no prize rows for wheel_key '${WELCOME_WHEEL_KEY}' — the wheel is on and has nothing to win`
        }
        if (total !== ODDS_TOTAL_PPM) {
          return (
            `published odds total ${total.toLocaleString("en-US")} ppm, not ` +
            `${ODDS_TOTAL_PPM.toLocaleString("en-US")} — the percentages the ` +
            `"how it works" table shows a buyer do not add up to the chances the ` +
            `resolver rolls against`
          )
        }
        // Odds are checked first on purpose: a table that does not add up is a
        // lie told to every reader, while an undeliverable prize shuts the
        // wheel before anyone can be paid in fiction.
        const undeliverable = Number(row.undeliverable ?? 0)
        if (undeliverable > 0) {
          return (
            `${undeliverable} COUPON prize${undeliverable === 1 ? "" : "s"} on the ` +
            `wheel (${row.undeliverable_labels}) — nothing on the spin path issues ` +
            `a coupon code, so the wheel refuses to publish and NO shopper can ` +
            `spin it. The odds add up, which is why this reads as healthy ` +
            `everywhere else; only the API log says the wheel is dark`
          )
        }
        return null
      },
    },
    why:
      "Published odds come from the same rows the resolver walks, so a wheel " +
      "cannot advertise one set of chances and roll another — but only if they " +
      "total 100%. prizeForRoll walks cumulative weights and falls off the end " +
      "when they do not.",
  },
  {
    key: "checkin_streak",
    requires: ["ubid_engagement_checkin.streak_day", "ubid_engagement_ledger_entry"],
    why:
      "A streak is read back from the check-in rows themselves; day N exists " +
      "only because a row for day N-1 does. There is no counter to drift.",
  },
  {
    key: "missions",
    requires: [
      "ubid_mission.target_count",
      "ubid_mission_claim",
      "ubid_engagement_event.occurred_at",
    ],
    assertion: {
      name: "every enabled mission has a counting query",
      sql: `SELECT COALESCE(string_agg(key, ',' ORDER BY key), '') AS keys
              FROM ubid_mission
             WHERE enabled = true`,
      verdict: (row) => {
        const keys = String(row.keys ?? "")
          .split(",")
          .map((k) => k.trim())
          .filter(Boolean)
        if (keys.length === 0) return "no mission is enabled, so the surface is empty"
        const unmeasurable = keys.filter(
          (k) => !(MEASURABLE_MISSION_KEYS as readonly string[]).includes(k)
        )
        return unmeasurable.length === 0
          ? null
          : `enabled mission(s) with no counting query in ubid-missions/progress.ts: ` +
              `${unmeasurable.join(", ")} — the list shows a target a buyer can never ` +
              `be counted toward`
      },
    },
    why:
      "Progress is count(*) over rows that exist for an independent reason. A " +
      "catalogue row with no counter is unmeasurable and unpayable, which fails " +
      "closed for the money — but it still RENDERS, so the list would show a " +
      'mission stuck at "0 of 5" forever.',
  },
  {
    key: "price_drop_alerts",
    requires: [
      "ubid_alert_subscription",
      "ubid_price_history.recorded_at",
      "price.amount",
    ],
    why:
      "The message quotes a was-price and a percentage, both of which come from " +
      "substantiateDiscount reading ubid_price_history. Without that history every " +
      "claim is refused and the alert goes out with no figure — the honest " +
      "degradation, but not what being on claims.",
  },
  {
    key: "abandoned_cart_reminders",
    requires: [
      "ubid_cart_reminder_notification.item_count",
      "cart.updated_at",
      "cart_line_item",
    ],
    why:
      "The reminder carries the COUNT of what is in the buyer's own cart and " +
      "nothing else — no price, no total, no code. ubid_crn_no_discount_ck " +
      "refuses a discount claim in DDL, so there is no percentage on this path " +
      "for substantiateDiscount to have to produce. The pass is bounded at both " +
      "ends by the flag's idle_hours and max_age_hours, which is what keeps it " +
      "from mailing 154 carts last touched in September.",
  },
  {
    key: "back_in_stock_alerts",
    requires: [
      "ubid_alert_subscription",
      "inventory_level.stocked_quantity",
      "offer_inventory_item",
    ],
    why: '"It is back" is an inventory read. There is no stored availability flag to go stale.',
  },
  {
    key: "deal_calendar",
    requires: ["price_list.starts_at", "price_list.ends_at"],
    why:
      "An upcoming deal is a price list whose starts_at is in the future; the " +
      "calendar states both ends of the window from the row.",
  },
  {
    key: "deal_start_alerts",
    requires: ["ubid_deal_start_subscription", "ubid_deal_start_notification"],
    why:
      "The notification names one deal the buyer asked about; the subscription " +
      "row is the evidence the request was made.",
  },
  {
    key: "trending_shelf",
    requires: ["ubid_engagement_event.type", "ubid_engagement_event.occurred_at"],
    why:
      "The ranking is a weighted count of real recorded events. It shows an " +
      "ORDER, not a figure — no number from this shelf reaches a buyer — so an " +
      "empty event table yields an empty shelf rather than a wrong one.",
  },
  {
    key: "best_deals_shelf",
    requires: ["ubid_engagement_event.type", "ubid_price_history.recorded_at", "price.amount"],
    why:
      "This shelf ranks BY a discount percentage, so unlike trending_shelf it " +
      "does put a figure on screen. Every one of them comes from " +
      "substantiateDiscount, which needs the price history this entry requires.",
  },
  {
    key: "group_buy",
    requires: [
      "ubid_groupbuy_team.target_count",
      "ubid_groupbuy_join",
      "ubid_groupbuy_tier",
      "ubid_groupbuy_headcount",
    ],
    why:
      '"N more to unlock" is target_count minus a counted headcount. The ' +
      "headcount relation is the count, not a cached total, so it cannot drift " +
      "from the joins it is derived from.",
  },
  {
    key: "coupon_wallet",
    requires: ["ubid_coupon_grant", "ubid_coupon_template", "promotion"],
    why:
      "The wallet's countdown targets the promotion campaign's real ends_at — " +
      "the same row Medusa checks when a cart applies the code — so the coupon " +
      "cannot expire on screen at a different moment than it expires in checkout.",
  },
  {
    key: "coupon_issue",
    requires: ["ubid_coupon_template", "ubid_coupon_grant", "promotion"],
    why:
      "Issuing writes a grant against a template; the buyer is shown the code " +
      "that exists, not one that will be made later.",
  },
  {
    key: "referral_invite",
    requires: ["ubid_referral_code", "ubid_referral", "ubid_referral_qualification"],
    why:
      "Reward sizes live in the flag's own config and are paid through the " +
      "append-only ledger; what a referrer is shown is the qualification rows " +
      "that exist.",
  },
] as const

export const backingFor = (key: string): FlagBacking | null =>
  FLAG_BACKING.find((f) => f.key === key) ?? null

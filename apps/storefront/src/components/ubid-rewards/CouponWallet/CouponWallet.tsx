import { formatMinor } from "../money"
import type { WalletCoupon, WalletResponse } from "../types"

import { CouponCountdown } from "./CouponCountdown"

/**
 * The coupon wallet: active, expiring and used.
 *
 * 🔑 EVERY COUNTDOWN IS ANCHORED TO `server_now`. The route measures each
 * `seconds_remaining` against uBid's clock inside its own query, and passes both
 * that figure and the real `expires_at` through. This component hands both to
 * the countdown and computes no deadline of its own.
 *
 * 🔑 AN EMPTY WALLET IS A TRUE ANSWER. `walletFor` returns an empty wallet both
 * when the `coupon_wallet` flag is off and when the customer has won nothing,
 * deliberately — "a disabled surface must look like a quiet one". This component
 * does not try to tell those apart, because it cannot and should not: it renders
 * the honest empty state for both.
 *
 * Expiring coupons are listed in BOTH the expiring callout and the active list,
 * because they are still usable. Promoting them out of the active list would
 * make the wallet's own count of usable coupons wrong.
 */
export const CouponWallet = ({ wallet }: { wallet: WalletResponse }) => {
  const nothingAtAll =
    wallet.counts.active === 0 && wallet.counts.used === 0 && wallet.counts.expired === 0

  if (nothingAtAll) {
    return (
      <p
        className="rounded-sm border bg-component p-6 text-secondary"
        data-testid="wallet-empty"
      >
        You have no coupons yet. Any you win or are sent will appear here with the
        date they expire.
      </p>
    )
  }

  return (
    <div data-testid="coupon-wallet">
      {wallet.expiring.length > 0 ? (
        <section className="mb-8" data-testid="wallet-expiring">
          <h2 className="heading-sm mb-1 text-primary">Expiring soon</h2>
          <p className="label-md mb-4 text-secondary">
            Still usable. The time shown is uBid&apos;s, measured against each
            coupon&apos;s real expiry.
          </p>
          <ul className="grid gap-3">
            {wallet.expiring.map((c) => (
              <CouponRow key={`expiring-${c.grant_id}`} coupon={c} serverNow={wallet.server_now} />
            ))}
          </ul>
        </section>
      ) : null}

      <section className="mb-8" data-testid="wallet-active">
        <h2 className="heading-sm mb-1 text-primary">Active</h2>
        <p className="label-md mb-4 text-secondary">
          {wallet.counts.active === 0
            ? "Nothing you can use right now."
            : `${wallet.counts.active} coupon${wallet.counts.active === 1 ? "" : "s"} you can use at checkout.`}
        </p>
        {wallet.active.length > 0 ? (
          <ul className="grid gap-3">
            {wallet.active.map((c) => (
              <CouponRow key={`active-${c.grant_id}`} coupon={c} serverNow={wallet.server_now} />
            ))}
          </ul>
        ) : null}
      </section>

      {wallet.used.length > 0 ? (
        <section className="mb-8" data-testid="wallet-used">
          <h2 className="heading-sm mb-4 text-primary">Used</h2>
          <ul className="grid gap-3">
            {wallet.used.map((c) => (
              <CouponRow key={`used-${c.grant_id}`} coupon={c} serverNow={wallet.server_now} />
            ))}
          </ul>
        </section>
      ) : null}

      {wallet.expired.length > 0 ? (
        <section data-testid="wallet-expired">
          <h2 className="heading-sm mb-4 text-primary">Expired</h2>
          <ul className="grid gap-3">
            {wallet.expired.map((c) => (
              <CouponRow key={`expired-${c.grant_id}`} coupon={c} serverNow={wallet.server_now} />
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  )
}

/** What the coupon takes off, from the promotion's own figures. */
const discountLabel = (c: WalletCoupon): string => {
  if (c.discount_type === "PERCENT" && c.percent_bps !== null) {
    // Basis points, as stored. 1500 bps is 15%.
    return `${Number((c.percent_bps / 100).toFixed(2))}% off`
  }
  if (c.fixed_minor !== null) {
    return `${formatMinor(c.fixed_minor, c.currency_code)} off`
  }
  return "Discount"
}

const CouponRow = ({
  coupon,
  serverNow,
}: {
  coupon: WalletCoupon
  serverNow: string
}) => {
  const usable = coupon.status === "ACTIVE" || coupon.status === "EXPIRING"

  return (
    <li
      className="rounded-sm border bg-component p-5"
      data-testid="coupon-row"
      data-status={coupon.status}
      data-code={coupon.code}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="label-lg font-semibold text-primary">{discountLabel(coupon)}</p>
          <p className="label-md font-mono text-secondary">{coupon.code}</p>
          {coupon.min_spend_minor > 0 ? (
            <p className="label-sm mt-1 text-secondary">
              Needs a minimum spend of{" "}
              {formatMinor(coupon.min_spend_minor, coupon.currency_code)}.
            </p>
          ) : null}
        </div>

        <div className="shrink-0 text-right">
          {/* The countdown runs only on a coupon that can still be used. Timing
              down a dead coupon is theatre. */}
          {usable && coupon.expires_at !== null && coupon.seconds_remaining !== null ? (
            <CouponCountdown
              expiresAt={coupon.expires_at}
              serverNow={serverNow}
              secondsRemaining={coupon.seconds_remaining}
            />
          ) : (
            <span className="label-sm text-secondary">{statusLine(coupon)}</span>
          )}

          {usable && coupon.expires_at ? (
            <span className="label-sm block text-secondary">
              Expires {coupon.expires_at.slice(0, 10)}
            </span>
          ) : null}
        </div>
      </div>
    </li>
  )
}

/** One sentence for a coupon with no live countdown to show. */
const statusLine = (c: WalletCoupon): string => {
  switch (c.status) {
    case "USED":
      return c.redeemed_at ? `Used ${c.redeemed_at.slice(0, 10)}` : "Used"
    case "REVOKED":
      return "No longer valid"
    case "EXPIRED":
      return c.expires_at ? `Expired ${c.expires_at.slice(0, 10)}` : "Expired"
    default:
      // Active with no campaign end date: it genuinely has no deadline, so no
      // deadline is invented for it.
      return "No expiry"
  }
}

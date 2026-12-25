import { Metadata } from "next"

import { CouponWallet } from "@/components/ubid-rewards/CouponWallet/CouponWallet"
import { fetchWallet } from "@/components/ubid-rewards/fetch"
import {
  RewardsSignIn,
  RewardsUnavailable,
} from "@/components/ubid-rewards/RewardsNotice/RewardsNotice"

export const metadata: Metadata = {
  title: "Your coupons — uBid",
  description: "The coupons on your uBid account, with the real date each expires.",
}

/**
 * /rewards/wallet
 *
 * Consumes `GET /store/ubid/wallet`, which exists.
 *
 * 🔑 FLAG OFF IS AN EMPTY WALLET, BY DESIGN. `walletFor` returns the same empty
 * shape when the `coupon_wallet` flag is off as when the customer has won
 * nothing — the route's own comment calls that deliberate: "a disabled surface
 * must look like a quiet one". So this page has no `enabled` field to check and
 * does not pretend to have one. Flag off renders the honest empty state, and an
 * unreachable backend renders the unavailable notice.
 *
 * 🔑 Every countdown is anchored to the `server_now` this response carries.
 */
export default async function WalletPage() {
  const wallet = await fetchWallet()

  return (
    <main className="mx-auto w-full max-w-[900px] px-4 py-10 lg:px-8">
      <h1 className="heading-xl">Your coupons</h1>
      <p className="mt-3 max-w-[70ch] text-lg text-secondary">
        Every coupon on your account, with the real date it expires. The time
        remaining is uBid&apos;s own clock, not your device&apos;s.
      </p>

      <div className="mt-8">
        {wallet.state === "signed_out" ? (
          <RewardsSignIn what="your coupons" />
        ) : wallet.state === "unavailable" ? (
          <RewardsUnavailable
            title="Your coupons cannot be shown"
            body="We could not read your wallet just now. Nothing has been lost — try again in a moment."
          />
        ) : (
          <CouponWallet wallet={wallet.data} />
        )}
      </div>
    </main>
  )
}

import { Metadata } from "next"

import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"
import {
  fetchCheckin,
  fetchMissions,
  fetchWallet,
  fetchWheel,
} from "@/components/ubid-rewards/fetch"
import { RewardsSignIn } from "@/components/ubid-rewards/RewardsNotice/RewardsNotice"

export const metadata: Metadata = {
  title: "Rewards — uBid",
  description: "Your uBid streak, missions, spin and coupons.",
}

/**
 * /rewards — the hub.
 *
 * Reads all four surfaces and reports what each one actually says. A tile links
 * through only when its surface is live; otherwise it renders as plain text
 * saying it is not available, so the hub never sends anyone to a page that will
 * tell them there is nothing there.
 *
 * ⛔ EVERY FIGURE ON THIS PAGE CAME FROM A 200. There are no placeholder counts,
 * no "N people are spinning now", and no tile that claims a reward exists
 * because it would look better populated. With every flag off — which is the
 * default — this page renders four honest "not available" tiles and nothing else.
 */
export default async function RewardsPage() {
  const [wheel, checkin, missions, wallet] = await Promise.all([
    fetchWheel(),
    fetchCheckin(),
    fetchMissions(),
    fetchWallet(),
  ])

  // One 401 means the whole hub is an account page nobody is signed in to.
  const signedOut = [wheel, checkin, missions, wallet].every(
    (s) => s.state === "signed_out"
  )

  if (signedOut) {
    return (
      <main className="mx-auto w-full max-w-[900px] px-4 py-10 lg:px-8">
        <h1 className="heading-xl">Rewards</h1>
        <div className="mt-8">
          <RewardsSignIn what="your rewards" />
        </div>
      </main>
    )
  }

  const tiles: Tile[] = [
    {
      href: "/rewards/check-in",
      title: "Daily check-in",
      blurb: "Check in once a day to build a streak.",
      status:
        checkin.state === "ok" && checkin.data.enabled
          ? checkin.data.checked_in_today
            ? `Checked in today — day ${checkin.data.streak_day}`
            : checkin.data.streak_day > 0
              ? `${checkin.data.streak_day}-day streak, not yet checked in today`
              : "Not checked in today"
          : null,
    },
    {
      href: "/rewards/missions",
      title: "Missions",
      blurb: "Small things to do that pay credit.",
      status:
        missions.state === "ok" && missions.data.enabled
          ? (() => {
              const claimable = missions.data.missions.filter((m) => m.claimable).length
              return claimable > 0
                ? `${claimable} ready to claim`
                : `${missions.data.missions.length} mission${missions.data.missions.length === 1 ? "" : "s"}`
            })()
          : null,
    },
    {
      href: "/rewards/spin",
      title: "Spin the wheel",
      blurb: "One spin per account, with the odds published up front.",
      status:
        wheel.state === "ok" && wheel.data.enabled
          ? !wheel.data.signed_in
            ? "Sign in to spin"
            : wheel.data.can_spin && wheel.data.spin === null
              ? "A spin is available"
              : "Already spun"
          : null,
    },
    {
      href: "/rewards/wallet",
      title: "Your coupons",
      blurb: "Every coupon on your account and when it expires.",
      // The wallet has no `enabled` flag to read: off and empty are the same
      // answer by design, so the tile reports the count it was given.
      status:
        wallet.state === "ok"
          ? wallet.data.counts.active > 0
            ? `${wallet.data.counts.active} active${
                wallet.data.counts.expiring > 0
                  ? `, ${wallet.data.counts.expiring} expiring soon`
                  : ""
              }`
            : "No coupons yet"
          : null,
    },
  ]

  return (
    <main className="mx-auto w-full max-w-[1100px] px-4 py-10 lg:px-8">
      <h1 className="heading-xl">Rewards</h1>
      <p className="mt-3 max-w-[70ch] text-lg text-secondary">
        Everything uBid has given your account, and the few free things you can do
        to earn more. Nothing here needs a purchase.
      </p>

      <div className="mt-8 grid gap-3 sm:grid-cols-2">
        {tiles.map((tile) =>
          tile.status === null ? (
            <div
              key={tile.href}
              className="flex h-full flex-col gap-1 rounded-sm border bg-component p-5"
              data-testid="rewards-tile"
              data-available="false"
            >
              <span className="text-base font-medium text-primary">{tile.title}</span>
              <span className="text-sm text-secondary">{tile.blurb}</span>
              <span className="mt-2 text-sm text-secondary">Not available right now</span>
            </div>
          ) : (
            <LocalizedClientLink
              key={tile.href}
              href={tile.href}
              className="flex h-full flex-col gap-1 rounded-sm border bg-component p-5 transition-colors hover:bg-component-hover"
              data-testid="rewards-tile"
              data-available="true"
            >
              <span className="text-base font-medium text-primary">{tile.title}</span>
              <span className="text-sm text-secondary">{tile.blurb}</span>
              <span className="mt-2 text-sm font-medium text-action">{tile.status}</span>
            </LocalizedClientLink>
          )
        )}
      </div>
    </main>
  )
}

interface Tile {
  href: string
  title: string
  blurb: string
  /** Null means the surface is off, undeployed or unreachable: do not link it. */
  status: string | null
}

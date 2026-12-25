import { Metadata } from "next"

import { DailyCheckin } from "@/components/ubid-rewards/DailyCheckin/DailyCheckin"
import { fetchCheckin } from "@/components/ubid-rewards/fetch"
import {
  RewardsSignIn,
  RewardsUnavailable,
} from "@/components/ubid-rewards/RewardsNotice/RewardsNotice"

export const metadata: Metadata = {
  title: "Daily check-in — uBid",
  description: "Check in once a day to build a streak and earn uBid credit.",
}

/**
 * /rewards/check-in
 *
 * ⛔ NO `GET /store/ubid/checkin` AND NO `POST /store/ubid/checkin` EXIST YET.
 * `lib/ubid-engagement/checkin.ts` has `streakFor` (the streak and whether today
 * is claimed), `checkIn` (which derives the day from yesterday's row and pays
 * through the ledger) and `STREAK_REWARDS_MINOR` (the ladder) — but no route
 * serves any of it. Until one does, the fetch 404s, this page says the check-in
 * is not available, and nothing breaks.
 */
export default async function CheckinPage() {
  const checkin = await fetchCheckin()

  let body
  if (checkin.state === "signed_out") {
    body = <RewardsSignIn what="your streak" />
  } else if (checkin.state === "unavailable" || !checkin.data.enabled) {
    body = (
      <RewardsUnavailable
        title="Check-in is not available"
        body="There is nothing to check in for right now. Your streak is not affected — this is simply not running at the moment."
      />
    )
  } else {
    body = <DailyCheckin state={checkin.data} />
  }

  return (
    <main className="mx-auto w-full max-w-[900px] px-4 py-10 lg:px-8">
      <h1 className="heading-xl">Daily check-in</h1>
      <p className="mt-3 max-w-[70ch] text-lg text-secondary">
        Check in once a day, free, and the reward grows for seven days. Miss a day
        and the streak starts again at day one.
      </p>

      <div className="mt-8">{body}</div>
    </main>
  )
}

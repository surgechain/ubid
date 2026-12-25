import { Metadata } from "next"

import { fetchWheel } from "@/components/ubid-rewards/fetch"
import {
  RewardsSignIn,
  RewardsUnavailable,
} from "@/components/ubid-rewards/RewardsNotice/RewardsNotice"
import { SpinWheel } from "@/components/ubid-rewards/SpinWheel/SpinWheel"

export const metadata: Metadata = {
  title: "Spin the wheel — uBid",
  description:
    "One free spin per account, with the real odds published before you spin.",
}

/**
 * /rewards/spin
 *
 * Reads the wheel's state server-side and hands it to the component. Three
 * outcomes, and only three:
 *
 *   ok           the published odds and whether a spin is available
 *   signed_out   rewards are per account; a 401 says so
 *   unavailable  the flag is off, the route is not deployed, or uBid could not
 *                be reached — all of which mean "show nothing and say so"
 *
 * ⛔ THE UNAVAILABLE BRANCH IS THE DEFAULT TODAY. There is no
 * `GET /store/ubid/wheel` and no `POST /store/ubid/wheel/spin` in the API: the
 * engine in `lib/ubid-engagement/wheel.ts` is finished but nothing serves it. A
 * 404 lands here, the page says the wheel is not available, and nothing breaks.
 * It starts working the moment a route exists — no change needed in this file.
 */
export default async function SpinPage() {
  const wheel = await fetchWheel()

  // Resolved before the markup so each state is a plain, separately readable
  // branch rather than a nested ternary.
  let body
  if (wheel.state === "signed_out") {
    body = <RewardsSignIn what="your spin" />
  } else if (wheel.state === "unavailable" || !wheel.data.enabled) {
    body = (
      <RewardsUnavailable
        title="The wheel is not available"
        body="There is no spin to take right now. Nothing is missing from your account — this is simply not running at the moment."
      />
    )
  } else {
    body = <SpinWheel state={wheel.data} />
  }

  return (
    <main className="mx-auto w-full max-w-[900px] px-4 py-10 lg:px-8">
      <h1 className="heading-xl">Spin the wheel</h1>
      <p className="mt-3 max-w-[70ch] text-lg text-secondary">
        One spin per account, free. uBid publishes the odds for every outcome
        before you spin, and picks the result on its own servers.
      </p>

      <div className="mt-8">{body}</div>
    </main>
  )
}

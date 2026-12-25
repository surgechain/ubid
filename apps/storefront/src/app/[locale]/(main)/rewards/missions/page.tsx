import { Metadata } from "next"

import { fetchMissions } from "@/components/ubid-rewards/fetch"
import { MissionList } from "@/components/ubid-rewards/MissionList/MissionList"
import {
  RewardsSignIn,
  RewardsUnavailable,
} from "@/components/ubid-rewards/RewardsNotice/RewardsNotice"

export const metadata: Metadata = {
  title: "Missions — uBid",
  description: "Small things to do on uBid that pay credit, with real progress.",
}

/**
 * /rewards/missions
 *
 * Consumes `GET /store/ubid/missions`, which exists. Every number it renders —
 * progress, target, the day's cap, and `claimable` — is counted or decided by
 * the server at request time.
 *
 * 🔑 FLAG OFF RENDERS THE UNAVAILABLE NOTICE. The route answers 200 with
 * `enabled: false` and an empty list when the `missions` flag is off, which is
 * the same successful shape an account with nothing to do gets. This page checks
 * `enabled` explicitly rather than inferring anything from the empty list, so a
 * switched-off feature says it is switched off and a quiet account is told its
 * list is empty. Both render; neither breaks.
 */
export default async function MissionsPage() {
  const missions = await fetchMissions()

  let body
  if (missions.state === "signed_out") {
    body = <RewardsSignIn what="your missions" />
  } else if (missions.state === "unavailable" || !missions.data.enabled) {
    body = (
      <RewardsUnavailable
        title="Missions are not available"
        body="There are no missions running right now. Nothing you have already earned is affected."
      />
    )
  } else {
    body = (
      <MissionList
        missions={missions.data.missions}
        dailyCap={missions.data.daily_cap}
      />
    )
  }

  return (
    <main className="mx-auto w-full max-w-[900px] px-4 py-10 lg:px-8">
      <h1 className="heading-xl">Missions</h1>
      <p className="mt-3 max-w-[70ch] text-lg text-secondary">
        Small things to do on uBid that pay credit. Progress is counted by uBid
        from what actually happened on your account.
      </p>

      <div className="mt-8">{body}</div>
    </main>
  )
}

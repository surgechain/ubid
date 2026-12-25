"use client"

import { useState } from "react"
import { useRouter } from "next/navigation"

import { Button } from "@/components/atoms"

import { claimMissionAction } from "../actions"
import { formatMinor } from "../money"
import type { DailyCap, Mission } from "../types"

/**
 * Missions, with the server's progress and the server's idea of what is
 * claimable.
 *
 * ⛔ THE PROGRESS BAR IS NOT THIS COMPONENT'S OPINION. `progress_count` and
 * `target_count` are counted from real rows at request time by
 * `missionProgressFor`. Nothing here increments a counter when the buyer does
 * something, because a storefront that renders its own progress will disagree
 * with the endpoint that pays — and the endpoint is the one that pays.
 *
 * ⛔ `claimable` IS A DECISION, NOT A HINT. The button is enabled when the
 * server says claimable and at no other time: not when `progress >= target`
 * looks true locally, not when a mission "should" be done. The server factors in
 * the daily cap and whether the evidence could be read at all, and a mission
 * whose evidence could not be read must not offer a button that will 409.
 */
export const MissionList = ({
  missions,
  dailyCap,
}: {
  missions: Mission[]
  dailyCap: DailyCap | null
}) => {
  const router = useRouter()
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  /** Keyed by `mission_key:period_key` so yesterday's claim cannot mask today's. */
  const [claimedNow, setClaimedNow] = useState<Record<string, string>>({})

  const claim = async (mission: Mission) => {
    const id = `${mission.key}:${mission.period_key}`
    setBusyKey(mission.key)
    setErrors((prev) => ({ ...prev, [mission.key]: "" }))

    const res = await claimMissionAction(mission.key)
    setBusyKey(null)

    if (!res.ok) {
      // The API words its own refusals — "not finished yet", "today's reward
      // limit". Those sentences go straight through.
      setErrors((prev) => ({ ...prev, [mission.key]: res.error }))
      router.refresh()
      return
    }

    setClaimedNow((prev) => ({
      ...prev,
      [id]: res.data.already_claimed
        ? "Already claimed. Nothing was paid twice."
        : `${formatMinor(res.data.reward_minor, res.data.currency_code)} added to your uBid credit.`,
    }))
    // The cap moved and this mission is now claimed. Re-read rather than guess.
    router.refresh()
  }

  if (!missions.length) {
    return (
      <p
        className="rounded-sm border bg-component p-6 text-secondary"
        data-testid="missions-empty"
      >
        There are no missions for your account right now.
      </p>
    )
  }

  return (
    <div data-testid="mission-list">
      {dailyCap ? <CapNotice cap={dailyCap} /> : null}

      <ul className="grid gap-3">
        {missions.map((mission) => {
          const id = `${mission.key}:${mission.period_key}`
          const justClaimed = claimedNow[id]
          const error = errors[mission.key]
          const isBusy = busyKey === mission.key
          const pct =
            mission.target_count > 0
              ? Math.min(100, (mission.progress_count / mission.target_count) * 100)
              : 0

          return (
            <li
              key={id}
              className="rounded-sm border bg-component p-5"
              data-testid="mission-row"
              data-mission-key={mission.key}
              data-claimable={mission.claimable ? "true" : "false"}
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="label-lg font-semibold text-primary">{mission.title}</h3>
                  <p className="label-sm text-secondary">
                    {mission.period === "DAY" ? "Resets daily" : "One time"} &middot; pays{" "}
                    {formatMinor(mission.reward_minor, mission.currency_code)}
                  </p>
                </div>

                <div className="shrink-0">
                  {mission.claimed || justClaimed ? (
                    <span className="label-md text-accent" data-testid="mission-claimed">
                      Claimed
                    </span>
                  ) : mission.claimable ? (
                    <Button
                      onClick={() => claim(mission)}
                      loading={isBusy}
                      disabled={isBusy}
                      className="uppercase"
                      data-testid="mission-claim"
                    >
                      Claim
                    </Button>
                  ) : (
                    /* Not claimable: say which, rather than offering a button
                       the server will refuse. */
                    <span className="label-md text-secondary" data-testid="mission-locked">
                      {mission.complete ? "Not claimable yet" : "In progress"}
                    </span>
                  )}
                </div>
              </div>

              {/* The count IS the progress. The bar is a drawing of it. */}
              <div className="mt-4">
                <div className="label-sm mb-1 flex justify-between text-secondary">
                  <span>
                    {mission.progress_count} of {mission.target_count}
                  </span>
                  <span className="tabular-nums">{Math.round(pct)}%</span>
                </div>
                <div
                  className="h-2 w-full overflow-hidden rounded-full bg-secondary"
                  role="progressbar"
                  aria-valuenow={mission.progress_count}
                  aria-valuemin={0}
                  aria-valuemax={mission.target_count}
                  aria-label={`${mission.title} progress`}
                >
                  <div
                    className="h-full rounded-full bg-action"
                    style={{ width: `${pct}%` }}
                  />
                </div>
              </div>

              {justClaimed ? (
                <p className="label-sm mt-3 text-accent" aria-live="polite">
                  {justClaimed}
                </p>
              ) : null}
              {error ? (
                <p className="label-sm mt-3 text-negative" role="alert" data-testid="mission-error">
                  {error}
                </p>
              ) : null}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

/**
 * Today's reward cap, stated before anyone claims.
 *
 * A cap that only announces itself by refusing a claim reads as a bug. The
 * figures are the server's own `dailyCapState`.
 */
const CapNotice = ({ cap }: { cap: DailyCap }) => (
  <p
    className="label-md mb-4 rounded-sm border bg-component p-4 text-secondary"
    data-testid="missions-cap"
  >
    {cap.remaining_minor > 0 ? (
      <>
        You can still earn{" "}
        <span className="font-semibold text-primary">
          {formatMinor(cap.remaining_minor, cap.currency_code)}
        </span>{" "}
        from missions today, out of {formatMinor(cap.cap_minor, cap.currency_code)}.
      </>
    ) : (
      <>
        You have reached today&apos;s mission limit of{" "}
        {formatMinor(cap.cap_minor, cap.currency_code)}. Missions you finish now can
        be claimed tomorrow.
      </>
    )}
  </p>
)

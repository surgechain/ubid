"use client"

import { useState } from "react"
import { useRouter } from "next/navigation"

import { Button } from "@/components/atoms"

import { checkInAction } from "../actions"
import { formatMinor } from "../money"
import type { CheckinState } from "../types"

/**
 * The daily check-in: the streak, today's reward, and whether today is claimed.
 *
 * ⛔ THE STREAK DAY IS THE SERVER'S. `streakFor` reads the record and
 * `checkIn` derives the next day from YESTERDAY's row — this component never
 * computes a day, never increments one locally, and never adds a day
 * optimistically while the POST is in flight. A client-computed streak day is
 * just a request to be paid day 7 every time.
 *
 * 🔑 "TODAY" IS UBID'S CALENDAR DAY, NOT THE DEVICE'S. `day_key` is a Philippine
 * date decided on the server, so a phone in another timezone (or one with a
 * wrong clock) cannot make a claimed day look unclaimed. The date is shown so
 * the buyer can see which day they are being told about.
 *
 * 🔑 The ladder is `STREAK_REWARDS_MINOR` as the server sends it. The amounts
 * are not hardcoded here, so changing a reward does not need this file changed —
 * and cannot leave this file advertising a figure the ledger will not pay.
 */
export const DailyCheckin = ({ state }: { state: CheckinState }) => {
  const router = useRouter()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Only ever set from a 200. Until then the screen keeps showing the server's
  // last word on the streak.
  const [claimed, setClaimed] = useState(state.checked_in_today)
  const [claimedDay, setClaimedDay] = useState<number | null>(
    state.checked_in_today ? state.streak_day : null
  )

  const checkIn = async () => {
    setBusy(true)
    setError(null)
    const res = await checkInAction()
    setBusy(false)

    if (!res.ok) {
      setError(res.error)
      return
    }

    setClaimed(true)
    setClaimedDay(res.data.streak_day)
    router.refresh()
  }

  /**
   * The day being described. When today is claimed the server's `streak_day` IS
   * today's day; when it is not, `streak_day` is the streak as it stands (0 if
   * the chain is broken) and the server has not yet ruled on today — so nothing
   * here names a day number for an unclaimed today. Guessing `streak_day + 1`
   * would be this component deciding the reward, which is the one thing it must
   * not do.
   */
  const dayShown = claimedDay ?? state.streak_day

  return (
    <div data-testid="daily-checkin">
      <div className="rounded-sm border bg-component p-6">
        <p className="label-sm mb-2 font-semibold uppercase tracking-[0.18em] text-accent">
          {state.day_key}
        </p>

        {claimed ? (
          <>
            <h2 className="heading-md mb-2 text-primary" data-testid="checkin-streak">
              Day {dayShown} of your streak
            </h2>
            <p className="label-md max-w-[62ch] text-secondary">
              You have checked in today.{" "}
              {state.today_reward_minor > 0
                ? `${formatMinor(state.today_reward_minor, state.currency_code)} was added to your uBid credit.`
                : "Nothing was credited for today."}{" "}
              Come back tomorrow to keep the streak going.
            </p>
          </>
        ) : (
          <>
            <h2 className="heading-md mb-2 text-primary" data-testid="checkin-streak">
              {state.streak_day > 0
                ? `You are ${state.streak_day} day${state.streak_day === 1 ? "" : "s"} in`
                : "Start a streak"}
            </h2>
            <p className="label-md mb-5 max-w-[62ch] text-secondary">
              {state.today_reward_minor > 0 ? (
                <>
                  Checking in today pays{" "}
                  <span className="font-semibold text-primary">
                    {formatMinor(state.today_reward_minor, state.currency_code)}
                  </span>
                  . Miss a day and the streak starts again at day one.
                </>
              ) : (
                <>Check in to continue your streak. Miss a day and it starts again at day one.</>
              )}
            </p>

            <Button
              onClick={checkIn}
              loading={busy}
              disabled={busy}
              size="large"
              className="uppercase"
              data-testid="checkin-claim"
            >
              Check in
            </Button>
          </>
        )}

        {error ? (
          <p className="label-md mt-4 text-negative" data-testid="checkin-error" role="alert">
            {error}
          </p>
        ) : null}
      </div>

      <StreakLadder
        ladder={state.ladder_minor}
        currency={state.currency_code}
        /* Highlight only a day the server has confirmed. An unclaimed today
           highlights nothing, because no day has been awarded for it yet. */
        currentDay={claimed ? dayShown : null}
        completedThrough={claimed ? dayShown : state.streak_day}
      />
    </div>
  )
}

/**
 * The reward ladder, days 1 to 7, exactly as the server sent it.
 *
 * `completedThrough` shades the days already earned in this run. It is the
 * server's streak figure, so a broken streak shows an empty ladder rather than
 * pretending progress survived the gap.
 */
const StreakLadder = ({
  ladder,
  currency,
  currentDay,
  completedThrough,
}: {
  ladder: number[]
  currency: string
  currentDay: number | null
  completedThrough: number
}) => {
  if (!ladder.length) return null

  return (
    <section className="mt-8" data-testid="checkin-ladder">
      <h2 className="heading-sm mb-1 text-primary">How the streak pays</h2>
      <p className="label-md mb-4 max-w-[70ch] text-secondary">
        One check-in per day, free. Day seven is the top of the ladder and every
        day after it pays the same. A missed day resets you to day one.
      </p>

      <ol className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
        {ladder.map((reward_minor, index) => {
          const day = index + 1
          const done = day <= completedThrough
          const isToday = currentDay === day
          return (
            <li
              key={day}
              className={`rounded-sm border p-3 ${
                isToday ? "border-accent bg-accent-secondary" : "bg-component"
              }`}
              data-testid="checkin-ladder-day"
              data-day={day}
              data-earned={done ? "true" : "false"}
            >
              <span className="label-sm block text-secondary">Day {day}</span>
              <span className="label-md block font-semibold tabular-nums text-primary">
                {formatMinor(reward_minor, currency)}
              </span>
              {done ? (
                <span className="label-sm block text-accent">Earned</span>
              ) : null}
            </li>
          )
        })}
      </ol>
    </section>
  )
}

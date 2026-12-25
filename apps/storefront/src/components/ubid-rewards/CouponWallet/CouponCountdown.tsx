"use client"

import { useEffect, useRef, useState } from "react"

/**
 * The countdown on a coupon.
 *
 * ⛔ IT COUNTS TOWARD A SERVER-SUPPLIED INSTANT, AND IT DOES NOT RESTART ON
 * RELOAD. The target is `expires_at` — the promotion campaign's real `ends_at`,
 * the same row Medusa checks when a cart applies the code. It is an absolute
 * moment, not a duration, so reloading the page recomputes the same deadline and
 * the number keeps falling. There is no stored "48 hours" anywhere; a stored
 * duration is how a timer keeps running after the thing it counts toward has
 * died, and it is also exactly what a fabricated countdown looks like.
 *
 * 🔑 THE DEVICE CLOCK IS CORRECTED AGAINST UBID'S. The wallet route returns
 * `server_now` and the first render uses the server's own `seconds_remaining`
 * measured against it. On mount we take the offset between the two clocks once
 * and subtract it from every later reading, so a phone two days fast cannot make
 * a live coupon look expired, or an expired one look alive.
 *
 * The first render is the server's figure exactly, which also means server and
 * client markup agree and nothing hydrates into a different number.
 */
export const CouponCountdown = ({
  expiresAt,
  serverNow,
  secondsRemaining,
}: {
  /** The campaign's real `ends_at`, ISO. */
  expiresAt: string
  /** uBid's clock at the moment the list was read, ISO. */
  serverNow: string
  /** The server's own measurement of the two, in seconds. */
  secondsRemaining: number
}) => {
  const [seconds, setSeconds] = useState(secondsRemaining)
  /** serverNow - clientNow, in ms. Taken once, on mount. */
  const skewMs = useRef(0)

  useEffect(() => {
    const expiry = new Date(expiresAt).getTime()
    const server = new Date(serverNow).getTime()
    if (!Number.isFinite(expiry) || !Number.isFinite(server)) return

    skewMs.current = server - Date.now()

    const tick = () => {
      // Device clock, corrected onto uBid's. Clamped at zero so an expired
      // coupon counts down to nothing rather than upward.
      const remaining = Math.floor((expiry - (Date.now() + skewMs.current)) / 1000)
      setSeconds(Math.max(0, remaining))
    }

    tick()
    const id = window.setInterval(tick, 1000)
    return () => window.clearInterval(id)
  }, [expiresAt, serverNow])

  return (
    <span
      className="label-sm tabular-nums text-secondary"
      data-testid="coupon-countdown"
      data-expires-at={expiresAt}
    >
      {seconds <= 0 ? "Expired" : `${formatRemaining(seconds)} left`}
    </span>
  )
}

/** Coarse above a day, exact below an hour — the precision people act on. */
const formatRemaining = (total: number): string => {
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60

  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, "0")}s`
  return `${seconds}s`
}

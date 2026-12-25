"use client"

import { useEffect, useRef, useState } from "react"

/**
 * A flash-deal countdown, rendering the server's own `ends_at`.
 *
 * ⛔ THE RULE THIS COMPONENT EXISTS FOR: a countdown must never restart, and it
 * must never be computed from the device clock.
 *
 * How both are kept:
 *
 *  1. THE STARTING NUMBER IS THE SERVER'S. The remaining time is `remaining_ms`
 *     as measured by the API against the `server_now` it returned beside
 *     `ends_at` — or, if that field is absent, `ends_at - server_now`, which is
 *     the difference of two instants the server stated. `Date.now()` appears
 *     nowhere in this file, so a device whose clock is a day fast still shows
 *     uBid's remaining time.
 *
 *  2. THE TICK IS MONOTONIC. Elapsed time comes from `performance.now()`, a
 *     monotonic counter of milliseconds since page load. It cannot be moved by
 *     the system clock, a timezone change or an NTP correction, and each tick
 *     recomputes from the baseline rather than subtracting 1000 from the last
 *     value, so the display cannot drift.
 *
 *  3. ZERO IS FINAL. On reaching zero the interval is cleared and the component
 *     renders "Deal ended". Remaining time is derived by subtraction from a
 *     fixed baseline, so it is monotonically decreasing by construction: there
 *     is no path that rolls it over, re-animates it or starts it again. A new
 *     `ends_at` or a fresher `server_now` from the server re-seeds it — that is
 *     the server correcting the clock, and since server time only advances the
 *     seeded value can only be smaller.
 *
 * The first paint is the server-rendered value, identical on both sides of
 * hydration because it is arithmetic on the props.
 */
export interface DealCountdownProps {
  /** The deal's own end time, ISO, from the API. */
  endsAt: string
  /** The instant the API measured `remainingMs` against. NOT the device clock. */
  serverNow: string
  /** The server's verdict. An ended deal renders "Deal ended", never a timer. */
  ended?: boolean
  /** Server-computed and never negative. Preferred over `endsAt - serverNow`. */
  remainingMs?: number | null
  /** `card` is a chip under a product card; `page` a larger line for a deal page. */
  variant?: "card" | "page"
  /** Text before the time on the `page` variant. */
  label?: string
  className?: string
}

/**
 * The remaining milliseconds, from server values only.
 *
 * `null` means there is nothing renderable — an unparseable instant is not an
 * excuse to fall back to the browser's clock, it is a reason to show nothing.
 */
export const serverRemainingMs = (p: {
  endsAt: string
  serverNow: string
  ended?: boolean
  remainingMs?: number | null
}): number | null => {
  const ends = Date.parse(p.endsAt)
  if (!Number.isFinite(ends)) return null
  if (p.ended) return 0
  if (typeof p.remainingMs === "number" && Number.isFinite(p.remainingMs)) {
    return Math.max(0, p.remainingMs)
  }
  const stated = Date.parse(p.serverNow)
  if (!Number.isFinite(stated)) return null
  return Math.max(0, ends - stated)
}

/** `2d 04h 11m`, `04:11:09`, `11:09`. Ceiling, so 00:00 only ever means ended. */
export const formatRemaining = (ms: number): string => {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const d = Math.floor(total / 86400)
  const h = Math.floor((total % 86400) / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const pad = (n: number) => String(n).padStart(2, "0")
  if (d > 0) return `${d}d ${pad(h)}h ${pad(m)}m`
  if (h > 0) return `${pad(h)}:${pad(m)}:${pad(s)}`
  return `${pad(m)}:${pad(s)}`
}

export const DealCountdown = ({
  endsAt,
  serverNow,
  ended = false,
  remainingMs = null,
  variant = "card",
  label = "Ends in",
  className = "",
}: DealCountdownProps) => {
  const seed = serverRemainingMs({ endsAt, serverNow, ended, remainingMs })
  const [remaining, setRemaining] = useState<number | null>(seed)
  // Guards the one-way door: once this run has hit zero it stays at zero.
  const finished = useRef(false)

  useEffect(() => {
    finished.current = false
    if (seed === null) {
      setRemaining(null)
      return
    }
    if (seed <= 0) {
      finished.current = true
      setRemaining(0)
      return
    }
    setRemaining(seed)

    // Monotonic baseline. Not the wall clock, and not re-read per tick.
    const base = performance.now()
    const id = window.setInterval(() => {
      if (finished.current) return
      const left = seed - (performance.now() - base)
      if (left <= 0) {
        finished.current = true
        setRemaining(0)
        window.clearInterval(id)
        return
      }
      setRemaining(left)
    }, 1000)

    return () => window.clearInterval(id)
    // `seed` is arithmetic on the props: it changes only when the server states
    // a new end time or a fresher instant.
  }, [seed])

  // No parseable end time means no countdown. Nothing is guessed in its place.
  if (remaining === null) return null

  const over = remaining <= 0

  if (variant === "page") {
    return (
      <p
        className={`flex flex-wrap items-baseline gap-x-2 ${className}`}
        data-testid="ubid-deal-countdown"
        data-ended={over ? "true" : "false"}
      >
        {over ? (
          <span className="text-base font-semibold text-secondary">Deal ended</span>
        ) : (
          <>
            <span className="text-sm text-secondary">{label}</span>
            <time
              dateTime={endsAt}
              role="timer"
              aria-live="off"
              className="text-xl font-bold tabular-nums tracking-tight text-warning"
            >
              {formatRemaining(remaining)}
            </time>
          </>
        )}
      </p>
    )
  }

  return (
    <span
      className={`inline-flex items-baseline gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ${
        over ? "bg-secondary text-secondary" : "bg-warning-secondary text-warning"
      } ${className}`}
      data-testid="ubid-deal-countdown"
      data-ended={over ? "true" : "false"}
    >
      {over ? (
        "Deal ended"
      ) : (
        <>
          <span className="font-medium">{label}</span>
          <time dateTime={endsAt} role="timer" aria-live="off" className="tabular-nums">
            {formatRemaining(remaining)}
          </time>
        </>
      )}
    </span>
  )
}

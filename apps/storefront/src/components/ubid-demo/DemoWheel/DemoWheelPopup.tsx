"use client"

import { useCallback, useEffect, useRef, useState } from "react"

import { Button } from "@/components/atoms"
import { CloseIcon } from "@/icons"

import {
  POPUP_STORAGE_KEY,
  manilaDay,
  overrideFrom,
  shouldOpen,
} from "./popup-gate"

/**
 * The demo wheel's popup shell: dialog chrome only, no wheel.
 *
 * 🔑 PURPOSE-BUILT, NOT THE SHARED `Modal`. The shared molecule has no
 * `role="dialog"`, no `aria-modal`, no Escape handler and no focus trap, and
 * its close control is a bare `<div>` that the keyboard cannot reach. Teaching
 * it those things would change every checkout and address dialog that uses it,
 * which is not this ticket. So the demo keeps its own shell and leaves the
 * shared one alone. Its own shortcomings are on FIX_BEFORE_LAUNCH.md.
 *
 * ⛔ THE DEMO LABEL IS NOT DISMISSIBLE. It sits in the dialog's header, outside
 * the wheel, so it is on screen at every stage — before the spin, during it and
 * on the result. A popup that pays nothing must never be readable as one that
 * pays something, at any frame of the animation.
 */
export const DemoWheelPopup = ({
  children,
  openAfterMs = 1200,
}: {
  children: React.ReactNode
  openAfterMs?: number
}) => {
  const [open, setOpen] = useState(false)
  const dialogRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const restoreFocusTo = useRef<Element | null>(null)

  const close = useCallback(() => {
    setOpen(false)
    // Record the day only once it has actually been seen, not when the timer is
    // armed: a visitor who leaves before it opens has not been shown it.
    try {
      if (overrideFrom(window.location.search) !== "force") {
        window.localStorage.setItem(POPUP_STORAGE_KEY, manilaDay(Date.now()))
      }
    } catch {
      // A browser with storage blocked still gets the popup; it will simply see
      // it again tomorrow. Failing to remember is not a reason to fail to show.
    }
    if (restoreFocusTo.current instanceof HTMLElement) {
      restoreFocusTo.current.focus()
    }
  }, [])

  useEffect(() => {
    let stored: string | null = null
    try {
      stored = window.localStorage.getItem(POPUP_STORAGE_KEY)
    } catch {
      stored = null
    }

    const override = overrideFrom(window.location.search)

    if (!shouldOpen(Date.now(), stored, override)) {
      return
    }

    const timer = window.setTimeout(() => {
      restoreFocusTo.current = document.activeElement
      setOpen(true)
    }, openAfterMs)

    return () => window.clearTimeout(timer)
  }, [openAfterMs])

  useEffect(() => {
    if (!open) {
      return
    }

    closeRef.current?.focus()

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        close()
        return
      }

      if (event.key !== "Tab") {
        return
      }

      // Keep Tab inside the dialog. Without this the next Tab lands on the page
      // behind an open modal, which a screen reader reads as the page having
      // moved on while the dialog is still covering it.
      const focusable = dialogRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
      )
      if (!focusable || focusable.length === 0) {
        return
      }

      const first = focusable[0]
      const last = focusable[focusable.length - 1]

      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }

    document.addEventListener("keydown", onKeyDown)
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = "hidden"

    return () => {
      document.removeEventListener("keydown", onKeyDown)
      document.body.style.overflow = previousOverflow
    }
  }, [open, close])

  if (!open) {
    return null
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-stretch justify-center md:items-center md:p-4"
      data-testid="demo-wheel-popup"
    >
      {/* Dimmed page, then a dark warm room for the wheel to sit in. The page
          behind must still read as the page behind: it is dimmed, not hidden. */}
      <div
        className="absolute inset-0"
        onClick={close}
        aria-hidden="true"
        style={{
          background:
            "radial-gradient(70% 50% at 50% 38%, rgba(74,36,0,0.94) 0%, rgba(26,12,2,0.96) 55%, rgba(10,6,2,0.97) 100%)",
          backdropFilter: "blur(3px)",
        }}
      />

      {/* ⛔ BOUNDED HEIGHT, SCROLLING BODY. Body scroll is locked while this is
          open, so anything taller than the viewport would be unreachable rather
          than merely off screen: at 390 px the result plus the bonus offer is
          about 1700 px tall, and "No thanks" fell off the bottom with no way to
          get to it. Header and footer stay put, so the demo ribbon is on screen
          at every scroll position. */}
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="ubid-demo-wheel-popup-title"
        className="relative z-10 flex h-full w-full max-w-[420px] flex-col md:h-auto md:max-h-[92dvh] md:rounded-lg"
      >
        <div className="flex shrink-0 items-start justify-between gap-4 px-5 pb-3 pt-5">
          <div className="min-w-0">
            <h2
              id="ubid-demo-wheel-popup-title"
              className="heading-md text-white"
            >
              Spin the Welcome Wheel
            </h2>
            {/* The ribbon. Pinned in the header, outside the scrolling body, so
                it cannot be scrolled away from at any stage of either wheel. */}
            <p
              className="label-sm mt-2 inline-block rounded-full px-3 py-1 font-semibold uppercase tracking-[0.12em] text-white"
              style={{ background: "rgb(var(--red-600))" }}
              data-testid="demo-wheel-ribbon"
            >
              Demo only — no credit paid
            </p>
          </div>
          <button
            ref={closeRef}
            type="button"
            onClick={close}
            aria-label="Close"
            className="shrink-0 rounded-full bg-white/10 p-2 text-white hover:bg-white/20"
            data-testid="demo-wheel-popup-close"
          >
            <CloseIcon size={20} />
          </button>
        </div>

        {/* `m-auto` on the inner block centres short content without
            breaking scrolling when it is tall — `justify-center` on the
            scroller would clip the top instead. */}
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 pb-2 pt-1">
          <div className="m-auto w-full">{children}</div>
        </div>

        <div className="shrink-0 px-5 pb-5 pt-3">
          {/* ⚠️ "Close", not "No thanks". The bonus offer has its own
              "No thanks" that declines the second wheel; two buttons with the
              same words doing different things is a trap. */}
          <Button
            variant="tonal"
            className="w-full border border-white/25 bg-white/10 text-white hover:bg-white/20"
            onClick={close}
          >
            Close
          </Button>
        </div>
      </div>
    </div>
  )
}

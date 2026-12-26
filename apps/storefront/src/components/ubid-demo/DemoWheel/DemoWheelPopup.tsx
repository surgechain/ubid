"use client"

import { useCallback, useEffect, useRef, useState } from "react"

import { Button } from "@/components/atoms"
import { CloseIcon } from "@/icons"

import { POPUP_STORAGE_KEY, manilaDay, shouldOpen } from "./popup-gate"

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
      window.localStorage.setItem(POPUP_STORAGE_KEY, manilaDay(Date.now()))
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

    if (!shouldOpen(Date.now(), stored)) {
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
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      data-testid="demo-wheel-popup"
    >
      <div
        className="absolute inset-0 bg-tertiary/60 backdrop-blur-sm"
        onClick={close}
        aria-hidden="true"
      />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="ubid-demo-wheel-popup-title"
        /* ⛔ BOUNDED HEIGHT, SCROLLING BODY. Body scroll is locked while this
           is open, so anything taller than the viewport would be unreachable
           rather than merely off screen: at 390 px the result plus the bonus
           offer is about 1700 px tall, and "No thanks" fell off the bottom
           with no way to get to it. The header and footer stay put so the
           demo label is on screen at every scroll position. */
        className="relative z-10 flex max-h-[92dvh] w-full max-w-[420px] flex-col overflow-hidden rounded-sm bg-primary shadow-lg md:max-w-[760px]"
      >
        <div className="flex shrink-0 items-start justify-between gap-4 border-b px-4 py-3">
          <div>
            <h2
              id="ubid-demo-wheel-popup-title"
              className="heading-sm uppercase text-primary"
            >
              Spin the welcome wheel
            </h2>
            <p className="label-sm font-semibold uppercase text-negative">
              Demo only — no credit paid
            </p>
          </div>
          <button
            ref={closeRef}
            type="button"
            onClick={close}
            aria-label="Close"
            className="shrink-0 rounded-sm p-1 text-secondary hover:text-primary"
            data-testid="demo-wheel-popup-close"
          >
            <CloseIcon size={20} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-5">{children}</div>

        <div className="shrink-0 border-t px-4 py-3">
          <Button variant="tonal" className="w-full" onClick={close}>
            No thanks
          </Button>
        </div>
      </div>
    </div>
  )
}

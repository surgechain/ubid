"use client"

import { useCallback, useEffect, useRef, useState } from "react"

/**
 * Merchandising rail.
 *
 * A native `overflow-x: auto` container leaves a browser scrollbar sitting under
 * the products, which reads as a component demo rather than a shopfront. This
 * keeps the scroller (so touch, trackpad and keyboard all still work, and no
 * layout is faked) but hides the bar and drives it with page arrows.
 *
 * Arrows disappear at each end rather than sitting disabled, and the whole thing
 * degrades to a plain scroller if JavaScript never runs.
 */
export const Carousel = ({
  children,
  ariaLabel,
  className = "",
}: {
  children: React.ReactNode
  ariaLabel: string
  className?: string
}) => {
  const ref = useRef<HTMLDivElement>(null)
  const [atStart, setAtStart] = useState(true)
  const [atEnd, setAtEnd] = useState(true)

  const measure = useCallback(() => {
    const el = ref.current
    if (!el) return
    const max = el.scrollWidth - el.clientWidth
    setAtStart(el.scrollLeft <= 2)
    setAtEnd(el.scrollLeft >= max - 2)
  }, [])

  useEffect(() => {
    const el = ref.current
    if (!el) return
    measure()
    el.addEventListener("scroll", measure, { passive: true })
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => {
      el.removeEventListener("scroll", measure)
      ro.disconnect()
    }
  }, [measure])

  const page = (direction: 1 | -1) => {
    const el = ref.current
    if (!el) return
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches
    el.scrollBy({
      left: direction * el.clientWidth * 0.85,
      behavior: reduced ? "auto" : "smooth",
    })
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowRight") { e.preventDefault(); page(1) }
    if (e.key === "ArrowLeft") { e.preventDefault(); page(-1) }
  }

  const Arrow = ({ dir }: { dir: 1 | -1 }) => (
    <button
      type="button"
      onClick={() => page(dir)}
      aria-label={dir === 1 ? `Next in ${ariaLabel}` : `Previous in ${ariaLabel}`}
      className={`absolute top-1/2 z-10 hidden h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full border border-primary bg-component shadow-md transition-opacity hover:bg-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action lg:flex ${
        dir === 1 ? "-right-3" : "-left-3"
      }`}
    >
      <svg viewBox="0 0 24 24" className="h-5 w-5 fill-none stroke-current stroke-2 text-primary" strokeLinecap="round" strokeLinejoin="round">
        <path d={dir === 1 ? "M9 6l6 6-6 6" : "M15 6l-6 6 6 6"} />
      </svg>
    </button>
  )

  return (
    <div className="relative">
      <div
        ref={ref}
        role="group"
        aria-label={ariaLabel}
        tabIndex={0}
        onKeyDown={onKeyDown}
        className={`no-scrollbar flex snap-x snap-mandatory overflow-x-auto scroll-smooth focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action ${className}`}
      >
        {children}
      </div>
      {!atStart ? <Arrow dir={-1} /> : null}
      {!atEnd ? <Arrow dir={1} /> : null}
    </div>
  )
}

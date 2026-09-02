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
 * `arrows="inset"` floats the control over the last card instead of sitting in
 * the gutter — used by the social section, where the imagery runs full-bleed.
 * `dots` adds pagination underneath for the same reason.
 */
export const Carousel = ({
  children,
  ariaLabel,
  className = "",
  arrows = "outside",
  dots = false,
}: {
  children: React.ReactNode
  ariaLabel: string
  className?: string
  arrows?: "outside" | "inset"
  dots?: boolean
}) => {
  const ref = useRef<HTMLDivElement>(null)
  const [atStart, setAtStart] = useState(true)
  const [atEnd, setAtEnd] = useState(true)
  const [pages, setPages] = useState(1)
  const [page, setPage] = useState(0)

  const measure = useCallback(() => {
    const el = ref.current
    if (!el) return
    const max = el.scrollWidth - el.clientWidth
    setAtStart(el.scrollLeft <= 2)
    setAtEnd(el.scrollLeft >= max - 2)
    const w = Math.max(el.clientWidth, 1)
    setPages(Math.max(Math.ceil(el.scrollWidth / w), 1))
    setPage(Math.round(el.scrollLeft / w))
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

  const scrollBy = (direction: 1 | -1) => {
    const el = ref.current
    if (!el) return
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches
    el.scrollBy({
      left: direction * el.clientWidth * 0.85,
      behavior: reduced ? "auto" : "smooth",
    })
  }

  const goToPage = (i: number) => {
    const el = ref.current
    if (!el) return
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches
    el.scrollTo({ left: i * el.clientWidth, behavior: reduced ? "auto" : "smooth" })
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowRight") { e.preventDefault(); scrollBy(1) }
    if (e.key === "ArrowLeft") { e.preventDefault(); scrollBy(-1) }
  }

  const inset = arrows === "inset"
  const Arrow = ({ dir }: { dir: 1 | -1 }) => (
    <button
      type="button"
      onClick={() => scrollBy(dir)}
      aria-label={dir === 1 ? `Next in ${ariaLabel}` : `Previous in ${ariaLabel}`}
      className={`absolute top-1/2 z-20 hidden h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full shadow-lg transition-opacity focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action lg:flex ${
        inset ? "bg-white/95 hover:bg-white" : "border border-primary bg-component hover:bg-secondary"
      } ${dir === 1 ? (inset ? "right-4" : "-right-3") : inset ? "left-4" : "-left-3"}`}
    >
      <svg viewBox="0 0 24 24" className="h-5 w-5 fill-none stroke-current stroke-2 text-primary" strokeLinecap="round" strokeLinejoin="round">
        <path d={dir === 1 ? "M9 6l6 6-6 6" : "M15 6l-6 6 6 6"} />
      </svg>
    </button>
  )

  return (
    <div>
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

      {dots && pages > 1 ? (
        <div className="mt-4 flex items-center justify-center gap-2">
          {Array.from({ length: pages }).map((_, i) => (
            <button
              key={i}
              type="button"
              onClick={() => goToPage(i)}
              aria-label={`Go to page ${i + 1} of ${ariaLabel}`}
              aria-current={i === page}
              className={`h-2 rounded-full transition-all focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action ${
                i === page ? "w-6 bg-action" : "w-2 bg-disabled hover:bg-secondary"
              }`}
            />
          ))}
        </div>
      ) : null}
    </div>
  )
}

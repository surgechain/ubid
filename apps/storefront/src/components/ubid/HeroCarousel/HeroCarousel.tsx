"use client"

import Image from "next/image"
import { useCallback, useEffect, useRef, useState } from "react"

import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"
import { CategoryArt, type Motif } from "@/components/ubid/CategoryArt/CategoryArt"

/**
 * Homepage hero.
 *
 * Slides are scroll-snapped rather than absolutely positioned, so swipe works
 * natively on touch and the whole thing still functions with JavaScript off.
 * Auto-advance stops permanently once the visitor interacts, and never starts
 * at all under prefers-reduced-motion.
 */
export interface HeroSlide {
  id: string
  title: string
  body: string
  cta: string
  href: string
  /** A photographic campaign image, when one exists for this slide. */
  image?: string
  /** Drawn campaign art, used where uBid has no photography for a department. */
  motif?: Motif
  soon?: boolean
}

const INTERVAL_MS = 6000

export const HeroCarousel = ({ slides }: { slides: HeroSlide[] }) => {
  const ref = useRef<HTMLDivElement>(null)
  const [index, setIndex] = useState(0)
  const [playing, setPlaying] = useState(true)
  const [reduced, setReduced] = useState(false)

  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)")
    setReduced(mq.matches)
    if (mq.matches) setPlaying(false)
  }, [])

  const goTo = useCallback((i: number, smooth = true) => {
    const el = ref.current
    if (!el) return
    const target = ((i % slides.length) + slides.length) % slides.length
    el.scrollTo({ left: target * el.clientWidth, behavior: smooth && !reduced ? "smooth" : "auto" })
  }, [slides.length, reduced])

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const onScroll = () => setIndex(Math.round(el.scrollLeft / Math.max(el.clientWidth, 1)))
    el.addEventListener("scroll", onScroll, { passive: true })
    return () => el.removeEventListener("scroll", onScroll)
  }, [])

  useEffect(() => {
    if (!playing || reduced) return
    const t = setInterval(() => goTo(index + 1), INTERVAL_MS)
    return () => clearInterval(t)
  }, [playing, reduced, index, goTo])

  // Any deliberate interaction hands control to the visitor for good.
  const stop = () => setPlaying(false)

  return (
    <section className="mx-auto w-full max-w-[1440px] px-4 pt-4 lg:px-6" aria-label="Featured" data-testid="hero-carousel">
      <div className="relative">
        <div
          ref={ref}
          className="no-scrollbar flex snap-x snap-mandatory overflow-x-auto rounded-2xl"
          onPointerDown={stop}
          onKeyDown={(e) => {
            if (e.key === "ArrowRight") { stop(); goTo(index + 1) }
            if (e.key === "ArrowLeft") { stop(); goTo(index - 1) }
          }}
          tabIndex={0}
          role="group"
          aria-label="Featured promotions"
        >
          {slides.map((s, i) => (
            <div
              key={s.id}
              className="relative w-full flex-none snap-start"
              aria-hidden={i !== index}
              aria-roledescription="slide"
              aria-label={`${i + 1} of ${slides.length}: ${s.title}`}
            >
              <div className="relative h-[400px] w-full overflow-hidden sm:h-[380px] lg:h-[400px]">
                {s.image ? (
                  <Image
                    src={s.image}
                    alt=""
                    fill
                    priority={i === 0}
                    sizes="(min-width:1024px) 1400px, 100vw"
                    className="object-cover object-right"
                  />
                ) : s.motif ? (
                  <CategoryArt motif={s.motif} bleed className="absolute inset-0 h-full w-full" />
                ) : null}
                <div className="relative z-10 flex h-full max-w-[74%] flex-col justify-center p-5 pb-16 sm:max-w-[54%] sm:p-6 sm:pl-14 sm:pb-6 lg:max-w-[46%] lg:p-12 lg:pl-20">
                  <h2 className="text-[1.6rem] font-bold leading-[1.08] tracking-tight text-primary sm:text-2xl lg:text-[2.6rem]">
                    {s.title}
                  </h2>
                  {s.soon ? (
                    <span className="mt-2 w-fit rounded-full bg-accent-secondary px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wide text-accent">
                      Coming soon
                    </span>
                  ) : null}
                  <p className="mt-3 max-w-[46ch] text-sm text-secondary lg:text-lg">{s.body}</p>
                  <LocalizedClientLink
                    href={s.href}
                    className="mt-5 inline-flex w-fit rounded-full bg-action px-6 py-3 text-sm font-semibold text-action-on-primary transition-opacity hover:opacity-90 lg:px-7 lg:py-3.5"
                  >
                    {s.cta}
                  </LocalizedClientLink>
                </div>
              </div>
            </div>
          ))}
        </div>

        <button
          type="button"
          onClick={() => { stop(); goTo(index - 1) }}
          aria-label="Previous slide"
          className="absolute left-3 top-1/2 z-20 hidden h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full bg-white/90 shadow-md hover:bg-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action lg:flex"
        >
          <svg viewBox="0 0 24 24" className="h-5 w-5 fill-none stroke-current stroke-2 text-primary" strokeLinecap="round" strokeLinejoin="round"><path d="M15 6l-6 6 6 6" /></svg>
        </button>
        <button
          type="button"
          onClick={() => { stop(); goTo(index + 1) }}
          aria-label="Next slide"
          className="absolute right-3 top-1/2 z-20 hidden h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full bg-white/90 shadow-md hover:bg-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action lg:flex"
        >
          <svg viewBox="0 0 24 24" className="h-5 w-5 fill-none stroke-current stroke-2 text-primary" strokeLinecap="round" strokeLinejoin="round"><path d="M9 6l6 6-6 6" /></svg>
        </button>

        <div className="absolute bottom-4 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 rounded-full bg-white/85 px-3 py-1.5 shadow-sm">
          <button
            type="button"
            onClick={() => setPlaying((p) => !p)}
            aria-label={playing ? "Pause slideshow" : "Play slideshow"}
            className="flex h-6 w-6 items-center justify-center rounded-full hover:bg-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-action"
          >
            {playing ? (
              <svg viewBox="0 0 24 24" className="h-3.5 w-3.5 fill-current text-primary"><path d="M6 5h4v14H6zM14 5h4v14h-4z" /></svg>
            ) : (
              <svg viewBox="0 0 24 24" className="h-3.5 w-3.5 fill-current text-primary"><path d="M8 5v14l11-7z" /></svg>
            )}
          </button>
          {slides.map((s, i) => (
            <button
              key={s.id}
              type="button"
              onClick={() => { stop(); goTo(i) }}
              aria-label={`Go to slide ${i + 1}`}
              aria-current={i === index}
              className={`h-2 rounded-full transition-all focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action ${
                i === index ? "w-5 bg-action" : "w-2 bg-disabled hover:bg-secondary"
              }`}
            />
          ))}
        </div>
      </div>
    </section>
  )
}

import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"
import { Carousel } from "@/components/ubid/Carousel/Carousel"

/**
 * Standard merchandising rail: sentence-case heading, optional subtitle and a
 * carousel of cards. `emphasis` lifts a section that should carry more weight
 * than its neighbours, so the page reads as a rhythm rather than a stack of
 * identical rows.
 */
export const Rail = ({
  title,
  subtitle,
  href,
  hrefLabel = "View all",
  emphasis = false,
  children,
}: {
  title: string
  subtitle?: string
  href?: string
  hrefLabel?: string
  emphasis?: boolean
  children: React.ReactNode
}) => (
  <section
    className={
      emphasis
        ? "w-full border-y border-primary bg-secondary py-6"
        : "w-full py-5"
    }
  >
    <div className="mx-auto w-full max-w-[1440px] px-4 lg:px-6">
      <div className="mb-3 flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:justify-between">
        <div className="flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-3">
          <h2
            className={`font-bold tracking-tight text-primary ${
              emphasis ? "text-2xl lg:text-[1.75rem]" : "text-xl lg:text-2xl"
            }`}
          >
            {title}
          </h2>
          {subtitle ? <p className="text-sm text-secondary">{subtitle}</p> : null}
        </div>
        {href ? (
          <LocalizedClientLink
            href={href}
            className="shrink-0 text-sm font-medium text-action underline underline-offset-2"
          >
            {hrefLabel}
          </LocalizedClientLink>
        ) : null}
      </div>
      <Carousel ariaLabel={title} className="gap-4 pb-1">
        {children}
      </Carousel>
    </div>
  </section>
)

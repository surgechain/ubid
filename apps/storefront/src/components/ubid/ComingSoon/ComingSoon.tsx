import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"

/**
 * Honest placeholder for a marketplace surface that is designed but not built.
 * It states plainly that the feature is not live, explains what it will do, and
 * sends the visitor somewhere that works today.
 */
export const ComingSoon = ({
  eyebrow,
  title,
  body,
  bullets = [],
}: {
  eyebrow: string
  title: string
  body: string
  bullets?: string[]
}) => (
  <main className="mx-auto w-full max-w-[820px] px-4 py-16 md:px-6" data-testid="coming-soon">
    <p className="mb-3 text-xs font-semibold uppercase tracking-[0.18em] text-accent">
      {eyebrow} &middot; Not live yet
    </p>
    <h1 className="heading-xl mb-4">{title}</h1>
    <p className="text-lg text-secondary">{body}</p>

    {bullets.length > 0 ? (
      <ul className="mt-8 grid gap-3">
        {bullets.map((b) => (
          <li key={b} className="flex gap-3 rounded-sm border bg-component p-4 text-md">
            <span aria-hidden="true" className="text-accent">&mdash;</span>
            <span className="text-secondary">{b}</span>
          </li>
        ))}
      </ul>
    ) : null}

    <div className="mt-10 flex flex-wrap gap-4">
      <LocalizedClientLink
        href="/categories"
        className="inline-flex items-center justify-center rounded-sm bg-action px-6 py-3 font-semibold uppercase tracking-wide text-action-on-primary transition-opacity hover:opacity-90"
      >
        Shop the marketplace
      </LocalizedClientLink>
      <LocalizedClientLink href="/start-selling" className="self-center underline">
        Or start selling
      </LocalizedClientLink>
    </div>
  </main>
)

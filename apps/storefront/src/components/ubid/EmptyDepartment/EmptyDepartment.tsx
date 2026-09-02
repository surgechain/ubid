import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"

import { CategoryArt, type Motif } from "@/components/ubid/CategoryArt/CategoryArt"

/**
 * A department that exists in uBid's taxonomy but has no listings yet.
 *
 * The department is real — it is part of the marketplace's information
 * architecture and the target taxonomy imports map into — so the page does not
 * 404 and does not borrow products from elsewhere to look populated. It states
 * the truth and offers the only useful action available.
 */
export const EmptyDepartment = ({
  name,
  motif = "compete",
  children = [],
}: {
  name: string
  motif?: Motif
  children?: { name: string; handle: string }[]
}) => (
  <section className="my-6 overflow-hidden rounded-xl border border-primary" data-testid="empty-department">
    <div className="flex flex-col gap-6 p-6 sm:flex-row sm:items-center sm:justify-between lg:p-10">
      <div>
        <p className="text-sm font-semibold uppercase tracking-wide text-accent">No listings yet</p>
        <h2 className="mt-2 text-2xl font-bold tracking-tight text-primary lg:text-3xl">
          Nobody is selling in {name} yet
        </h2>
        <p className="mt-2 max-w-[52ch] text-secondary">
          {name} is part of the uBid marketplace, it just has no sellers so far. Nothing is shown here
          until a real seller lists something.
        </p>
        <div className="mt-5 flex flex-wrap gap-3">
          <LocalizedClientLink
            href="/start-selling"
            className="rounded-full bg-action px-6 py-3 text-sm font-semibold text-action-on-primary transition-opacity hover:opacity-90"
          >
            Sell in {name}
          </LocalizedClientLink>
          <LocalizedClientLink
            href="/best-deals"
            className="rounded-full border border-primary px-6 py-3 text-sm font-semibold text-primary transition-colors hover:bg-secondary"
          >
            Shop what is live
          </LocalizedClientLink>
        </div>
      </div>
      <CategoryArt motif={motif} className="h-[140px] w-[140px] flex-none rounded-xl lg:h-[180px] lg:w-[180px]" />
    </div>

    {children.length ? (
      <div className="border-t border-primary bg-secondary px-6 py-4 lg:px-10">
        <p className="text-sm text-secondary">
          Planned in this department:{" "}
          {children.map((c, i) => (
            <span key={c.handle}>
              {i > 0 ? ", " : ""}
              <LocalizedClientLink href={`/categories/${c.handle}`} className="font-medium text-primary underline underline-offset-2">
                {c.name}
              </LocalizedClientLink>
            </span>
          ))}
        </p>
      </div>
    ) : null}
  </section>
)

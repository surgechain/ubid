import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"
import { Carousel } from "@/components/ubid/Carousel/Carousel"
import { CategoryIcon, DEPARTMENT_MOTIF } from "@/components/ubid/CategoryArt/CategoryArt"
import { listCategories } from "@/lib/data/categories"

/**
 * Shop by department.
 *
 * These are uBid's canonical top-level departments, not whatever the current
 * catalogue happens to contain. The seeded footwear categories now live where
 * they belong — Fashion > Shoes > Sneakers — so the homepage stops advertising
 * uBid as a shoe shop.
 *
 * Departments are shown whether or not they have listings yet: they define the
 * marketplace's information architecture, and an empty one says so honestly on
 * its own page. The artwork is drawn, never a product photograph, so a
 * department with no inventory can never look like it has some.
 */

type Cat = { id: string; name: string; handle: string; rank?: number }

export const CategoryRail = async () => {
  const { parentCategories } = (await listCategories().catch(() => ({
    parentCategories: [],
  }))) as { parentCategories: Cat[] }

  const departments = (parentCategories ?? [])
    .filter((c) => DEPARTMENT_MOTIF[c.handle])
    .sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0))

  if (!departments.length) return null

  return (
    <section
      className="mx-auto w-full max-w-[1400px] px-4 py-6 lg:px-8"
      aria-label="Shop by department"
      data-testid="category-rail"
    >
      <div className="mb-3 flex items-baseline justify-between gap-4">
        <h2 className="text-lg font-bold tracking-tight text-primary lg:text-xl">
          Shop by department
        </h2>
        <LocalizedClientLink
          href="/categories"
          className="text-sm font-medium text-action underline underline-offset-2"
        >
          View all
        </LocalizedClientLink>
      </div>
      <Carousel ariaLabel="Shop by department" className="gap-5">
        {departments.map((c) => (
          <LocalizedClientLink
            key={c.id}
            href={`/categories/${c.handle}`}
            className="group flex w-[84px] flex-none snap-start flex-col items-center gap-1.5 text-center lg:w-[112px]"
            data-testid={`department-${c.handle}`}
          >
            <CategoryIcon
              motif={DEPARTMENT_MOTIF[c.handle]}
              className="h-[72px] w-[72px] transition-transform duration-200 group-hover:scale-105 lg:h-[92px] lg:w-[92px]"
            />
            <span className="text-xs font-medium leading-tight text-primary group-hover:underline lg:text-sm">
              {c.name}
            </span>
          </LocalizedClientLink>
        ))}
      </Carousel>
    </section>
  )
}

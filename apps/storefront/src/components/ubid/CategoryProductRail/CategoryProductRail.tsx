import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"
import { Rail } from "@/components/ubid/Rail/Rail"
import { UbidProductCard } from "@/components/ubid/UbidProductCard/UbidProductCard"
import { getCategoryByHandle } from "@/lib/data/categories"
import { listProducts } from "@/lib/data/products"

/**
 * A merchandising rail for one catalogue category.
 *
 * If the category does not exist in the catalogue the rail renders an explicit
 * empty state instead of borrowing products from elsewhere. uBid sells footwear
 * and accessories today; a rail headed "Popular in electronics" filled with
 * sandals would be a lie told in layout.
 */
export const CategoryProductRail = async ({
  title,
  subtitle,
  categoryHandle,
  locale,
  limit = 12,
}: {
  title: string
  subtitle?: string
  categoryHandle: string
  locale: string
  limit?: number
}) => {
  const category = await getCategoryByHandle(categoryHandle).catch(() => null)

  // An empty rail is a real signal — uBid needs sellers in these categories —
  // but it should not occupy the space of a full merchandising row. One quiet
  // line keeps the gap visible without making the page look broken.
  if (!category?.id) {
    return (
      <section
        className="mx-auto w-full max-w-[1440px] px-4 py-2 lg:px-6"
        data-testid={`category-rail-${categoryHandle}-empty`}
      >
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-primary bg-secondary px-4 py-2.5 text-sm text-secondary">
          <span className="font-semibold text-primary">{title}</span>
          <span aria-hidden="true">&middot;</span>
          <span>no listings yet</span>
          <LocalizedClientLink
            href="/start-selling"
            className="font-medium text-accent underline underline-offset-2"
          >
            Sell here first
          </LocalizedClientLink>
        </p>
      </section>
    )
  }

  const { response } = await listProducts({
    countryCode: locale,
    category_id: category.id,
    queryParams: { limit },
  }).catch(() => ({ response: { products: [], count: 0 }, nextPage: null }))

  if (!response.products.length) return null

  return (
    <Rail title={title} subtitle={subtitle} href={`/categories/${categoryHandle}`}>
      {response.products.map((p) => {
        const cheapest = p.variants
          ?.map((v) => v.calculated_price?.calculated_amount)
          .filter((n): n is number => typeof n === "number")
          .sort((a, b) => a - b)[0]
        const currency = p.variants?.find((v) => v.calculated_price?.currency_code)
          ?.calculated_price?.currency_code
        return (
          <div key={p.id} className="w-[46%] flex-none sm:w-[30%] lg:w-[216px]">
            <UbidProductCard
              handle={p.handle ?? ""}
              title={p.title ?? ""}
              thumbnail={p.thumbnail}
              price={cheapest ?? null}
              currencyCode={currency}
            />
          </div>
        )
      })}
    </Rail>
  )
}

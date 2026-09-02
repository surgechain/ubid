import { Rail } from "@/components/ubid/Rail/Rail"
import { UbidProductCard } from "@/components/ubid/UbidProductCard/UbidProductCard"
import { listProducts } from "@/lib/data/products"

/**
 * Newest listings across the whole marketplace.
 *
 * This rail exists because uBid's seeded categories are unreliable — the "Bags"
 * category currently holds caps and a wallet — so a rail headed with a category
 * name would misdescribe its own contents. Recency is a claim the data can
 * actually support, and it merchandises whatever sellers add next without ever
 * asserting a taxonomy.
 */
export const NewOnUbid = async ({ locale, limit = 12 }: { locale: string; limit?: number }) => {
  const { response } = await listProducts({
    countryCode: locale,
    queryParams: { limit, order: "-created_at" },
  }).catch(() => ({ response: { products: [], count: 0 }, nextPage: null }))

  if (!response.products.length) return null

  return (
    <Rail title="New on uBid" subtitle="The latest listings from every seller" href="/categories">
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

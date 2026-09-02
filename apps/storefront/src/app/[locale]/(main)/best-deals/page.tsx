import { Metadata } from "next"

import { UbidProductCard } from "@/components/ubid/UbidProductCard/UbidProductCard"
import { getHighlights } from "@/lib/data/highlights"

export const metadata: Metadata = {
  title: "Best deals — uBid",
  description:
    "Products where the cheapest seller undercuts the dearest by the most. A marketplace saving, measured from live seller prices.",
}

export default async function BestDealsPage() {
  const { deals, criteria } = await getHighlights(48)

  return (
    <main className="mx-auto w-full max-w-[1440px] px-4 py-10 lg:px-8">
      <h1 className="heading-xl">Best deals</h1>
      <p className="mt-3 max-w-[70ch] text-lg text-secondary">
        These are not discounts. No seller on uBid is running a promotion right
        now, so nothing here is marked down from a &ldquo;was&rdquo; price.
        What this page ranks is competition: the same product listed by several
        sellers, ordered by how much you save if you pick the cheapest one.
      </p>
      <p className="mt-2 text-sm text-secondary">
        Criteria: {criteria.deals ?? "cheapest versus dearest seller on the same product"}.
      </p>

      {deals.length ? (
        <div className="mt-8 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          {deals.map((p, i) => (
            <UbidProductCard
              key={p.id}
              handle={p.handle}
              title={p.title}
              thumbnail={p.thumbnail}
              price={p.min_price}
              currencyCode={p.currency_code}
              sellerCount={p.seller_count}
              maxSaving={p.max_saving}
              priority={i < 6}
            />
          ))}
        </div>
      ) : (
        <p className="mt-10 rounded-sm border bg-component p-6 text-secondary">
          No product currently has more than one seller, so there is nothing to
          compare yet.
        </p>
      )}
    </main>
  )
}

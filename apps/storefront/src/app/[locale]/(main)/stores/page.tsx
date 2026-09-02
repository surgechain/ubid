import { Metadata } from "next"

import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"
import { getHighlights } from "@/lib/data/highlights"

export const metadata: Metadata = {
  title: "Stores — uBid",
  description: "Every open store on the uBid marketplace.",
}

export default async function StoresPage() {
  const { stores, criteria } = await getHighlights(48)

  return (
    <main className="mx-auto w-full max-w-[1440px] px-4 py-10 lg:px-8">
      <h1 className="heading-xl">Stores</h1>
      <p className="mt-3 max-w-[70ch] text-lg text-secondary">
        Every approved store selling on uBid.
      </p>
      <p className="mt-2 text-sm text-secondary">
        Ordered by {criteria.stores ?? "number of live listings"}. Stores awaiting
        approval do not appear here.
      </p>

      {stores.length ? (
        <ul className="mt-8 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {stores.map((s) => (
            <li key={s.id}>
              <LocalizedClientLink
                href={`/sellers/${s.handle}`}
                className="flex h-full flex-col gap-1 rounded-sm border bg-component p-5 transition-colors hover:bg-component-hover"
              >
                <span className="text-base font-medium">{s.name}</span>
                <span className="text-sm text-secondary tabular-nums">
                  {s.listing_count} listings
                </span>
              </LocalizedClientLink>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-10 rounded-sm border bg-component p-6 text-secondary">
          No stores are open yet.
        </p>
      )}
    </main>
  )
}

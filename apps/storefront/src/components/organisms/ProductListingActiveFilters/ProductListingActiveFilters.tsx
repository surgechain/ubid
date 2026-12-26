"use client"

import { ActiveFilterElement } from "@/components/cells"
import useGetAllSearchParams from "@/hooks/useGetAllSearchParams"
import { RESERVED_LISTING_PARAMS } from "@/lib/helpers/attribute-filters"

/**
 * Chips for the filters currently applied.
 *
 * Only real attribute facets get a chip. This used to show a chip for any
 * query parameter at all, so arriving from an ad put "Utm_source: facebook"
 * on screen as though the shopper had chosen it — with a remove button that
 * suggested it was narrowing the results. `known` comes from the facets the
 * store publishes, the same list the listing filters by, so the chips and the
 * actual filtering can never disagree.
 */
export const ProductListingActiveFilters = ({
  known = [],
}: {
  known?: string[]
}) => {
  const { allSearchParams } = useGetAllSearchParams()
  const knownHandles = new Set(known)

  const filters = Object.entries(allSearchParams).filter(
    ([key, value]) =>
      Boolean(value) &&
      !RESERVED_LISTING_PARAMS.has(key) &&
      key !== "sold" &&
      key !== "products[page]" &&
      knownHandles.has(key)
  )

  if (!filters.length) return null

  return (
    <div className="gap-4 overflow-x-scroll no-scrollbar flex">
      {filters.map((filter) => (
        <ActiveFilterElement key={filter[0]} filter={filter} />
      ))}
    </div>
  )
}

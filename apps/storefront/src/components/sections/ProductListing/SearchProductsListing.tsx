"use client"

import { HttpTypes } from "@medusajs/types"
import {
  ProductsPagination,
  ProductSearchSidebar,
  ProductListingActiveFilters,
} from "@/components/organisms"
import {
  ProductListingLoadingView,
  ProductListingNoResultsView,
  ProductListingProductsView,
} from "@/components/molecules"
import { useSearchParams } from "next/navigation"
import { PRODUCT_LIMIT } from "@/const"
import { ProductListingSkeleton } from "@/components/organisms/ProductListingSkeleton/ProductListingSkeleton"
import { useEffect, useMemo, useState } from "react"
import {
  getSearchFacets,
  searchProducts,
  type SearchFacets,
} from "@/lib/data/products"
import type { SortOptions } from "@/types/product"
import { selectAttributeFilters } from "@/lib/helpers/attribute-filters"

const EMPTY_FACETS: SearchFacets = { attributes: {} }

export const SearchProductsListing = ({
  category_id,
  collection_id,
  locale = process.env.NEXT_PUBLIC_DEFAULT_REGION,
}: {
  category_id?: string | string[]
  collection_id?: string
  locale?: string
}) => {
  const searchParams = useSearchParams()
  const categoryKey = Array.isArray(category_id)
    ? category_id.join(",")
    : category_id

  const query = searchParams.get("query") || ""
  const page = +(searchParams.get("page") || 1)
  const sortBy = (searchParams.get("sortBy") as SortOptions | null) || undefined

  const [facets, setFacets] = useState<SearchFacets>(EMPTY_FACETS)
  // Which attributes exist is only known once the facets land. Filtering
  // before then would drop a real filter out of a shared or bookmarked URL,
  // so the product fetch waits for this.
  const [facetsReady, setFacetsReady] = useState(false)
  const [products, setProducts] = useState<HttpTypes.StoreProduct[]>([])
  const [count, setCount] = useState(0)
  // A failed search is not an empty department. Keeping them apart is the
  // whole reason every category page used to read "0 listings".
  const [error, setError] = useState<string | null>(null)
  const [isLoading, setIsLoading] = useState(true)

  useEffect(() => {
    let active = true
    getSearchFacets()
      .then((loaded) => {
        if (active) setFacets(loaded)
      })
      .catch((cause: unknown) => {
        console.error("[SearchProductsListing] facets failed to load:", cause)
        if (active) setFacets(EMPTY_FACETS)
      })
      .finally(() => {
        // Ready either way: a failed facet load must not stop the listing.
        if (active) setFacetsReady(true)
      })
    return () => {
      active = false
    }
  }, [])

  const searchParamsKey = searchParams.toString()
  const facetKeys = Object.keys(facets.attributes)
  const facetKey = facetKeys.join(",")
  const attributesKey = useMemo(
    () =>
      JSON.stringify(
        selectAttributeFilters(new URLSearchParams(searchParamsKey), facetKeys)
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [searchParamsKey, facetKey]
  )
  const attributes = useMemo(
    () => JSON.parse(attributesKey) as Record<string, string[]>,
    [attributesKey]
  )

  useEffect(() => {
    async function fetchProducts() {
      if (!locale || !facetsReady) return

      try {
        setIsLoading(true)
        const result = await searchProducts({
          query: query || undefined,
          countryCode: locale,
          category_id,
          collection_id,
          attributes,
          page,
          limit: PRODUCT_LIMIT,
          sortBy,
        })

        setProducts(result.products)
        setCount(result.count)
        setError(result.error ?? null)
      } catch (cause) {
        const message =
          cause instanceof Error ? cause.message : "Product search failed."
        console.error("[SearchProductsListing] search failed:", message)
        setProducts([])
        setCount(0)
        setError(message)
      } finally {
        setIsLoading(false)
      }
    }

    fetchProducts()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locale, facetsReady, categoryKey, collection_id, query, page, sortBy, attributesKey])

  if (isLoading && products.length === 0) return <ProductListingSkeleton />

  const pages = Math.ceil(count / PRODUCT_LIMIT) || 1

  return (
    <div className="min-h-[70vh]">
      <div className="flex justify-between w-full items-center">
        <div className="my-4 label-md">
          {error ? "Listings unavailable" : `${count} listings`}
        </div>
      </div>
      <div className="hidden md:block">
        <ProductListingActiveFilters known={facetKeys} />
      </div>
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <aside className="md:col-span-1">
          <ProductSearchSidebar facets={facets} />
        </aside>
        <div className="md:col-span-3 w-full flex flex-col">
          {isLoading && <ProductListingLoadingView />}

          {!isLoading && error && (
            <div
              role="alert"
              className="rounded-sm border border-red-600 bg-red-50 p-4"
              data-testid="product-listing-error"
            >
              <p className="label-md font-bold text-red-600">
                We could not load these listings.
              </p>
              <p className="label-md mt-1">
                This is a fault on our side, not an empty category. Please try
                again shortly.
              </p>
              <p className="mt-2 text-sm text-gray-500" data-testid="product-listing-error-detail">
                {error}
              </p>
            </div>
          )}

          {!isLoading && !error && !products.length && (
            <ProductListingNoResultsView />
          )}

          {!isLoading && !error && products.length > 0 && (
            <ProductListingProductsView products={products} />
          )}

          <div className="mt-auto">
            <ProductsPagination pages={pages} />
          </div>
        </div>
      </div>
    </div>
  )
}

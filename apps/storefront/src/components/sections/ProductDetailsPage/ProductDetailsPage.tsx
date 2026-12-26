import { ProductDetails, ProductGallery } from "@/components/organisms"
import { Breadcrumbs } from "@/components/atoms"
import { listProducts } from "@/lib/data/products"
import { listOffers } from "@/lib/data/offers"
import { listSimilarProducts } from "@/lib/data/similar"
import { StoreOffer } from "@/lib/helpers/buybox"
import { SimilarItems } from "@/components/ubid/SimilarItems/SimilarItems"
import NotFound from "@/app/not-found"

/**
 * The storefront's default product fields plus `*categories`, which the
 * breadcrumb and the "Similar items" rail both need. Asking for an extra
 * relation here costs one field on a request the page already makes.
 */
const PRODUCT_DETAIL_FIELDS =
  "*variants.calculated_price,+variants.inventory_quantity,+variants.manage_inventory,*variants.options,*attribute_values,*attribute_values.attribute,*categories"

export const ProductDetailsPage = async ({
  handle,
  locale,
}: {
  handle: string
  locale: string
}) => {
  const prod = await listProducts({
    countryCode: locale,
    queryParams: {
      handle: [handle],
      limit: 1,
      fields: PRODUCT_DETAIL_FIELDS,
    } as never,
  }).then(({ response }) => response.products[0])

  if (!prod) return null

  if (prod.seller?.store_status === "SUSPENDED") {
    return NotFound()
  }

  const [{ offers }, similar] = await Promise.all([
    listOffers({ productId: prod.id, countryCode: locale }),
    listSimilarProducts({ product: prod, countryCode: locale }),
  ])

  const breadcrumbs = [
    { label: "Shop", path: "/categories" },
    ...similar.trail.map((category) => ({
      label: category.name,
      path: `/categories/${category.handle}`,
    })),
  ]

  return (
    <>
      {breadcrumbs.length > 1 ? (
        <div className="mb-4" data-testid="product-breadcrumbs">
          <Breadcrumbs items={breadcrumbs} />
        </div>
      ) : null}

      <div className="flex flex-col md:flex-row lg:gap-12" data-testid="product-details-page">
        <div className="md:w-1/2 md:px-2" data-testid="product-gallery-container">
          <ProductGallery images={prod?.images || []} />
        </div>
        <div className="md:w-1/2 md:px-2" data-testid="product-details-container">
          <ProductDetails
            product={prod}
            locale={locale}
            offers={offers as StoreOffer[]}
          />
        </div>
      </div>

      <SimilarItems
        products={similar.products}
        categoryName={similar.category?.name}
        categoryHandle={similar.category?.handle}
      />
    </>
  )
}

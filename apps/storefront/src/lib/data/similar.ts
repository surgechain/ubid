'use server';

import { HttpTypes } from '@medusajs/types';

import {
  ancestorChain,
  anchorCategoryId,
  categoryLadder,
  selectSimilar,
  SIMILAR_MAX,
  type CategoryNode,
  type SimilarCandidate,
} from '@/lib/helpers/similar-products';
import { getProductPrice } from '@/lib/helpers/get-product-price';

import { sdk } from '../client';
import { CACHE_TAGS, getGlobalCacheOptions } from './cache-tags';
import { listProducts } from './products';

/**
 * Same as the storefront's default product fields plus the relation fields the
 * "Similar items" rail ranks on. `*categories` is the one that matters today;
 * tags/type/collection are empty across the whole catalogue but cost nothing to
 * ask for and make the rail improve on its own if that data ever lands.
 */
const SIMILAR_PRODUCT_FIELDS =
  '*variants.calculated_price,+variants.inventory_quantity,+variants.manage_inventory,*categories,*tags,+type_id,+collection_id';

/** How much of a wide ring to pull. Rings are cut to SIMILAR_MAX afterwards. */
const CANDIDATE_LIMIT = 100;

/**
 * Every category, flat. There are a few dozen, the response is cached, and
 * having the whole set lets the ladder be computed without a request per level.
 */
const listAllCategories = async (): Promise<CategoryNode[]> =>
  (
    sdk.store.productCategories.query({
      fields: 'id,name,handle,parent_category_id',
      limit: 200,
      fetchOptions: {
        cache: 'force-cache',
        next: getGlobalCacheOptions(CACHE_TAGS.categories),
      },
    } as never) as unknown as Promise<{
      product_categories: CategoryNode[];
    }>
  )
    .then(({ product_categories }) => product_categories ?? [])
    .catch(() => []);

/**
 * A product cannot be bought when every variant it has is tracked and out of
 * stock. Variants that do not manage inventory are always buyable.
 *
 * Measured 2026-12-26: all 380 variants in this catalogue have
 * manage_inventory = false, so nothing is filtered out today. The check is here
 * so the rail stops showing dead listings the moment stock tracking is turned
 * on, not because it is doing work now.
 */
const isPurchasable = (product: HttpTypes.StoreProduct): boolean => {
  const variants = product.variants ?? [];
  if (!variants.length) return false;

  return variants.some((variant) => {
    if (!variant.manage_inventory) return true;
    return (variant.inventory_quantity ?? 0) > 0;
  });
};

const cheapestMinor = (product: HttpTypes.StoreProduct): number | null => {
  try {
    const { cheapestPrice } = getProductPrice({ product });
    const amount = cheapestPrice?.calculated_price_number;
    return typeof amount === 'number' && Number.isFinite(amount) ? amount : null;
  } catch {
    return null;
  }
};

const toCandidate = (product: HttpTypes.StoreProduct): SimilarCandidate => ({
  id: product.id,
  handle: product.handle,
  title: product.title,
  categoryIds: (product.categories ?? []).map((category) => category.id),
  tagIds: (product.tags ?? []).map((tag) => tag.id),
  typeId: product.type_id ?? null,
  collectionId: product.collection_id ?? null,
  priceMinor: cheapestMinor(product),
  purchasable: isPurchasable(product),
});

export type SimilarItemsResult = {
  products: HttpTypes.StoreProduct[];
  /** The product's own (deepest) category, for the heading link. Null if none. */
  category: CategoryNode | null;
  /** Root-first ancestor trail of that category, for the breadcrumb. */
  trail: CategoryNode[];
};

/**
 * Products to show beside the one being viewed.
 *
 * Relevance comes from the category tree: the product's own category first,
 * then widening to each ancestor's subtree, stopping as soon as the rail is
 * full. Within a ring, closeness of price breaks the tie. The viewed product,
 * duplicates and unbuyable listings are all excluded.
 *
 * Returns an empty list when the catalogue has nothing related — the caller
 * renders nothing rather than falling back to "newest in the whole shop",
 * which is the behaviour this replaces.
 */
export const listSimilarProducts = async ({
  product,
  countryCode,
  max = SIMILAR_MAX,
}: {
  product: HttpTypes.StoreProduct;
  countryCode: string;
  max?: number;
}): Promise<SimilarItemsResult> => {
  const productCategoryIds = (product.categories ?? []).map((c) => c.id);
  const empty: SimilarItemsResult = { products: [], category: null, trail: [] };
  if (!productCategoryIds.length) return empty;

  const categories = await listAllCategories();
  const byId = new Map(categories.map((category) => [category.id, category]));

  // Same anchor the rings are built from, so the breadcrumb and the heading
  // link always name the category the rail actually widened out of.
  const anchorId = anchorCategoryId(productCategoryIds, byId);
  const trail = anchorId ? ancestorChain(anchorId, byId).slice().reverse() : [];

  const rings = categoryLadder(productCategoryIds, byId);
  if (!rings.length) return { ...empty, trail };

  // The last ring contains every id in the earlier ones, so one request covers
  // all of them; the rings are then rebuilt locally from each product's own
  // categories. One round trip instead of one per level.
  const widestRing = rings[rings.length - 1];

  const { response } = await listProducts({
    countryCode,
    category_id: widestRing,
    queryParams: {
      limit: CANDIDATE_LIMIT,
      fields: SIMILAR_PRODUCT_FIELDS,
    } as never,
  }).catch(() => ({ response: { products: [] as HttpTypes.StoreProduct[], count: 0 } }));

  const fetched = response.products ?? [];
  const byProductId = new Map(fetched.map((p) => [p.id, p]));

  const ringed = rings.map((ringIds) => {
    const ringSet = new Set(ringIds);
    return fetched
      .filter((candidate) =>
        (candidate.categories ?? []).some((category) => ringSet.has(category.id))
      )
      .map(toCandidate);
  });

  const selected = selectSimilar(toCandidate(product), ringed, { max });

  return {
    products: selected
      .map((candidate) => byProductId.get(candidate.id))
      .filter((p): p is HttpTypes.StoreProduct => Boolean(p)),
    category: anchorId ? byId.get(anchorId) ?? null : null,
    trail,
  };
};

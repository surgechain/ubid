
/**
 * Marketplace highlights, aggregated server-side by the uBid API app.
 * Criteria are returned with the payload so pages can state them to buyers
 * instead of implying an editorial "deal".
 */
export interface HighlightProduct {
  id: string;
  handle: string;
  title: string;
  thumbnail: string | null;
  seller_count: number;
  min_price: number;
  max_price: number;
  max_saving: number;
  currency_code: string;
}

export interface HighlightStore {
  id: string;
  name: string;
  handle: string;
  logo: string | null;
  listing_count: number;
  /** Up to three of the store's own product thumbnails, for merchandising. */
  thumbnails: string[];
  /** Root category the store lists most — derived, never declared by the seller. */
  top_category: string | null;
}

export interface Highlights {
  currency_code: string;
  criteria: Record<string, string>;
  /** False until a price-history table exists; never render drops without it. */
  price_drops_available?: boolean;
  competition: HighlightProduct[];
  deals: HighlightProduct[];
  stores: HighlightStore[];
}

const EMPTY: Highlights = {
  currency_code: '',
  criteria: {},
  price_drops_available: false,
  competition: [],
  deals: [],
  stores: []
};

const BACKEND_URL = process.env.MEDUSA_BACKEND_URL || 'http://localhost:9000';
const PUBLISHABLE_KEY = process.env.NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY || '';

export const getHighlights = async (
  limit = 12,
  currencyCode?: string
): Promise<Highlights> => {
  try {
    const qs = currencyCode ? `&currency_code=${currencyCode}` : '';
    const res = await fetch(`${BACKEND_URL}/store/ubid/highlights?limit=${limit}${qs}`, {
      headers: { 'x-publishable-api-key': PUBLISHABLE_KEY },
      // Recomputed at most every five minutes: the aggregate only moves when
      // sellers change their listings.
      next: { revalidate: 300, tags: ['ubid-highlights'] }
    });
    if (!res.ok) {
      return EMPTY;
    }
    return ((await res.json()) as Highlights) ?? EMPTY;
  } catch {
    // A homepage that cannot reach the aggregate renders without those
    // sections rather than showing invented ones.
    return EMPTY;
  }
};

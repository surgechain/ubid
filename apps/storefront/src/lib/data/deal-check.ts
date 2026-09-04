'use server';

import { getAuthHeaders } from './cookies';

export type DealCheckOutcome = 'DEAL' | 'COUNTER' | 'ALREADY_BETTER' | 'NO_DEAL';

export interface DealCheckResult {
  outcome: DealCheckOutcome;
  message: string;
  amount: number | null;
  price_proposal_id?: string;
  expires_at?: string | null;
  effective_price: number | null;
}

const backend = () => process.env.MEDUSA_BACKEND_URL || 'http://127.0.0.1:9000';

const headers = async () => ({
  'Content-Type': 'application/json',
  'x-publishable-api-key': process.env.NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY || '',
  ...(await getAuthHeaders())
});

/**
 * Ask uBid whether it can get this buyer a better price on ONE listing.
 *
 * The server decides and words the outcome; nothing about the seller's terms
 * reaches the browser. Buy Now never depends on this call succeeding.
 */
export async function checkDeal(
  offerId: string,
  amount: number,
  quantity = 1
): Promise<DealCheckResult | { error: string }> {
  try {
    const res = await fetch(`${backend()}/store/deal-check`, {
      method: 'POST',
      headers: await headers(),
      body: JSON.stringify({ offer_id: offerId, amount, quantity }),
      cache: 'no-store'
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { error: body?.message || 'We could not check that price just now.' };
    }
    return body as DealCheckResult;
  } catch {
    return { error: 'We could not check that price just now.' };
  }
}

/** Take the price uBid offered back. */
export async function acceptDeal(
  proposalId: string
): Promise<{ ok: boolean; amount?: number; error?: string }> {
  try {
    const res = await fetch(`${backend()}/store/price-proposals/${proposalId}/accept`, {
      method: 'POST',
      headers: await headers(),
      cache: 'no-store'
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, error: body?.message || 'That price is no longer available.' };
    return { ok: true, amount: body?.price_proposal?.amount };
  } catch {
    return { ok: false, error: 'That price is no longer available.' };
  }
}

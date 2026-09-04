/**
 * Checkout rating.
 *
 * 🔑 The rule that shapes this file: never quote ₱0 because rating failed.
 * A zero quote looks like free shipping to the buyer and like a live carrier
 * price to everyone downstream, and the loss only surfaces at settlement. When
 * a carrier cannot rate, either an explicitly configured fallback answers —
 * flagged, so nothing downstream mistakes it for a live quote — or checkout
 * refuses with a reason.
 */

import { getCarrier, NotServiceable, RateUnavailable, type RateRequest } from "./carrier/base"
import type { Quote } from "./types"

export class NoQuoteAvailable extends Error {
  readonly unserviceable: boolean
  constructor(reason: string, unserviceable = false) {
    super(`no shipping quote available: ${reason}`)
    this.name = "NoQuoteAvailable"
    this.unserviceable = unserviceable
  }
}

export interface FallbackRate {
  service_code: string
  service_name: string
  amount_minor: number
  currency_code: string
  cod_supported?: boolean
}

/**
 * A configured fallback. Deliberately explicit: a fallback that materialises
 * from a default would be indistinguishable from a live rate, which is the
 * failure this whole module is written to avoid.
 */
export const asFallbackQuote = (carrier: string, r: FallbackRate): Quote => {
  if (!Number.isInteger(r.amount_minor) || r.amount_minor <= 0) {
    throw new Error(
      `fallback rate for ${carrier} must be a positive integer minor amount, got ${r.amount_minor}`
    )
  }
  return {
    carrier,
    service_code: r.service_code,
    service_name: `${r.service_name} (estimated)`,
    amount_minor: r.amount_minor,
    currency_code: r.currency_code,
    is_fallback: true,
    cod_supported: r.cod_supported ?? false,
  }
}

export const quoteShipment = async (
  carrier_id: string,
  req: RateRequest,
  opts: { fallback?: FallbackRate | null } = {}
): Promise<Quote[]> => {
  try {
    const carrier = getCarrier(carrier_id)
    const quotes = await carrier.rate(req)
    const usable = quotes.filter((q) => Number.isInteger(q.amount_minor) && q.amount_minor > 0)
    if (usable.length === 0) {
      // A carrier that answers with no priced service has not quoted. Treating
      // that as "free" would be the zero-peso defect wearing a success code.
      throw new RateUnavailable(carrier_id, "carrier returned no priced service")
    }
    return usable
  } catch (e) {
    if (e instanceof NotServiceable) {
      // Unserviceable is a fact about the route, not an outage. A fallback
      // price would promise a delivery no carrier has agreed to make.
      throw new NoQuoteAvailable(e.message, true)
    }
    if (opts.fallback) return [asFallbackQuote(carrier_id, opts.fallback)]
    throw new NoQuoteAvailable(e instanceof Error ? e.message : String(e))
  }
}

/**
 * Rate a multi-seller cart: one quote set per seller shipment.
 *
 * One seller failing must not fail the cart. Each seller's outcome is returned
 * separately so checkout can show the others and say plainly which seller
 * cannot ship — the per-seller order split makes that the natural shape.
 */
export const quoteMultiSeller = async (
  requests: Array<{ seller_id: string; carrier_id: string; req: RateRequest; fallback?: FallbackRate | null }>
): Promise<Array<{ seller_id: string; quotes: Quote[] | null; error?: string; unserviceable?: boolean }>> => {
  const out = []
  for (const r of requests) {
    try {
      out.push({ seller_id: r.seller_id, quotes: await quoteShipment(r.carrier_id, r.req, { fallback: r.fallback }) })
    } catch (e) {
      out.push({
        seller_id: r.seller_id,
        quotes: null,
        error: e instanceof Error ? e.message : String(e),
        unserviceable: e instanceof NoQuoteAvailable ? e.unserviceable : false,
      })
    }
  }
  return out
}

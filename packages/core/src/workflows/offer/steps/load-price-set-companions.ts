import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { createStep, StepResponse } from "@medusajs/framework/workflows-sdk"

export type PriceSetCompanion = {
  price_set_id: string
  id: string
  amount: number
  currency_code: string
  min_quantity: number | null
  max_quantity: number | null
  rules: Record<string, string>
}

/**
 * Every price in a variant's PriceSet that is NOT a price-list price.
 *
 * `updatePriceSets` replaces a set's prices wholesale, so any price not handed
 * back is deleted — including other sellers' prices, because all offers on a
 * variant share one set. The companions therefore have to be read exactly and
 * completely.
 *
 * This is read with SQL rather than the query graph on purpose: the graph
 * paginates a to-many relation, and a truncated companion list does not fail
 * loudly — it silently deletes the sellers who fell off the end. That is exactly
 * what happened to two sellers on a 22-price set.
 *
 * Price-list prices are excluded because `updatePriceSets` does not manage them;
 * handing one back would be seen as a new price and duplicated as a base price.
 */
export const loadPriceSetCompanionsStep = createStep(
  "load-price-set-companions",
  async (input: { price_set_ids: string[] }, { container }) => {
    const ids = Array.from(new Set((input?.price_set_ids ?? []).filter(Boolean)))
    if (!ids.length) {
      return new StepResponse([] as PriceSetCompanion[])
    }
    const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const { rows } = await knex.raw(
      `SELECT p.id,
              p.price_set_id,
              p.amount::numeric   AS amount,
              p.currency_code,
              p.min_quantity,
              p.max_quantity,
              COALESCE(
                jsonb_object_agg(r.attribute, r.value)
                  FILTER (WHERE r.attribute IS NOT NULL),
                '{}'::jsonb
              ) AS rules
         FROM price p
         LEFT JOIN price_rule r
                ON r.price_id = p.id AND r.deleted_at IS NULL
        WHERE p.price_set_id = ANY(:ids)
          AND p.deleted_at IS NULL
          AND p.price_list_id IS NULL
        GROUP BY p.id, p.price_set_id, p.amount, p.currency_code,
                 p.min_quantity, p.max_quantity`,
      { ids },
    )
    return new StepResponse(
      (rows ?? []).map((r: any) => ({
        price_set_id: r.price_set_id,
        id: r.id,
        amount: Number(r.amount),
        currency_code: r.currency_code,
        min_quantity: r.min_quantity != null ? Number(r.min_quantity) : null,
        max_quantity: r.max_quantity != null ? Number(r.max_quantity) : null,
        rules: (r.rules ?? {}) as Record<string, string>,
      })) as PriceSetCompanion[],
    )
  },
)

import { updateOffersWorkflow } from "@mercurjs/core/workflows"
import { createRequire } from "module"

/**
 * `@medusajs/core-flows` is a dependency of packages/core, not of apps/api, so a
 * bare import from here is MODULE_NOT_FOUND — and an unresolved import at route
 * registration takes the whole marketplace API down, not just the connector.
 *
 * Adding a second copy to apps/api is the wrong fix: workflows register into a
 * global registry by name, so a duplicate module instance is a corrupted registry.
 * Anchoring the resolution at the copy packages/core already loads yields the
 * identical file path, hence the identical instance.
 */
const requireFromCore = createRequire(require.resolve("@mercurjs/core/workflows"))
const { updateInventoryLevelsWorkflow } = requireFromCore("@medusajs/core-flows")

/**
 * The only two things synchronisation is allowed to write, and it writes them
 * exactly the way the marketplace already does.
 *
 * A price is never written as a price row. It goes through updateOffersWorkflow,
 * which reattaches the `offer_id` rule that gives a seller's price its identity;
 * a hand-written price row is how PHP prices once ended up region-scoped and
 * charging the wrong seller's money.
 */

export interface OfferPriceRow { id: string; amount: number; currency_code: string }

export const readOfferPrices = async (knex: any, offerId: string): Promise<OfferPriceRow[]> => {
  const { rows } = await knex.raw(
    /**
     * `price_list_id IS NULL` is load-bearing. A negotiated price (ADR-005) or a
     * promotional price carries the SAME `offer_id` rule as the seller's own
     * price, so without this filter "the seller's price" stops being a single
     * number: the read returns several rows and which one is treated as the
     * listing price depends on row order. Synchronisation must only ever see,
     * and only ever write, the seller's base price.
     */
    `SELECT p.id, p.amount::numeric AS amount, p.currency_code
       FROM price p
       JOIN price_rule pr ON pr.price_id = p.id
                         AND pr.attribute = 'offer_id' AND pr.value = :o
                         AND pr.deleted_at IS NULL
      WHERE p.deleted_at IS NULL
        AND p.price_list_id IS NULL`,
    { o: offerId })
  return rows.map((r: any) => ({ id: r.id, amount: Number(r.amount), currency_code: r.currency_code }))
}

export const readOfferPhpPrice = async (knex: any, offerId: string): Promise<number | null> => {
  const prices = await readOfferPrices(knex, offerId)
  const php = prices.find((p) => p.currency_code === "php")
  return php ? php.amount : null
}

/**
 * Set this offer's PHP price, leaving every other currency it already carries
 * untouched. Passing only the changed currency would delete the rest: the
 * workflow treats the array as the offer's complete set of prices.
 */
export const setOfferPhpPrice = async (
  scope: any, knex: any, offerId: string, amount: number
) => {
  const current = await readOfferPrices(knex, offerId)
  const kept = current
    .filter((p) => p.currency_code !== "php")
    .map((p) => ({ id: p.id, amount: p.amount, currency_code: p.currency_code }))
  const php = current.find((p) => p.currency_code === "php")
  const prices = [
    ...kept,
    php ? { id: php.id, amount, currency_code: "php" } : { amount, currency_code: "php" },
  ]
  await updateOffersWorkflow(scope).run({ input: { offers: [{ id: offerId, prices }] } } as any)
}

export const readOfferStock = async (knex: any, offerId: string) => {
  const { rows } = await knex.raw(
    `SELECT oii.inventory_item_id, il.location_id, il.stocked_quantity, il.reserved_quantity
       FROM offer_inventory_item oii
       JOIN inventory_level il ON il.inventory_item_id = oii.inventory_item_id
                              AND il.deleted_at IS NULL
      WHERE oii.offer_id = :o AND oii.deleted_at IS NULL`,
    { o: offerId })
  return rows as Array<{
    inventory_item_id: string; location_id: string
    stocked_quantity: number; reserved_quantity: number
  }>
}

export const setOfferStock = async (
  scope: any, knex: any, offerId: string, quantity: number
): Promise<number> => {
  const levels = await readOfferStock(knex, offerId)
  if (!levels.length) return 0
  await updateInventoryLevelsWorkflow(scope).run({
    input: {
      updates: levels.map((l) => ({
        inventory_item_id: l.inventory_item_id,
        location_id: l.location_id,
        stocked_quantity: quantity,
      })),
    },
  } as any)
  return levels.length
}

import { ContainerRegistrationKeys, MedusaError } from "@medusajs/framework/utils"
import { createStep } from "@medusajs/framework/workflows-sdk"

export type OfferAvailabilityRequest = {
  items: Array<{ offer_id: string; quantity: number }>
}

/**
 * Availability is confirmed when a line is ADDED to a cart — and then never
 * again. Between adding and paying, another buyer can take the last unit, so two
 * carts holding the same final unit both completed and the seller was oversold:
 * proven with `reserved` ending up greater than `stocked`.
 *
 * This re-checks at the only moment that settles it, immediately before the
 * reservation is written. An offer that tracks no inventory at all is skipped —
 * there is nothing to run out of — and backorder-enabled offers are skipped by
 * their own setting.
 */
export const assertOfferAvailabilityStep = createStep(
  "assert-offer-availability",
  async (input: OfferAvailabilityRequest, { container }) => {
    const items = (input?.items ?? []).filter(
      (i) => i?.offer_id && Number(i.quantity) > 0,
    )
    if (!items.length) {
      return
    }

    const wanted = new Map<string, number>()
    for (const i of items) {
      wanted.set(i.offer_id, (wanted.get(i.offer_id) ?? 0) + Number(i.quantity))
    }

    const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const { rows } = await knex.raw(
      `SELECT o.id,
              o.manage_inventory,
              o.allow_backorder,
              COUNT(oii.inventory_item_id)                                  AS tracked,
              COALESCE(SUM(il.stocked_quantity - il.reserved_quantity), 0)  AS available
         FROM offer o
         LEFT JOIN offer_inventory_item oii
                ON oii.offer_id = o.id AND oii.deleted_at IS NULL
         LEFT JOIN inventory_level il
                ON il.inventory_item_id = oii.inventory_item_id AND il.deleted_at IS NULL
        WHERE o.id = ANY(:ids)
        GROUP BY o.id, o.manage_inventory, o.allow_backorder`,
      { ids: Array.from(wanted.keys()) },
    )

    for (const r of rows ?? []) {
      if (!r.manage_inventory || r.allow_backorder || Number(r.tracked) === 0) {
        continue
      }
      const need = wanted.get(r.id) ?? 0
      const available = Number(r.available)
      if (available < need) {
        throw new MedusaError(
          MedusaError.Types.NOT_ALLOWED,
          available <= 0
            ? "Sorry — that item has just sold out."
            : `Only ${available} of that item ${available === 1 ? "is" : "are"} left. ` +
              `Reduce the quantity to continue.`,
        )
      }
    }
  },
)

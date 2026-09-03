import { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import {
  ContainerRegistrationKeys,
  MedusaError,
} from "@medusajs/framework/utils"
import { addToCartWorkflow } from "@medusajs/medusa/core-flows"
import { defaultStoreCartFields, refetchCart } from "../../helpers"
import { StoreAddCartLineItemType } from "./validators"

export const POST = async (
  req: MedusaRequest<StoreAddCartLineItemType>,
  res: MedusaResponse,
) => {
  const cart_id = req.params.id
  const {
    additional_data,
    metadata,
    offer_id,
    // Defence in depth: never forward a caller-supplied price into the cart,
    // whatever the schema happens to allow. The server prices the line.
    unit_price: _ignoredUnitPrice,
    compare_at_unit_price: _ignoredCompareAt,
    ...item
  } = req.validatedBody as typeof req.validatedBody & {
    unit_price?: number
    compare_at_unit_price?: number
  }

  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
  const { data: offers } = await query.graph({
    entity: "offer",
    fields: ["id", "variant_id"],
    filters: { id: offer_id },
  })

  const offer = offers[0] as { id: string; variant_id: string } | undefined
  if (!offer) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Offer ${offer_id} not found`,
    )
  }

  /**
   * A negotiated price is quantity-bound, and a line item carries exactly one
   * unit price — so a larger quantity cannot be part-negotiated. Refuse it and
   * say what to do, rather than silently charging the listed price for units the
   * buyer believes they negotiated.
   */
  try {
    const customerId = (req as any)?.auth_context?.actor_id
    if (customerId) {
      const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const { rows } = await knex.raw(
        `SELECT quantity FROM ubid_price_proposal
          WHERE customer_id = :c AND offer_id = :o AND status = 'ACCEPTED'
            AND order_id IS NULL
            AND (entitlement_expires_at IS NULL OR entitlement_expires_at > now())
          ORDER BY quantity DESC LIMIT 1`,
        { c: customerId, o: offer_id },
      )
      const negotiated = rows?.[0]?.quantity
      if (negotiated != null && Number(item.quantity) > Number(negotiated)) {
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          `Your accepted offer covers ${negotiated} item(s). Reduce the quantity, ` +
            `or buy the rest at the listed price in a separate line.`,
        )
      }
    }
  } catch (e) {
    if (e instanceof MedusaError) {
      throw e
    }
    // a missing price-proposal table must not stop an ordinary add-to-cart
  }

  await addToCartWorkflow(req.scope).run({
    input: {
      cart_id,
      items: [
        {
          ...item,
          variant_id: offer.variant_id,
          offer_id,
          requires_shipping: true,
          metadata: { ...(metadata ?? {}), offer_id },
        },
      ],
      additional_data,
    },
  })

  const cart = await refetchCart(cart_id, req.scope, defaultStoreCartFields)
  res.status(200).json({ cart })
}

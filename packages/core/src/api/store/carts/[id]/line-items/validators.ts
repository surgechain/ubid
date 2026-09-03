import { z } from "zod"

export const StoreAddCartLineItem = z
  .object({
    offer_id: z.string().min(1, "offer_id is required"),
    quantity: z.number().int().positive(),
    /**
     * `unit_price` and `compare_at_unit_price` are deliberately NOT accepted.
     * They were passed straight into addToCartWorkflow, which honours a caller
     * supplied price, so a buyer could name their own price and complete a real
     * order at it. Price is resolved server-side from the SellerOffer's
     * `offer_id` pricing context. The schema is `.strict()`, so sending either
     * field is now rejected outright rather than silently obeyed.
     */
    metadata: z.record(z.unknown()).optional(),
    additional_data: z.record(z.unknown()).optional(),
  })
  .strict()

export type StoreAddCartLineItemType = z.infer<typeof StoreAddCartLineItem>

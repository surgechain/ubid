/**
 * What a refused PH buyer actually receives.
 *
 * NOT RUN BY THE AUTHOR — written, not executed. The supervisor runs it.
 *
 * Every refusal in this library was correct and invisible. A workflow step that
 * throws fails the workflow and the original error object is re-thrown
 * (@medusajs/workflows-sdk workflow-export.js:66), reaching
 * @medusajs/framework's error handler, which switches on `err.type || err.name`.
 * A bare `Error` matches no case and takes the default branch:
 *
 *   500 { "type": "unknown_error", "message": "An unknown error occurred." }
 *
 * For the live PH region that is the entire country offline with no legible
 * reason — createCartWorkflow auto-fills the country code from a single-country
 * region and immediately runs the governed workflow, so cart CREATION is what
 * fails, not checkout. These tests pin the fix: NOT_ALLOWED (→ 400) with the
 * message and a machine-readable reason code intact.
 *
 * Nothing here is a database test and nothing here softens a refusal: a 400
 * still fails the workflow and still writes no tax line.
 */

import fs from "fs"
import path from "path"

import { MedusaError } from "@medusajs/framework/utils"

import {
  assertCartTaxGoverned,
  assertOrderTaxGoverned,
  cartTaxSubject,
  CartTaxRefused,
  orderTaxSubject,
  TaxConfigurationDrift,
  TaxNotRepresentable,
  TaxPolicyMissing,
  TaxPolicyUnruled,
  TaxRateMissing,
  TaxRateUnusable,
  TaxRefusal,
  TaxRegionMissing,
  VatArithmeticError,
  VatBreakdownBroken,
} from "../index"
import type { SqlRunner, TaxPolicy } from "../index"

const UNRULED_PH: TaxPolicy = {
  jurisdiction: "PH",
  scope: "STANDARD",
  state: "UNRULED",
  rate_bps: null,
  pricing_mode: null,
  statutory_taxpayer: null,
  registration_state: null,
  tin: null,
  medusa_tax_rate_id: null,
  medusa_tax_region_id: "txreg_ubid_ph",
  ruling_ref: null,
  ruled_by: null,
  ruled_at: null,
}

const stubKnex: SqlRunner = {
  raw: async (sql: string) => {
    if (/to_regclass/.test(sql)) return { rows: [{ present: true }] }
    if (/FROM ubid_tax_policy/.test(sql)) {
      return { rows: [UNRULED_PH as unknown as Record<string, unknown>] }
    }
    throw new Error(`stub SQL runner reached an unexpected query: ${sql}`)
  },
}

/**
 * One instance of every refusal this library can raise. Constructed directly
 * rather than provoked, because the point is the TYPE surface: a refusal that
 * reverts to `extends Error` goes back to being a 500 and nothing else in the
 * suite would notice.
 */
const everyRefusal = (): Error[] => [
  new CartTaxRefused("PH", "RULED_BUT_NOT_ACTIVE", "detail."),
  new CartTaxRefused("PH", "RATE_NOT_THE_RULED_ONE", "detail.", "order"),
  new TaxPolicyMissing("PH", "STANDARD"),
  new TaxPolicyUnruled(UNRULED_PH, ["rate (basis points)"]),
  new TaxRegionMissing("ph"),
  new TaxRateMissing("ph", "txreg_ubid_ph"),
  new TaxRateUnusable("txrate_ph_std", "its rate is NULL"),
  new TaxConfigurationDrift(1200, 1000, "txrate_ph_std"),
  new TaxNotRepresentable(9_999, 1200, "EXCLUSIVE", "remainder"),
  new VatBreakdownBroken("1 + 1 = 3"),
  new VatArithmeticError("rate 20000 bps is outside 0–10000"),
]

describe("every refusal is a MedusaError the HTTP layer can answer with", () => {
  everyRefusal().forEach((err, index) => {
    const label = `${err.name}#${index}`

    it(`${label} is a MedusaError of type not_allowed with a reason code`, () => {
      expect(err).toBeInstanceOf(TaxRefusal)
      expect(err).toBeInstanceOf(MedusaError)
      expect(MedusaError.isMedusaError(err)).toBe(true)

      const refusal = err as TaxRefusal
      expect(refusal.type).toBe(MedusaError.Types.NOT_ALLOWED)
      expect(refusal.reason_code).toMatch(/^[A-Z][A-Z_]+$/)
      // `code` is what the error handler copies into the JSON body.
      expect(refusal.code).toBe(refusal.reason_code)
    })

    it(`${label} keeps a message an operator can act on`, () => {
      expect(err.message.length).toBeGreaterThan(40)
      expect(err.message).not.toMatch(/An unknown error occurred/)
    })
  })

  it("keeps each subclass distinguishable, so callers can still discriminate", () => {
    const names = everyRefusal().map((err) => err.name)
    expect(names).toContain("TaxPolicyUnruled")
    expect(names).toContain("CartTaxRefused")
    expect(names).not.toContain("Error")
    expect(names).not.toContain("MedusaError")
  })
})

describe("not_allowed is the type that upstream answers 400 for", () => {
  /**
   * Pinned against upstream's own source rather than asserted from memory. If a
   * Medusa upgrade moves NOT_ALLOWED out of the 400 branch, the refusals go
   * back to being opaque and this fails loudly instead of silently.
   */
  it("maps NOT_ALLOWED to statusCode 400 in @medusajs/framework's error handler", () => {
    const utilsEntry = require.resolve("@medusajs/framework/utils")
    const handlerPath = path.resolve(
      path.dirname(utilsEntry),
      "../http/middlewares/error-handler.js"
    )
    const source = fs.readFileSync(handlerPath, "utf8")

    const notAllowedCase = source.indexOf("MedusaError.Types.NOT_ALLOWED")
    expect(notAllowedCase).toBeGreaterThan(-1)

    const following = source.slice(notAllowedCase, notAllowedCase + 200)
    expect(following).toMatch(/statusCode = 400/)
    // And the default branch is the one we are escaping.
    expect(source).toMatch(/An unknown error occurred/)
  })
})

describe("the refusal a PH buyer meets today", () => {
  const phCart = {
    id: "cart_test",
    currency_code: "php",
    shipping_address: { country_code: "ph", province: null },
    items: [{ unit_price: "100.00", quantity: 1 }],
    shipping_methods: [],
  }

  it("is a 400 naming the jurisdiction, the scope and every outstanding ruling", async () => {
    const error = await assertCartTaxGoverned(
      stubKnex,
      cartTaxSubject(phCart)
    ).then(
      () => null,
      (err: Error) => err
    )

    expect(error).toBeInstanceOf(TaxPolicyUnruled)
    expect(error).toBeInstanceOf(MedusaError)
    expect((error as TaxPolicyUnruled).type).toBe(MedusaError.Types.NOT_ALLOWED)
    expect((error as TaxPolicyUnruled).reason_code).toBe("TAX_POLICY_UNRULED")
    expect(error?.message).toContain("PH/STANDARD")
    expect(error?.message).toContain("UNRULED")
    expect(error?.message).toContain("rate (basis points)")
    expect(error?.message).toContain("TIN")
  })

  it("is the same refusal, worded as an order, on the seller's order-edit path", async () => {
    const error = await assertOrderTaxGoverned(
      stubKnex,
      orderTaxSubject({
        order: {
          id: "order_test",
          currency_code: "php",
          shipping_address: { country_code: "ph", province: null },
          items: [{ unit_price: "100.00", quantity: 1 }],
          shipping_methods: [],
        },
      })
    ).then(
      () => null,
      (err: Error) => err
    )

    expect(error).toBeInstanceOf(TaxPolicyUnruled)
    expect((error as TaxPolicyUnruled).type).toBe(MedusaError.Types.NOT_ALLOWED)
  })

  it("says `order` rather than `cart` when an order edit is what was refused", () => {
    const refused = new CartTaxRefused(
      "PH",
      "RULED_BUT_NOT_ACTIVE",
      "the STANDARD policy is RULED.",
      "order"
    )
    expect(refused.message).toContain("a PH order")
    expect(refused.subject_kind).toBe("order")
  })
})

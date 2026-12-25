/**
 * Is the guard actually attached, to all three workflows, and does the ORDER
 * handler actually read an order?
 *
 * NOT RUN BY THE AUTHOR — written, not executed. The supervisor runs it.
 *
 * The previous review's finding was blunt: no test imported
 * src/workflows/hooks/set-tax-line-context.ts at all, so deleting its two
 * registration lines left 66 of 66 specs passing, and so did changing the
 * handler's `{ cart }` to `{ order }`. "The guard cannot be bypassed" was the
 * load-bearing claim of the whole lane and the only untested one.
 *
 * Two mutants this file is built to kill:
 *
 *   1. Delete any of the three `hooks.setTaxLineContext(...)` lines → the
 *      registration assertions fail.
 *   2. Register the CART handler on updateOrderTaxLinesWorkflow (the obvious
 *      "reuse" and the fail-open one, because `cartTaxSubject` of an order
 *      payload yields `country_code: ""` and every check returns on an empty
 *      country) → "refuses a PH order" fails. That one matters more than the
 *      registration count: a handler that is registered, runs, and raises
 *      nothing reads as coverage from every angle except this assertion.
 *
 * No database and no Medusa boot: core-flows is mocked down to three objects
 * with a `hooks.setTaxLineContext` each, and the SQL runner is a stub that
 * answers the two queries the governance path makes. What is under test is the
 * wiring and the reader, both of which are pure.
 */

jest.mock("@medusajs/medusa/core-flows", () => ({
  updateTaxLinesWorkflow: { hooks: { setTaxLineContext: jest.fn() } },
  upsertTaxLinesWorkflow: { hooks: { setTaxLineContext: jest.fn() } },
  updateOrderTaxLinesWorkflow: { hooks: { setTaxLineContext: jest.fn() } },
}))

import { MedusaError } from "@medusajs/framework/utils"
import {
  updateOrderTaxLinesWorkflow,
  updateTaxLinesWorkflow,
  upsertTaxLinesWorkflow,
} from "@medusajs/medusa/core-flows"

import { orderTaxSubject, TaxPolicyUnruled } from "../index"
import type { SqlRunner } from "../index"

// Importing the hook module is what performs the registrations. The import is
// the test subject, which is exactly what was missing before.
import "../../../workflows/hooks/set-tax-line-context"

type Handler = (
  payload: Record<string, unknown>,
  context: { container: { resolve: () => SqlRunner } }
) => Promise<void>

const registrations = (workflow: {
  hooks: { setTaxLineContext: unknown }
}): Handler[] =>
  (workflow.hooks.setTaxLineContext as jest.Mock).mock.calls.map(
    (call) => call[0] as Handler
  )

/**
 * A PH jurisdiction that is governed and unruled — the state the migrations
 * leave behind and the one the live database is in.
 */
const UNRULED_PH_POLICY = {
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

/**
 * A ruling record holding exactly one row: PH/STANDARD, UNRULED.
 *
 * The bind is honoured rather than ignored. `listPolicies` filters by
 * `WHERE jurisdiction = :j` and governance is opt-in per jurisdiction — the
 * opt-in being the row itself — so a stub that answers every jurisdiction with
 * the PH row is not a database with one policy, it is a database where every
 * country on earth is governed. That makes "leaves an ungoverned jurisdiction
 * alone" unprovable and, worse, it would let a reader that resolved the
 * jurisdiction from the wrong field still refuse a PH order and pass the
 * refusal assertions above. Selecting on `:j` is what keeps those assertions
 * about the jurisdiction the reader actually resolved.
 */
const stubKnex: SqlRunner = {
  raw: async (sql: string, binds?: Record<string, unknown>) => {
    if (/to_regclass/.test(sql)) {
      return { rows: [{ present: true }] }
    }
    if (/FROM ubid_tax_policy/.test(sql)) {
      // `assertTaxGovernedForAddress` upper-cases the country before querying.
      return { rows: binds?.j === "PH" ? [UNRULED_PH_POLICY] : [] }
    }
    throw new Error(`stub SQL runner reached an unexpected query: ${sql}`)
  },
}

const container = { resolve: () => stubKnex }

/** The payload shape updateOrderTaxLinesWorkflow builds, full-order branch. */
const phOrderPayload = (unitPrice = "100.00") => ({
  order: {
    id: "order_test",
    currency_code: "php",
    shipping_address: { country_code: "ph", province: null },
    items: [{ id: "orli_1", unit_price: unitPrice, quantity: 1 }],
    shipping_methods: [],
  },
})

/** The payload shape the two cart workflows build. */
const phCartPayload = () => ({
  cart: {
    id: "cart_test",
    currency_code: "php",
    shipping_address: { country_code: "ph", province: null },
    items: [{ unit_price: "100.00", quantity: 1 }],
    shipping_methods: [],
  },
})

describe("the guard is registered on every workflow that writes a tax line", () => {
  it("registers exactly one handler on updateTaxLinesWorkflow (cart force-refresh)", () => {
    expect(registrations(updateTaxLinesWorkflow)).toHaveLength(1)
  })

  it("registers exactly one handler on upsertTaxLinesWorkflow (incremental cart)", () => {
    expect(registrations(upsertTaxLinesWorkflow)).toHaveLength(1)
  })

  it("registers exactly one handler on updateOrderTaxLinesWorkflow (the order path)", () => {
    // The third writer. createOrderWorkflow, draft orders, order-edit
    // add-item, and every claim/exchange/return shipping-method workflow reach
    // getItemTaxLinesStep through this one.
    expect(registrations(updateOrderTaxLinesWorkflow)).toHaveLength(1)
  })

  it("does not hand the order workflow the cart handler", () => {
    const [cartHandler] = registrations(updateTaxLinesWorkflow)
    const [upsertHandler] = registrations(upsertTaxLinesWorkflow)
    const [orderHandler] = registrations(updateOrderTaxLinesWorkflow)

    expect(upsertHandler).toBe(cartHandler)
    expect(orderHandler).not.toBe(cartHandler)
  })
})

describe("the registered ORDER handler refuses, rather than merely existing", () => {
  it("refuses a PH order whose STANDARD policy is unruled", async () => {
    // The assertion the fail-open mutant dies on. If the order handler reads
    // `{ cart }`, this payload yields country_code "" and the handler resolves.
    const [orderHandler] = registrations(updateOrderTaxLinesWorkflow)
    await expect(orderHandler(phOrderPayload(), { container })).rejects.toThrow(
      TaxPolicyUnruled
    )
  })

  it("refuses it as a 400-shaped MedusaError, not an opaque failure", async () => {
    const [orderHandler] = registrations(updateOrderTaxLinesWorkflow)
    await expect(
      orderHandler(phOrderPayload(), { container })
    ).rejects.toMatchObject({ type: MedusaError.Types.NOT_ALLOWED })
  })

  it("leaves an ungoverned jurisdiction's order alone", async () => {
    const [orderHandler] = registrations(updateOrderTaxLinesWorkflow)
    const payload = {
      order: {
        id: "order_gb",
        currency_code: "gbp",
        shipping_address: { country_code: "gb", province: null },
        items: [{ unit_price: "100.00", quantity: 1 }],
        shipping_methods: [],
      },
    }
    await expect(orderHandler(payload, { container })).resolves.toBeUndefined()
  })

  it("would have been fail-open: the CART handler sees nothing in an order payload", async () => {
    // Not a defence of the cart handler — a record of why the two are separate.
    // This is precisely what registering `governCartTaxLines` on the order
    // workflow would have done to every PH order edit.
    const [cartHandler] = registrations(updateTaxLinesWorkflow)
    await expect(
      cartHandler(phOrderPayload(), { container })
    ).resolves.toBeUndefined()
  })

  it("and the cart handler still refuses a cart payload", async () => {
    const [cartHandler] = registrations(updateTaxLinesWorkflow)
    await expect(cartHandler(phCartPayload(), { container })).rejects.toThrow(
      TaxPolicyUnruled
    )
  })
})

describe("the order subject reader", () => {
  it("reads the order, not a cart", () => {
    const subject = orderTaxSubject(phOrderPayload())
    expect(subject.order_id).toBe("order_test")
    expect(subject.address).toEqual({ country_code: "ph", province_code: null })
    expect(subject.taxable_amounts_minor).toEqual([10_000])
  })

  it("reads nothing out of a cart-shaped payload, which is why it is separate", () => {
    const subject = orderTaxSubject(phCartPayload())
    expect(subject.address.country_code).toBe("")
    expect(subject.taxable_amounts_minor).toEqual([])
  })

  it("taxes the named items on a partial call, not the whole order", () => {
    // update-tax-lines.js:203 — with item_ids given, `items` is what upstream
    // hands getItemTaxLinesStep; the order's other lines are not re-taxed.
    const subject = orderTaxSubject({
      order: {
        id: "order_test",
        currency_code: "php",
        shipping_address: { country_code: "ph", province: null },
        items: [{ unit_price: "999.00", quantity: 1 }],
        shipping_methods: [{ amount: "500.00" }],
      },
      items: [{ id: "orli_new", unit_price: "25.00", quantity: 2 }],
    })
    expect(subject.taxable_amounts_minor).toEqual([5_000])
  })

  it("taxes the whole order when neither items nor shipping methods are named", () => {
    const subject = orderTaxSubject({
      order: {
        id: "order_test",
        currency_code: "php",
        shipping_address: { country_code: "ph", province: null },
        items: [{ unit_price: "10.00", quantity: 3 }],
        shipping_methods: [{ amount: "150.00" }],
      },
    })
    expect(subject.taxable_amounts_minor).toEqual([3_000, 15_000])
  })

  it("honours the input.shipping_address override, which outranks the order's own", () => {
    // get-item-tax-lines.js:7 — `shippingAddress ?? orderOrCart.shipping_address`.
    // Governing the order's address while upstream taxes the override would be
    // governing the wrong jurisdiction.
    const subject = orderTaxSubject({
      ...phOrderPayload(),
      shipping_address: { country_code: "ph", province: "ph-00" },
    })
    expect(subject.address).toEqual({
      country_code: "ph",
      province_code: "ph-00",
    })
    expect(subject.address_is_override).toBe(true)
  })

  it("falls back to the order's address when the override is absent or empty", () => {
    const absent = orderTaxSubject(phOrderPayload())
    expect(absent.address_is_override).toBe(false)
    expect(absent.address.country_code).toBe("ph")

    const empty = orderTaxSubject({
      ...phOrderPayload(),
      shipping_address: { country_code: null },
    })
    expect(empty.address_is_override).toBe(false)
    expect(empty.address.country_code).toBe("ph")
  })

  it("reads nothing out of a payload that is not an object", () => {
    expect(orderTaxSubject(null)).toEqual({
      order_id: null,
      currency_code: null,
      address: { country_code: "", province_code: null },
      address_is_override: false,
      taxable_amounts_minor: [],
    })
  })
})

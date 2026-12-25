/**
 * Shipping against a real PostgreSQL: the inbox, the state machine, booking
 * idempotency, orphan-waybill recovery, multi-seller isolation, and the DDL
 * constraints that make the impossible states impossible.
 *
 * Everything runs against a mock carrier. No credentials, no network.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import * as inbox from "../inbox"
import { processEvent, processPending } from "../process"
import { bookShipment, bookingKeyFor, cancelShipment, ShipmentCancelled } from "../booking"
import { toParcel } from "../shippability"
import {
  clearCarriers, registerCarrier, BookingFailed,
  type BookRequest, type CarrierCapabilities, type UbidCarrier,
} from "../carrier/base"
import { MockPhCarrier, MOCK_STATUS_MAP } from "../carrier/mock-ph"
import { InvalidDestination, InvalidOrigin, OriginNotServiceable } from "../origin"
import type { Booking, Quote } from "../types"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const DB = `ubid_shipping_test_${Date.now()}`
let client: Client

const conn = (database: string) =>
  new Client({
    host: process.env.DB_HOST ?? "127.0.0.1",
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USERNAME ?? "mercur",
    password: process.env.DB_PASSWORD,
    database,
  })

const knex = {
  raw: async (sql: string, binds: Record<string, unknown> = {}) => {
    const names: string[] = []
    const text = sql.replace(/(?<!:):(\w+)/g, (_m, name) => {
      names.push(name)
      return `$${names.length}`
    })
    const res = await client.query(text, names.map((n) => binds[n]))
    return { rows: res.rows }
  },
}

const ORIGIN = {
  seller_id: "sel_a", contact_name: "Juan dela Cruz", contact_phone: "09171234567",
  country_code: "ph", region: "NCR", province: "Metro Manila",
  city_municipality: "Quezon City", barangay: "Barangay Holy Spirit",
  street_address: "12 Mahogany St", postal_code: "1127",
}
const DEST = {
  country_code: "ph", region: "Region VII", province: "Cebu",
  city_municipality: "Cebu City", barangay: "Barangay Lahug",
  street_address: "9 Salinas Drive", postal_code: "6000",
  contact_name: "Maria Santos", contact_phone: "+639181234567",
}
const PARCEL = toParcel({
  variant_id: "var_shoe", weight_grams: 900, length_mm: 330, width_mm: 220,
  height_mm: 130, source: "SELLER", shippable_state: "SHIPPABLE",
})

const MAPS = { mock_ph: MOCK_STATUS_MAP }

const bookInput = (order_id: string, seller_id: string, over: Record<string, unknown> = {}) => ({
  // One fulfillment per order unless a test says otherwise: the key is scoped
  // to the fulfillment, so a second parcel of the same order has to name it.
  order_id, seller_id, fulfillment_id: `ful_${order_id}`,
  carrier_id: "mock_ph", service_code: "STD",
  origin: { ...ORIGIN, seller_id }, origin_serviceability: "SERVICEABLE" as const,
  destination: DEST, parcel: PARCEL, currency_code: "php",
  quoted_amount_minor: 14500, ...over,
})

/**
 * A carrier that is NOT key-idempotent: every `book()` issues a fresh waybill
 * and bills for it. Real carriers differ on this, and the ones that do not
 * deduplicate are exactly the ones a blind retry charges twice — so the
 * recovery paths have to be proven against one that forgets.
 */
class ForgetfulCarrier implements UbidCarrier {
  readonly id = "forgetful_ph"
  readonly capabilities: CarrierCapabilities = {
    rating: true, booking: true, label: true, pickup_scheduling: false,
    tracking_webhook: false, tracking_polling: false, cancellation: true,
    returns: false, cod: false, simulated: true,
  }
  books = 0
  private issued = new Map<string, Booking>()

  isConnected() { return true }
  async serviceability() { return { ok: true } }
  async rate(): Promise<Quote[]> { return [] }
  async book(req: BookRequest): Promise<Booking> {
    this.books += 1
    const booking: Booking = {
      carrier: this.id, awb: `FORGET${this.books}`, label_ref: null,
      charged_weight_grams: req.parcel.chargeable_weight_grams,
    }
    this.issued.set(req.booking_key, booking)
    return booking
  }
  async findBooking(booking_key: string) { return this.issued.get(booking_key) ?? null }
  async cancel() { return { cancelled: true } }
  async label() { return null }
}

const stateOf = async (id: string) =>
  (await knex.raw(`SELECT * FROM ubid_shipment WHERE id = :id`, { id })).rows[0]

beforeAll(async () => {
  const a = conn("postgres")
  await a.connect()
  await a.query(`CREATE DATABASE "${DB}"`)
  await a.end()
  client = conn(DB)
  await client.connect()
  await client.query(fs.readFileSync(path.join(MIGRATIONS, "2026-09-04-ubid-shipping.sql"), "utf8"))
}, 60000)

afterAll(async () => {
  if (client) await client.end()
  const a = conn("postgres")
  await a.connect()
  await a.query(`DROP DATABASE IF EXISTS "${DB}"`)
  await a.end()
}, 60000)

beforeEach(async () => {
  clearCarriers()
  await client.query("TRUNCATE ubid_shipment, ubid_shipment_event, ubid_seller_pickup_address, ubid_variant_shipping, ubid_carrier_account")
})
afterEach(() => clearCarriers())

describe("DDL — states the schema refuses to hold", () => {
  it("SHIPPABLE without all four measurements is rejected by the database", async () => {
    await expect(client.query(
      `INSERT INTO ubid_variant_shipping (variant_id, weight_grams, shippable_state, source)
       VALUES ('v1', 900, 'SHIPPABLE', 'SELLER')`
    )).rejects.toThrow(/ubid_vs_shippable_complete_ck/)
  })

  it("SHIPPABLE with measurements but no stated source is rejected", async () => {
    await expect(client.query(
      `INSERT INTO ubid_variant_shipping
         (variant_id, weight_grams, length_mm, width_mm, height_mm, shippable_state, source)
       VALUES ('v2', 900, 330, 220, 130, 'SHIPPABLE', 'UNSET')`
    )).rejects.toThrow(/ubid_vs_shippable_complete_ck/)
  })

  it("a zero or negative measurement is rejected — zero is wrong, not missing", async () => {
    for (const [col, val] of [["weight_grams", 0], ["length_mm", -5]] as const) {
      await expect(client.query(
        `INSERT INTO ubid_variant_shipping (variant_id, ${col}) VALUES ('v_${col}', ${val})`
      )).rejects.toThrow(/positive_ck/)
    }
  })

  it("a PH pickup address with a blank barangay is rejected", async () => {
    await expect(client.query(
      `INSERT INTO ubid_seller_pickup_address
         (id, seller_id, contact_name, contact_phone, region, province,
          city_municipality, barangay, street_address, postal_code)
       VALUES ('a1','sel_a','Juan','09171234567','NCR','Metro Manila','QC','   ','12 St','1127')`
    )).rejects.toThrow(/ubid_spa_ph_barangay_ck/)
  })

  it("SERVICEABLE cannot be self-asserted without a verification timestamp", async () => {
    await expect(client.query(
      `INSERT INTO ubid_seller_pickup_address
         (id, seller_id, contact_name, contact_phone, region, province,
          city_municipality, barangay, street_address, postal_code, serviceability)
       VALUES ('a2','sel_a','Juan','09171234567','NCR','MM','QC','Brgy','12 St','1127','SERVICEABLE')`
    )).rejects.toThrow(/ubid_spa_serviceable_verified_ck/)
  })

  it("only one default pickup address per seller", async () => {
    const ins = (id: string) => client.query(
      `INSERT INTO ubid_seller_pickup_address
         (id, seller_id, contact_name, contact_phone, region, province,
          city_municipality, barangay, street_address, postal_code, is_default)
       VALUES ($1,'sel_a','Juan','09171234567','NCR','MM','QC','Brgy','12 St','1127', true)`, [id])
    await ins("d1")
    await expect(ins("d2")).rejects.toThrow(/ubid_spa_one_default_idx/)
  })

  it("a shipment past booking without a waybill is refused", async () => {
    await expect(client.query(
      `INSERT INTO ubid_shipment (id, order_id, seller_id, carrier, service_code, state)
       VALUES ('s1','o1','sel_a','mock_ph','STD','IN_TRANSIT')`
    )).rejects.toThrow(/ubid_shp_awb_required_ck/)
  })

  it("a quote of zero is refused — rating failure must never price at nothing", async () => {
    await expect(client.query(
      `INSERT INTO ubid_shipment (id, order_id, seller_id, carrier, service_code, quoted_amount_minor)
       VALUES ('s2','o1','sel_a','mock_ph','STD', 0)`
    )).rejects.toThrow(/ubid_shp_quote_positive_ck/)
  })

  it("one waybill exists once per carrier", async () => {
    const ins = (id: string) => client.query(
      `INSERT INTO ubid_shipment (id, order_id, seller_id, carrier, service_code, state, awb)
       VALUES ($1,'o1','sel_a','mock_ph','STD','BOOKED','AWB1')`, [id])
    await ins("s3")
    await expect(ins("s4")).rejects.toThrow(/ubid_shp_awb_uk/)
  })

  it("an unverified event can never be marked PROCESSED", async () => {
    await client.query(
      `INSERT INTO ubid_shipment_event (id, carrier, carrier_event_id, event_type, payload, signature_verified)
       VALUES ('e1','mock_ph','ev1','tracking','{}'::jsonb, false)`)
    await expect(client.query(
      `UPDATE ubid_shipment_event SET status='PROCESSED', processed_at=now() WHERE id='e1'`
    )).rejects.toThrow(/ubid_se_verified_before_processed_ck/)
  })

  it("PROCESSED and processed_at cannot disagree", async () => {
    await client.query(
      `INSERT INTO ubid_shipment_event (id, carrier, carrier_event_id, event_type, payload, signature_verified)
       VALUES ('e2','mock_ph','ev2','tracking','{}'::jsonb, true)`)
    await expect(client.query(
      `UPDATE ubid_shipment_event SET status='PROCESSED' WHERE id='e2'`
    )).rejects.toThrow(/ubid_se_processed_ts_ck/)
    await expect(client.query(
      `UPDATE ubid_shipment_event SET status='FAILED', processed_at=now() WHERE id='e2'`
    )).rejects.toThrow(/ubid_se_processed_ts_ck/)
  })
})

describe("the carrier event inbox", () => {
  it("records an event once; a redelivery is accepted:false, not an error", async () => {
    const ev = { carrier: "mock_ph", carrier_event_id: "ev_1", awb: "AWB1",
      event_type: "tracking", raw_status: "IN_TRANSIT", payload: {}, signature_verified: true }
    const first = await inbox.record(knex, ev)
    const second = await inbox.record(knex, ev)
    expect(first.accepted).toBe(true)
    expect(second.accepted).toBe(false)
    const { rows } = await knex.raw(`SELECT count(*)::int c FROM ubid_shipment_event`)
    expect(rows[0].c).toBe(1)
  })

  it("refuses an event with no carrier id — an undeduplicatable event is unbounded duplicates", async () => {
    await expect(inbox.record(knex, {
      carrier: "mock_ph", carrier_event_id: "", event_type: "t", payload: {}, signature_verified: true,
    })).rejects.toThrow(/cannot be deduplicated/)
  })

  it("refuses an unattributable event with no carrier", async () => {
    await expect(inbox.record(knex, {
      carrier: "", carrier_event_id: "x", event_type: "t", payload: {}, signature_verified: true,
    })).rejects.toThrow(/unattributable/)
  })
})

describe("booking", () => {
  it("books, records the waybill, and is idempotent on replay", async () => {
    registerCarrier(new MockPhCarrier())
    const a = await bookShipment(knex, bookInput("order_1", "sel_a"))
    const b = await bookShipment(knex, bookInput("order_1", "sel_a"))
    expect(a.booking.awb).toBe(b.booking.awb)
    expect(a.shipment_id).toBe(b.shipment_id)
    const { rows } = await knex.raw(`SELECT count(*)::int c FROM ubid_shipment`)
    expect(rows[0].c).toBe(1)
    expect((await stateOf(a.shipment_id)).state).toBe("BOOKED")
  })

  it("derives the booking key from order, seller AND fulfillment", () => {
    // A retry of the same fulfillment collides, which is the point. A DIFFERENT
    // fulfillment of the same order is a different parcel and must not.
    expect(bookingKeyFor("order_1", "sel_a", "ful_1"))
      .toBe(bookingKeyFor("order_1", "sel_a", "ful_1"))
    expect(bookingKeyFor("order_1", "sel_a", "ful_1"))
      .not.toBe(bookingKeyFor("order_1", "sel_b", "ful_1"))
    expect(bookingKeyFor("order_1", "sel_a", "ful_1"))
      .not.toBe(bookingKeyFor("order_1", "sel_a", "ful_2"))
  })

  it("🔑 two fulfilments of ONE order get TWO waybills — Medusa fulfils partially", async () => {
    // The defect: keyed on (order, seller) the second parcel collides with the
    // first and is handed its AWB. One waybill, two boxes, and the second box
    // travels against a waybill that describes the first.
    registerCarrier(new MockPhCarrier())
    const first = await bookShipment(knex, bookInput("order_split", "sel_a", { fulfillment_id: "ful_1" }))
    const second = await bookShipment(knex, bookInput("order_split", "sel_a", { fulfillment_id: "ful_2" }))

    expect(second.booking.awb).not.toBe(first.booking.awb)
    expect(second.shipment_id).not.toBe(first.shipment_id)
    const { rows } = await knex.raw(
      `SELECT count(*)::int c FROM ubid_shipment WHERE order_id='order_split'`)
    expect(rows[0].c).toBe(2)
  })

  it("but a RETRY of the same fulfillment still collides on one waybill", async () => {
    registerCarrier(new MockPhCarrier())
    const a = await bookShipment(knex, bookInput("order_same", "sel_a", { fulfillment_id: "ful_1" }))
    const b = await bookShipment(knex, bookInput("order_same", "sel_a", { fulfillment_id: "ful_1" }))
    expect(b.booking.awb).toBe(a.booking.awb)
    const { rows } = await knex.raw(
      `SELECT count(*)::int c FROM ubid_shipment WHERE order_id='order_same'`)
    expect(rows[0].c).toBe(1)
  })

  it("refuses a booking with no fulfillment, rather than using the colliding key", async () => {
    registerCarrier(new MockPhCarrier())
    await expect(bookShipment(knex, bookInput("order_nf", "sel_a", { fulfillment_id: "" })))
      .rejects.toThrow(/fulfillment id/)
    const { rows } = await knex.raw(
      `SELECT count(*)::int c FROM ubid_shipment WHERE order_id='order_nf'`)
    expect(rows[0].c).toBe(0)
  })

  it("🔑 loses the INSERT race and still writes its waybill to the winner's row", async () => {
    // The row appears between our read and our insert. `ON CONFLICT DO NOTHING`
    // then inserts nothing, so without reading the winner's row back the id we
    // hold names no row: every later write hits 0 rows and the carrier's answer
    // — a real, billable waybill — is persisted nowhere at all.
    registerCarrier(new MockPhCarrier())
    const key = bookingKeyFor("order_race", "sel_a", "ful_order_race")
    let injected = false
    const racing = {
      raw: async (sql: string, binds: Record<string, unknown> = {}) => {
        const res = await knex.raw(sql, binds)
        if (!injected && sql.includes("WHERE booking_key = :k") && res.rows.length === 0) {
          injected = true
          await knex.raw(
            `INSERT INTO ubid_shipment
               (id, order_id, seller_id, carrier, service_code, state, currency_code, booking_key)
             VALUES ('ubshp_winner','order_race','sel_a','mock_ph','STD','BOOKING','php', :k)`,
            { k: key }
          )
        }
        return res
      },
    }

    const r = await bookShipment(racing, bookInput("order_race", "sel_a"))
    expect(injected).toBe(true)
    expect(r.shipment_id).toBe("ubshp_winner")

    const { rows } = await knex.raw(
      `SELECT id, awb, state FROM ubid_shipment WHERE order_id='order_race'`)
    expect(rows).toHaveLength(1)
    expect(rows[0].awb).toBe(r.booking.awb)
    expect(rows[0].state).toBe("BOOKED")
  })

  it("🔑 a row stuck in BOOKING asks the carrier before booking a second waybill", async () => {
    // The crash case: the process died between `carrier.book` and the UPDATE.
    // The waybill exists and is billable; booking again buys a second one.
    const carrier = new ForgetfulCarrier()
    registerCarrier(carrier)
    const first = await bookShipment(knex, bookInput("order_crash", "sel_a", { carrier_id: "forgetful_ph" }))
    expect(carrier.books).toBe(1)
    await knex.raw(
      `UPDATE ubid_shipment SET state='BOOKING', awb=NULL, booked_at=NULL WHERE id=:id`,
      { id: first.shipment_id }
    )

    const retry = await bookShipment(knex, bookInput("order_crash", "sel_a", { carrier_id: "forgetful_ph" }))

    expect(carrier.books).toBe(1)
    expect(retry.booking.awb).toBe("FORGET1")
    expect(retry.recovered).toBe(true)
    expect((await stateOf(retry.shipment_id)).state).toBe("BOOKED")
  })

  it("and books normally when the carrier holds nothing for a stuck row", async () => {
    // The positive control: recovery must not turn a genuinely unbooked row
    // into a permanent refusal.
    const carrier = new ForgetfulCarrier()
    registerCarrier(carrier)
    const key = bookingKeyFor("order_stuck", "sel_a", "ful_order_stuck")
    await knex.raw(
      `INSERT INTO ubid_shipment
         (id, order_id, seller_id, carrier, service_code, state, currency_code, booking_key)
       VALUES ('ubshp_stuck','order_stuck','sel_a','forgetful_ph','STD','BOOKING','php', :k)`,
      { k: key }
    )

    const r = await bookShipment(knex, bookInput("order_stuck", "sel_a", { carrier_id: "forgetful_ph" }))
    expect(r.shipment_id).toBe("ubshp_stuck")
    expect(r.recovered).toBe(false)
    expect(r.booking.awb).toBe("FORGET1")
    expect((await stateOf("ubshp_stuck")).state).toBe("BOOKED")
  })

  it("🔑 a CANCELLED key is never re-booked, and never hands back the dead waybill", async () => {
    registerCarrier(new MockPhCarrier())
    const r = await bookShipment(knex, bookInput("order_cx", "sel_a"))
    expect((await cancelShipment(knex, r.shipment_id)).cancelled).toBe(true)

    await expect(bookShipment(knex, bookInput("order_cx", "sel_a")))
      .rejects.toThrow(ShipmentCancelled)

    const { rows } = await knex.raw(
      `SELECT state, awb FROM ubid_shipment WHERE order_id='order_cx'`)
    expect(rows).toHaveLength(1)
    expect(rows[0].state).toBe("CANCELLED")
    expect(rows[0].awb).toBe(r.booking.awb)
  })

  it("FAILS CLOSED on a seller with no origin", async () => {
    registerCarrier(new MockPhCarrier())
    await expect(bookShipment(knex, bookInput("order_2", "sel_a", { origin: null })))
      .rejects.toThrow(InvalidOrigin)
    const { rows } = await knex.raw(`SELECT count(*)::int c FROM ubid_shipment`)
    expect(rows[0].c).toBe(0)
  })

  it("FAILS CLOSED on an unverified origin, before any carrier call", async () => {
    registerCarrier(new MockPhCarrier())
    await expect(bookShipment(knex, bookInput("order_3", "sel_a", { origin_serviceability: "UNKNOWN" })))
      .rejects.toThrow(OriginNotServiceable)
  })

  it("⛔ FAILS CLOSED on a destination with no barangay, and writes no row", async () => {
    // The origin gate was the only one on this path. A destination missing the
    // level a PH rider routes the last mile on is complete by Medusa's rules
    // and undeliverable by a courier's, and the waybill is bought before anyone
    // finds out.
    registerCarrier(new MockPhCarrier())
    const { barangay: _dropped, ...noBarangay } = DEST
    await expect(bookShipment(
      knex, bookInput("order_dest_1", "sel_dest", { destination: noBarangay })
    )).rejects.toThrow(InvalidDestination)
    const { rows } = await knex.raw(
      `SELECT count(*)::int c FROM ubid_shipment WHERE seller_id = :s`, { s: "sel_dest" }
    )
    expect(rows[0].c).toBe(0)
  })

  it("⛔ FAILS CLOSED on a destination with no region — the level above the province", async () => {
    registerCarrier(new MockPhCarrier())
    const { region: _dropped, ...noRegion } = DEST
    await expect(bookShipment(
      knex, bookInput("order_dest_2", "sel_dest2", { destination: noRegion })
    )).rejects.toThrow(/missing: region/)
    const { rows } = await knex.raw(
      `SELECT count(*)::int c FROM ubid_shipment WHERE seller_id = :s`, { s: "sel_dest2" }
    )
    expect(rows[0].c).toBe(0)
  })

  it("a malformed destination postal code is refused, not rounded off", async () => {
    registerCarrier(new MockPhCarrier())
    await expect(bookShipment(knex, bookInput("order_dest_3", "sel_dest3", {
      destination: { ...DEST, postal_code: "600" },
    }))).rejects.toThrow(/four digits/)
  })

  it("🔑 the ORIGIN gate still speaks first when BOTH ends are unusable", async () => {
    // Otherwise an operator chasing an unverified seller address is sent to the
    // buyer's address instead, and the seller stays unverified.
    registerCarrier(new MockPhCarrier())
    await expect(bookShipment(knex, bookInput("order_dest_4", "sel_dest4", {
      origin: null, destination: { ...DEST, barangay: "" },
    }))).rejects.toThrow(InvalidOrigin)
  })

  it("recovers an ORPHAN waybill instead of booking a second one", async () => {
    // The dangerous case: the call timed out but the carrier holds a waybill.
    registerCarrier(new MockPhCarrier({ booking_timeout: true, orphan_awb: "MOCKPH-ORPHAN-1" }))
    const r = await bookShipment(knex, bookInput("order_4", "sel_a"))
    expect(r.recovered).toBe(true)
    expect(r.booking.awb).toBe("MOCKPH-ORPHAN-1")
    const { rows } = await knex.raw(`SELECT count(*)::int c FROM ubid_shipment`)
    expect(rows[0].c).toBe(1)
  })

  it("a timeout with NO waybill leaves the shipment DRAFT, never BOOKED", async () => {
    registerCarrier(new MockPhCarrier({ booking_timeout: true, orphan_awb: null }))
    await expect(bookShipment(knex, bookInput("order_5", "sel_a"))).rejects.toThrow(BookingFailed)
    const { rows } = await knex.raw(`SELECT state, awb, failure_reason FROM ubid_shipment WHERE order_id='order_5'`)
    expect(rows[0].state).toBe("DRAFT")
    expect(rows[0].awb).toBeNull()
    expect(rows[0].failure_reason).toContain("timeout")
  })

  it("cancels before pickup", async () => {
    registerCarrier(new MockPhCarrier())
    const r = await bookShipment(knex, bookInput("order_6", "sel_a"))
    expect((await cancelShipment(knex, r.shipment_id)).cancelled).toBe(true)
    expect((await stateOf(r.shipment_id)).state).toBe("CANCELLED")
  })

  it("REFUSES to cancel after pickup, and leaves the state untouched", async () => {
    const carrier = new MockPhCarrier()
    registerCarrier(carrier)
    const r = await bookShipment(knex, bookInput("order_7", "sel_a"))
    carrier.markPickedUp(r.booking.awb)
    const res = await cancelShipment(knex, r.shipment_id)
    expect(res.cancelled).toBe(false)
    expect(res.reason).toContain("already picked up")
    expect((await stateOf(r.shipment_id)).state).toBe("BOOKED")
  })
})

describe("event processing — the failure matrix", () => {
  const book = async (order: string, seller: string) => {
    registerCarrier(new MockPhCarrier())
    return bookShipment(knex, bookInput(order, seller))
  }
  const deliver = async (awb: string, status: string, id: string, occurred?: string) => {
    const { row } = await inbox.record(knex, {
      carrier: "mock_ph", carrier_event_id: id, awb, event_type: "tracking",
      raw_status: status, occurred_at: occurred ?? null, payload: { awb, status },
      signature_verified: true,
    })
    return row
  }

  it("walks the happy path to DELIVERED and stamps delivered_at", async () => {
    const r = await book("order_10", "sel_a")
    for (const [i, s] of ["PICKED_UP", "IN_TRANSIT", "OUT_FOR_DELIVERY", "DELIVERED"].entries()) {
      const ev = await deliver(r.booking.awb, s, `h${i}`)
      expect((await processEvent(knex, ev, MAPS)).result).toBe("APPLIED")
    }
    const s = await stateOf(r.shipment_id)
    expect(s.state).toBe("DELIVERED")
    expect(s.delivered_at).not.toBeNull()
  })

  it("a DUPLICATE tracking event changes nothing", async () => {
    const r = await book("order_11", "sel_a")
    const e1 = await deliver(r.booking.awb, "IN_TRANSIT", "d1")
    expect((await processEvent(knex, e1, MAPS)).result).toBe("APPLIED")
    // Same event id: the inbox refuses the second copy outright.
    const again = await inbox.record(knex, {
      carrier: "mock_ph", carrier_event_id: "d1", awb: r.booking.awb,
      event_type: "tracking", raw_status: "IN_TRANSIT", payload: {}, signature_verified: true })
    expect(again.accepted).toBe(false)
    // A different id carrying the same status is a duplicate of MEANING.
    const e2 = await deliver(r.booking.awb, "IN_TRANSIT", "d2")
    const out = await processEvent(knex, e2, MAPS)
    expect(out.result).toBe("IGNORED")
    expect((out as any).reason).toBe("duplicate")
    expect((await stateOf(r.shipment_id)).state).toBe("IN_TRANSIT")
  })

  it("an OUT-OF-ORDER event never walks the shipment backwards", async () => {
    const r = await book("order_12", "sel_a")
    for (const [i, s] of ["PICKED_UP", "IN_TRANSIT", "OUT_FOR_DELIVERY"].entries()) {
      await processEvent(knex, await deliver(r.booking.awb, s, `o${i}`), MAPS)
    }
    const late = await deliver(r.booking.awb, "PICKED_UP", "o_late")
    const out = await processEvent(knex, late, MAPS)
    expect(out.result).toBe("IGNORED")
    expect((out as any).reason).toBe("stale")
    expect((await stateOf(r.shipment_id)).state).toBe("OUT_FOR_DELIVERY")
  })

  it("a late event after DELIVERED cannot un-deliver the parcel", async () => {
    const r = await book("order_13", "sel_a")
    await processEvent(knex, await deliver(r.booking.awb, "DELIVERED", "t1"), MAPS)
    const out = await processEvent(knex, await deliver(r.booking.awb, "IN_TRANSIT", "t2"), MAPS)
    expect(out.result).toBe("IGNORED")
    expect((out as any).reason).toBe("terminal")
    expect((await stateOf(r.shipment_id)).state).toBe("DELIVERED")
  })

  it("an UNKNOWN carrier status is REFUSED, never guessed into a state", async () => {
    const r = await book("order_14", "sel_a")
    await processEvent(knex, await deliver(r.booking.awb, "IN_TRANSIT", "u0"), MAPS)
    const out = await processEvent(knex, await deliver(r.booking.awb, "WEATHER_HOLD_TYPHOON", "u1"), MAPS)
    expect(out.result).toBe("REFUSED")
    // The state did not move, and specifically did not become DELIVERED.
    expect((await stateOf(r.shipment_id)).state).toBe("IN_TRANSIT")
    const { rows } = await knex.raw(`SELECT status, processed_at FROM ubid_shipment_event WHERE carrier_event_id='u1'`)
    expect(rows[0].status).toBe("REFUSED")
    expect(rows[0].processed_at).toBeNull()
  })

  it("an UNVERIFIED event is refused before it can touch shipment state", async () => {
    const r = await book("order_15", "sel_a")
    const { row } = await inbox.record(knex, {
      carrier: "mock_ph", carrier_event_id: "unv1", awb: r.booking.awb,
      event_type: "tracking", raw_status: "DELIVERED", payload: {}, signature_verified: false })
    const out = await processEvent(knex, row, MAPS)
    expect(out.result).toBe("REFUSED")
    expect((await stateOf(r.shipment_id)).state).toBe("BOOKED")
  })

  it("an event with NO waybill is REFUSED terminally, not retried forever", async () => {
    // Unattributable by construction: no waybill means it can never be matched
    // to a shipment, so leaving it retryable would have the sweep pick it up
    // on every pass, for ever, while it can never succeed.
    const { row } = await inbox.record(knex, {
      carrier: "mock_ph", carrier_event_id: "no_awb_1", awb: null,
      event_type: "tracking", raw_status: "DELIVERED", payload: {}, signature_verified: true })
    const out = await processEvent(knex, row, MAPS)
    expect(out.result).toBe("REFUSED")
    expect((out as any).reason).toContain("no waybill")
    const { rows } = await knex.raw(
      `SELECT status, processed_at FROM ubid_shipment_event WHERE carrier_event_id='no_awb_1'`)
    expect(rows[0].status).toBe("REFUSED")
    expect(rows[0].processed_at).toBeNull()
    // And specifically: it is not left in a state the sweep will retry.
    const pending = await inbox.listPending(knex)
    expect(pending.map((p: any) => p.carrier_event_id)).not.toContain("no_awb_1")
  })

  it("an event for an unknown waybill stays retryable rather than being discarded", async () => {
    // Tracking can outrun the booking commit; discarding it would lose a real update.
    const ev = await deliver("AWB_NOT_YET", "IN_TRANSIT", "early1")
    const out = await processEvent(knex, ev, MAPS)
    expect(out.result).toBe("FAILED")
    const { rows } = await knex.raw(`SELECT status, processed_at FROM ubid_shipment_event WHERE carrier_event_id='early1'`)
    expect(rows[0].status).toBe("FAILED")
    expect(rows[0].processed_at).toBeNull()
  })

  it("a failed event is picked up again by the sweep and converges", async () => {
    const early = await deliver("AWB_LATE", "IN_TRANSIT", "conv1")
    expect((await processEvent(knex, early, MAPS)).result).toBe("FAILED")
    // The shipment appears afterwards.
    await client.query(
      `INSERT INTO ubid_shipment (id, order_id, seller_id, carrier, service_code, state, awb)
       VALUES ('s_late','order_16','sel_a','mock_ph','STD','BOOKED','AWB_LATE')`)
    const tally = await processPending(knex, MAPS)
    expect(tally.applied).toBe(1)
    expect((await stateOf("s_late")).state).toBe("IN_TRANSIT")
  })

  it("FAILED DELIVERY then a genuine retry the next day is allowed through", async () => {
    const r = await book("order_17", "sel_a")
    await processEvent(knex, await deliver(r.booking.awb, "OUT_FOR_DELIVERY", "f0", "2026-09-04T01:00:00Z"), MAPS)
    await processEvent(knex, await deliver(r.booking.awb, "DELIVERY_FAILED", "f1", "2026-09-04T03:00:00Z"), MAPS)
    expect((await stateOf(r.shipment_id)).state).toBe("FAILED_DELIVERY")
    const retry = await processEvent(knex, await deliver(r.booking.awb, "OUT_FOR_DELIVERY", "f2", "2026-09-05T01:00:00Z"), MAPS)
    expect(retry.result).toBe("APPLIED")
    expect((await stateOf(r.shipment_id)).state).toBe("OUT_FOR_DELIVERY")
  })

  it("RTS runs through to RETURNED", async () => {
    const r = await book("order_18", "sel_a")
    await processEvent(knex, await deliver(r.booking.awb, "DELIVERY_FAILED", "r0", "2026-09-04T01:00:00Z"), MAPS)
    await processEvent(knex, await deliver(r.booking.awb, "RETURNING", "r1", "2026-09-05T01:00:00Z"), MAPS)
    expect((await stateOf(r.shipment_id)).state).toBe("RETURNING")
    await processEvent(knex, await deliver(r.booking.awb, "RETURNED", "r2", "2026-09-06T01:00:00Z"), MAPS)
    expect((await stateOf(r.shipment_id)).state).toBe("RETURNED")
  })

  it("REPEATED reconciliation is a no-op — replaying the inbox converges", async () => {
    const r = await book("order_19", "sel_a")
    for (const [i, s] of ["PICKED_UP", "IN_TRANSIT", "DELIVERED"].entries()) {
      await deliver(r.booking.awb, s, `rc${i}`)
    }
    const first = await processPending(knex, MAPS)
    expect(first.applied).toBe(3)
    const second = await processPending(knex, MAPS)
    expect(second.applied).toBe(0)
    const third = await processPending(knex, MAPS)
    expect(third.applied).toBe(0)
    expect((await stateOf(r.shipment_id)).state).toBe("DELIVERED")
  })
})

describe("multi-seller isolation — the whole point of per-seller shipments", () => {
  it("two sellers in one cart get independent shipments and waybills", async () => {
    registerCarrier(new MockPhCarrier())
    const a = await bookShipment(knex, bookInput("order_a", "sel_a"))
    const b = await bookShipment(knex, bookInput("order_b", "sel_b"))
    expect(a.booking.awb).not.toBe(b.booking.awb)
    expect(a.shipment_id).not.toBe(b.shipment_id)
  })

  it("one seller's DELIVERY does not touch the other's shipment", async () => {
    registerCarrier(new MockPhCarrier())
    const a = await bookShipment(knex, bookInput("order_a2", "sel_a"))
    const b = await bookShipment(knex, bookInput("order_b2", "sel_b"))
    await processEvent(knex, (await inbox.record(knex, {
      carrier: "mock_ph", carrier_event_id: "ma1", awb: a.booking.awb, event_type: "tracking",
      raw_status: "DELIVERED", payload: {}, signature_verified: true })).row, MAPS)
    expect((await stateOf(a.shipment_id)).state).toBe("DELIVERED")
    expect((await stateOf(b.shipment_id)).state).toBe("BOOKED")
  })

  it("one seller's RTS does not corrupt the other's state", async () => {
    registerCarrier(new MockPhCarrier())
    const a = await bookShipment(knex, bookInput("order_a3", "sel_a"))
    const b = await bookShipment(knex, bookInput("order_b3", "sel_b"))
    for (const [i, s] of ["DELIVERY_FAILED", "RETURNING", "RETURNED"].entries()) {
      await processEvent(knex, (await inbox.record(knex, {
        carrier: "mock_ph", carrier_event_id: `mr${i}`, awb: a.booking.awb, event_type: "tracking",
        raw_status: s, occurred_at: `2026-09-0${4 + i}T01:00:00Z`, payload: {}, signature_verified: true })).row, MAPS)
    }
    expect((await stateOf(a.shipment_id)).state).toBe("RETURNED")
    expect((await stateOf(b.shipment_id)).state).toBe("BOOKED")
  })

  it("one seller's CANCELLATION leaves the other bookable and booked", async () => {
    registerCarrier(new MockPhCarrier())
    const a = await bookShipment(knex, bookInput("order_a4", "sel_a"))
    const b = await bookShipment(knex, bookInput("order_b4", "sel_b"))
    await cancelShipment(knex, a.shipment_id)
    expect((await stateOf(a.shipment_id)).state).toBe("CANCELLED")
    expect((await stateOf(b.shipment_id)).state).toBe("BOOKED")
  })

  it("one seller FAILING TO BOOK does not prevent the other from booking", async () => {
    registerCarrier(new MockPhCarrier())
    // sel_a has no usable origin at all.
    await expect(bookShipment(knex, bookInput("order_a5", "sel_a", { origin: null })))
      .rejects.toThrow(InvalidOrigin)
    const b = await bookShipment(knex, bookInput("order_b5", "sel_b"))
    expect(b.booking.awb).toBeTruthy()
    expect((await stateOf(b.shipment_id)).state).toBe("BOOKED")
  })

  it("an event for one waybill is never applied to another seller's shipment", async () => {
    registerCarrier(new MockPhCarrier())
    const a = await bookShipment(knex, bookInput("order_a6", "sel_a"))
    const b = await bookShipment(knex, bookInput("order_b6", "sel_b"))
    await processEvent(knex, (await inbox.record(knex, {
      carrier: "mock_ph", carrier_event_id: "x1", awb: b.booking.awb, event_type: "tracking",
      raw_status: "IN_TRANSIT", payload: {}, signature_verified: true })).row, MAPS)
    const sa = await stateOf(a.shipment_id)
    const sb = await stateOf(b.shipment_id)
    expect(sb.state).toBe("IN_TRANSIT")
    expect(sa.state).toBe("BOOKED")
    expect(sa.seller_id).toBe("sel_a")
    expect(sb.seller_id).toBe("sel_b")
  })
})

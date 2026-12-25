/**
 * C-9 · the seller write path, against a real PostgreSQL.
 *
 * Two questions, and the second is the one that matters:
 *
 *   1. Does the writer refuse everything a dishonest or broken deal would be?
 *   2. Does what it writes when it accepts actually price the offer — i.e.
 *      does `effectivePriceFor` agree? A writer whose output the reader
 *      refuses has published nothing while telling the seller otherwise.
 *
 * Every assertion goes through the reader rather than re-reading the rows the
 * writer wrote, except where the row shape itself is the claim.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import { effectivePriceFor } from "../index"
import {
  createFlashDeal, endFlashDeal, FlashDealRejected, listFlashDeals,
  minorToMajorString, updateFlashDeal,
} from "../flash-deals"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const DB = `ubid_flashdeal_test_${Date.now()}`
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

/**
 * The Medusa pricing tables and Mercur's `offer`, as production declares them.
 * The NOT NULLs are kept deliberately: `price.price_set_id`, `price.raw_amount`
 * and `price_list.description` are exactly the columns a hand-rolled insert
 * forgets, and the writer has to satisfy them for real.
 */
const SCHEMA = `
  CREATE TABLE price (
    id text PRIMARY KEY, title text, price_set_id text NOT NULL,
    currency_code text NOT NULL, raw_amount jsonb NOT NULL, rules_count integer DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
    price_list_id text, amount numeric NOT NULL,
    min_quantity numeric, max_quantity numeric);
  CREATE TABLE price_rule (
    id text PRIMARY KEY, value text NOT NULL, priority integer NOT NULL DEFAULT 0,
    price_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
    attribute text NOT NULL DEFAULT '', operator text NOT NULL DEFAULT 'eq');
  CREATE TABLE price_list (
    id text PRIMARY KEY, status text NOT NULL DEFAULT 'draft',
    starts_at timestamptz, ends_at timestamptz, rules_count integer DEFAULT 0,
    title text NOT NULL, description text NOT NULL, type text NOT NULL DEFAULT 'sale',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
    metadata jsonb,
    CONSTRAINT price_list_status_check CHECK (status IN ('active','draft')),
    CONSTRAINT price_list_type_check CHECK (type IN ('sale','override')));
  CREATE TABLE price_list_rule (
    id text PRIMARY KEY, price_list_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
    value jsonb, attribute text NOT NULL DEFAULT '');
  CREATE TABLE offer (
    id text PRIMARY KEY, seller_id text NOT NULL, variant_id text NOT NULL,
    product_id text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz);
  CREATE TABLE pricing_price_list_seller_seller (
    price_list_id varchar(255) NOT NULL, seller_id varchar(255) NOT NULL,
    id varchar(255) NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
    PRIMARY KEY (price_list_id, seller_id));`

let seq = 0

/** A seller's offer on a variant, plus its base price in one currency. */
const giveOffer = async (
  offer_id: string, seller_id: string, variant_id: string,
  base_major: number, cur = "php", price_set = `pset_${variant_id}`
) => {
  await client.query(
    `INSERT INTO offer (id, seller_id, variant_id, product_id)
     VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING`,
    [offer_id, seller_id, variant_id, `prod_${variant_id}`])
  const id = `price_base_${++seq}`
  await client.query(
    `INSERT INTO price (id, price_set_id, currency_code, amount, raw_amount, rules_count)
     VALUES ($1,$2,$3,$4, jsonb_build_object('value', $5::text, 'precision', 20), 1)`,
    [id, price_set, cur, base_major, String(base_major)])
  await client.query(
    `INSERT INTO price_rule (id, price_id, attribute, value) VALUES ($1,$2,'offer_id',$3)`,
    [`prule_base_${seq}`, id, offer_id])
  return id
}

const soon = (ms: number) => new Date(Date.now() + ms).toISOString()

/** Already open, so a deal written with it is live for the reader right now. */
const WINDOW = () => ({ starts_at: soon(-1000), ends_at: soon(3600000) })

beforeAll(async () => {
  const a = conn("postgres"); await a.connect()
  await a.query(`CREATE DATABASE "${DB}"`); await a.end()
  client = conn(DB); await client.connect()
  await client.query(SCHEMA)
  await client.query(
    fs.readFileSync(path.join(MIGRATIONS, "2026-09-04-ubid-price-history.sql"), "utf8"))
}, 60000)

afterAll(async () => {
  if (client) await client.end()
  const a = conn("postgres"); await a.connect()
  await a.query(`DROP DATABASE IF EXISTS "${DB}"`); await a.end()
}, 60000)

beforeEach(async () => {
  await client.query("DELETE FROM price_rule")
  await client.query("DELETE FROM price")
  await client.query("DELETE FROM price_list_rule")
  await client.query("DELETE FROM pricing_price_list_seller_seller")
  await client.query("DELETE FROM price_list")
  await client.query("DELETE FROM offer")
  await client.query("ALTER TABLE ubid_price_history DISABLE TRIGGER ubid_ph_no_delete")
  await client.query("DELETE FROM ubid_price_history")
  await client.query("ALTER TABLE ubid_price_history ENABLE TRIGGER ubid_ph_no_delete")
})

describe("seller isolation — the point of the lane", () => {
  it("🔑 refuses a deal on another seller's offer, and writes nothing", async () => {
    await giveOffer("offer_a", "sel_a", "var_1", 1000)
    await expect(
      createFlashDeal(knex, "sel_b", {
        offer_id: "offer_a", currency_code: "php", amount_minor: 50000, ...WINDOW(),
      })
    ).rejects.toThrow(FlashDealRejected)

    const { rows } = await client.query("SELECT count(*)::int c FROM price_list")
    expect(rows[0].c).toBe(0)
    // The offer still prices at base: nothing about it moved.
    expect((await effectivePriceFor(knex, "offer_a", "php"))!.source).toBe("BASE")
  })

  it("🔑 refuses as NOT FOUND rather than FORBIDDEN — a foreign offer is not news", async () => {
    await giveOffer("offer_a", "sel_a", "var_1", 1000)
    await expect(
      createFlashDeal(knex, "sel_b", {
        offer_id: "offer_a", currency_code: "php", amount_minor: 50000, ...WINDOW(),
      })
    ).rejects.toMatchObject({ status: 404, message: expect.stringMatching(/listing not found/) })
  })

  it("refuses an offer that does not exist at all", async () => {
    await expect(
      createFlashDeal(knex, "sel_a", {
        offer_id: "offer_ghost", currency_code: "php", amount_minor: 100, ...WINDOW(),
      })
    ).rejects.toThrow(/listing not found/)
  })

  it("refuses a deal on a soft-deleted offer", async () => {
    await giveOffer("offer_a", "sel_a", "var_1", 1000)
    await client.query(`UPDATE offer SET deleted_at = now() WHERE id = 'offer_a'`)
    await expect(
      createFlashDeal(knex, "sel_a", {
        offer_id: "offer_a", currency_code: "php", amount_minor: 50000, ...WINDOW(),
      })
    ).rejects.toThrow(/listing not found/)
  })

  it("🔑 will not let one seller edit or end another's deal", async () => {
    await giveOffer("offer_a", "sel_a", "var_1", 1000)
    const deal = await createFlashDeal(knex, "sel_a", {
      offer_id: "offer_a", currency_code: "php", amount_minor: 70000, ...WINDOW(),
    })
    await expect(
      updateFlashDeal(knex, "sel_b", deal.price_list_id, { amount_minor: 100 })
    ).rejects.toThrow(/not found/)
    await expect(endFlashDeal(knex, "sel_b", deal.price_list_id)).rejects.toThrow(/not found/)
    // Still live for its actual owner.
    expect((await effectivePriceFor(knex, "offer_a", "php"))!.amount_minor).toBe(70000)
  })

  it("🔑 will not let a seller end a list they are linked to but whose offer is another's", async () => {
    // Belt and braces: the ownership link alone is not the claim. If a link row
    // were ever written for the wrong seller, the `offer` join still refuses.
    await giveOffer("offer_a", "sel_a", "var_1", 1000)
    const deal = await createFlashDeal(knex, "sel_a", {
      offer_id: "offer_a", currency_code: "php", amount_minor: 70000, ...WINDOW(),
    })
    await client.query(
      `INSERT INTO pricing_price_list_seller_seller (id, price_list_id, seller_id)
       VALUES ('pllink_bogus', $1, 'sel_b')`, [deal.price_list_id])
    await expect(
      updateFlashDeal(knex, "sel_b", deal.price_list_id, { amount_minor: 100 })
    ).rejects.toThrow(/not found/)
    await expect(endFlashDeal(knex, "sel_b", deal.price_list_id)).rejects.toThrow(/not found/)
    expect((await effectivePriceFor(knex, "offer_a", "php"))!.source).toBe("PROMOTION")
    expect((await effectivePriceFor(knex, "offer_a", "php"))!.amount_minor).toBe(70000)
  })

  it("lists only the seller's own deals", async () => {
    await giveOffer("offer_a", "sel_a", "var_1", 1000)
    await giveOffer("offer_b", "sel_b", "var_1", 1000, "php", "pset_var_1")
    await createFlashDeal(knex, "sel_a", {
      offer_id: "offer_a", currency_code: "php", amount_minor: 70000, ...WINDOW(),
    })
    await createFlashDeal(knex, "sel_b", {
      offer_id: "offer_b", currency_code: "php", amount_minor: 60000, ...WINDOW(),
    })
    const a = await listFlashDeals(knex, "sel_a")
    expect(a).toHaveLength(1)
    expect(a[0].offer_id).toBe("offer_a")
    expect(a[0].live).toBe(true)
    expect((await listFlashDeals(knex, "sel_b"))[0].offer_id).toBe("offer_b")
  })
})

describe("refuse, never repair", () => {
  beforeEach(async () => { await giveOffer("offer_a", "sel_a", "var_1", 1000) })

  const refuse = (input: Record<string, unknown>) =>
    createFlashDeal(knex, "sel_a", {
      offer_id: "offer_a", currency_code: "php", amount_minor: 50000,
      ...WINDOW(), ...input,
    })

  it("refuses a deal DEARER than the base price", async () => {
    await expect(refuse({ amount_minor: 150000 })).rejects.toThrow(/cheaper/)
  })

  it("refuses a deal EQUAL to the base price", async () => {
    await expect(refuse({ amount_minor: 100000 })).rejects.toThrow(/no content/)
  })

  it("refuses a window that has already closed", async () => {
    await expect(refuse({
      starts_at: new Date(Date.now() - 7200000).toISOString(),
      ends_at: new Date(Date.now() - 3600000).toISOString(),
    })).rejects.toThrow(/already closed/)
  })

  it("refuses an end before its start", async () => {
    await expect(refuse({
      starts_at: soon(7200000), ends_at: soon(3600000),
    })).rejects.toThrow(/ends_at must be after starts_at/)
  })

  it("refuses an open-ended or missing window", async () => {
    await expect(refuse({ ends_at: null })).rejects.toThrow(/ends_at is required/)
    await expect(refuse({ starts_at: undefined })).rejects.toThrow(/starts_at is required/)
    await expect(refuse({ ends_at: "not a date" })).rejects.toThrow(/not a date/)
  })

  it("🔑 refuses a deal asked for as a DRAFT — publishing is an explicit act", async () => {
    await expect(refuse({ status: "draft" })).rejects.toThrow(/published or it does not exist/)
  })

  it("refuses a currency the offer is not priced in", async () => {
    await expect(refuse({ currency_code: "eur", amount_minor: 1000 }))
      .rejects.toThrow(/no base price in eur/)
  })

  it("refuses a zero, negative or fractional amount", async () => {
    await expect(refuse({ amount_minor: 0 })).rejects.toThrow(/greater than zero/)
    await expect(refuse({ amount_minor: -5000 })).rejects.toThrow(/greater than zero/)
    await expect(refuse({ amount_minor: 1499.5 })).rejects.toThrow(/whole minor units/)
    await expect(refuse({ amount_minor: "1499" })).rejects.toThrow(/integer minor units/)
  })

  it("🔑 refuses `rules` outright rather than dropping them", async () => {
    await expect(refuse({ rules: { customer_group_id: ["cg_1"] } }))
      .rejects.toThrow(/never reach a public surface/)
    const { rows } = await client.query("SELECT count(*)::int c FROM price_list")
    expect(rows[0].c).toBe(0)
  })

  it("every refusal leaves the catalogue untouched", async () => {
    const attempts: Array<Record<string, unknown>> = [
      { amount_minor: 150000 }, { amount_minor: 100000 }, { amount_minor: 0 },
      { status: "draft" }, { currency_code: "eur" }, { ends_at: null },
      { rules: { x: ["y"] } },
    ]
    for (const a of attempts) {
      await expect(refuse(a)).rejects.toThrow(FlashDealRejected)
    }
    const { rows } = await client.query(
      `SELECT (SELECT count(*) FROM price_list) l,
              (SELECT count(*) FROM price WHERE price_list_id IS NOT NULL) p,
              (SELECT count(*) FROM pricing_price_list_seller_seller) k`)
    expect(Number(rows[0].l)).toBe(0)
    expect(Number(rows[0].p)).toBe(0)
    expect(Number(rows[0].k)).toBe(0)
  })
})

describe("positive control — a valid deal is written AND the reader honours it", () => {
  it("🔑 publishes an in-window deal the reader resolves as a PROMOTION", async () => {
    await giveOffer("offer_a", "sel_a", "var_1", 1000)
    const starts = new Date(Date.now() - 60000)
    const ends = new Date(Date.now() + 3600000)
    const deal = await createFlashDeal(knex, "sel_a", {
      offer_id: "offer_a", currency_code: "php", amount_minor: 74900,
      starts_at: starts.toISOString(), ends_at: ends.toISOString(),
      title: "Payday sale",
    })

    expect(deal.amount_minor).toBe(74900)
    expect(deal.base_amount_minor).toBe(100000)
    expect(deal.status).toBe("active")

    const e = await effectivePriceFor(knex, "offer_a", "php")
    expect(e!.source).toBe("PROMOTION")
    expect(e!.amount_minor).toBe(74900)
    expect(e!.price_list_id).toBe(deal.price_list_id)
    expect(Math.abs(e!.price_list_ends_at!.getTime() - ends.getTime())).toBeLessThan(1000)
  })

  it("writes the exact shape the reader's filters depend on", async () => {
    await giveOffer("offer_a", "sel_a", "var_1", 1000)
    const deal = await createFlashDeal(knex, "sel_a", {
      offer_id: "offer_a", currency_code: "php", amount_minor: 74900, ...WINDOW(),
    })
    const { rows: list } = await client.query(
      `SELECT status, type, starts_at, ends_at FROM price_list WHERE id = $1`,
      [deal.price_list_id])
    expect(list[0].status).toBe("active")
    expect(list[0].type).toBe("sale")
    expect(list[0].starts_at).not.toBeNull()
    expect(list[0].ends_at).not.toBeNull()

    // 🔑 ZERO list rules: the machine-checkable difference between a public
    // flash deal and a buyer-scoped entitlement.
    const { rows: plr } = await client.query(
      `SELECT count(*)::int c FROM price_list_rule WHERE price_list_id = $1`,
      [deal.price_list_id])
    expect(plr[0].c).toBe(0)

    const { rows: price } = await client.query(
      `SELECT p.price_set_id, p.currency_code, p.amount, p.raw_amount, p.rules_count,
              r.attribute, r.value, r.operator
         FROM price p JOIN price_rule r ON r.price_id = p.id
        WHERE p.id = $1`, [deal.price_id])
    // Same price set as the offer's base price, or the resolver never sees it.
    expect(price[0].price_set_id).toBe("pset_var_1")
    expect(price[0].rules_count).toBe(1)
    expect(price[0].attribute).toBe("offer_id")
    expect(price[0].value).toBe("offer_a")
    expect(price[0].operator).toBe("eq")
    expect(Number(price[0].amount)).toBe(749)
    expect(price[0].raw_amount).toEqual({ value: "749.00", precision: 20 })

    const { rows: link } = await client.query(
      `SELECT seller_id FROM pricing_price_list_seller_seller WHERE price_list_id = $1`,
      [deal.price_list_id])
    expect(link[0].seller_id).toBe("sel_a")
  })

  it("keeps money in integer minor units across the numeric round trip", async () => {
    expect(minorToMajorString(1499)).toBe("14.99")
    expect(minorToMajorString(5)).toBe("0.05")
    expect(minorToMajorString(100000)).toBe("1000.00")
    await giveOffer("offer_a", "sel_a", "var_1", 1000)
    const deal = await createFlashDeal(knex, "sel_a", {
      offer_id: "offer_a", currency_code: "php", amount_minor: 99999, ...WINDOW(),
    })
    const { rows } = await client.query(`SELECT amount FROM price WHERE id = $1`, [deal.price_id])
    expect(rows[0].amount).toBe("999.99")
    const e = await effectivePriceFor(
      knex, "offer_a", "php", new Date(Date.now() + 60000))
    expect(e!.amount_minor).toBe(99999)
  })

  it("does not price before the window opens", async () => {
    await giveOffer("offer_a", "sel_a", "var_1", 1000)
    await createFlashDeal(knex, "sel_a", {
      offer_id: "offer_a", currency_code: "php", amount_minor: 50000,
      starts_at: soon(3600000), ends_at: soon(7200000),
    })
    expect((await effectivePriceFor(knex, "offer_a", "php"))!.source).toBe("BASE")
    const later = new Date(Date.now() + 4000000)
    expect((await effectivePriceFor(knex, "offer_a", "php", later))!.source).toBe("PROMOTION")
  })

  it("stays in its own currency", async () => {
    await giveOffer("offer_a", "sel_a", "var_1", 1000, "php")
    await client.query(
      `INSERT INTO price (id, price_set_id, currency_code, amount, raw_amount, rules_count)
       VALUES ('price_eur','pset_var_1','eur',40, jsonb_build_object('value','40','precision',20), 1)`)
    await client.query(
      `INSERT INTO price_rule (id, price_id, attribute, value)
       VALUES ('prule_eur','price_eur','offer_id','offer_a')`)
    await createFlashDeal(knex, "sel_a", {
      offer_id: "offer_a", currency_code: "php", amount_minor: 50000,
      starts_at: new Date(Date.now() - 1000).toISOString(), ends_at: soon(3600000),
    })
    expect((await effectivePriceFor(knex, "offer_a", "php"))!.amount_minor).toBe(50000)
    // The EUR price is untouched — a PHP deal is not a EUR deal.
    const eur = await effectivePriceFor(knex, "offer_a", "eur")
    expect(eur!.source).toBe("BASE")
    expect(eur!.amount_minor).toBe(4000)
  })

  it("lets C-12 record itself — the writer never touches history", async () => {
    await giveOffer("offer_a", "sel_a", "var_1", 1000)
    const deal = await createFlashDeal(knex, "sel_a", {
      offer_id: "offer_a", currency_code: "php", amount_minor: 74900, ...WINDOW(),
    })
    const { rows } = await client.query(
      `SELECT change_type, amount_minor, price_list_id FROM ubid_price_history
        WHERE price_id = $1`, [deal.price_id])
    expect(rows).toHaveLength(1)
    expect(rows[0].change_type).toBe("CREATED")
    expect(Number(rows[0].amount_minor)).toBe(74900)
    expect(rows[0].price_list_id).toBe(deal.price_list_id)
  })
})

describe("positive control — two sellers on one variant are independent", () => {
  it("🔑 one seller's deal does not move the other seller's price", async () => {
    // The reason the offer_id price rule exists at all: without it the resolver
    // could not tell one seller's price from another's on a shared variant.
    await giveOffer("offer_a", "sel_a", "var_1", 1000)
    await giveOffer("offer_b", "sel_b", "var_1", 1200, "php", "pset_var_1")

    await createFlashDeal(knex, "sel_a", {
      offer_id: "offer_a", currency_code: "php", amount_minor: 50000,
      starts_at: new Date(Date.now() - 1000).toISOString(), ends_at: soon(3600000),
    })

    const a = await effectivePriceFor(knex, "offer_a", "php")
    const b = await effectivePriceFor(knex, "offer_b", "php")
    expect(a!.source).toBe("PROMOTION")
    expect(a!.amount_minor).toBe(50000)
    expect(b!.source).toBe("BASE")
    expect(b!.amount_minor).toBe(120000)
  })

  it("both sellers can run their own deal on the same variant at once", async () => {
    await giveOffer("offer_a", "sel_a", "var_1", 1000)
    await giveOffer("offer_b", "sel_b", "var_1", 1200, "php", "pset_var_1")
    const window = { starts_at: new Date(Date.now() - 1000).toISOString(), ends_at: soon(3600000) }

    const da = await createFlashDeal(knex, "sel_a", {
      offer_id: "offer_a", currency_code: "php", amount_minor: 90000, ...window,
    })
    const db = await createFlashDeal(knex, "sel_b", {
      offer_id: "offer_b", currency_code: "php", amount_minor: 80000, ...window,
    })
    expect(da.price_list_id).not.toBe(db.price_list_id)
    expect((await effectivePriceFor(knex, "offer_a", "php"))!.amount_minor).toBe(90000)
    expect((await effectivePriceFor(knex, "offer_b", "php"))!.amount_minor).toBe(80000)

    // Seller B ending theirs leaves seller A's running.
    await endFlashDeal(knex, "sel_b", db.price_list_id)
    expect((await effectivePriceFor(knex, "offer_a", "php"))!.amount_minor).toBe(90000)
    expect((await effectivePriceFor(knex, "offer_b", "php"))!.source).toBe("BASE")
  })
})

describe("editing and ending a live deal", () => {
  const live = async () => {
    await giveOffer("offer_a", "sel_a", "var_1", 1000)
    // Opened two hours ago, so an edit can move `ends_at` into the past
    // without also putting it before `starts_at`.
    return createFlashDeal(knex, "sel_a", {
      offer_id: "offer_a", currency_code: "php", amount_minor: 90000,
      starts_at: new Date(Date.now() - 7200000).toISOString(), ends_at: soon(3600000),
    })
  }

  it("lowers a live deal further, and the reader follows", async () => {
    const deal = await live()
    const updated = await updateFlashDeal(knex, "sel_a", deal.price_list_id, {
      amount_minor: 60000,
    })
    expect(updated.amount_minor).toBe(60000)
    expect((await effectivePriceFor(knex, "offer_a", "php"))!.amount_minor).toBe(60000)
  })

  it("refuses an edit that would raise the deal to or above the base price", async () => {
    const deal = await live()
    await expect(
      updateFlashDeal(knex, "sel_a", deal.price_list_id, { amount_minor: 100000 })
    ).rejects.toThrow(/no content/)
    await expect(
      updateFlashDeal(knex, "sel_a", deal.price_list_id, { amount_minor: 110000 })
    ).rejects.toThrow(/cheaper/)
    // The deal the seller actually has is unchanged.
    expect((await effectivePriceFor(knex, "offer_a", "php"))!.amount_minor).toBe(90000)
  })

  it("refuses an edit that moves the window into the past", async () => {
    const deal = await live()
    await expect(
      updateFlashDeal(knex, "sel_a", deal.price_list_id, { ends_at: soon(-60000) })
    ).rejects.toThrow(/already closed/)
  })

  it("refuses `rules` and a draft status on an edit too", async () => {
    const deal = await live()
    await expect(
      updateFlashDeal(knex, "sel_a", deal.price_list_id, { rules: { customer_group_id: ["cg"] } })
    ).rejects.toThrow(/never reach a public surface/)
    await expect(
      updateFlashDeal(knex, "sel_a", deal.price_list_id, { status: "draft" })
    ).rejects.toThrow(/published or it does not exist/)
  })

  it("🔑 refuses to edit a list that is not published", async () => {
    const deal = await live()
    await endFlashDeal(knex, "sel_a", deal.price_list_id)
    await expect(
      updateFlashDeal(knex, "sel_a", deal.price_list_id, { amount_minor: 50000 })
    ).rejects.toThrow(/not published/)
  })

  it("🔑 ending a deal closes BOTH of the reader's guards at once", async () => {
    const deal = await live()
    const ended = await endFlashDeal(knex, "sel_a", deal.price_list_id)
    expect(ended.status).toBe("draft")
    expect(ended.ends_at.getTime()).toBeLessThanOrEqual(Date.now() + 1000)
    expect((await effectivePriceFor(knex, "offer_a", "php"))!.source).toBe("BASE")
    // And the price row stays: it is the record of what was charged.
    const { rows } = await client.query(
      `SELECT deleted_at FROM price WHERE id = $1`, [deal.price_id])
    expect(rows[0].deleted_at).toBeNull()
  })

  it("ending an already-ended deal does not resurrect or re-report it", async () => {
    const deal = await live()
    await endFlashDeal(knex, "sel_a", deal.price_list_id)
    const again = await endFlashDeal(knex, "sel_a", deal.price_list_id)
    expect(again.status).toBe("draft")
    expect((await effectivePriceFor(knex, "offer_a", "php"))!.source).toBe("BASE")
  })
})

/**
 * D-1 · The Wanted board against a real database.
 *
 * The questions this file answers are the ones the invariants state: can a
 * buyer manage their own post and ONLY their own, can a seller answer and ONLY
 * edit their own answer, can a competitor read another competitor's price, and
 * does an absent budget ever become zero.
 *
 * Every isolation test has a positive control beside it. A scoping test that
 * passes because nothing works at all proves nothing.
 *
 * 🔒 HOW THE PRIVACY CLAIM IS TESTED, after it turned out not to be.
 *
 * The claim is "the browse query NAMES its columns", and it used to be checked
 * with `expect(keys).not.toContain("customer_id")` against the MAPPED view.
 * `publicPostView` builds a fixed object, so that assertion passes even with
 * `PUBLIC_POST_COLUMNS = 'p.*'` — the exact regression the design warns about —
 * and it passes for a column renamed `buyer_id` or `n_responses` too. A name
 * blacklist tests the renderer, not the query.
 *
 * So the seller-facing reads here run through `recording()`, which keeps every
 * statement and every RAW ROW the database returned, before any mapping. Two
 * things are then asserted about the rows themselves: the column set is exactly
 * the seller-safe list, and no byte of a rival's row — their id, their message,
 * their price — nor the buyer's id appears anywhere in what the database
 * actually handed back.
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import {
  answerResponseForBuyer, browseOpenPosts, closePostForCustomer, createPost,
  createResponse, listPostsForCustomer, listResponsesForSeller, myResponseToPost,
  openPostForSeller, postForCustomer, removePostByOperator,
  removeResponseByOperator, responseForSeller, responsesForBuyer,
  updatePostForCustomer, updateResponseForSeller, WantedConflict,
  withdrawResponseForSeller,
} from "../repo"
import {
  MAX_OPEN_POSTS_PER_CUSTOMER, MAX_POSTS_PER_HOUR_PER_CUSTOMER,
  MAX_RESPONSES_PER_SELLER_PER_POST, MINOR_UNITS_MAX, QUANTITY_MAX,
  WantedRejected, minorUnits,
} from "../validate"
import { describeIntent, intentForNewResponse, intentsForNewPost } from "../notify"
import type { SqlRunner } from "../types"

const MIGRATIONS = path.join(__dirname, "../../../../../../ops/migrations")
const DB = `ubid_wanted_test_${Date.now()}`
let client: Client

const conn = (database: string) =>
  new Client({
    host: process.env.DB_HOST ?? "127.0.0.1",
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USERNAME ?? "mercur",
    password: process.env.DB_PASSWORD,
    database,
  })

const sql: SqlRunner = {
  raw: async <R = Record<string, unknown>>(
    text: string,
    binds: Record<string, unknown> = {}
  ) => {
    const names: string[] = []
    const prepared = text.replace(/(?<!:):(\w+)/g, (_m, name: string) => {
      names.push(name)
      return `$${names.length}`
    })
    const res = await client.query(prepared, names.map((n) => binds[n]))
    return { rows: res.rows as R[] }
  },
}

/**
 * A runner that keeps the raw rows, so a test can assert on what the DATABASE
 * returned rather than on what the mapper chose to copy out of it.
 */
interface RawCall {
  text: string
  rows: Record<string, unknown>[]
}

const recording = (log: RawCall[]): SqlRunner => ({
  raw: async <R = Record<string, unknown>>(
    text: string,
    binds: Record<string, unknown> = {}
  ) => {
    const result = await sql.raw<R>(text, binds)
    log.push({ text, rows: result.rows as unknown as Record<string, unknown>[] })
    return result
  },
})

/** Exactly what a seller may see of a post. Widen the query and this list lies. */
const SELLER_SAFE_POST_COLUMNS = [
  "budget_amount_minor", "budget_currency_code", "category_id", "created_at",
  "department_id", "description", "id", "quantity", "status", "title",
  "you_responded",
]

const BUYER_A = "cus_a"
const BUYER_B = "cus_b"
const SELLER_A = "sel_a"
const SELLER_B = "sel_b"

const A_WANT = {
  title: "  Looking for a 65W GaN charger  ",
  description: "Must be PD 3.0, Manila pickup preferred.",
  quantity: 2,
}

beforeAll(async () => {
  const admin = conn("postgres")
  await admin.connect()
  await admin.query(`CREATE DATABASE "${DB}"`)
  await admin.end()
  client = conn(DB)
  await client.connect()
  for (const file of [
    "2026-12-25-ubid-wanted.sql",
    "2026-12-25-ubid-wanted-moderation.sql",
  ]) {
    await client.query(fs.readFileSync(path.join(MIGRATIONS, file), "utf8"))
  }
  // `product_category` is Medusa's and is not created by any ops/ migration.
  // The taxonomy check reads it, so the shape it depends on is declared here —
  // only the columns that check touches.
  await client.query(`CREATE TABLE product_category (
    id text PRIMARY KEY, name text NOT NULL, handle text,
    parent_category_id text, is_active boolean NOT NULL DEFAULT true,
    is_internal boolean NOT NULL DEFAULT false, deleted_at timestamptz
  )`)
  await client.query(
    `INSERT INTO product_category (id, name, handle, parent_category_id) VALUES
       ('cat_root',   'Mobile & Gadgets', 'mobile-gadgets', NULL),
       ('cat_phone',  'Chargers',         'chargers',       'cat_root'),
       ('cat_hidden', 'Internal',         'internal',       NULL)`
  )
  await client.query(`UPDATE product_category SET is_internal = true WHERE id = 'cat_hidden'`)
}, 60000)

afterAll(async () => {
  if (client) {
    await client.end()
  }
  const admin = conn("postgres")
  await admin.connect()
  await admin.query(`DROP DATABASE IF EXISTS "${DB}"`)
  await admin.end()
}, 60000)

beforeEach(async () => {
  await client.query("TRUNCATE ubid_wanted_response, ubid_wanted_post")
})

/* ── positive controls ──────────────────────────────────────────────────── */

describe("✅ a buyer can run their own board", () => {
  it("posts a want, trimmed and with the budget left unstated", async () => {
    const post = await createPost(sql, BUYER_A, A_WANT)
    expect(post.title).toBe("Looking for a 65W GaN charger")
    expect(post.quantity).toBe(2)
    expect(post.status).toBe("OPEN")
    expect(post.closed_at).toBeNull()
    // 🔑 Absent, not zero. The whole budget invariant in one assertion.
    expect(post.budget_amount_minor).toBeNull()
    expect(post.budget_currency_code).toBeNull()
  })

  it("posts a want WITH a budget, in integer minor units", async () => {
    const post = await createPost(sql, BUYER_A, {
      ...A_WANT, budget_amount_minor: 189900, budget_currency_code: "PHP",
    })
    expect(Number(post.budget_amount_minor)).toBe(189900)
    expect(post.budget_currency_code).toBe("php")
  })

  it("lists, edits and closes their own post", async () => {
    const post = await createPost(sql, BUYER_A, A_WANT)

    expect(await listPostsForCustomer(sql, BUYER_A)).toHaveLength(1)

    const edited = await updatePostForCustomer(sql, BUYER_A, post.id, {
      title: "65W GaN charger, two of them",
      budget_amount_minor: 250000,
      budget_currency_code: "php",
    })
    expect(edited?.title).toBe("65W GaN charger, two of them")
    expect(Number(edited?.budget_amount_minor)).toBe(250000)
    // An unmentioned field survives the patch.
    expect(edited?.quantity).toBe(2)

    const closed = await closePostForCustomer(sql, BUYER_A, post.id, "FULFILLED")
    expect(closed?.status).toBe("FULFILLED")
    expect(closed?.closed_at).not.toBeNull()
  })

  it("files a post under a department derived from its category", async () => {
    const post = await createPost(sql, BUYER_A, { ...A_WANT, category_id: "cat_phone" })
    // Derived, not supplied: one fact, one writer.
    expect(post.category_id).toBe("cat_phone")
    expect(post.department_id).toBe("cat_root")
  })
})

describe("✅ a seller can browse and respond", () => {
  it("sees the open board and answers a post", async () => {
    const post = await createPost(sql, BUYER_A, {
      ...A_WANT, budget_amount_minor: 200000, budget_currency_code: "php",
    })

    const board = await browseOpenPosts(sql, SELLER_A)
    expect(board).toHaveLength(1)
    expect(board[0].title).toBe("Looking for a 65W GaN charger")
    // The buyer published their budget on purpose — it is what tells a seller
    // whether answering is worth their time.
    expect(board[0].budget_amount_minor).toBe(200000)
    expect(board[0].you_responded).toBe(false)

    const response = await createResponse(sql, SELLER_A, post.id, {
      message: "In stock, Ortigas. Can deliver tomorrow.",
      offered_amount_minor: 179900,
      offered_currency_code: "php",
      available_quantity: 5,
    })
    expect(response?.status).toBe("ACTIVE")
    expect(Number(response?.offered_amount_minor)).toBe(179900)

    const after = await browseOpenPosts(sql, SELLER_A)
    expect(after[0].you_responded).toBe(true)
    expect(await listResponsesForSeller(sql, SELLER_A)).toHaveLength(1)
  })

  it("edits and withdraws its own response", async () => {
    const post = await createPost(sql, BUYER_A, A_WANT)
    const response = await createResponse(sql, SELLER_A, post.id, {
      message: "Have it", offered_amount_minor: 179900, offered_currency_code: "php",
    })

    const edited = await updateResponseForSeller(sql, SELLER_A, response!.id, {
      offered_amount_minor: 169900,
    })
    expect(Number(edited?.offered_amount_minor)).toBe(169900)
    expect(edited?.message).toBe("Have it")

    const withdrawn = await withdrawResponseForSeller(sql, SELLER_A, response!.id)
    expect(withdrawn?.status).toBe("WITHDRAWN")
    expect(withdrawn?.withdrawn_at).not.toBeNull()
    // Withdrawing frees the one-live-response slot rather than blocking forever.
    expect(await createResponse(sql, SELLER_A, post.id, { message: "Back in stock" }))
      .not.toBeNull()
  })

  it("the buyer reads every response to their own post and answers one", async () => {
    const post = await createPost(sql, BUYER_A, A_WANT)
    const a = await createResponse(sql, SELLER_A, post.id, {
      message: "₱1,799", offered_amount_minor: 179900, offered_currency_code: "php",
    })
    await createResponse(sql, SELLER_B, post.id, {
      message: "₱1,699", offered_amount_minor: 169900, offered_currency_code: "php",
    })

    const seen = await responsesForBuyer(sql, BUYER_A, post.id)
    expect(seen).toHaveLength(2)

    const answered = await answerResponseForBuyer(sql, BUYER_A, post.id, a!.id, "ACCEPTED")
    expect(answered?.status).toBe("ACCEPTED")
    expect(answered?.answered_at).not.toBeNull()
    // An answered response is frozen: the buyer must not find that the price
    // they accepted has quietly changed.
    expect(await updateResponseForSeller(sql, SELLER_A, a!.id, { offered_amount_minor: 1 }))
      .toBeNull()
  })
})

/* ── 🔒 buyer isolation ─────────────────────────────────────────────────── */

describe("🔒 a buyer may only read, edit and close their OWN posts", () => {
  it("🔑 another buyer's post is NOT FOUND, not forbidden", async () => {
    const mine = await createPost(sql, BUYER_A, A_WANT)
    await createPost(sql, BUYER_B, { ...A_WANT, title: "Looking for a tripod" })

    // Positive control first: B can see B's own board.
    const bBoard = await listPostsForCustomer(sql, BUYER_B)
    expect(bBoard).toHaveLength(1)
    expect(bBoard[0].id).not.toBe(mine.id)

    expect(await postForCustomer(sql, BUYER_B, mine.id)).toBeNull()
  })

  it("🔑 another buyer CANNOT edit or close the post", async () => {
    const mine = await createPost(sql, BUYER_A, A_WANT)

    expect(await updatePostForCustomer(sql, BUYER_B, mine.id, { title: "Hijacked" }))
      .toBeNull()
    expect(await closePostForCustomer(sql, BUYER_B, mine.id, "CLOSED")).toBeNull()

    const untouched = await postForCustomer(sql, BUYER_A, mine.id)
    expect(untouched?.title).toBe("Looking for a 65W GaN charger")
    expect(untouched?.status).toBe("OPEN")
  })

  it("🔑 another buyer CANNOT read the responses to the post", async () => {
    const mine = await createPost(sql, BUYER_A, A_WANT)
    await createResponse(sql, SELLER_A, mine.id, {
      message: "₱1,799", offered_amount_minor: 179900, offered_currency_code: "php",
    })

    expect(await responsesForBuyer(sql, BUYER_A, mine.id)).toHaveLength(1)
    // The ownership predicate is the join, so there is no second check to skip.
    expect(await responsesForBuyer(sql, BUYER_B, mine.id)).toEqual([])
  })

  it("🔑 another buyer CANNOT accept or decline a response on the post", async () => {
    const mine = await createPost(sql, BUYER_A, A_WANT)
    const response = await createResponse(sql, SELLER_A, mine.id, { message: "Have it" })

    expect(await answerResponseForBuyer(sql, BUYER_B, mine.id, response!.id, "ACCEPTED"))
      .toBeNull()
    expect((await responseForSeller(sql, SELLER_A, response!.id))?.status).toBe("ACTIVE")
  })

  it("an empty customer id reads nothing and writes nothing", async () => {
    await createPost(sql, BUYER_A, A_WANT)
    expect(await listPostsForCustomer(sql, "")).toEqual([])
    await expect(createPost(sql, "  ", A_WANT)).rejects.toThrow(WantedRejected)
  })

  it("a closed post is no longer editable by its own buyer", async () => {
    const post = await createPost(sql, BUYER_A, A_WANT)
    await closePostForCustomer(sql, BUYER_A, post.id, "CLOSED")
    // Rewriting a closed post would change what the sellers who already
    // answered were answering.
    expect(await updatePostForCustomer(sql, BUYER_A, post.id, { title: "Rewritten" }))
      .toBeNull()
    expect(await closePostForCustomer(sql, BUYER_A, post.id, "FULFILLED")).toBeNull()
  })
})

/* ── 🔒 seller isolation and the competitor-visibility ruling ───────────── */

describe("🔒 a seller may only edit their OWN response, and sees no rival's", () => {
  const twoResponses = async () => {
    const post = await createPost(sql, BUYER_A, A_WANT)
    const a = await createResponse(sql, SELLER_A, post.id, {
      message: "Mine, ₱1,799", offered_amount_minor: 179900, offered_currency_code: "php",
    })
    const b = await createResponse(sql, SELLER_B, post.id, {
      message: "Mine, ₱1,699", offered_amount_minor: 169900, offered_currency_code: "php",
    })
    return { post, a: a!, b: b! }
  }

  it("🔑 both responses exist — isolation is not exclusivity", async () => {
    const { a, b } = await twoResponses()
    expect(a.seller_id).toBe(SELLER_A)
    expect(b.seller_id).toBe(SELLER_B)
    const { rows } = await sql.raw<{ c: number }>(
      `SELECT count(*)::int c FROM ubid_wanted_response`
    )
    expect(rows[0].c).toBe(2)
  })

  it("🔑 a seller CANNOT read a rival's response to the same post", async () => {
    const { post, a, b } = await twoResponses()

    // Positive control: each reads their own.
    expect((await responseForSeller(sql, SELLER_A, a.id))?.id).toBe(a.id)
    expect((await myResponseToPost(sql, SELLER_A, post.id))?.id).toBe(a.id)

    // 🔒 The price leak that would turn Wanted into a reverse auction.
    expect(await responseForSeller(sql, SELLER_A, b.id)).toBeNull()
    expect(await responseForSeller(sql, SELLER_B, a.id)).toBeNull()
    expect(await listResponsesForSeller(sql, SELLER_A)).toHaveLength(1)
    expect(await listResponsesForSeller(sql, SELLER_B)).toHaveLength(1)
  })

  it("🔑 a seller CANNOT edit or withdraw a rival's response", async () => {
    const { a, b } = await twoResponses()

    expect(await updateResponseForSeller(sql, SELLER_B, a.id, {
      message: "Undercut", offered_amount_minor: 1,
    })).toBeNull()
    expect(await withdrawResponseForSeller(sql, SELLER_B, a.id)).toBeNull()

    const untouched = await responseForSeller(sql, SELLER_A, a.id)
    expect(Number(untouched?.offered_amount_minor)).toBe(179900)
    expect(untouched?.status).toBe("ACTIVE")
    expect(b.id).not.toBe(a.id)
  })

  it("🔑 the board SELECTS exactly the seller-safe columns — not p.*", async () => {
    await twoResponses()
    const calls: RawCall[] = []
    const board = await browseOpenPosts(recording(calls), SELLER_A)
    expect(board).toHaveLength(1)
    expect(board[0].you_responded).toBe(true)

    // 🔒 The raw row, before `publicPostView` copies fields out of it. An
    // assertion on the mapped object cannot fail, whatever the query selects.
    const rawBoard = calls.find((c) => c.text.includes("FROM ubid_wanted_post p"))
    expect(rawBoard?.rows).toHaveLength(1)
    expect(Object.keys(rawBoard!.rows[0]).sort()).toEqual(SELLER_SAFE_POST_COLUMNS)

    const single: RawCall[] = []
    await openPostForSeller(recording(single), SELLER_A, board[0].id)
    expect(Object.keys(single[0].rows[0]).sort()).toEqual(SELLER_SAFE_POST_COLUMNS)
  })

  it("🔑 no byte of a rival's row reaches a seller through ANY read", async () => {
    const { post, a } = await twoResponses()
    // What SELLER_B must never see, in the three forms it could arrive in.
    const rivalSecrets = [SELLER_A, "Mine, ₱1,799", "179900", a.id, BUYER_A]

    const calls: RawCall[] = []
    const spy = recording(calls)
    await browseOpenPosts(spy, SELLER_B)
    await openPostForSeller(spy, SELLER_B, post.id)
    await myResponseToPost(spy, SELLER_B, post.id)
    await responseForSeller(spy, SELLER_B, a.id)
    await listResponsesForSeller(spy, SELLER_B)

    // Every row the database returned for SELLER_B, serialised whole: a leak
    // through a renamed column or a widened SELECT shows up here too.
    const returned = JSON.stringify(calls.map((c) => c.rows))
    for (const secret of rivalSecrets) {
      expect(returned).not.toContain(secret)
    }
    // Positive control: the same serialisation for the BUYER contains both.
    const buyerCalls: RawCall[] = []
    await responsesForBuyer(recording(buyerCalls), BUYER_A, post.id)
    const buyerSaw = JSON.stringify(buyerCalls.map((c) => c.rows))
    expect(buyerSaw).toContain(SELLER_A)
    expect(buyerSaw).toContain(SELLER_B)
  })

  it("🔑 a rival's `myResponseToPost` is their own or nothing", async () => {
    const { post, a, b } = await twoResponses()
    expect((await myResponseToPost(sql, SELLER_A, post.id))?.id).toBe(a.id)
    expect((await myResponseToPost(sql, SELLER_B, post.id))?.id).toBe(b.id)
    await withdrawResponseForSeller(sql, SELLER_B, b.id)
    // B withdrew; the slot is empty for B and still full for A. B never learns
    // that A is there.
    expect(await myResponseToPost(sql, SELLER_B, post.id)).toBeNull()
    expect((await myResponseToPost(sql, SELLER_A, post.id))?.id).toBe(a.id)
  })

  it("you_responded is per-seller, never the post's response state", async () => {
    const post = await createPost(sql, BUYER_A, A_WANT)
    await createResponse(sql, SELLER_A, post.id, { message: "Mine" })
    expect((await browseOpenPosts(sql, SELLER_A))[0].you_responded).toBe(true)
    // SELLER_B must not learn that someone else already answered.
    expect((await browseOpenPosts(sql, SELLER_B))[0].you_responded).toBe(false)
  })

  it("an unidentified seller is refused rather than shown everything", async () => {
    await createPost(sql, BUYER_A, A_WANT)
    await expect(browseOpenPosts(sql, "")).rejects.toThrow(WantedRejected)
    await expect(createResponse(sql, "  ", "whatever", { message: "x" }))
      .rejects.toThrow(WantedRejected)
    expect(await listResponsesForSeller(sql, "")).toEqual([])
  })

  it("one seller gets one live response per post", async () => {
    const post = await createPost(sql, BUYER_A, A_WANT)
    await createResponse(sql, SELLER_A, post.id, { message: "First" })
    await expect(createResponse(sql, SELLER_A, post.id, { message: "Again" }))
      .rejects.toThrow(WantedConflict)
  })

  it("a closed post cannot be answered, and says nothing about why", async () => {
    const post = await createPost(sql, BUYER_A, A_WANT)
    await closePostForCustomer(sql, BUYER_A, post.id, "CLOSED")
    // The INSERT carries `status = 'OPEN'`: zero rows, no read-then-write window.
    expect(await createResponse(sql, SELLER_A, post.id, { message: "Too late" })).toBeNull()
    expect(await openPostForSeller(sql, SELLER_A, post.id)).toBeNull()
    expect(await browseOpenPosts(sql, SELLER_A)).toEqual([])
    expect(await createResponse(sql, SELLER_A, "ubwp_nonexistent", { message: "x" }))
      .toBeNull()
  })
})

/* ── 🔑 money ───────────────────────────────────────────────────────────── */

describe("🔑 money is integer minor units, and absent is not zero", () => {
  it("refuses a budget of 0 instead of storing it", async () => {
    await expect(createPost(sql, BUYER_A, {
      ...A_WANT, budget_amount_minor: 0, budget_currency_code: "php",
    })).rejects.toThrow(/not "no amount"/)
    expect(await listPostsForCustomer(sql, BUYER_A)).toEqual([])
  })

  it("refuses half a budget in either direction", async () => {
    await expect(createPost(sql, BUYER_A, { ...A_WANT, budget_amount_minor: 1000 }))
      .rejects.toThrow(/currency/)
    await expect(createPost(sql, BUYER_A, { ...A_WANT, budget_currency_code: "php" }))
      .rejects.toThrow(/amount/)
  })

  it("refuses a fractional amount rather than rounding it into existence", async () => {
    await expect(createPost(sql, BUYER_A, {
      ...A_WANT, budget_amount_minor: 1999.5, budget_currency_code: "php",
    })).rejects.toThrow(/integer/)
    expect(() => minorUnits("-500", "x")).toThrow(/greater than zero/)
    expect(minorUnits(undefined, "x")).toBeNull()
    expect(minorUnits("", "x")).toBeNull()
  })

  it("applies the same three rules to a seller's offered price", async () => {
    const post = await createPost(sql, BUYER_A, A_WANT)
    await expect(createResponse(sql, SELLER_A, post.id, {
      message: "Free", offered_amount_minor: 0, offered_currency_code: "php",
    })).rejects.toThrow(/not "no amount"/)
    await expect(createResponse(sql, SELLER_A, post.id, { offered_amount_minor: 100 }))
      .rejects.toThrow(/currency/)
    await expect(createResponse(sql, SELLER_A, post.id, {}))
      .rejects.toThrow(/message or a price/)
  })

  it("the DATABASE refuses the collapsed states too, not only the validator", async () => {
    // Two independent layers. These are the writes a future caller that skips
    // the library would attempt.
    await expect(client.query(
      `INSERT INTO ubid_wanted_post (id, customer_id, title, budget_amount_minor, budget_currency_code)
       VALUES ('p_zero', 'cus_a', 'x', 0, 'php')`
    )).rejects.toThrow(/ubid_wp_budget_positive_ck/)
    await expect(client.query(
      `INSERT INTO ubid_wanted_post (id, customer_id, title, budget_amount_minor)
       VALUES ('p_half', 'cus_a', 'x', 1000)`
    )).rejects.toThrow(/ubid_wp_budget_pair_ck/)
    await expect(client.query(
      `INSERT INTO ubid_wanted_post (id, customer_id, title, budget_amount_minor, budget_currency_code)
       VALUES ('p_case', 'cus_a', 'x', 1000, 'PHP')`
    )).rejects.toThrow(/ubid_wp_currency_lower_ck/)
    await expect(client.query(
      `INSERT INTO ubid_wanted_post (id, customer_id, title, quantity)
       VALUES ('p_qty', 'cus_a', 'x', 0)`
    )).rejects.toThrow(/ubid_wp_quantity_ck/)
    await expect(client.query(
      `INSERT INTO ubid_wanted_post (id, customer_id, title) VALUES ('p_blank', 'cus_a', '   ')`
    )).rejects.toThrow(/ubid_wp_title_ck/)
    await expect(client.query(
      `INSERT INTO ubid_wanted_post (id, customer_id, title, status)
       VALUES ('p_state', 'cus_a', 'x', 'CLOSED')`
    )).rejects.toThrow(/ubid_wp_closed_ts_ck/)
  })
})

/* ── taxonomy ───────────────────────────────────────────────────────────── */

describe("a post cannot be filed where buyers cannot browse", () => {
  it("refuses an unknown, internal or inactive category", async () => {
    await expect(createPost(sql, BUYER_A, { ...A_WANT, category_id: "cat_nope" }))
      .rejects.toThrow(/browsable/)
    await expect(createPost(sql, BUYER_A, { ...A_WANT, category_id: "cat_hidden" }))
      .rejects.toThrow(/browsable/)
  })

  it("refuses a department that contradicts the category", async () => {
    await expect(createPost(sql, BUYER_A, {
      ...A_WANT, category_id: "cat_phone", department_id: "cat_hidden",
    })).rejects.toThrow(/not the department of category/)
  })

  it("accepts a department on its own, but only a real top-level one", async () => {
    const post = await createPost(sql, BUYER_A, { ...A_WANT, department_id: "cat_root" })
    expect(post.department_id).toBe("cat_root")
    expect(post.category_id).toBeNull()
    await expect(createPost(sql, BUYER_A, { ...A_WANT, department_id: "cat_phone" }))
      .rejects.toThrow(/top-level/)
  })

  it("filters the board by department", async () => {
    await createPost(sql, BUYER_A, { ...A_WANT, category_id: "cat_phone" })
    await createPost(sql, BUYER_A, { ...A_WANT, title: "Something uncategorised" })
    expect(await browseOpenPosts(sql, SELLER_A, { department_id: "cat_root" }))
      .toHaveLength(1)
    expect(await browseOpenPosts(sql, SELLER_A)).toHaveLength(2)
  })
})

/* ── 🔌 the F-18 seam ───────────────────────────────────────────────────── */

describe("🔌 the notification seam describes, and sends nothing", () => {
  it("names the buyer for a new response and no one for a new post", async () => {
    const post = await createPost(sql, BUYER_A, A_WANT)
    const response = await createResponse(sql, SELLER_A, post.id, { message: "Have it" })

    const intent = intentForNewResponse(post, response!)
    expect(intent.recipient).toEqual({ type: "customer", id: BUYER_A })
    expect(intent.kind).toBe("wanted.response.created")
    // 🔒 No rival figure can ride along in a payload.
    expect(Object.keys(intent.data)).toEqual(["post_title"])

    // The seller audience for a new post is undefined and consent (D-6) does
    // not exist, so the honest answer is an empty list rather than a guess.
    expect(intentsForNewPost(post)).toEqual([])
    expect(describeIntent(intent)).toContain("NOT SENT")
  })
})

/* ── ⛔ the harassment loop and the volume caps ─────────────────────────── */

describe("⛔ abuse has a bound and a remedy, not just a unique index", () => {
  it("🔑 respond → declined → respond is BOUNDED, counting every status", async () => {
    const post = await createPost(sql, BUYER_A, A_WANT)

    // The loop the one-live-response index does not stop: the buyer declines,
    // the ACTIVE slot frees, and the seller answers again.
    for (let attempt = 1; attempt <= MAX_RESPONSES_PER_SELLER_PER_POST; attempt++) {
      const again = await createResponse(sql, SELLER_A, post.id, {
        message: `Attempt ${attempt}`,
      })
      expect(again).not.toBeNull()
      expect(
        await answerResponseForBuyer(sql, BUYER_A, post.id, again!.id, "DECLINED")
      ).not.toBeNull()
    }

    await expect(createResponse(sql, SELLER_A, post.id, { message: "Again" }))
      .rejects.toThrow(WantedConflict)
    const { rows } = await sql.raw<{ c: number }>(
      `SELECT count(*)::int c FROM ubid_wanted_response WHERE seller_id = 'sel_a'`
    )
    expect(rows[0].c).toBe(MAX_RESPONSES_PER_SELLER_PER_POST)
    // A rival is unaffected: the cap is per seller, not per post.
    expect(await createResponse(sql, SELLER_B, post.id, { message: "Mine" }))
      .not.toBeNull()
  })

  it("🔑 withdrawing does not refund an attempt", async () => {
    const post = await createPost(sql, BUYER_A, A_WANT)
    for (let attempt = 1; attempt <= MAX_RESPONSES_PER_SELLER_PER_POST; attempt++) {
      const made = await createResponse(sql, SELLER_A, post.id, { message: `n${attempt}` })
      await withdrawResponseForSeller(sql, SELLER_A, made!.id)
    }
    await expect(createResponse(sql, SELLER_A, post.id, { message: "once more" }))
      .rejects.toThrow(/already answered this post/)
  })

  it("🔑 the response cap also holds against raw SQL, in one batched statement", async () => {
    const post = await createPost(sql, BUYER_A, A_WANT)
    // A BEFORE-row trigger would let every row of this statement see a count of
    // zero. The cap is AFTER-row for exactly that reason.
    await expect(client.query(
      `INSERT INTO ubid_wanted_response
         (id, post_id, seller_id, message, status, answered_at)
       SELECT 'ubwr_bulk_' || g, $1, 'sel_a', 'flood', 'DECLINED', now()
         FROM generate_series(1, 4) g`,
      [post.id]
    )).rejects.toThrow(/ubid_wr_per_post_cap/)
    expect(await responsesForBuyer(sql, BUYER_A, post.id)).toEqual([])
  })

  it("🔑 a buyer may hold only so many OPEN posts at once", async () => {
    for (let n = 0; n < MAX_OPEN_POSTS_PER_CUSTOMER; n++) {
      await createPost(sql, BUYER_A, { ...A_WANT, title: `Want number ${n}` })
    }
    await expect(createPost(sql, BUYER_A, { ...A_WANT, title: "One too many" }))
      .rejects.toThrow(WantedConflict)
    // Another buyer is unaffected, and closing one frees the slot: a cap, not a
    // lifetime quota.
    expect(await createPost(sql, BUYER_B, A_WANT)).not.toBeNull()
    const mine = await listPostsForCustomer(sql, BUYER_A, { limit: 200 })
    await closePostForCustomer(sql, BUYER_A, mine[0].id, "FULFILLED")
    expect(await createPost(sql, BUYER_A, { ...A_WANT, title: "Room again" }))
      .not.toBeNull()
  })

  it("🔑 the open-post cap also holds against raw SQL, in one batched statement", async () => {
    await expect(client.query(
      `INSERT INTO ubid_wanted_post (id, customer_id, title)
       SELECT 'ubwp_bulk_' || g, 'cus_a', 'flood' FROM generate_series(1, 11) g`
    )).rejects.toThrow(/ubid_wp_open_cap/)
    expect(await listPostsForCustomer(sql, BUYER_A)).toEqual([])
  })

  it("🔑 closing and reposting is rate-limited, so the board cannot be churned", async () => {
    await client.query(
      `INSERT INTO ubid_wanted_post (id, customer_id, title, status, closed_at)
       SELECT 'ubwp_hist_' || g, 'cus_a', 'done', 'CLOSED', now()
         FROM generate_series(1, ${MAX_POSTS_PER_HOUR_PER_CUSTOMER}) g`
    )
    // No open post at all, so the open cap is not what refuses this.
    expect(await listPostsForCustomer(sql, BUYER_A, { status: "OPEN" })).toEqual([])
    await expect(createPost(sql, BUYER_A, A_WANT)).rejects.toThrow(/per hour/)
  })

  it("🔑 an operator can take a post down without psql", async () => {
    const post = await createPost(sql, BUYER_A, {
      ...A_WANT, title: "Call 0917 for cheap iPhones",
    })
    await createResponse(sql, SELLER_A, post.id, { message: "reported" })

    const removed = await removePostByOperator(sql, post.id, "off-platform solicitation")
    expect(removed?.status).toBe("REMOVED")
    expect(removed?.removed_at).not.toBeNull()
    expect(removed?.removed_reason).toBe("off-platform solicitation")

    // Gone marketplace-wide, and terminal in both directions.
    expect(await browseOpenPosts(sql, SELLER_A)).toEqual([])
    expect(await openPostForSeller(sql, SELLER_A, post.id)).toBeNull()
    expect(await createResponse(sql, SELLER_B, post.id, { message: "hello" })).toBeNull()
    expect(await updatePostForCustomer(sql, BUYER_A, post.id, { title: "Back" })).toBeNull()
    expect(await closePostForCustomer(sql, BUYER_A, post.id, "FULFILLED")).toBeNull()
    expect(await removePostByOperator(sql, post.id, "again")).toBeNull()
    // The buyer still sees their own row, and can see why it went.
    expect((await postForCustomer(sql, BUYER_A, post.id))?.status).toBe("REMOVED")
  })

  it("🔑 an operator can take one response down, and the buyer stops seeing it", async () => {
    const post = await createPost(sql, BUYER_A, A_WANT)
    const abusive = await createResponse(sql, SELLER_A, post.id, {
      message: "wire me the money at 0917",
    })
    await createResponse(sql, SELLER_B, post.id, { message: "Legitimate offer" })

    const removed = await removeResponseByOperator(sql, abusive!.id, "phishing")
    expect(removed?.status).toBe("REMOVED")
    const seen = await responsesForBuyer(sql, BUYER_A, post.id)
    expect(seen).toHaveLength(1)
    expect(seen[0].seller_id).toBe(SELLER_B)
    // The seller keeps their own row — and cannot edit it back to life.
    expect((await responseForSeller(sql, SELLER_A, abusive!.id))?.status).toBe("REMOVED")
    expect(await updateResponseForSeller(sql, SELLER_A, abusive!.id, { message: "again" }))
      .toBeNull()
    expect(
      await answerResponseForBuyer(sql, BUYER_A, post.id, abusive!.id, "ACCEPTED")
    ).toBeNull()
  })

  it("an unrecognised outcome is refused, not quietly counted as CLOSED", async () => {
    const post = await createPost(sql, BUYER_A, A_WANT)
    // "fulfilled" from the first UI that sends lowercase used to become CLOSED,
    // which undercounts the one metric D-1 is judged on.
    for (const outcome of ["fulfilled", "FULFILLED ", "DONE"]) {
      await expect(
        closePostForCustomer(sql, BUYER_A, post.id, outcome as "CLOSED" | "FULFILLED")
      ).rejects.toThrow(WantedRejected)
    }
    expect((await postForCustomer(sql, BUYER_A, post.id))?.status).toBe("OPEN")
  })

  it("a takedown without a reason is refused, because nobody could review it", async () => {
    const post = await createPost(sql, BUYER_A, A_WANT)
    await expect(removePostByOperator(sql, post.id, "  ")).rejects.toThrow(WantedRejected)
    expect((await postForCustomer(sql, BUYER_A, post.id))?.status).toBe("OPEN")
  })
})

/* ── 🔒 closing a post freezes everything hanging off it ────────────────── */

describe("🔒 a closed post freezes its responses", () => {
  const closedWithResponse = async (outcome: "CLOSED" | "FULFILLED") => {
    const post = await createPost(sql, BUYER_A, A_WANT)
    const response = await createResponse(sql, SELLER_A, post.id, {
      message: "Have it", offered_amount_minor: 179900, offered_currency_code: "php",
    })
    await closePostForCustomer(sql, BUYER_A, post.id, outcome)
    return { post, response: response! }
  }

  it("🔑 a seller cannot move their price on a FULFILLED post", async () => {
    const { response } = await closedWithResponse("FULFILLED")
    expect(await updateResponseForSeller(sql, SELLER_A, response.id, {
      offered_amount_minor: 1, offered_currency_code: "php",
    })).toBeNull()
    expect(Number((await responseForSeller(sql, SELLER_A, response.id))?.offered_amount_minor))
      .toBe(179900)
  })

  it("🔑 a seller cannot withdraw from a closed post", async () => {
    const { response } = await closedWithResponse("CLOSED")
    expect(await withdrawResponseForSeller(sql, SELLER_A, response.id)).toBeNull()
    expect((await responseForSeller(sql, SELLER_A, response.id))?.status).toBe("ACTIVE")
  })

  it("🔑 a buyer cannot ACCEPT on a post they already closed", async () => {
    const { post, response } = await closedWithResponse("CLOSED")
    expect(
      await answerResponseForBuyer(sql, BUYER_A, post.id, response.id, "ACCEPTED")
    ).toBeNull()
    expect((await responseForSeller(sql, SELLER_A, response.id))?.status).toBe("ACTIVE")
  })

  it("positive control: all three work while the post is OPEN", async () => {
    const post = await createPost(sql, BUYER_A, A_WANT)
    const first = await createResponse(sql, SELLER_A, post.id, { message: "one" })
    expect(await updateResponseForSeller(sql, SELLER_A, first!.id, { message: "two" }))
      .not.toBeNull()
    expect(await withdrawResponseForSeller(sql, SELLER_A, first!.id)).not.toBeNull()
    const second = await createResponse(sql, SELLER_A, post.id, { message: "three" })
    expect(
      await answerResponseForBuyer(sql, BUYER_A, post.id, second!.id, "ACCEPTED")
    ).not.toBeNull()
  })

  it("🔑 an answer names the response AND the post it was given on", async () => {
    const one = await createPost(sql, BUYER_A, { ...A_WANT, title: "Charger" })
    const two = await createPost(sql, BUYER_A, { ...A_WANT, title: "Tripod" })
    const onTwo = await createResponse(sql, SELLER_A, two.id, { message: "For the tripod" })

    // Both posts are this buyer's, so ownership alone does not refuse it. The
    // F-18 intent would otherwise be built from the wrong want.
    expect(
      await answerResponseForBuyer(sql, BUYER_A, one.id, onTwo!.id, "ACCEPTED")
    ).toBeNull()
    expect(
      await answerResponseForBuyer(sql, BUYER_A, two.id, onTwo!.id, "ACCEPTED")
    ).not.toBeNull()
  })
})

/* ── 🔑 the upper bound on money and quantity ──────────────────────────── */

describe("🔑 a figure too large is refused, never rounded or passed to pg", () => {
  const budget = (amount: unknown) => createPost(sql, BUYER_A, {
    ...A_WANT,
    budget_amount_minor: amount as number,
    budget_currency_code: "php",
  })

  it("refuses amounts pg cannot store and amounts JS cannot represent", async () => {
    // 1e300 and 2**63 reached the column as "out of range for type bigint" — a
    // 500 for a typo.
    await expect(budget(1e300)).rejects.toThrow(/not a chargeable amount/)
    await expect(budget(2 ** 63)).rejects.toThrow(/not a chargeable amount/)
    // 🔑 The silent one: this arrives in JS as …992, a figure nobody typed.
    await expect(budget(9007199254740993)).rejects.toThrow(/not a chargeable amount/)
    await expect(budget(-1)).rejects.toThrow(/greater than zero/)
    expect(await listPostsForCustomer(sql, BUYER_A)).toEqual([])
  })

  it("has an explicit ceiling, and stores the figure at it exactly", async () => {
    await expect(budget(MINOR_UNITS_MAX + 1)).rejects.toThrow(/must not exceed/)
    const post = await budget(MINOR_UNITS_MAX)
    expect(Number(post.budget_amount_minor)).toBe(MINOR_UNITS_MAX)
    expect(minorUnits(String(MINOR_UNITS_MAX), "x")).toBe(MINOR_UNITS_MAX)
  })

  it("refuses a non-number rather than coercing it into a quantity", async () => {
    const post = await createPost(sql, BUYER_A, A_WANT)
    const quantity = (value: unknown) =>
      createResponse(sql, SELLER_A, post.id, {
        message: "Have it", available_quantity: value as number,
      })
    // `Number(true)` is 1 and `Number([7])` is 7 — quantities the seller never
    // sent, and the shape a JSON body can arrive in.
    await expect(quantity(true)).rejects.toThrow(/whole number/)
    await expect(quantity([7])).rejects.toThrow(/whole number/)
    await expect(quantity({})).rejects.toThrow(/whole number/)
    // Uncapped, this was pg's "integer out of range": another 500.
    await expect(quantity(2147483648)).rejects.toThrow(/must not exceed/)
    await expect(quantity(QUANTITY_MAX + 1)).rejects.toThrow(/must not exceed/)
    expect((await quantity(QUANTITY_MAX))?.available_quantity).toBe(QUANTITY_MAX)
  })

  it("refuses the same shapes on the post's own quantity", async () => {
    await expect(createPost(sql, BUYER_A, { ...A_WANT, quantity: true as unknown as number }))
      .rejects.toThrow(/whole number/)
    await expect(createPost(sql, BUYER_A, { ...A_WANT, quantity: 1e300 }))
      .rejects.toThrow(/whole number/)
  })

  it("refuses a currency code that is not three letters", async () => {
    const bad = (code: string) => createPost(sql, BUYER_A, {
      ...A_WANT, budget_amount_minor: 1000, budget_currency_code: code,
    })
    for (const code of ["ph ", "PH", "PHPP", "12$", "p h"]) {
      await expect(bad(code)).rejects.toThrow(/three-letter currency code/)
    }
    // And the DDL now agrees: 'ph ' is lowercase and three characters long, so
    // the original `length(…) = 3` check accepted it.
    await expect(client.query(
      `INSERT INTO ubid_wanted_post (id, customer_id, title, budget_amount_minor, budget_currency_code)
       VALUES ('p_pad', 'cus_a', 'x', 1000, 'ph ')`
    )).rejects.toThrow(/ubid_wp_currency_lower_ck/)
  })
})

/* ── 🔑 the response table's own DDL ───────────────────────────────────── */

describe("🔑 the response table refuses the collapsed states too", () => {
  const insert = async (columns: string, values: string) => {
    const post = await createPost(sql, BUYER_A, A_WANT)
    return client.query(
      `INSERT INTO ubid_wanted_response (id, post_id, seller_id, ${columns})
       VALUES ('ubwr_ddl', '${post.id}', 'sel_a', ${values})`
    )
  }

  it("refuses a reply with neither words nor a price", async () => {
    await expect(insert("message", "NULL")).rejects.toThrow(/ubid_wr_substance_ck/)
    await expect(insert("message", "'   '")).rejects.toThrow(/ubid_wr_substance_ck/)
  })

  it("refuses half a price, a zero price and an upper-case code", async () => {
    await expect(insert("offered_amount_minor", "1000"))
      .rejects.toThrow(/ubid_wr_price_pair_ck/)
    await expect(insert(
      "message, offered_amount_minor, offered_currency_code", "'x', 0, 'php'"
    )).rejects.toThrow(/ubid_wr_price_positive_ck/)
    await expect(insert(
      "message, offered_amount_minor, offered_currency_code", "'x', 1000, 'PHP'"
    )).rejects.toThrow(/ubid_wr_currency_lower_ck/)
  })

  it("refuses a zero available quantity and an unknown status", async () => {
    await expect(insert("message, available_quantity", "'x', 0"))
      .rejects.toThrow(/ubid_wr_quantity_ck/)
    await expect(insert("message, status", "'x', 'MAYBE'"))
      .rejects.toThrow(/ubid_wr_status_ck/)
  })

  it("refuses a status and its timestamp drifting apart", async () => {
    await expect(insert("message, status", "'x', 'WITHDRAWN'"))
      .rejects.toThrow(/ubid_wr_withdrawn_ts_ck/)
    await expect(insert("message, status", "'x', 'ACCEPTED'"))
      .rejects.toThrow(/ubid_wr_answered_ts_ck/)
    await expect(insert("message, status", "'x', 'REMOVED'"))
      .rejects.toThrow(/ubid_wr_removed_ts_ck/)
    await expect(insert("message, withdrawn_at", "'x', now()"))
      .rejects.toThrow(/ubid_wr_withdrawn_ts_ck/)
  })

  it("a REMOVED row keeps the timestamp of the state it was removed from", async () => {
    const post = await createPost(sql, BUYER_A, A_WANT)
    const response = await createResponse(sql, SELLER_A, post.id, { message: "x" })
    await answerResponseForBuyer(sql, BUYER_A, post.id, response!.id, "ACCEPTED")
    const removed = await removeResponseByOperator(sql, response!.id, "abuse")
    expect(removed?.status).toBe("REMOVED")
    expect(removed?.answered_at).not.toBeNull()
    expect(removed?.removed_at).not.toBeNull()
  })

  it("refuses text longer than the validator's own limits", async () => {
    await expect(client.query(
      `INSERT INTO ubid_wanted_post (id, customer_id, title)
       VALUES ('p_long', 'cus_a', repeat('x', 141))`
    )).rejects.toThrow(/ubid_wp_title_len_ck/)
    await expect(client.query(
      `INSERT INTO ubid_wanted_post (id, customer_id, title, description)
       VALUES ('p_long2', 'cus_a', 'x', repeat('x', 2001))`
    )).rejects.toThrow(/ubid_wp_description_len_ck/)
    await expect(insert("message", "repeat('x', 2001)"))
      .rejects.toThrow(/ubid_wr_message_len_ck/)
  })
})

/* ── concurrency and re-running the migrations ─────────────────────────── */

describe("the board under concurrent writes and a repeated migration", () => {
  it("two simultaneous responses from one seller produce exactly one row", async () => {
    const post = await createPost(sql, BUYER_A, A_WANT)
    const outcomes = await Promise.allSettled([
      createResponse(sql, SELLER_A, post.id, { message: "race one" }),
      createResponse(sql, SELLER_A, post.id, { message: "race two" }),
    ])
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1)
    expect(outcomes.filter((o) => o.status === "rejected")).toHaveLength(1)
    expect(await responsesForBuyer(sql, BUYER_A, post.id)).toHaveLength(1)
  })

  it("both migrations are idempotent", async () => {
    for (const file of [
      "2026-12-25-ubid-wanted.sql",
      "2026-12-25-ubid-wanted-moderation.sql",
    ]) {
      await client.query(fs.readFileSync(path.join(MIGRATIONS, file), "utf8"))
    }
    // The board still works, and the caps still exist, after a re-run.
    const post = await createPost(sql, BUYER_A, A_WANT)
    expect(await createResponse(sql, SELLER_A, post.id, { message: "still here" }))
      .not.toBeNull()
    expect((await removePostByOperator(sql, post.id, "re-run check"))?.status)
      .toBe("REMOVED")
  })
})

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
 */

import { Client } from "pg"
import fs from "fs"
import path from "path"

import {
  answerResponseForBuyer, browseOpenPosts, closePostForCustomer, createPost,
  createResponse, listPostsForCustomer, listResponsesForSeller, myResponseToPost,
  openPostForSeller, postForCustomer, responseForSeller, responsesForBuyer,
  updatePostForCustomer, updateResponseForSeller, WantedConflict,
  withdrawResponseForSeller,
} from "../repo"
import { WantedRejected, minorUnits } from "../validate"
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
  await client.query(
    fs.readFileSync(path.join(MIGRATIONS, "2026-12-25-ubid-wanted.sql"), "utf8")
  )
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

    const answered = await answerResponseForBuyer(sql, BUYER_A, a!.id, "ACCEPTED")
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

    expect(await answerResponseForBuyer(sql, BUYER_B, response!.id, "ACCEPTED")).toBeNull()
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

  it("🔑 the board exposes neither the buyer's identity nor any rival signal", async () => {
    await twoResponses()
    const board = await browseOpenPosts(sql, SELLER_A)
    expect(board).toHaveLength(1)

    const keys = Object.keys(board[0])
    expect(keys).not.toContain("customer_id")
    // Not even an anonymous total: a count tells a seller how hard to undercut.
    expect(keys).not.toContain("response_count")
    expect(keys).not.toContain("lowest_offer_minor")
    expect(board[0].you_responded).toBe(true)

    const single = await openPostForSeller(sql, SELLER_A, board[0].id)
    expect(Object.keys(single ?? {})).not.toContain("customer_id")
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

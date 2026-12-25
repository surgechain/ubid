/**
 * The demo preview's draw.
 *
 * What matters here is narrow and specific: the preview must pay nothing, and
 * the outcome it shows must come from the published table by a fair draw. A
 * wheel that cannot pay can still lie about the chances, and that is the only
 * dishonesty left available to it.
 */

import {
  angleForPrize,
  assertPublishable,
  chancePercent,
  DEMO_BONUS_PRIZES,
  DEMO_PRIZES,
  PPM,
  prizeForRoll,
  roll,
  rollFrom,
  ROLL_LIMIT,
} from "../odds"

describe("the published demo tables", () => {
  it("both total exactly 100%", () => {
    expect(() => assertPublishable(DEMO_PRIZES)).not.toThrow()
    expect(() => assertPublishable(DEMO_BONUS_PRIZES)).not.toThrow()
  })

  it("refuses a table that does not", () => {
    expect(() =>
      assertPublishable([
        { label: "a", weight_ppm: 400_000, prize_type: "NOTHING", credit_minor: null },
        { label: "b", weight_ppm: 400_000, prize_type: "CREDIT", credit_minor: 100 },
      ])
    ).toThrow(/800000 ppm, not 1000000/)
  })

  it("lists the no-prize outcome, not only the prizes", () => {
    for (const table of [DEMO_PRIZES, DEMO_BONUS_PRIZES]) {
      expect(table.some((p) => p.prize_type === "NOTHING")).toBe(true)
    }
  })

  it("labels every outcome DEMO, so no screen can show a bare prize name", () => {
    for (const p of [...DEMO_PRIZES, ...DEMO_BONUS_PRIZES]) {
      expect(p.label.startsWith("DEMO · ")).toBe(true)
    }
  })

  /**
   * The copied numbers. If the live table is ever re-weighted this test keeps
   * passing — nothing can detect that from the storefront — so it exists to
   * make the copy explicit rather than to guard it. The guard is that the
   * preview pays nothing.
   */
  it("matches the odds published on 2026-12-25", () => {
    expect(DEMO_PRIZES.map(chancePercent)).toEqual([50, 30, 15, 5])
  })

  it("does not advertise the second wheel as better than the first", () => {
    const winChance = (t: typeof DEMO_PRIZES) =>
      t.filter((p) => p.prize_type !== "NOTHING").reduce((s, p) => s + p.weight_ppm, 0)
    expect(winChance(DEMO_BONUS_PRIZES)).toBeLessThan(winChance(DEMO_PRIZES))
  })
})

describe("prizeForRoll", () => {
  it("walks the declared order, and the boundaries land where the table says", () => {
    // 0..499_999 nothing · 500_000..799_999 PHP 5 · 800_000..949_999 PHP 20
    // · 950_000..999_999 PHP 50
    expect(prizeForRoll(DEMO_PRIZES, 0).label).toContain("No prize")
    expect(prizeForRoll(DEMO_PRIZES, 499_999).label).toContain("No prize")
    expect(prizeForRoll(DEMO_PRIZES, 500_000).label).toContain("PHP 5")
    expect(prizeForRoll(DEMO_PRIZES, 799_999).label).toContain("PHP 5")
    expect(prizeForRoll(DEMO_PRIZES, 800_000).label).toContain("PHP 20")
    expect(prizeForRoll(DEMO_PRIZES, 949_999).label).toContain("PHP 20")
    expect(prizeForRoll(DEMO_PRIZES, 950_000).label).toContain("PHP 50")
    expect(prizeForRoll(DEMO_PRIZES, 999_999).label).toContain("PHP 50")
  })

  it("covers every roll exactly once — no gap, no overlap", () => {
    const counts = new Map<string, number>()
    for (let r = 0; r < PPM; r += 1_000) {
      const p = prizeForRoll(DEMO_PRIZES, r)
      counts.set(p.label, (counts.get(p.label) ?? 0) + 1)
    }
    // 1,000 samples at a 1,000 stride: the split must mirror the weights.
    expect(counts.get("DEMO · No prize this time")).toBe(500)
    expect(counts.get("DEMO · PHP 5 credit")).toBe(300)
    expect(counts.get("DEMO · PHP 20 credit")).toBe(150)
    expect(counts.get("DEMO · PHP 50 credit")).toBe(50)
  })

  it("refuses a roll outside the range rather than clamping it", () => {
    expect(() => prizeForRoll(DEMO_PRIZES, PPM)).toThrow(/outside/)
    expect(() => prizeForRoll(DEMO_PRIZES, -1)).toThrow(/outside/)
    expect(() => prizeForRoll(DEMO_PRIZES, 1.5)).toThrow(/outside/)
  })
})

describe("roll", () => {
  it("stays inside 0..999_999 and is an integer", () => {
    for (let i = 0; i < 2_000; i++) {
      const r = roll()
      expect(Number.isInteger(r)).toBe(true)
      expect(r).toBeGreaterThanOrEqual(0)
      expect(r).toBeLessThan(PPM)
    }
  })

  /**
   * Not a distribution test — 20,000 draws cannot prove uniformity. It checks
   * the coarse shape only, so that a draw which always returned 0, or ignored
   * the table, would fail loudly.
   */
  it("produces every outcome over many draws, roughly in proportion", () => {
    const seen = new Map<string, number>()
    const N = 20_000
    for (let i = 0; i < N; i++) {
      const label = prizeForRoll(DEMO_PRIZES, roll()).label
      seen.set(label, (seen.get(label) ?? 0) + 1)
    }
    expect(seen.size).toBe(4)
    const share = (l: string) => (seen.get(l) ?? 0) / N
    expect(share("DEMO · No prize this time")).toBeGreaterThan(0.45)
    expect(share("DEMO · No prize this time")).toBeLessThan(0.55)
    expect(share("DEMO · PHP 50 credit")).toBeGreaterThan(0.03)
    expect(share("DEMO · PHP 50 credit")).toBeLessThan(0.07)
  })

  /**
   * The bias guard, at its edges. 2**32 is not a multiple of 1,000,000, so a
   * plain modulo would make the low 967,296 rolls fractionally likelier than
   * the rest — enough to make the published table wrong in the fourth decimal,
   * and far too small for any distribution test to catch.
   */
  it("discards the samples that would bias the table, and keeps the rest", () => {
    expect(ROLL_LIMIT).toBe(4_294_000_000)
    expect(rollFrom(ROLL_LIMIT)).toBeNull()
    expect(rollFrom(0xffff_ffff)).toBeNull()
    expect(rollFrom(ROLL_LIMIT - 1)).toBe((ROLL_LIMIT - 1) % PPM)
    expect(rollFrom(0)).toBe(0)
    expect(rollFrom(PPM - 1)).toBe(PPM - 1)
  })

  it("asks the platform CSPRNG and nothing else", () => {
    const spy = jest.spyOn(globalThis.crypto, "getRandomValues")
    roll()
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
  })
})

describe("the wheel never reaches the network", () => {
  /**
   * The whole point of the preview: it must not call the API, which would mean
   * a spin row and a ledger write. Asserted on the module, so adding a fetch to
   * the draw path fails here rather than in production.
   */
  it("makes no fetch while drawing", () => {
    const spy = jest.spyOn(globalThis, "fetch" as never)
    for (let i = 0; i < 50; i++) prizeForRoll(DEMO_PRIZES, roll())
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it("the odds module imports nothing that could", () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const src = require("fs").readFileSync(
      require("path").join(__dirname, "../odds.ts"),
      "utf8"
    )
    expect(src).not.toMatch(/\bfetch\s*\(/)
    expect(src).not.toMatch(/^import .*(fetch|axios|medusa|api)/im)
  })
})

describe("angleForPrize", () => {
  it("points at the centre of the drawn prize's own arc", () => {
    // Nothing is the first 180°, so its centre is 90°.
    expect(angleForPrize(DEMO_PRIZES, DEMO_PRIZES[0])).toBeCloseTo(90, 6)
    // PHP 5 spans 180°..288°, centre 234°.
    expect(angleForPrize(DEMO_PRIZES, DEMO_PRIZES[1])).toBeCloseTo(234, 6)
    // PHP 50 is the last 18°, centre 351°.
    expect(angleForPrize(DEMO_PRIZES, DEMO_PRIZES[3])).toBeCloseTo(351, 6)
  })

  it("gives each prize an arc proportional to its chance", () => {
    const spans = DEMO_PRIZES.map((p) => (p.weight_ppm / PPM) * 360)
    expect(spans.reduce((a, b) => a + b, 0)).toBeCloseTo(360, 6)
    // The visual and the table must agree: half the disc for a 50% outcome.
    expect(spans[0]).toBeCloseTo(180, 6)
  })
})

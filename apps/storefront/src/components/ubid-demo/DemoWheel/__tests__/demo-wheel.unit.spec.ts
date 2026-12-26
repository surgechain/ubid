/**
 * The demo preview's draw.
 *
 * What matters here is narrow and specific: the preview must pay nothing, and
 * the outcome it shows must come from the published table by a fair draw. A
 * wheel that cannot pay can still lie about the chances, and that is the only
 * dishonesty left available to it.
 */

import {
  assertLayoutMatchesOdds,
  assertPublishable,
  chancePercent,
  DEMO_BONUS_PRIZES,
  DEMO_PRIZES,
  PPM,
  DEMO_BONUS_SLICES,
  DEMO_SLICES,
  prizeForRoll,
  prizeIndexForRoll,
  roll,
  SLICE_COUNT,
  sliceIndexForPrize,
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

  it("no file in the demo wheel, nor the engine it loads, can reach the network", () => {
    /**
     * Widened deliberately when a third-party engine entered the path. The
     * preview's one promise is that nothing leaves the browser, and that is now
     * a promise about `spin-wheel`'s code as well as ours. Checked against what
     * is installed, not against what the registry said at review time.
     */
    const fs = require("fs")
    const path = require("path")

    const scan = (dir: string): string[] =>
      fs
        .readdirSync(dir, { withFileTypes: true })
        .flatMap((entry: { name: string; isDirectory: () => boolean }) =>
          entry.isDirectory()
            ? entry.name === "__tests__"
              ? []
              : scan(path.join(dir, entry.name))
            : /\.(ts|tsx|js|mjs)$/.test(entry.name)
              ? [path.join(dir, entry.name)]
              : []
        )

    // __tests__ -> DemoWheel -> ubid-demo -> components -> src -> storefront
    const engineRoot = path.join(
      __dirname,
      "../../../../../node_modules/spin-wheel"
    )
    const files = [
      ...scan(path.join(__dirname, "..")),
      ...(fs.existsSync(path.join(engineRoot, "src"))
        ? scan(path.join(engineRoot, "src"))
        : []),
      ...(fs.existsSync(path.join(engineRoot, "dist"))
        ? scan(path.join(engineRoot, "dist"))
        : []),
    ]

    // The engine must actually be installed, or this test proves nothing.
    expect(files.some((f) => f.includes("node_modules/spin-wheel"))).toBe(true)

    const forbidden =
      /\b(fetch|XMLHttpRequest|sendBeacon|WebSocket|EventSource|importScripts)\s*\(/

    for (const file of files) {
      const src: string = fs.readFileSync(file, "utf8")
      // Strip comments: spin-wheel's source cites URLs in them.
      const code = src
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "")
      expect({ file, hit: forbidden.test(code) }).toEqual({ file, hit: false })
      expect({ file, hit: /https?:\/\//.test(code) }).toEqual({
        file,
        hit: false,
      })
    }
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

describe("the wheel face: 20 equal slices", () => {
  it("gives each prize exactly the share of slices its odds claim", () => {
    // The guard is the test. If these ever diverge it throws, naming both.
    expect(() => assertLayoutMatchesOdds(DEMO_PRIZES, DEMO_SLICES)).not.toThrow()
    expect(() =>
      assertLayoutMatchesOdds(DEMO_BONUS_PRIZES, DEMO_BONUS_SLICES)
    ).not.toThrow()
  })

  it("lays the first wheel out as 10 / 6 / 3 / 1 of 20", () => {
    expect(DEMO_SLICES).toHaveLength(SLICE_COUNT)
    const counts = DEMO_PRIZES.map(
      (_, i) => DEMO_SLICES.filter((s) => s === i).length
    )
    expect(counts).toEqual([10, 6, 3, 1])
  })

  it("lays the bonus wheel out as 14 / 5 / 1 of 20", () => {
    expect(DEMO_BONUS_SLICES).toHaveLength(SLICE_COUNT)
    const counts = DEMO_BONUS_PRIZES.map(
      (_, i) => DEMO_BONUS_SLICES.filter((s) => s === i).length
    )
    expect(counts).toEqual([14, 5, 1])
  })

  it("refuses a face that shows a prize more often than it pays it", () => {
    // Give PHP 50 a second slice by taking one from "no prize". Both counts
    // move, and the guard names the first prize whose picture stopped matching
    // its odds — "no prize" now covers 9/20 while publishing 50%.
    const cheated = [...DEMO_SLICES]
    cheated[0] = 3
    expect(() => assertLayoutMatchesOdds(DEMO_PRIZES, cheated)).toThrow(
      /"DEMO · No prize this time" publishes 50% but occupies 9\/20 slices \(45%\)/
    )

    // And the overpaid prize is caught on its own when nothing else moves:
    // a 21st slice carrying PHP 50 makes it 2 slices of a 21-slice face.
    expect(() =>
      assertLayoutMatchesOdds(DEMO_PRIZES, [...DEMO_SLICES, 3])
    ).toThrow(/21 slices, not 20/)
  })

  it("refuses a face with the wrong number of slices", () => {
    expect(() =>
      assertLayoutMatchesOdds(DEMO_PRIZES, DEMO_SLICES.slice(0, 19))
    ).toThrow(/19 slices, not 20/)
  })

  it("refuses a slice pointing at a prize that does not exist", () => {
    const broken = [...DEMO_SLICES]
    broken[4] = 9
    expect(() => assertLayoutMatchesOdds(DEMO_PRIZES, broken)).toThrow(
      /prize 9, which does not exist/
    )
  })
})

describe("landing on the drawn prize", () => {
  it("only ever returns a slice that carries the drawn prize", () => {
    DEMO_PRIZES.forEach((_, prizeIndex) => {
      for (let pick = 0; pick < 40; pick++) {
        const slice = sliceIndexForPrize(
          DEMO_PRIZES,
          DEMO_SLICES,
          prizeIndex,
          pick
        )
        expect(DEMO_SLICES[slice]).toBe(prizeIndex)
      }
    })
  })

  it("reaches every one of a prize's slices, so it does not always stop in one spot", () => {
    const reached = new Set<number>()
    for (let pick = 0; pick < 40; pick++) {
      reached.add(sliceIndexForPrize(DEMO_PRIZES, DEMO_SLICES, 1, pick))
    }
    // PHP 5 has six slices; all six must be reachable.
    expect(reached.size).toBe(6)
  })

  it("maps a roll to the same prize whether read as an index or an object", () => {
    for (const r of [0, 499_999, 500_000, 799_999, 800_000, 949_999, 950_000, 999_999]) {
      const byIndex = DEMO_PRIZES[prizeIndexForRoll(DEMO_PRIZES, r)]
      expect(byIndex).toBe(prizeForRoll(DEMO_PRIZES, r))
    }
  })

  it("refuses a prize that has no slice at all", () => {
    // A fifth prize nobody put on the face: the wheel cannot land on it, and
    // saying so is better than silently landing somewhere else.
    expect(() => sliceIndexForPrize(DEMO_PRIZES, DEMO_SLICES, 4, 0)).toThrow()
  })

  it("refuses a negative or fractional slice pick", () => {
    expect(() => sliceIndexForPrize(DEMO_PRIZES, DEMO_SLICES, 0, -1)).toThrow(
      /not a non-negative integer/
    )
    expect(() => sliceIndexForPrize(DEMO_PRIZES, DEMO_SLICES, 0, 1.5)).toThrow(
      /not a non-negative integer/
    )
  })
})

describe("the spin itself cannot change the outcome", () => {
  it("eases to exactly 1 and never past it", async () => {
    const { easeOutHeavy } = await import("../driver")
    expect(easeOutHeavy(0)).toBe(0)
    expect(easeOutHeavy(1)).toBe(1)
    for (let n = 0; n <= 1.0001; n += 0.01) {
      // Overshooting would carry the pointer past the decided slice and back,
      // showing the wrong prize for a frame.
      expect(easeOutHeavy(Math.min(n, 1))).toBeLessThanOrEqual(1)
    }
  })

  it("starts fast and ends slow, not the other way round", async () => {
    const { easeOutHeavy } = await import("../driver")
    const firstTenth = easeOutHeavy(0.1) - easeOutHeavy(0)
    const lastTenth = easeOutHeavy(1) - easeOutHeavy(0.9)
    expect(firstTenth).toBeGreaterThan(lastTenth)
  })
})

describe("wording the preview is not allowed to use", () => {
  /**
   * A wheel that pays nothing can still mislead with a sentence. These are the
   * phrases the owner ruled out, checked against every file that can render
   * text in the popup, so a future edit has to fail here first.
   */
  it("never claims a guarantee, a certainty, or scarcity it cannot show", () => {
    const fs = require("fs")
    const path = require("path")
    const dir = path.join(__dirname, "..")

    const forbidden: [RegExp, string][] = [
      [/\bguarantee/i, "a guarantee"],
      [/\b100\s?%/, "a 100% claim"],
      [/\bonly you\b/i, '"only you"'],
      [/\bexpires? in\b/i, "a countdown"],
      [/\blast chance\b/i, '"last chance"'],
      [/\b\d+ left\b/i, "a fake stock count"],
      [/\bcredit score\b/i, "a credit score"],
    ]

    const files = fs
      .readdirSync(dir)
      .filter((f: string) => /\.tsx?$/.test(f))

    expect(files.length).toBeGreaterThan(4)

    for (const file of files) {
      const src: string = fs.readFileSync(path.join(dir, file), "utf8")
      // Only the strings a visitor can READ. Comments explain the rules and
      // naturally name the phrases they forbid, and CSS is full of "100%"
      // gradient stops that mean nothing to a reader — both are stripped, or
      // the check would fire on its own documentation and on a linear-gradient.
      const visible = src
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "")
        .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
        .replace(/style=\{\{[\s\S]*?\}\}/g, "")
        .replace(/className=(\{`[\s\S]*?`\}|"[^"]*")/g, "")

      for (const [pattern, what] of forbidden) {
        expect({ file, found: what, hit: pattern.test(visible) }).toEqual({
          file,
          found: what,
          hit: false,
        })
      }
    }
  })
})

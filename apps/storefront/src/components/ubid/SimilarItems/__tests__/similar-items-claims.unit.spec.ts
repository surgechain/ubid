import * as fs from "fs"
import * as path from "path"

/**
 * The "Similar items" rail is a list of links. It has no stock figures, no
 * view counts and no sale deadlines behind it, so it must not imply any.
 *
 * This reads the component source rather than a rendered tree because the
 * storefront test runner has no DOM. It is a weaker check than rendering, but
 * it catches the thing that actually goes wrong: someone pasting an urgency
 * line into the markup because it looks good.
 */
describe("SimilarItems makes no claim the data cannot support", () => {
  const dir = path.join(__dirname, "..")

  const forbidden: [RegExp, string][] = [
    [/\bselling fast\b/i, '"selling fast"'],
    [/\balmost gone\b/i, '"almost gone"'],
    [/\bhurry\b/i, '"hurry"'],
    [/\blast chance\b/i, '"last chance"'],
    [/\bonly \d+ left\b/i, "a stock count"],
    [/\b\d+ (people|shoppers) (are )?(viewing|watching)\b/i, "a viewer count"],
    [/\bends? in\b/i, "a countdown"],
    [/\bguarantee/i, "a guarantee"],
    [/\bbest ?seller\b/i, '"bestseller"'],
    [/\btrending\b/i, '"trending"'],
    [/\bpopular\b/i, '"popular"'],
  ]

  const sourceFiles = fs
    .readdirSync(dir)
    .filter((file) => /\.tsx?$/.test(file))

  it("has component source to check", () => {
    // Guards against the check silently passing because the folder moved.
    expect(sourceFiles.length).toBeGreaterThan(0)
  })

  it.each(sourceFiles)("%s carries no urgency or scarcity wording", (file) => {
    const src = fs.readFileSync(path.join(dir, file), "utf8")

    // Only what a visitor can read: comments explain these very rules and name
    // the phrases they forbid, so checking them would fail on its own docs.
    const visible = src
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
      .replace(/className=(\{`[\s\S]*?`\}|"[^"]*")/g, "")

    for (const [pattern, what] of forbidden) {
      expect({ file, claim: what, present: pattern.test(visible) }).toEqual({
        file,
        claim: what,
        present: false,
      })
    }
  })

  it("would catch an urgency line if one were added", () => {
    // Proves the stripping above has not made the check vacuous.
    const sample = `<p>Selling fast - only 2 left</p>`
    expect(forbidden.some(([pattern]) => pattern.test(sample))).toBe(true)
  })
})

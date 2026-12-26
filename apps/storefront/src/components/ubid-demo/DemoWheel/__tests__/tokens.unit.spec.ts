import { assertCanvasColor, resolveToken } from "../tokens"

describe("colours handed to the canvas", () => {
  it("refuses a CSS variable, which the canvas silently ignores", () => {
    expect(() => assertCanvasColor("rgb(var(--brand-50))")).toThrow(
      /cannot resolve CSS variables/
    )
    expect(() => assertCanvasColor("var(--brand-50)")).toThrow(
      /cannot resolve CSS variables/
    )
  })

  it("refuses an empty colour", () => {
    expect(() => assertCanvasColor("   ")).toThrow(/empty/)
  })

  it("passes a concrete colour through unchanged", () => {
    for (const ok of ["rgb(222, 237, 255)", "#0071f5", "rgba(1,18,74,0.35)"]) {
      expect(assertCanvasColor(ok)).toBe(ok)
    }
  })

  it("falls back when there is no document to read tokens from", () => {
    // The server render has no :root to compute. It must not throw, and must
    // not hand a var() string on to anything.
    const value = resolveToken("--brand-50", "rgb(222, 237, 255)")
    expect(value).toBe("rgb(222, 237, 255)")
    expect(() => assertCanvasColor(value)).not.toThrow()
  })
})

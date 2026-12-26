/**
 * uBid's colour tokens, resolved to values a canvas will accept.
 *
 * ⛔ THE BUG THIS FILE EXISTS TO PREVENT. `ctx.fillStyle = "rgb(var(--brand-50))"`
 * is silently ignored: CSS custom properties are resolved by the CSS engine, and
 * the canvas 2D API never sees them. An invalid assignment to `fillStyle` does
 * not throw — it leaves the previous value in place — so a wheel painted from
 * `var()` strings draws every slice in the default black and looks like it
 * failed to render at all. That is exactly what shipped in stage 1.
 *
 * 🔑 The tokens stay the source of truth: the values are read from the computed
 * style of :root at runtime, not duplicated here. The fallbacks exist only for
 * the server render and for tests, where there is no document to read.
 */

/** `--brand-50: 222, 237, 255` → `rgb(222, 237, 255)`. */
export const resolveToken = (name: string, fallback: string): string => {
  if (typeof document === "undefined") {
    return fallback
  }

  const raw = getComputedStyle(document.documentElement)
    .getPropertyValue(name)
    .trim()

  if (!raw) {
    return fallback
  }

  // The tokens are stored as bare channel triples so they can be used inside
  // rgba() with an alpha. A token that already looks like a colour is passed
  // through, so this keeps working if the palette format ever changes.
  return /^[\d\s,.]+$/.test(raw) ? `rgb(${raw})` : raw
}

/**
 * Refuses a colour the canvas cannot read.
 *
 * Called on every colour handed to the engine, so a `var()` string can never
 * reach `fillStyle` again without something failing loudly first.
 */
export const assertCanvasColor = (value: string): string => {
  if (value.includes("var(")) {
    throw new Error(
      `canvas cannot resolve CSS variables: "${value}" would be ignored and drawn as black`
    )
  }
  if (!value.trim()) {
    throw new Error("canvas colour is empty")
  }
  return value
}

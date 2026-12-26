/**
 * The wheel engine, behind one small interface.
 *
 * 🔑 THE POINT OF THIS FILE is that nothing above it knows which engine draws
 * the wheel. The popup, the draw and the result talk to `DemoWheelDriver`; the
 * only implementation today wraps `spin-wheel`, and a three.js implementation
 * can replace it by exporting the same four members. Keep the interface free of
 * anything canvas-specific.
 *
 * ⛔ THE ENGINE NEVER PICKS A PRIZE. `spinTo` takes a slice index that has
 * already been decided by `odds.ts`. `spin-wheel` is capable of free-spinning
 * and of landing on a random angle within an item; both are switched off here
 * (`isInteractive: false`, `spinToCenter: true`), so there is exactly one way
 * for this wheel to stop: where the caller said.
 *
 * 📦 spin-wheel v5.0.2, MIT, zero runtime dependencies.
 *    Provenance and the tarball hash: docs/ubid/THIRD-PARTY.md
 *    Loaded with a dynamic import so it is fetched only when the popup opens.
 */

export interface DemoWheelSlice {
  label: string
  /** Face colour, already resolved to a CSS colour string. */
  background: string
  /** Label colour, already resolved. */
  foreground: string
}

export interface DemoWheelDriver {
  /**
   * Turn to `sliceIndex` and resolve once it has stopped there.
   *
   * Rejects nothing: a driver that cannot animate must still come to rest on
   * the right slice, because the result has already been decided and the page
   * has to be able to show it.
   */
  spinTo(sliceIndex: number): Promise<void>
  /** Release the canvas and any frame loop. */
  destroy(): void
}

export interface DemoWheelDriverOptions {
  slices: DemoWheelSlice[]
  /** Ring colour for the rim the engine draws under our own bevel. */
  borderColor: string
  lineColor: string
  /** Called as the pointer crosses into a new slice, for the tick/flick. */
  onSliceChange?: (sliceIndex: number) => void
  /** Skip the animation entirely and settle immediately. */
  reducedMotion: boolean
}

/** Milliseconds the wheel turns for. Long enough to read as weight, not a stall. */
export const SPIN_DURATION_MS = 4200

/** Whole turns before it begins to settle. */
export const SPIN_REVOLUTIONS = 5

/**
 * Fast off the mark, then a long heavy settle.
 *
 * ⚠️ MUST END AT EXACTLY 1 AND NEVER EXCEED IT. `spin-wheel` multiplies this by
 * the total rotation, so a function that overshoots would carry the pointer past
 * the decided slice and then back — which would read as the wheel changing its
 * mind, and for one frame would show the wrong prize under the pointer.
 */
export const easeOutHeavy = (n: number): number => 1 - Math.pow(1 - n, 4)

export const createSpinWheelDriver = async (
  container: HTMLElement,
  options: DemoWheelDriverOptions
): Promise<DemoWheelDriver> => {
  const { Wheel } = await import("spin-wheel")

  let resolveRest: (() => void) | null = null

  const wheel = new Wheel(container, {
    items: options.slices.map((slice) => ({
      label: slice.label,
      backgroundColor: slice.background,
      labelColor: slice.foreground,
    })),
    // ⛔ No dragging. An interactive wheel can be flung by the visitor, which
    // would stop it wherever physics left it rather than on the drawn slice.
    isInteractive: false,
    pointerAngle: 0,
    borderColor: options.borderColor,
    borderWidth: 2,
    lineColor: options.lineColor,
    lineWidth: 1,
    itemLabelFont: "Instrument Sans, system-ui, sans-serif",
    itemLabelFontSizeMax: 13,
    itemLabelAlign: "right",
    itemLabelRadius: 0.93,
    itemLabelRadiusMax: 0.2,
    itemLabelRotation: 0,
    itemLabelBaselineOffset: -0.07,
    radius: 0.92,
    onCurrentIndexChange: (event: { currentIndex: number }) => {
      options.onSliceChange?.(event.currentIndex)
    },
    onRest: () => {
      const resolve = resolveRest
      resolveRest = null
      resolve?.()
    },
  })

  return {
    spinTo: (sliceIndex: number) =>
      new Promise<void>((resolve) => {
        if (options.reducedMotion) {
          // Land without turning. `rotation` is in degrees from twelve o'clock;
          // the slice centres are evenly spaced because the slices are equal.
          const sweep = 360 / options.slices.length
          wheel.rotation = -(sliceIndex * sweep + sweep / 2)
          options.onSliceChange?.(sliceIndex)
          resolve()
          return
        }

        resolveRest = resolve
        wheel.spinToItem(
          sliceIndex,
          SPIN_DURATION_MS,
          true, // spinToCenter: stop at the slice's centre, never a random angle in it
          SPIN_REVOLUTIONS,
          1,
          easeOutHeavy
        )
      }),
    destroy: () => {
      resolveRest = null
      wheel.remove()
    },
  }
}

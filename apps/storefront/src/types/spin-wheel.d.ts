/**
 * Hand-written types for spin-wheel v5.0.2, which ships none.
 *
 * ⚠️ NOT A FULL DESCRIPTION OF THE LIBRARY. Only the members uBid actually uses
 * are declared, so a typo in an option we do not use would still compile. It is
 * pinned to an exact version (see docs/ubid/THIRD-PARTY.md); re-check this file
 * if that version ever moves.
 */
declare module "spin-wheel" {
  export interface WheelItem {
    label?: string
    backgroundColor?: string
    labelColor?: string
    /** Relative size. uBid never sets it: every slice must stay equal. */
    weight?: number
  }

  export interface WheelProps {
    items?: WheelItem[]
    isInteractive?: boolean
    pointerAngle?: number
    borderColor?: string
    borderWidth?: number
    lineColor?: string
    lineWidth?: number
    itemLabelFont?: string
    itemLabelFontSizeMax?: number
    itemLabelAlign?: "left" | "center" | "right"
    itemLabelRadius?: number
    itemLabelRadiusMax?: number
    itemLabelRotation?: number
    itemLabelBaselineOffset?: number
    itemLabelColors?: string[]
    itemBackgroundColors?: string[]
    radius?: number
    rotation?: number
    rotationSpeedMax?: number
    rotationResistance?: number
    offset?: { w: number; h: number }
    image?: string
    overlayImage?: string
    debug?: boolean
    onCurrentIndexChange?: (event: { currentIndex: number }) => void
    onRest?: (event: { currentIndex: number; rotation: number }) => void
    onSpin?: (event: {
      method: string
      targetItemIndex?: number
      targetRotation?: number
      duration?: number
    }) => void
  }

  export class Wheel {
    constructor(container: Element, props?: WheelProps | null)

    rotation: number
    readonly canvas: HTMLCanvasElement | null

    init(props?: WheelProps): void
    /**
     * Turn to an item and stop there.
     *
     * `spinToCenter` MUST be true for uBid: false stops at a random angle
     * within the item, which is a second source of randomness in a flow whose
     * outcome is already decided.
     */
    spinToItem(
      itemIndex?: number,
      duration?: number,
      spinToCenter?: boolean,
      numberOfRevolutions?: number,
      direction?: number,
      easingFunction?: ((n: number) => number) | null
    ): void
    spinTo(
      rotation?: number,
      duration?: number,
      easingFunction?: ((n: number) => number) | null
    ): void
    spin(rotationSpeed?: number): void
    stop(): void
    remove(): void
  }
}

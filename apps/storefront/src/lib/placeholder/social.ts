/**
 * ============================================================================
 * PLACEHOLDER CONTENT — NOT PRODUCTION DATA
 * ============================================================================
 * Social and video commerce have no backend on uBid yet: there is no creator
 * model, no follow graph, no video storage and no engagement metric anywhere in
 * the API. Everything in this file is invented dressing for a visual shell and
 * must be deleted the moment real modules land.
 *
 * Rules this file obeys:
 *   - no view counts, like counts, follower numbers or "trending" rankings,
 *     because inventing engagement metrics is inventing evidence;
 *   - handles are obviously generic, not impersonating real sellers;
 *   - the *product* attached to each card is real catalogue data, passed in by
 *     the component — only the creator wrapper is fake.
 *
 * Nothing here is imported by production data helpers. Grep for
 * `PLACEHOLDER_` to find every usage.
 * ============================================================================
 */

export interface PlaceholderCreator {
  handle: string
  image: string
  caption: string
  /**
   * Handle of the product that is the hero of this plate. The tag and hotspot
   * must point at something actually visible in the shot — a tag naming a
   * product that isn't in the picture makes the hotspot meaningless.
   */
  productHandle: string
}

export const PLACEHOLDER_TRENDING: PlaceholderCreator[] = [
  {
    handle: "@ubid.style",
    productHandle: "velocity-motion-32-runner",
    image: "/images/ubid/placeholder/trending-1.png",
    caption: "Three sellers, three prices — picked the cheapest",
  },
  {
    handle: "@manila.finds",
    productHandle: "cloudpeak-ultra-mini-boot",
    image: "/images/ubid/placeholder/trending-2.png",
    caption: "Everyday carry, under budget",
  },
  {
    handle: "@ubid.deals",
    productHandle: "comet-star",
    image: "/images/ubid/placeholder/trending-3.png",
    caption: "Compared 5 stores before buying",
  },
  {
    handle: "@cebu.kicks",
    productHandle: "strive-league-fg-mg-cleats",
    image: "/images/ubid/placeholder/trending-4.png",
    caption: "Match day pickup",
  },
  {
    handle: "@everyday.ph",
    productHandle: "cloudpeak-golden-slide",
    image: "/images/ubid/placeholder/trending-5.png",
    caption: "Two sellers had it — took the cheaper one",
  },
]

export const PLACEHOLDER_VIDEOS: PlaceholderCreator[] = [
  {
    handle: "@solesociety",
    image: "/images/ubid/placeholder/video-1.png",
    caption: "Sizing and fit, in 30 seconds",
  },
  {
    handle: "@peakandpace",
    image: "/images/ubid/placeholder/video-2.png",
    caption: "On-foot look",
  },
  {
    handle: "@urbanstep",
    image: "/images/ubid/placeholder/video-3.png",
    caption: "What's in the box",
  },
  {
    handle: "@trailhead",
    image: "/images/ubid/placeholder/video-4.png",
    caption: "Built for the trail",
  },
]

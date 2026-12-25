/**
 * F-32 / S-13 · PH fixture catalogue, placed in the twelve empty departments.
 *
 * Fashion is excluded. It is the one department the European demo catalogue
 * already fills, and adding PH supply there would make the two populations hard
 * to tell apart on a category page — the exact confusion the marker exists to
 * prevent.
 *
 * Department handles are ADR-003's frozen canonical set. Every peso figure is
 * authored directly against Philippine retail for the item, as a seller-set
 * price under the F-38 gate. No figure in this file is derived from a USD or
 * EUR amount, and no rate appears anywhere in this directory.
 *
 * `parcel` is the measured item plus its immediate retail packaging. Each
 * seller's packing profile is added on top at provisioning time, because the
 * parcel a carrier rates is the one that seller actually packs.
 */

export interface ParcelMeasurement {
  weight_grams: number
  length_mm: number
  width_mm: number
  height_mm: number
}

export interface FixtureOffer {
  seller: string
  php: number
  reference: string
}

export interface FixtureVariant {
  label: string
  sku_suffix: string
  parcel: ParcelMeasurement
  offers: readonly FixtureOffer[]
}

export interface FixtureProduct {
  department_handle: string
  slug: string
  title: string
  description: string
  variants: readonly FixtureVariant[]
}

export const PH_EMPTY_DEPARTMENT_HANDLES: readonly string[] = [
  "electronics",
  "home-living",
  "beauty-personal-care",
  "toys-games",
  "grocery-food",
  "auto-motorcycle",
  "sports-outdoors",
  "jewelry-watches",
  "tools-home-improvement",
  "health-wellness",
  "baby-kids",
  "pet-supplies",
]

export const PH_CATALOG: readonly FixtureProduct[] = [
  {
    department_handle: "electronics",
    slug: "fast-charge-power-bank",
    title: "Fast-Charge Power Bank",
    description:
      "USB-C power bank with pass-through charging and a four-segment charge indicator.",
    variants: [
      {
        label: "10,000 mAh",
        sku_suffix: "PB10K",
        parcel: { weight_grams: 230, length_mm: 150, width_mm: 70, height_mm: 28 },
        offers: [
          { seller: "mandaue-electronics", php: 1095, reference: "Mandaue counter price, 10,000 mAh unit" },
          { seller: "bagumbayan-trading", php: 1150, reference: "Quezon City stall shelf price" },
        ],
      },
      {
        label: "20,000 mAh",
        sku_suffix: "PB20K",
        parcel: { weight_grams: 420, length_mm: 165, width_mm: 80, height_mm: 32 },
        offers: [
          { seller: "mandaue-electronics", php: 1690, reference: "Mandaue counter price, 20,000 mAh unit" },
          { seller: "bagumbayan-trading", php: 1775, reference: "Quezon City stall shelf price" },
        ],
      },
    ],
  },
  {
    department_handle: "electronics",
    slug: "braided-usb-c-cable",
    title: "Braided USB-C Charging Cable, 2 m",
    description:
      "Nylon-braided 60 W USB-C to USB-C cable with reinforced strain relief.",
    variants: [
      {
        label: "2 m",
        sku_suffix: "CBL2M",
        parcel: { weight_grams: 95, length_mm: 120, width_mm: 110, height_mm: 25 },
        offers: [
          { seller: "mandaue-electronics", php: 249, reference: "Mandaue accessory wall price" },
          { seller: "bagumbayan-trading", php: 275, reference: "Quezon City stall shelf price" },
        ],
      },
    ],
  },
  {
    department_handle: "home-living",
    slug: "electric-rice-cooker",
    title: "Electric Rice Cooker",
    description:
      "Non-stick inner pot rice cooker with keep-warm, steamer tray and rice paddle.",
    variants: [
      {
        label: "1.8 L",
        sku_suffix: "RC18",
        parcel: { weight_grams: 2300, length_mm: 290, width_mm: 280, height_mm: 270 },
        offers: [
          { seller: "dasmarinas-household", php: 1490, reference: "Dasmarinas showroom price, 1.8 L" },
          { seller: "bagumbayan-trading", php: 1575, reference: "Quezon City stall shelf price" },
        ],
      },
      {
        label: "2.8 L",
        sku_suffix: "RC28",
        parcel: { weight_grams: 3100, length_mm: 330, width_mm: 320, height_mm: 300 },
        offers: [
          { seller: "dasmarinas-household", php: 2090, reference: "Dasmarinas showroom price, 2.8 L" },
          { seller: "bagumbayan-trading", php: 2185, reference: "Quezon City stall shelf price" },
        ],
      },
    ],
  },
  {
    department_handle: "home-living",
    slug: "stainless-vacuum-flask",
    title: "Stainless Vacuum Flask, 1 L",
    description:
      "Double-wall stainless flask holding heat for twelve hours, with a cup lid.",
    variants: [
      {
        label: "1 L",
        sku_suffix: "FLASK1L",
        parcel: { weight_grams: 520, length_mm: 110, width_mm: 110, height_mm: 300 },
        offers: [
          { seller: "dasmarinas-household", php: 695, reference: "Dasmarinas showroom price" },
          { seller: "molo-provisions", php: 720, reference: "Iloilo shop price" },
        ],
      },
    ],
  },
  {
    department_handle: "beauty-personal-care",
    slug: "calamansi-facial-soap",
    title: "Calamansi Brightening Facial Soap, 3-pack",
    description:
      "Hand-cut calamansi and glycerin soap bars, 135 g each, in a kraft sleeve.",
    variants: [
      {
        label: "135 g x 3",
        sku_suffix: "SOAP3",
        parcel: { weight_grams: 430, length_mm: 180, width_mm: 70, height_mm: 60 },
        offers: [
          { seller: "bonuan-wellness", php: 199, reference: "Dagupan counter price per 3-pack" },
          { seller: "molo-provisions", php: 215, reference: "Iloilo shop price per 3-pack" },
        ],
      },
    ],
  },
  {
    department_handle: "beauty-personal-care",
    slug: "coconut-oil-hair-serum",
    title: "Virgin Coconut Oil Hair Serum, 60 ml",
    description:
      "Cold-pressed virgin coconut oil serum with a pump dispenser in amber glass.",
    variants: [
      {
        label: "60 ml",
        sku_suffix: "SERUM60",
        parcel: { weight_grams: 140, length_mm: 60, width_mm: 60, height_mm: 140 },
        offers: [
          { seller: "bonuan-wellness", php: 285, reference: "Dagupan counter price" },
          { seller: "bagumbayan-trading", php: 310, reference: "Quezon City stall shelf price" },
        ],
      },
    ],
  },
  {
    department_handle: "toys-games",
    slug: "wooden-sungka-board",
    title: "Wooden Sungka Board with Shells",
    description:
      "Hardwood sungka board with sixteen pits and a bag of sigay shell counters.",
    variants: [
      {
        label: "Standard",
        sku_suffix: "SUNGKA",
        parcel: { weight_grams: 1400, length_mm: 560, width_mm: 160, height_mm: 70 },
        offers: [
          { seller: "bagumbayan-trading", php: 749, reference: "Quezon City stall shelf price" },
          { seller: "dasmarinas-household", php: 795, reference: "Dasmarinas showroom price" },
        ],
      },
    ],
  },
  {
    department_handle: "toys-games",
    slug: "jigsaw-floor-puzzle",
    title: "24-Piece Jigsaw Floor Puzzle",
    description:
      "Thick board floor puzzle with large pieces sized for small hands.",
    variants: [
      {
        label: "24 pieces",
        sku_suffix: "PUZZLE24",
        parcel: { weight_grams: 680, length_mm: 320, width_mm: 240, height_mm: 60 },
        offers: [
          { seller: "dasmarinas-household", php: 349, reference: "Dasmarinas showroom price" },
          { seller: "bagumbayan-trading", php: 379, reference: "Quezon City stall shelf price" },
        ],
      },
    ],
  },
  {
    department_handle: "grocery-food",
    slug: "barako-coffee-beans",
    title: "Barako Coffee Beans, 500 g",
    description:
      "Whole-bean Liberica coffee, medium-dark roast, in a one-way-valve bag.",
    variants: [
      {
        label: "500 g",
        sku_suffix: "BARAKO500",
        parcel: { weight_grams: 540, length_mm: 200, width_mm: 120, height_mm: 70 },
        offers: [
          { seller: "molo-provisions", php: 420, reference: "Iloilo shop price per 500 g bag" },
          { seller: "bonuan-wellness", php: 445, reference: "Dagupan counter price per 500 g bag" },
        ],
      },
    ],
  },
  {
    department_handle: "grocery-food",
    slug: "dried-mango-slices",
    title: "Dried Mango Slices, 2-pack",
    description:
      "Sun-ripened carabao mango slices, 200 g per resealable pouch.",
    variants: [
      {
        label: "200 g x 2",
        sku_suffix: "MANGO2",
        parcel: { weight_grams: 430, length_mm: 220, width_mm: 140, height_mm: 40 },
        offers: [
          { seller: "molo-provisions", php: 265, reference: "Iloilo shop price per 2-pack" },
          { seller: "bagumbayan-trading", php: 289, reference: "Quezon City stall shelf price" },
        ],
      },
    ],
  },
  {
    department_handle: "auto-motorcycle",
    slug: "half-face-motorcycle-helmet",
    title: "Half-Face Motorcycle Helmet",
    description:
      "ICC-marked half-face helmet with a quick-release buckle and clear visor.",
    variants: [
      {
        label: "Medium",
        sku_suffix: "HELM-M",
        parcel: { weight_grams: 1150, length_mm: 300, width_mm: 260, height_mm: 250 },
        offers: [
          { seller: "angeles-tools", php: 1250, reference: "Angeles counter price, medium shell" },
          { seller: "buhangin-outdoors", php: 1320, reference: "Davao shop price, medium shell" },
        ],
      },
      {
        label: "Large",
        sku_suffix: "HELM-L",
        parcel: { weight_grams: 1240, length_mm: 310, width_mm: 270, height_mm: 260 },
        offers: [
          { seller: "angeles-tools", php: 1290, reference: "Angeles counter price, large shell" },
          { seller: "buhangin-outdoors", php: 1365, reference: "Davao shop price, large shell" },
        ],
      },
    ],
  },
  {
    department_handle: "auto-motorcycle",
    slug: "microfibre-wash-mitt",
    title: "Microfibre Car Wash Mitt, 2-pack",
    description:
      "Chenille microfibre wash mitts with elasticated cuffs, two per pack.",
    variants: [
      {
        label: "2-pack",
        sku_suffix: "MITT2",
        parcel: { weight_grams: 210, length_mm: 240, width_mm: 160, height_mm: 60 },
        offers: [
          { seller: "angeles-tools", php: 239, reference: "Angeles counter price per 2-pack" },
          { seller: "dasmarinas-household", php: 255, reference: "Dasmarinas showroom price" },
        ],
      },
    ],
  },
  {
    department_handle: "sports-outdoors",
    slug: "dome-tent-four-person",
    title: "4-Person Dome Tent with Rainfly",
    description:
      "Two-pole dome tent with a full rainfly, sewn-in groundsheet and carry bag.",
    variants: [
      {
        label: "4-person",
        sku_suffix: "TENT4",
        parcel: { weight_grams: 3800, length_mm: 600, width_mm: 200, height_mm: 200 },
        offers: [
          { seller: "buhangin-outdoors", php: 2450, reference: "Davao shop price" },
          { seller: "bagumbayan-trading", php: 2590, reference: "Quezon City stall shelf price" },
        ],
      },
    ],
  },
  {
    department_handle: "sports-outdoors",
    slug: "insulated-hydration-bottle",
    title: "Insulated Hydration Bottle",
    description:
      "Vacuum-insulated sports bottle with a flip-top spout and silicone grip.",
    variants: [
      {
        label: "750 ml",
        sku_suffix: "BTL750",
        parcel: { weight_grams: 410, length_mm: 90, width_mm: 90, height_mm: 270 },
        offers: [
          { seller: "buhangin-outdoors", php: 545, reference: "Davao shop price, 750 ml" },
          { seller: "bonuan-wellness", php: 575, reference: "Dagupan counter price, 750 ml" },
        ],
      },
      {
        label: "1 L",
        sku_suffix: "BTL1L",
        parcel: { weight_grams: 495, length_mm: 95, width_mm: 95, height_mm: 310 },
        offers: [
          { seller: "buhangin-outdoors", php: 640, reference: "Davao shop price, 1 L" },
          { seller: "bonuan-wellness", php: 675, reference: "Dagupan counter price, 1 L" },
        ],
      },
    ],
  },
  {
    department_handle: "jewelry-watches",
    slug: "mother-of-pearl-pendant",
    title: "Mother-of-Pearl Pendant Necklace",
    description:
      "Capiz mother-of-pearl pendant on a stainless chain, in a gift box.",
    variants: [
      {
        label: "45 cm chain",
        sku_suffix: "MOP45",
        parcel: { weight_grams: 60, length_mm: 120, width_mm: 90, height_mm: 30 },
        offers: [
          { seller: "bagumbayan-trading", php: 890, reference: "Quezon City stall shelf price" },
          { seller: "mandaue-electronics", php: 935, reference: "Mandaue counter price" },
        ],
      },
    ],
  },
  {
    department_handle: "jewelry-watches",
    slug: "analog-field-watch",
    title: "Analog Field Watch, Canvas Strap",
    description:
      "Quartz field watch with a luminous dial, 50 m water resistance and a canvas strap.",
    variants: [
      {
        label: "38 mm",
        sku_suffix: "WATCH38",
        parcel: { weight_grams: 110, length_mm: 110, width_mm: 90, height_mm: 60 },
        offers: [
          { seller: "mandaue-electronics", php: 1690, reference: "Mandaue counter price" },
          { seller: "bagumbayan-trading", php: 1750, reference: "Quezon City stall shelf price" },
        ],
      },
    ],
  },
  {
    department_handle: "tools-home-improvement",
    slug: "combination-wrench-set",
    title: "16-Piece Combination Wrench Set",
    description:
      "Chrome-vanadium combination wrenches, 6 mm to 24 mm, in a roll pouch.",
    variants: [
      {
        label: "16 pieces",
        sku_suffix: "WRENCH16",
        parcel: { weight_grams: 2600, length_mm: 340, width_mm: 180, height_mm: 60 },
        offers: [
          { seller: "angeles-tools", php: 1180, reference: "Angeles counter price per set" },
          { seller: "dasmarinas-household", php: 1245, reference: "Dasmarinas showroom price" },
        ],
      },
    ],
  },
  {
    department_handle: "tools-home-improvement",
    slug: "variable-speed-impact-drill",
    title: "650 W Variable-Speed Impact Drill",
    description:
      "Reversible impact drill with a 13 mm keyed chuck, side handle and depth rod.",
    variants: [
      {
        label: "650 W",
        sku_suffix: "DRILL650",
        parcel: { weight_grams: 2100, length_mm: 330, width_mm: 250, height_mm: 90 },
        offers: [
          { seller: "angeles-tools", php: 1850, reference: "Angeles counter price" },
          { seller: "bagumbayan-trading", php: 1940, reference: "Quezon City stall shelf price" },
        ],
      },
    ],
  },
  {
    department_handle: "health-wellness",
    slug: "blood-pressure-monitor",
    title: "Digital Upper-Arm Blood Pressure Monitor",
    description:
      "Automatic upper-arm monitor with irregular-heartbeat detection and a storage case.",
    variants: [
      {
        label: "Standard cuff",
        sku_suffix: "BPM",
        parcel: { weight_grams: 620, length_mm: 180, width_mm: 130, height_mm: 100 },
        offers: [
          { seller: "bonuan-wellness", php: 1395, reference: "Dagupan counter price" },
          { seller: "dasmarinas-household", php: 1460, reference: "Dasmarinas showroom price" },
        ],
      },
    ],
  },
  {
    department_handle: "health-wellness",
    slug: "malunggay-capsules",
    title: "Malunggay Capsules, 500 mg",
    description:
      "Moringa oleifera leaf capsules, 100 per bottle, with a tamper-evident seal.",
    variants: [
      {
        label: "100 capsules",
        sku_suffix: "MAL100",
        parcel: { weight_grams: 180, length_mm: 70, width_mm: 70, height_mm: 120 },
        offers: [
          { seller: "bonuan-wellness", php: 249, reference: "Dagupan counter price per bottle" },
          { seller: "molo-provisions", php: 269, reference: "Iloilo shop price per bottle" },
        ],
      },
    ],
  },
  {
    department_handle: "baby-kids",
    slug: "bamboo-hooded-baby-towel",
    title: "Bamboo Fibre Hooded Baby Towel",
    description:
      "Bamboo and cotton hooded towel, 90 by 90 cm, with a looped hanging tab.",
    variants: [
      {
        label: "90 x 90 cm",
        sku_suffix: "TOWEL90",
        parcel: { weight_grams: 380, length_mm: 260, width_mm: 200, height_mm: 70 },
        offers: [
          { seller: "dasmarinas-household", php: 499, reference: "Dasmarinas showroom price" },
          { seller: "bagumbayan-trading", php: 529, reference: "Quezon City stall shelf price" },
        ],
      },
    ],
  },
  {
    department_handle: "baby-kids",
    slug: "anti-colic-feeding-bottle",
    title: "Anti-Colic Feeding Bottle, 2-pack",
    description:
      "240 ml wide-neck bottles with a vented anti-colic valve and slow-flow teats.",
    variants: [
      {
        label: "240 ml x 2",
        sku_suffix: "BOTTLE2",
        parcel: { weight_grams: 290, length_mm: 190, width_mm: 100, height_mm: 90 },
        offers: [
          { seller: "bonuan-wellness", php: 425, reference: "Dagupan counter price per 2-pack" },
          { seller: "dasmarinas-household", php: 449, reference: "Dasmarinas showroom price" },
        ],
      },
    ],
  },
  {
    department_handle: "pet-supplies",
    slug: "adult-dog-dry-food",
    title: "Adult Dog Dry Food",
    description:
      "Chicken and rice kibble for adult dogs, in a resealable gusseted sack.",
    variants: [
      {
        label: "3 kg",
        sku_suffix: "DOG3KG",
        parcel: { weight_grams: 3100, length_mm: 360, width_mm: 240, height_mm: 110 },
        offers: [
          { seller: "carmen-petcare", php: 780, reference: "Cagayan de Oro stall price, 3 kg sack" },
          { seller: "molo-provisions", php: 815, reference: "Iloilo shop price, 3 kg sack" },
        ],
      },
      {
        label: "8 kg",
        sku_suffix: "DOG8KG",
        parcel: { weight_grams: 8200, length_mm: 480, width_mm: 320, height_mm: 150 },
        offers: [
          { seller: "carmen-petcare", php: 1890, reference: "Cagayan de Oro stall price, 8 kg sack" },
          { seller: "molo-provisions", php: 1975, reference: "Iloilo shop price, 8 kg sack" },
        ],
      },
    ],
  },
  {
    department_handle: "pet-supplies",
    slug: "stainless-pet-bowl",
    title: "Stainless Pet Bowl with Rubber Base",
    description:
      "400 ml stainless bowl with a non-slip rubber base ring.",
    variants: [
      {
        label: "400 ml",
        sku_suffix: "BOWL400",
        parcel: { weight_grams: 340, length_mm: 160, width_mm: 160, height_mm: 60 },
        offers: [
          { seller: "carmen-petcare", php: 285, reference: "Cagayan de Oro stall price" },
          { seller: "bagumbayan-trading", php: 305, reference: "Quezon City stall shelf price" },
        ],
      },
    ],
  },
]

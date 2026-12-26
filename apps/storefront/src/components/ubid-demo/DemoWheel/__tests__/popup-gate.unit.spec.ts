import {
  manilaDay,
  overrideFrom,
  shouldOpen,
  POPUP_STORAGE_KEY,
} from "../popup-gate"

const at = (iso: string) => Date.parse(iso)

describe("demo popup: once per browser per day", () => {
  it("opens when the browser has never been shown it", () => {
    expect(shouldOpen(at("2026-12-26T01:00:00Z"), null)).toBe(true)
  })

  it("does not open twice on the same Manila day", () => {
    const now = at("2026-12-26T01:00:00Z") // 09:00 PHT, 26 Dec
    expect(shouldOpen(now, manilaDay(now))).toBe(false)
  })

  it("opens again once Manila has rolled into the next day", () => {
    const shown = at("2026-12-26T01:00:00Z") // 09:00 PHT, 26 Dec
    const next = at("2026-12-26T16:30:00Z") // 00:30 PHT, 27 Dec
    expect(manilaDay(shown)).toBe("2026-12-26")
    expect(manilaDay(next)).toBe("2026-12-27")
    expect(shouldOpen(next, manilaDay(shown))).toBe(true)
  })

  it("turns the day over at midnight Manila, not midnight UTC", () => {
    // 23:00 PHT and 01:00 PHT the next morning are DIFFERENT days, though both
    // sit inside one UTC day. A UTC boundary would call them the same.
    const evening = at("2026-12-26T15:00:00Z") // 23:00 PHT, 26 Dec
    const earlyNextDay = at("2026-12-26T17:00:00Z") // 01:00 PHT, 27 Dec
    expect(manilaDay(evening)).not.toBe(manilaDay(earlyNextDay))
    expect(shouldOpen(earlyNextDay, manilaDay(evening))).toBe(true)
  })

  it("opens when the stored value is corrupt rather than staying silent", () => {
    for (const junk of ["", "yesterday", "{}", "2026-13-45", "null"]) {
      expect(shouldOpen(at("2026-12-26T01:00:00Z"), junk)).toBe(true)
    }
  })

  it("keys storage under a name that cannot collide with Medusa's own keys", () => {
    expect(POPUP_STORAGE_KEY.startsWith("ubid.")).toBe(true)
  })
})

describe("the ?wheel URL override", () => {
  it("forces the popup open even when the browser was shown it today", () => {
    const now = at("2026-12-26T01:00:00Z")
    expect(shouldOpen(now, manilaDay(now))).toBe(false)
    expect(shouldOpen(now, manilaDay(now), overrideFrom("?wheel=1"))).toBe(true)
  })

  it("keeps it shut on demand, whatever is stored", () => {
    const now = at("2026-12-26T01:00:00Z")
    expect(shouldOpen(now, null)).toBe(true)
    expect(shouldOpen(now, null, overrideFrom("?wheel=0"))).toBe(false)
  })

  it("ignores anything else, so a stray query cannot change the behaviour", () => {
    for (const search of ["", "?wheel=", "?wheel=yes", "?q=wheel", "?wheel=true"]) {
      expect(overrideFrom(search)).toBeNull()
    }
  })

  it("reads the override from among other parameters", () => {
    expect(overrideFrom("?utm_source=x&wheel=1&page=2")).toBe("force")
  })
})

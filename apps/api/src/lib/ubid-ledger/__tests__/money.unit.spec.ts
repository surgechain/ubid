import { MoneyPrecisionError, fromMinor, sumMinor, toMinor } from "../money"

describe("ubid-ledger money", () => {
  it("converts decimal major units to exact minor units", () => {
    expect(toMinor("6000", "php")).toBe(600000)
    expect(toMinor("6000.00", "php")).toBe(600000)
    expect(toMinor("1234.56", "php")).toBe(123456)
    expect(toMinor(0.5, "php")).toBe(50)
    expect(toMinor("-99.99", "php")).toBe(-9999)
  })

  it("does not lose a centavo on values that float arithmetic gets wrong", () => {
    // 19.99 * 100 is 1998.9999999999998 in IEEE-754. The string path is exact.
    expect(toMinor("19.99", "php")).toBe(1999)
    expect(toMinor("0.29", "php")).toBe(29)
    expect(toMinor("8.20", "php")).toBe(820)
  })

  it("refuses precision the currency cannot hold rather than rounding it away", () => {
    expect(() => toMinor("10.005", "php")).toThrow(MoneyPrecisionError)
    // Trailing zeros are not real precision, so they are accepted.
    expect(toMinor("10.5000", "php")).toBe(1050)
  })

  it("refuses a currency whose exponent has not been declared", () => {
    expect(() => toMinor("100", "jpy")).toThrow(MoneyPrecisionError)
  })

  it("round-trips", () => {
    for (const v of ["0.01", "6000.00", "451144.40", "-12.34"]) {
      expect(fromMinor(toMinor(v, "php"), "php")).toBe(Number(v).toFixed(2))
    }
  })

  it("refuses to sum anything that is not a whole minor unit", () => {
    expect(() => sumMinor([1, 2.5])).toThrow()
  })
})

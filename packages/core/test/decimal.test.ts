import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { addDec, cmpDec, decimalFromNumber, DecimalError, mulDecInt, parseDecimal, subDec } from "../src/index.js";

describe("exact decimals", () => {
  it("parses plain, fractional and exponent forms exactly", () => {
    expect(parseDecimal("137870.5423")).toEqual({ coef: 1378705423n, exp: -4 });
    expect(parseDecimal("-0.00256")).toEqual({ coef: -256n, exp: -5 });
    expect(parseDecimal("1.5e-7")).toEqual({ coef: 15n, exp: -8 });
    expect(decimalFromNumber(1e-7)).toEqual({ coef: 1n, exp: -7 });
  });
  it("compares without float error: 0.1 + 0.2 equals 0.3", () => {
    expect(cmpDec(addDec(parseDecimal("0.1"), parseDecimal("0.2")), parseDecimal("0.3"))).toBe(0);
    expect(cmpDec(parseDecimal("4999.999999"), parseDecimal("5000"))).toBe(-1);
    expect(cmpDec(mulDecInt(parseDecimal("2500.0000001"), 2n), parseDecimal("5000"))).toBe(1);
    expect(cmpDec(subDec(parseDecimal("1"), parseDecimal("1.000")), parseDecimal("0"))).toBe(0);
  });
  it("rejects anything that is not a plain decimal string", () => {
    for (const s of ["", "1,000", "0x10", "NaN", "Infinity", " 1", "1.", ".5", "1e999"]) expect(() => parseDecimal(s)).toThrow(DecimalError);
  });
  it("orders like the integers it scales (property)", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: -(10n ** 20n), max: 10n ** 20n }), fc.bigInt({ min: -(10n ** 20n), max: 10n ** 20n }), fc.integer({ min: 0, max: 12 }), (a, b, s) => {
        const da = parseDecimal(`${a < 0n ? "-" : ""}${(a < 0n ? -a : a).toString()}e-${s}`);
        const db = parseDecimal(`${b < 0n ? "-" : ""}${(b < 0n ? -b : b).toString()}e-${s}`);
        return cmpDec(da, db) === (a < b ? -1 : a > b ? 1 : 0);
      }),
      { seed: 20261204 },
    );
  });
});

describe("decimal multiply and print", () => {
  it("multiplies exactly and prints without exponent", async () => {
    const { mulDec, decToString } = await import("../src/index.js");
    expect(decToString(mulDec(parseDecimal("0.05"), parseDecimal("12345.6")))).toBe("617.28");
    expect(decToString(parseDecimal("1.5e-7"))).toBe("0.00000015");
    expect(decToString(parseDecimal("-2.50"))).toBe("-2.5");
    expect(decToString(parseDecimal("3e2"))).toBe("300");
    expect(decToString(parseDecimal("0.000"))).toBe("0");
  });
});

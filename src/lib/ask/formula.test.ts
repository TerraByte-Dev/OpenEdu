import { describe, expect, it } from "vitest";
import { evaluate, formatResult, formulaNames, parseFormula } from "./formula";

const run = (f: string, env: Record<string, number> = {}) => evaluate(parseFormula(f), env);

describe("formula", () => {
  it("follows precedence and right-associative powers", () => {
    expect(run("1 + 2 * 3")).toBe(7);
    expect(run("(1 + 2) * 3")).toBe(9);
    expect(run("2^3^2")).toBe(512);
    expect(run("-2^2")).toBe(-4);
    expect(run("0.5 * m * v^2", { m: 2, v: 3 })).toBe(9);
  });
  it("reads the symbols people type", () => {
    expect(run("2 × 3 ÷ 4 − 1")).toBe(0.5);
    expect(run("π * r^2", { r: 1 })).toBeCloseTo(Math.PI);
    expect(run("2**3")).toBe(8);
  });
  it("knows its functions and constants", () => {
    expect(run("sqrt(16) + abs(-2)")).toBe(6);
    expect(run("log(1000)")).toBe(3);
    expect(run("sin(pi / 2)")).toBeCloseTo(1);
  });
  it("lists the variables a formula needs", () => {
    expect([...formulaNames(parseFormula("g * t^2 / 2 + pi"))].sort()).toEqual(["g", "t"]);
  });
  it.each(["alert(1)", "constructor", "a.b", "x[0]", "1 +", "(1 + 2", "f(x)", "`x`", "x = 2"])("refuses %s", (bad) => {
    expect(() => run(bad, { a: 1, b: 1, x: 1 })).toThrow();
  });
  it("never reads a property off the environment's prototype", () => {
    expect(() => run("toString", {})).toThrow();
  });
  it("formats results for people", () => {
    expect(formatResult(9)).toBe("9");
    expect(formatResult(3.14159265)).toBe("3.142");
    expect(formatResult(1234567)).toBe("1,234,567");
    expect(formatResult(1 / 0)).toBe("—");
    expect(formatResult(0.00001234)).toBe("1.234e-5");
  });
});

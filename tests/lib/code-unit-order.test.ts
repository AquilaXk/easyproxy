import { describe, expect, test } from "bun:test";
import { compareCodeUnits } from "../../src/lib/code-unit-order.mjs";

describe("compareCodeUnits", () => {
  const samples = [
    "b", "a", "B", "A", "", "a ", "ab", "a-b", "a_b", "a.b", "é", "e", "z", "Z", "10", "9", "2", "\u{1F600}", "～", "", "~", "_", "-", "\0",
  ];

  test("orders strings exactly as a default sort does", () => {
    expect([...samples].sort(compareCodeUnits)).toEqual([...samples].sort());
  });

  test("orders by UTF-16 code unit, not by locale or code point", () => {
    expect(["b", "B", "a", "A"].sort(compareCodeUnits)).toEqual(["A", "B", "a", "b"]);
    // U+FF5E sits above the surrogate pair for U+1F600 in code-point order, below it in code-unit order.
    expect(["～", "\u{1F600}"].sort(compareCodeUnits)).toEqual(["\u{1F600}", "～"]);
  });

  test("sorts numeric-looking strings lexically, like the default sort", () => {
    expect(["10", "9", "2"].sort(compareCodeUnits)).toEqual(["10", "2", "9"]);
  });

  test("returns 0 for equal strings and a signed result otherwise", () => {
    expect(compareCodeUnits("a", "a")).toBe(0);
    expect(compareCodeUnits("a", "b")).toBeLessThan(0);
    expect(compareCodeUnits("b", "a")).toBeGreaterThan(0);
    expect(compareCodeUnits("a", "ab")).toBeLessThan(0);
  });

  test("sorts a copy through toSorted without touching the source", () => {
    const source = ["c", "a", "b"];
    expect(source.toSorted(compareCodeUnits)).toEqual(["a", "b", "c"]);
    expect(source).toEqual(["c", "a", "b"]);
  });
});

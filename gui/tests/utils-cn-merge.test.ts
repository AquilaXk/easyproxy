import { describe, expect, test } from "bun:test";
import { cn } from "../src/lib/utils";

describe("cn() cleanroom className combiner & Tailwind v4 conflict merger", () => {
  test("joins conditional strings, numbers, arrays, and object maps while ignoring falsy entries", () => {
    const includeLargePadding = false as boolean;
    expect(cn()).toBe("");
    expect(cn(false, null, undefined, "")).toBe("");
    expect(
      cn(
        "btn",
        0,
        ["btn-sm", ["px-3", includeLargePadding && "px-6"]],
        { "btn-primary": true, "btn-ghost": false, "is-active": 1 },
      ),
    ).toBe("btn btn-sm px-3 btn-primary is-active");
  });

  test("resolves padding, margin, and sizing conflicts across shorthands and arbitrary values", () => {
    expect(cn("px-3 py-2", "p-0")).toBe("p-0");
    expect(cn("p-0", "px-3")).toBe("p-0 px-3");
    expect(cn("m-1 mt-0 p-0", "m-0 mt-1")).toBe("p-0 m-0 mt-1");
    expect(cn("select-trigger w-full px-[11px] py-2", "h-[var(--epx-control-h-sm)] min-h-0 px-2.5 py-0 text-[13px]")).toBe(
      "select-trigger w-full h-[var(--epx-control-h-sm)] min-h-0 px-2.5 py-0 text-[13px]",
    );
    expect(cn("size-7 text-fg-muted", "size-6 text-fg-subtle", "bg-surface-2 text-fg")).toBe(
      "size-6 bg-surface-2 text-fg",
    );
    expect(cn("size-6", "w-8")).toBe("size-6 w-8");
    expect(cn("w-8 h-8", "size-6")).toBe("size-6");
  });

  test("keeps distinct Tailwind property groups independent (text size vs color vs align, ring width vs inset vs color, border)", () => {
    expect(cn("text-[13px] text-left text-fg-muted", "text-fg")).toBe(
      "text-[13px] text-left text-fg",
    );
    expect(cn("text-xs text-fg-subtle", "text-[14px] text-right")).toBe(
      "text-fg-subtle text-[14px] text-right",
    );
    expect(cn("ring-1 ring-inset ring-line", "ring-2 ring-fg")).toBe(
      "ring-inset ring-2 ring-fg",
    );
    expect(cn("border border-solid border-line", "border-highlight bg-highlight-soft/45")).toBe(
      "border border-solid border-highlight bg-highlight-soft/45",
    );
    expect(cn("border-0 border-t border-solid border-line")).toBe(
      "border-0 border-t border-solid border-line",
    );
    expect(cn("font-mono font-semibold text-fg", "font-sans")).toBe(
      "font-semibold text-fg font-sans",
    );
  });

  test("preserves and scopes responsive, dark, state, and arbitrary-selector variant prefixes", () => {
    expect(cn("flex-col sm:flex-row sm:gap-6", "flex-row gap-4")).toBe(
      "sm:flex-row sm:gap-6 flex-row gap-4",
    );
    expect(cn("grid-cols-2 sm:grid-cols-3 lg:grid-cols-6", "grid")).toBe(
      "grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 grid",
    );
    expect(cn("flex flex-col", "hidden")).toBe("flex-col hidden");
    expect(cn("rotate-90 text-fg-subtle", "-rotate-90")).toBe("text-fg-subtle -rotate-90");
    expect(cn("bg-raised dark:bg-surface-2", "bg-[#f4f4f4]")).toBe("dark:bg-surface-2 bg-[#f4f4f4]");
    expect(cn("[&_svg]:size-4 [&_svg]:shrink-0", "[&_svg]:size-3.5")).toBe(
      "[&_svg]:shrink-0 [&_svg]:size-3.5",
    );
    expect(cn("disabled:opacity-40 hover:bg-surface", "disabled:opacity-50 hover:bg-raised")).toBe(
      "disabled:opacity-50 hover:bg-raised",
    );
    expect(cn("select-trigger select-none", "select-text")).toBe("select-trigger select-text");
  });

  test("handles important modifiers, negative offsets/spacing, vertical-align, and non-Tailwind custom classes", () => {
    expect(cn("btn btn-sm btn-primary", "btn-ghost")).toBe("btn btn-sm btn-primary btn-ghost");
    expect(cn("p-2 p-4!", "p-3!")).toBe("p-2 p-3!");
    expect(cn("logs-table ui-v2 [&_td]:py-2.5", "[&_td]:py-3")).toBe(
      "logs-table ui-v2 [&_td]:py-3",
    );
    expect(cn("focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-highlight", "focus-visible:-outline-offset-2")).toBe(
      "focus-visible:outline-2 focus-visible:outline-highlight focus-visible:-outline-offset-2",
    );
    expect(cn("focus-visible:-outline-offset-2", "focus-visible:outline-offset-[-2px]")).toBe(
      "focus-visible:outline-offset-[-2px]",
    );
    expect(cn("scroll-mt-6 tracking-[-0.01em]", "-scroll-mt-6 -tracking-tight")).toBe(
      "-scroll-mt-6 -tracking-tight",
    );
    expect(cn("[&_td]:py-2.5 [&_td]:align-top", "[&_td]:align-middle")).toBe(
      "[&_td]:py-2.5 [&_td]:align-middle",
    );
    expect(cn("[appearance:textfield]", "appearance-none")).toBe("appearance-none");
    expect(cn("disabled:hover:bg-surface-2 hover:bg-surface", "disabled:hover:bg-transparent")).toBe(
      "hover:bg-surface disabled:hover:bg-transparent",
    );
    expect(cn("aria-expanded:bg-surface aria-expanded:text-fg", "aria-expanded:bg-raised")).toBe(
      "aria-expanded:text-fg aria-expanded:bg-raised",
    );
    expect(cn("peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2", "peer-focus-visible:outline-offset-1")).toBe(
      "peer-focus-visible:outline-2 peer-focus-visible:outline-offset-1",
    );
  });

  test("preserves multi-group component compositions across every GUI design token pattern", () => {
    const pairs: Array<[string, string, string]> = [
      ["rounded-card bg-surface p-1", "rounded-[12px] p-4", "bg-surface rounded-[12px] p-4"],
      ["rounded-[8px] rounded-t-[3px]", "rounded-card", "rounded-card"],
      ["bg-chart-1/75 text-fg-muted", "bg-highlight-soft/45 text-fg", "bg-highlight-soft/45 text-fg"],
      ["border border-dashed border-line", "border-solid border-fg", "border border-solid border-fg"],
      ["border-t border-line", "border-0", "border-line border-0"],
      ["inset-0", "top-1 right-1", "inset-0 top-1 right-1"],
      ["top-1 right-1 left-1/2", "inset-0", "inset-0"],
      ["[&::-webkit-inner-spin-button]:appearance-auto", "[&::-webkit-inner-spin-button]:appearance-none", "[&::-webkit-inner-spin-button]:appearance-none"],
      ["transition-[background-color,color] duration-150 ease-soft", "transition-colors duration-300", "ease-soft transition-colors duration-300"],
      ["text-title font-semibold text-fg", "text-[15px] font-medium text-fg-subtle", "text-[15px] font-medium text-fg-subtle"],
      ["min-h-6 max-w-full w-full", "min-h-[2px] max-w-12 w-20", "min-h-[2px] max-w-12 w-20"],
      ["gap-x-3 gap-y-2", "gap-4", "gap-4"],
      ["overflow-hidden", "overflow-x-auto", "overflow-hidden overflow-x-auto"],
      ["overflow-x-auto", "overflow-hidden", "overflow-hidden"],
    ];
    for (const [base, override, expected] of pairs) {
      expect(cn(base, override)).toBe(expected);
    }
  });
});

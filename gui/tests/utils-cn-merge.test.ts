import { describe, expect, test } from "bun:test";
import { cn } from "../src/lib/utils";

describe("cn() cleanroom className combiner & Tailwind v4 conflict merger", () => {
  test("joins conditional strings, numbers, arrays, and object maps while ignoring falsy entries", () => {
    expect(cn()).toBe("");
    expect(cn(false, null, undefined, "")).toBe("");
    expect(
      cn(
        "btn",
        0,
        ["btn-sm", ["px-3", false && "px-6"]],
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

  test("handles important modifiers and non-Tailwind custom classes without dropping custom classes", () => {
    expect(cn("btn btn-sm btn-primary", "btn-ghost")).toBe("btn btn-sm btn-primary btn-ghost");
    expect(cn("p-2 p-4!", "p-3!")).toBe("p-2 p-3!");
    expect(cn("logs-table ui-v2 [&_td]:py-2.5", "[&_td]:py-3")).toBe(
      "logs-table ui-v2 [&_td]:py-3",
    );
  });
});

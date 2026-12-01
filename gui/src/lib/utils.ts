export type ClassDictionary = Record<string, unknown>;
export type ClassArray = ClassValue[];
export type ClassValue =
  | ClassArray
  | ClassDictionary
  | string
  | number
  | bigint
  | null
  | boolean
  | undefined;

type ConflictSpec = { group: string; clears?: readonly string[] };

const DISPLAY_TOKENS = new Set([
  "block", "inline-block", "inline", "flex", "inline-flex", "table", "inline-table",
  "grid", "inline-grid", "contents", "list-item", "hidden",
]);
const POSITION_TOKENS = new Set(["static", "fixed", "absolute", "relative", "sticky"]);
const VISIBILITY_TOKENS = new Set(["visible", "invisible", "collapse"]);
const FONT_FAMILY_TOKENS = new Set(["font-sans", "font-serif", "font-mono", "font-inherit"]);
const FONT_WEIGHT_TOKENS = new Set([
  "font-thin", "font-extralight", "font-light", "font-normal", "font-medium",
  "font-semibold", "font-bold", "font-extrabold", "font-black",
]);
const TEXT_ALIGN_TOKENS = new Set([
  "text-left", "text-center", "text-right", "text-justify", "text-start", "text-end",
]);
const TEXT_WRAP_TOKENS = new Set(["text-wrap", "text-nowrap", "text-balance", "text-pretty"]);
const TEXT_SIZE_NAMED = new Set([
  "text-xs", "text-sm", "text-base", "text-lg", "text-xl",
  "text-2xl", "text-3xl", "text-4xl", "text-5xl", "text-6xl", "text-7xl", "text-8xl", "text-9xl",
  "text-title", "text-modal", "text-section", "text-body-ui", "text-meta", "text-stat",
]);
const BORDER_STYLE_TOKENS = new Set([
  "border-solid", "border-dashed", "border-dotted", "border-double", "border-hidden", "border-none",
]);
const USER_SELECT_TOKENS = new Set(["select-none", "select-text", "select-all", "select-auto"]);
const TEXT_DECORATION_TOKENS = new Set(["underline", "overline", "line-through", "no-underline"]);
const VERTICAL_ALIGN_TOKENS = new Set([
  "align-baseline", "align-top", "align-middle", "align-bottom",
  "align-text-top", "align-text-bottom", "align-sub", "align-super",
]);
const BG_SIZE_TOKENS = new Set(["bg-auto", "bg-cover", "bg-contain"]);
const BG_REPEAT_TOKENS = new Set(["bg-repeat", "bg-no-repeat", "bg-repeat-x", "bg-repeat-y", "bg-repeat-round", "bg-repeat-space"]);
const BG_POSITION_TOKENS = new Set([
  "bg-bottom", "bg-center", "bg-left", "bg-left-bottom", "bg-left-top",
  "bg-right", "bg-right-bottom", "bg-right-top", "bg-top",
]);
const BG_ATTACH_TOKENS = new Set(["bg-fixed", "bg-local", "bg-scroll"]);
const LENGTH_ARB_RE = /^\[(?:\d|\.|calc\(|min\(|max\(|clamp\(|length:)/;
const WIDTH_VALUE_RE = /^(?:\d+|px|\[(?:\d|\.|var\(|calc\(|length:))/;

const CLEAR_PADDING = ["p", "px", "py", "pt", "pr", "pb", "pl"] as const;
const CLEAR_PX = ["px", "pr", "pl"] as const;
const CLEAR_PY = ["py", "pt", "pb"] as const;
const CLEAR_MARGIN = ["m", "mx", "my", "mt", "mr", "mb", "ml"] as const;
const CLEAR_MX = ["mx", "mr", "ml"] as const;
const CLEAR_MY = ["my", "mt", "mb"] as const;
const CLEAR_INSET = ["inset", "inset-x", "inset-y", "top", "right", "bottom", "left"] as const;
const CLEAR_INSET_X = ["inset-x", "left", "right"] as const;
const CLEAR_INSET_Y = ["inset-y", "top", "bottom"] as const;
const CLEAR_SIZE = ["size", "w", "h"] as const;
const CLEAR_GAP = ["gap", "gap-x", "gap-y"] as const;
const CLEAR_OVERFLOW = ["overflow", "overflow-x", "overflow-y"] as const;
const CLEAR_ROUNDED = [
  "rounded", "rounded-t", "rounded-r", "rounded-b", "rounded-l",
  "rounded-tl", "rounded-tr", "rounded-br", "rounded-bl",
] as const;
const CLEAR_BORDER_W = [
  "border-w", "border-x-w", "border-y-w", "border-t-w", "border-r-w", "border-b-w", "border-l-w",
] as const;
const CLEAR_BORDER_X_W = ["border-x-w", "border-l-w", "border-r-w"] as const;
const CLEAR_BORDER_Y_W = ["border-y-w", "border-t-w", "border-b-w"] as const;
const CLEAR_BORDER_C = [
  "border-color", "border-x-color", "border-y-color",
  "border-t-color", "border-r-color", "border-b-color", "border-l-color",
] as const;

function appendClassValues(input: ClassValue, out: string[]): void {
  if (!input) return;
  const kind = typeof input;
  if (kind === "string" || kind === "number" || kind === "bigint") {
    const text = String(input);
    if (text) out.push(text);
    return;
  }
  if (Array.isArray(input)) {
    for (let i = 0; i < input.length; i += 1) appendClassValues(input[i], out);
    return;
  }
  if (kind === "object") {
    const dict = input as ClassDictionary;
    for (const key in dict) {
      if (Object.hasOwn(dict, key) && dict[key]) out.push(key);
    }
  }
}

function splitToken(token: string): { mod: string; base: string } {
  let bracketDepth = 0;
  let parenDepth = 0;
  let lastColon = -1;
  for (let i = 0; i < token.length; i += 1) {
    const ch = token.charCodeAt(i);
    if (ch === 91) bracketDepth += 1;
    else if (ch === 93 && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === 40) parenDepth += 1;
    else if (ch === 41 && parenDepth > 0) parenDepth -= 1;
    else if (ch === 58 && bracketDepth === 0 && parenDepth === 0) lastColon = i;
  }
  const variant = lastColon >= 0 ? token.slice(0, lastColon + 1) : "";
  let core = lastColon >= 0 ? token.slice(lastColon + 1) : token;
  let bang = "";
  if (core.startsWith("!")) {
    bang = "!";
    core = core.slice(1);
  } else if (core.endsWith("!")) {
    bang = "!";
    core = core.slice(0, -1);
  }
  return { mod: `${variant}${bang}`, base: core };
}

function classifyUtility(rawBase: string): ConflictSpec | null {
  const neg = rawBase.startsWith("-");
  const base = neg ? rawBase.slice(1) : rawBase;

  if (!neg) {
    if (DISPLAY_TOKENS.has(base)) return { group: "display" };
    if (POSITION_TOKENS.has(base)) return { group: "position" };
    if (VISIBILITY_TOKENS.has(base)) return { group: "visibility" };
    if (FONT_FAMILY_TOKENS.has(base)) return { group: "font-family" };
    if (FONT_WEIGHT_TOKENS.has(base)) return { group: "font-weight" };
    if (TEXT_ALIGN_TOKENS.has(base)) return { group: "text-align" };
    if (TEXT_WRAP_TOKENS.has(base)) return { group: "text-wrap" };
    if (BORDER_STYLE_TOKENS.has(base)) return { group: "border-style" };
    if (USER_SELECT_TOKENS.has(base)) return { group: "user-select" };
    if (TEXT_DECORATION_TOKENS.has(base)) return { group: "text-decoration" };
    if (VERTICAL_ALIGN_TOKENS.has(base) || base.startsWith("align-[")) return { group: "vertical-align" };
    if (base === "italic" || base === "not-italic") return { group: "font-style" };
    if (base === "tabular-nums" || base === "normal-nums") return { group: "font-variant-numeric" };
    if (base === "truncate" || base === "text-ellipsis" || base === "text-clip") return { group: "text-overflow" };
    if (base === "border-collapse" || base === "border-separate") return { group: "border-collapse" };
    if (base === "sr-only" || base === "not-sr-only") return { group: "sr-only" };
    if (base === "grow" || base.startsWith("grow-")) return { group: "grow" };
    if (base === "shrink" || base.startsWith("shrink-")) return { group: "shrink" };
    if (base === "flex-row" || base === "flex-row-reverse" || base === "flex-col" || base === "flex-col-reverse") {
      return { group: "flex-direction" };
    }
    if (base === "flex-wrap" || base === "flex-wrap-reverse" || base === "flex-nowrap") {
      return { group: "flex-wrap" };
    }
    if (base === "flex-1" || base === "flex-auto" || base === "flex-initial" || base === "flex-none" || base.startsWith("flex-[")) {
      return { group: "flex" };
    }
    if (base === "outline-none") return { group: "outline-style" };
    if (base === "outline" || base === "outline-0" || base === "outline-1" || base === "outline-2" || base === "outline-4" || base === "outline-8") {
      return { group: "outline-w" };
    }
    if (base.startsWith("outline-") && !base.startsWith("outline-offset-")) return { group: "outline-color" };
    if (base === "ring-inset") return { group: "ring-inset" };
    if (base === "ring" || /^ring-(?:\d+|\[(?:\d|length:).*\])$/.test(base)) return { group: "ring-w" };
    if (base.startsWith("ring-")) return { group: "ring-color" };
    if (base === "shadow" || base.startsWith("shadow-")) return { group: "shadow" };
    if (base === "rounded" || base.startsWith("rounded-")) {
      if (base.startsWith("rounded-t-")) return { group: "rounded-t", clears: ["rounded-t", "rounded-tl", "rounded-tr"] };
      if (base.startsWith("rounded-r-")) return { group: "rounded-r", clears: ["rounded-r", "rounded-tr", "rounded-br"] };
      if (base.startsWith("rounded-b-")) return { group: "rounded-b", clears: ["rounded-b", "rounded-br", "rounded-bl"] };
      if (base.startsWith("rounded-l-")) return { group: "rounded-l", clears: ["rounded-l", "rounded-tl", "rounded-bl"] };
      return { group: "rounded", clears: CLEAR_ROUNDED };
    }
    if (base === "border") return { group: "border-w", clears: CLEAR_BORDER_W };
    if (base.startsWith("border-")) {
      const rest = base.slice(7);
      if (WIDTH_VALUE_RE.test(rest)) return { group: "border-w", clears: CLEAR_BORDER_W };
      for (const side of ["x", "y", "t", "r", "b", "l"] as const) {
        if (rest === side || rest.startsWith(`${side}-`)) {
          const val = rest === side ? "" : rest.slice(2);
          const group = `border-${side}-${val === "" || WIDTH_VALUE_RE.test(val) ? "w" : "color"}`;
          if (side === "x" && group.endsWith("-w")) return { group, clears: CLEAR_BORDER_X_W };
          if (side === "y" && group.endsWith("-w")) return { group, clears: CLEAR_BORDER_Y_W };
          return { group };
        }
      }
      return { group: "border-color", clears: CLEAR_BORDER_C };
    }
    if (base.startsWith("divide-x")) return { group: "divide-x" };
    if (base.startsWith("divide-y")) return { group: "divide-y" };
    if (base.startsWith("divide-")) return { group: "divide-color" };
    if (base.startsWith("p-")) return { group: "p", clears: CLEAR_PADDING };
    if (base.startsWith("px-")) return { group: "px", clears: CLEAR_PX };
    if (base.startsWith("py-")) return { group: "py", clears: CLEAR_PY };
    if (base.startsWith("pt-")) return { group: "pt" };
    if (base.startsWith("pr-")) return { group: "pr" };
    if (base.startsWith("pb-")) return { group: "pb" };
    if (base.startsWith("pl-")) return { group: "pl" };
    if (base.startsWith("size-")) return { group: "size", clears: CLEAR_SIZE };
    if (base.startsWith("w-")) return { group: "w" };
    if (base.startsWith("h-")) return { group: "h" };
    if (base.startsWith("min-w-")) return { group: "min-w" };
    if (base.startsWith("max-w-")) return { group: "max-w" };
    if (base.startsWith("min-h-")) return { group: "min-h" };
    if (base.startsWith("max-h-")) return { group: "max-h" };
    if (base.startsWith("gap-x-")) return { group: "gap-x" };
    if (base.startsWith("gap-y-")) return { group: "gap-y" };
    if (base.startsWith("gap-")) return { group: "gap", clears: CLEAR_GAP };
    if (base.startsWith("overflow-x-")) return { group: "overflow-x" };
    if (base.startsWith("overflow-y-")) return { group: "overflow-y" };
    if (base.startsWith("overflow-")) return { group: "overflow", clears: CLEAR_OVERFLOW };
    if (base.startsWith("grid-cols-")) return { group: "grid-cols" };
    if (base.startsWith("grid-rows-")) return { group: "grid-rows" };
    if (base.startsWith("col-span-")) return { group: "col-span" };
    if (base.startsWith("row-span-")) return { group: "row-span" };
    if (base.startsWith("items-")) return { group: "items" };
    if (base.startsWith("justify-")) return { group: "justify" };
    if (base.startsWith("place-items-")) return { group: "place-items" };
    if (base.startsWith("self-")) return { group: "self" };
    if (base.startsWith("content-")) return { group: "content" };
    if (base.startsWith("whitespace-")) return { group: "whitespace" };
    if (base.startsWith("break-")) return { group: "break" };
    if (base.startsWith("leading-")) return { group: "leading" };
    if (base.startsWith("opacity-")) return { group: "opacity" };
    if (base.startsWith("cursor-")) return { group: "cursor" };
    if (base.startsWith("appearance-") || base.startsWith("[appearance:")) return { group: "appearance" };
    if (base.startsWith("pointer-events-")) return { group: "pointer-events" };
    if (base === "transition" || base.startsWith("transition-")) return { group: "transition" };
    if (base.startsWith("duration-")) return { group: "duration" };
    if (base.startsWith("ease-")) return { group: "ease" };
    if (base.startsWith("animate-")) return { group: "animate" };
    if (base.startsWith("bg-")) {
      if (BG_SIZE_TOKENS.has(base)) return { group: "bg-size" };
      if (BG_REPEAT_TOKENS.has(base)) return { group: "bg-repeat" };
      if (BG_POSITION_TOKENS.has(base)) return { group: "bg-position" };
      if (BG_ATTACH_TOKENS.has(base)) return { group: "bg-attachment" };
      return base === "bg-none" || base.startsWith("bg-gradient-") || base.startsWith("bg-linear-")
        ? { group: "bg-image" }
        : { group: "bg-color" };
    }
    if (base.startsWith("text-")) {
      const rest = base.slice(5);
      if (TEXT_SIZE_NAMED.has(base) || LENGTH_ARB_RE.test(rest)) return { group: "font-size" };
      if (rest === "caption") return null;
      return { group: "text-color" };
    }
  }

  if (base.startsWith("outline-offset-")) return { group: "outline-offset" };
  if (base.startsWith("tracking-")) return { group: "tracking" };
  if (base.startsWith("scroll-mt-")) return { group: "scroll-mt" };
  if (base.startsWith("scroll-mr-")) return { group: "scroll-mr" };
  if (base.startsWith("scroll-mb-")) return { group: "scroll-mb" };
  if (base.startsWith("scroll-ml-")) return { group: "scroll-ml" };
  if (base.startsWith("space-x-")) return { group: "space-x" };
  if (base.startsWith("space-y-")) return { group: "space-y" };
  if (base.startsWith("m-")) return { group: "m", clears: CLEAR_MARGIN };
  if (base.startsWith("mx-")) return { group: "mx", clears: CLEAR_MX };
  if (base.startsWith("my-")) return { group: "my", clears: CLEAR_MY };
  if (base.startsWith("mt-")) return { group: "mt" };
  if (base.startsWith("mr-")) return { group: "mr" };
  if (base.startsWith("mb-")) return { group: "mb" };
  if (base.startsWith("ml-")) return { group: "ml" };
  if (base.startsWith("inset-x-")) return { group: "inset-x", clears: CLEAR_INSET_X };
  if (base.startsWith("inset-y-")) return { group: "inset-y", clears: CLEAR_INSET_Y };
  if (base.startsWith("inset-")) return { group: "inset", clears: CLEAR_INSET };
  if (base.startsWith("top-")) return { group: "top" };
  if (base.startsWith("right-")) return { group: "right" };
  if (base.startsWith("bottom-")) return { group: "bottom" };
  if (base.startsWith("left-")) return { group: "left" };
  if (base.startsWith("z-")) return { group: "z" };
  if (base.startsWith("rotate-")) return { group: "rotate" };
  if (base.startsWith("translate-x-")) return { group: "translate-x" };
  if (base.startsWith("translate-y-")) return { group: "translate-y" };
  if (base.startsWith("scale-")) return { group: "scale" };
  return null;
}

/** Merge conditional class names, letting later Tailwind utilities win over earlier ones. */
export function cn(...inputs: ClassValue[]): string {
  const parts: string[] = [];
  for (let i = 0; i < inputs.length; i += 1) appendClassValues(inputs[i], parts);
  if (parts.length === 0) return "";

  const rawTokens = parts.join(" ").trim().split(/\s+/);
  const kept: Array<{ mod: string; group: string; raw: string } | null> = [];
  const lastByGroup = new Map<string, number>();

  for (let i = 0; i < rawTokens.length; i += 1) {
    const raw = rawTokens[i];
    if (!raw) continue;
    const { mod, base } = splitToken(raw);
    const spec = classifyUtility(base);
    if (!spec) {
      const literalKey = `lit\0${raw}`;
      const prev = lastByGroup.get(literalKey);
      if (prev !== undefined) kept[prev] = null;
      lastByGroup.set(literalKey, kept.length);
      kept.push({ mod: "", group: literalKey, raw });
      continue;
    }

    const targets = spec.clears ?? [spec.group];
    for (let j = 0; j < targets.length; j += 1) {
      const k = `${mod}\0${targets[j]}`;
      const prev = lastByGroup.get(k);
      if (prev !== undefined) {
        kept[prev] = null;
        lastByGroup.delete(k);
      }
    }
    const ownKey = `${mod}\0${spec.group}`;
    lastByGroup.set(ownKey, kept.length);
    kept.push({ mod, group: spec.group, raw });
  }

  let result = "";
  for (let i = 0; i < kept.length; i += 1) {
    const entry = kept[i];
    if (!entry) continue;
    result = result ? `${result} ${entry.raw}` : entry.raw;
  }
  return result;
}

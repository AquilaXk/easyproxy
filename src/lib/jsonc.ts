/**
 * JSONC parse used by OpenCode's launcher and Kilo's managed writer.
 *
 * Comments and trailing commas are stripped by escape-aware passes that are
 * identity on valid strict JSON, so no strict-parse probe is ever needed.
 */

function isAsciiWhitespace(code: number): boolean {
  return code === 0x20 || (code >= 0x09 && code <= 0x0d);
}

/**
 * Locate the closing quote index for a JSON string literal starting at `openQuote`,
 * returning `text.length - 1` if unterminated. Checks trailing backslash parity so
 * escaped quotes never end the string early.
 */
function findStringEnd(text: string, openQuote: number): number {
  let pos = openQuote + 1;
  for (;;) {
    const close = text.indexOf('"', pos);
    if (close === -1) return text.length - 1;
    let backslashes = 0;
    let k = close - 1;
    while (k >= pos && text.charCodeAt(k) === 0x5c) {
      backslashes += 1;
      k -= 1;
    }
    if ((backslashes & 1) === 0) return close;
    pos = close + 1;
  }
}

/**
 * Strip `//` and block comments outside string literals. Escape-aware so a quote inside
 * an escaped sequence cannot flip string state and expose config text to the stripper.
 */
function stripJsonComments(text: string): string {
  if (!text.includes("/")) return text;
  const len = text.length;
  let out = "";
  let lastCopy = 0;
  let changed = false;
  for (let i = 0; i < len; i += 1) {
    const ch = text.charCodeAt(i);
    if (ch === 0x22) {
      i = findStringEnd(text, i);
      continue;
    }
    if (ch === 0x2f) {
      const next = text.charCodeAt(i + 1);
      if (next === 0x2f) {
        out += text.slice(lastCopy, i);
        changed = true;
        let j = i + 2;
        while (j < len) {
          const c = text.charCodeAt(j);
          if (c === 0x0a || c === 0x0d) break;
          j += 1;
        }
        lastCopy = j;
        i = j;
        continue;
      }
      if (next === 0x2a) {
        out += text.slice(lastCopy, i);
        changed = true;
        let j = i + 2;
        let closed = false;
        while (j < len) {
          const c = text.charCodeAt(j);
          // Newlines are preserved so JSON.parse error positions stay meaningful.
          if (c === 0x0a) {
            out += "\n";
          } else if (c === 0x2a && text.charCodeAt(j + 1) === 0x2f) {
            // Emit a separator, not nothing: a block comment between two digits is
            // two tokens and must not collapse into one, which would silently
            // change a malformed value into a different valid one. Whitespace is
            // legal wherever a comment was, so this is identity for valid JSONC.
            out += " ";
            lastCopy = j + 2;
            i = j + 1;
            closed = true;
            break;
          }
          j += 1;
        }
        /*
         * An unterminated block comment means the remainder of the document was
         * comment text. Returning it stripped would let a trailing `/*` delete an
         * arbitrary malformed tail, so the caller sees a parse failure instead.
         */
        if (!closed) throw new SyntaxError("Unterminated block comment");
        continue;
      }
    }
  }
  return changed ? out + text.slice(lastCopy) : text;
}

/** Drop commas that sit directly before `}` or `]`, ignoring string contents. */
function stripTrailingCommas(text: string): string {
  if (!text.includes(",")) return text;
  const len = text.length;
  let out = "";
  let lastCopy = 0;
  let changed = false;
  for (let i = 0; i < len; i += 1) {
    const ch = text.charCodeAt(i);
    if (ch === 0x22) {
      i = findStringEnd(text, i);
      continue;
    }
    if (ch === 0x2c) {
      let j = i + 1;
      while (j < len && isAsciiWhitespace(text.charCodeAt(j))) j += 1;
      const closing = j < len ? text.charCodeAt(j) : -1;
      if (closing === 0x7d || closing === 0x5d) {
        let previous = i - 1;
        while (previous >= 0 && isAsciiWhitespace(text.charCodeAt(previous))) previous -= 1;
        const prevCode = previous >= 0 ? text.charCodeAt(previous) : -1;
        // A comma without a preceding member is malformed, not a trailing comma.
        if (prevCode !== 0x5b && prevCode !== 0x7b) {
          out += text.slice(lastCopy, i);
          lastCopy = i + 1;
          changed = true;
        }
      }
    }
  }
  return changed ? out + text.slice(lastCopy) : text;
}

/**
 * Return JSON that `JSON.parse` will accept. Comments and trailing commas are
 * stripped unconditionally: never probed with a strict `JSON.parse` first,
 * because materializing a deeply nested document before the rewrite guard's
 * depth ceiling would bypass that guard's resource contract. The passes are
 * identity on valid strict JSON. One leading byte-order mark is removed first;
 * `//`, `/*`, and a comma before `}` or `]`
 * can only appear inside strings there, which the strippers never touch.
 */
export function canonicalizeJsonc(text: string): string {
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  return stripTrailingCommas(stripJsonComments(source));
}

/**
 * JSON with optional comments and trailing commas. Same stripping rules as
 * `canonicalizeJsonc`; throws on text that is still not JSON afterwards.
 */
export function parseJsonc(text: string): unknown {
  return JSON.parse(canonicalizeJsonc(text));
}

/**
 * True when the text carries a `//` or block comment outside a string. A writer that
 * re-serializes the document would drop those, so it checks this before writing.
 * An unterminated block comment counts as a comment.
 */
export function hasJsoncComments(text: string): boolean {
  if (!text.includes("/")) return false;
  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    const ch = text.charCodeAt(i);
    if (ch === 0x22) {
      i = findStringEnd(text, i);
      continue;
    }
    if (ch === 0x2f) {
      const next = text.charCodeAt(i + 1);
      if (next === 0x2f || next === 0x2a) return true;
    }
  }
  return false;
}

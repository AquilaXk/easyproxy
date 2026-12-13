import { TRANSLATOR_MAX_TURN_BYTES, TranslatorBudgetExceededError } from "./translator-budget";

// WHY: single-lookup JSON UTF-8 escaped byte length for ASCII code units 0x00..0x7f.
const ASCII_JSON_ESCAPED_BYTES = /* @__PURE__ */ (() => {
  const table = new Uint8Array(128);
  table.fill(6, 0, 0x20);
  table.fill(1, 0x20, 128);
  table[0x08] = 2; // \b
  table[0x09] = 2; // \t
  table[0x0a] = 2; // \n
  table[0x0c] = 2; // \f
  table[0x0d] = 2; // \r
  table[0x22] = 2; // \"
  table[0x5c] = 2; // \\
  return table;
})();

// WHY: batch budget checks every 1024 code units (max +6144 bytes per batch) to avoid per-char overhead while staying bounded.
const STRING_BUDGET_BATCH_CHARS = 1024;

function int32JsonBytes(n: number): number {
  let sign = 0;
  let v = n;
  if (v < 0) {
    sign = 1;
    v = -v;
  }
  if (v < 10) return sign + 1;
  if (v < 100) return sign + 2;
  if (v < 1_000) return sign + 3;
  if (v < 10_000) return sign + 4;
  if (v < 100_000) return sign + 5;
  if (v < 1_000_000) return sign + 6;
  if (v < 10_000_000) return sign + 7;
  if (v < 100_000_000) return sign + 8;
  if (v < 1_000_000_000) return sign + 9;
  return sign + 10;
}

/** Count one JSON string formed from parts without joining, serializing or encoding it. */
export function jsonStringPartsUtf8Bytes(parts: readonly string[], limit = TRANSLATOR_MAX_TURN_BYTES): number {
  if (2 > limit) throw new TranslatorBudgetExceededError("request_copies", limit);
  let bytes = 2; // The joined string has one pair of JSON quotes.
  let highSurrogate = false;
  for (let p = 0; p < parts.length; p += 1) {
    const text = parts[p]!;
    const len = text.length;
    if (len > limit - bytes) throw new TranslatorBudgetExceededError("request_copies", limit);
    let i = 0;
    while (i < len) {
      const end = i + STRING_BUDGET_BATCH_CHARS < len ? i + STRING_BUDGET_BATCH_CHARS : len;
      let chunkBytes = 0;
      for (; i < end; i += 1) {
        const code = text.charCodeAt(i);
        if (highSurrogate) {
          highSurrogate = false;
          if (code >= 0xdc00 && code <= 0xdfff) {
            chunkBytes += 4;
            continue;
          }
          chunkBytes += 6;
        }
        if (code < 0x80) {
          chunkBytes += ASCII_JSON_ESCAPED_BYTES[code]!;
        } else if (code < 0x800) {
          chunkBytes += 2;
        } else if (code < 0xd800 || code > 0xdfff) {
          chunkBytes += 3;
        } else if (code <= 0xdbff) {
          highSurrogate = true;
        } else {
          chunkBytes += 6;
        }
      }
      if (chunkBytes > limit - bytes) throw new TranslatorBudgetExceededError("request_copies", limit);
      bytes += chunkBytes;
    }
  }
  if (highSurrogate) {
    if (6 > limit - bytes) throw new TranslatorBudgetExceededError("request_copies", limit);
    bytes += 6;
  }
  return bytes;
}

/** Measure plain JSON data without allocating its serialized string or UTF-8 copy. */
export function jsonUtf8Bytes(value: unknown, limit = TRANSLATOR_MAX_TURN_BYTES): number {
  let bytes = 0;
  const add = (count: number) => {
    if (count > limit - bytes) throw new TranslatorBudgetExceededError("request_copies", limit);
    bytes += count;
  };
  const string = (text: string) => {
    // Every UTF-16 code unit needs at least one JSON UTF-8 byte; reject large inputs
    // before walking them. Escapes and unpaired surrogates are counted below.
    const len = text.length;
    if (len + 2 > limit - bytes) throw new TranslatorBudgetExceededError("request_copies", limit);
    bytes += 2;
    let i = 0;
    while (i < len) {
      const end = i + STRING_BUDGET_BATCH_CHARS < len ? i + STRING_BUDGET_BATCH_CHARS : len;
      let chunkBytes = 0;
      for (; i < end; i += 1) {
        const code = text.charCodeAt(i);
        if (code < 0x80) {
          chunkBytes += ASCII_JSON_ESCAPED_BYTES[code]!;
        } else if (code < 0x800) {
          chunkBytes += 2;
        } else if (code < 0xd800 || code > 0xdfff) {
          chunkBytes += 3;
        } else if (code <= 0xdbff) {
          const next = i + 1 < len ? text.charCodeAt(i + 1) : 0;
          if (next >= 0xdc00 && next <= 0xdfff) {
            chunkBytes += 4;
            i += 1;
          } else {
            chunkBytes += 6;
          }
        } else {
          chunkBytes += 6;
        }
      }
      if (chunkBytes > limit - bytes) throw new TranslatorBudgetExceededError("request_copies", limit);
      bytes += chunkBytes;
    }
  };
  const visit = (item: unknown): void => {
    if (item === null) { add(4); return; }
    if (typeof item === "string") { string(item); return; }
    if (typeof item === "boolean") { add(item ? 4 : 5); return; }
    if (typeof item === "number") {
      if ((item | 0) === item) {
        add(int32JsonBytes(item));
      } else {
        add(Number.isFinite(item) ? String(item).length : 4);
      }
      return;
    }
    if (Array.isArray(item)) {
      add(2);
      for (let i = 0; i < item.length; i += 1) {
        if (i > 0) add(1);
        if (item[i] === undefined) add(4);
        else visit(item[i]);
      }
      return;
    }
    if (typeof item === "object" && item !== null) {
      add(2);
      let first = true;
      const record = item as Record<string, unknown>;
      for (const key in record) {
        if (!Object.hasOwn(record, key)) continue;
        const field = record[key];
        if (field === undefined) continue;
        if (!first) add(1);
        first = false;
        string(key);
        add(1);
        visit(field);
      }
      return;
    }
    throw new TypeError("Expected plain JSON data for translation sizing");
  };
  visit(value);
  return bytes;
}

export const MAX_COMPRESSIBLE_STRING_BYTES = 16 * 1024 * 1024;
export const MAX_JSON_COMPACT_BYTES = 512 * 1024;
export const MAX_JSON_NESTING_DEPTH = 64;
export const MAX_FOLD_LINES = 8_192;
const MAX_CSI_BYTES = 256;
const MAX_OSC_BYTES = 4_096;
export const MIN_USEFUL_SAVINGS = 64;
const MIN_JSON_COMPACT_SAVINGS = 32;
const HAZARD_SIGNAL_RE = /error|err!|warn|fail|panic|exception|assert|traceback|fatal|undefined reference|symbol\(s\) not found|unresolved|cannot find|collect2:|segfault|segmentation fault|killed|aborted|permission denied|non-zero|(?:^|[ \t\r\n])ld:|exit status[ \t\r\n]+[1-9]|exit code[ \t\r\n]*(?:[:=][ \t\r\n]*)?[1-9]/i;

const CHAR_MASK_DIGIT = 1 << 0;
const CHAR_MASK_HEX = 1 << 1;
const CHAR_MASK_HORIZ_WS = 1 << 2;
const CHAR_MASK_ANY_WS = 1 << 3;
const CHAR_MASK_WORD = 1 << 4;
const CHAR_MASK_CARGO_TARGET = 1 << 5;

// WHY: pack all ASCII character-class checks (digit, hex, horizontal/any whitespace, word, Cargo target) into one 128-byte LUT.
const ASCII_CHAR_MASK = /* @__PURE__ */ (() => {
  const table = new Uint8Array(128);
  for (let c = 0x30; c <= 0x39; c += 1) {
    table[c] = CHAR_MASK_DIGIT | CHAR_MASK_HEX | CHAR_MASK_WORD | CHAR_MASK_CARGO_TARGET;
  }
  for (let c = 0x41; c <= 0x5a; c += 1) {
    table[c] = CHAR_MASK_WORD | CHAR_MASK_CARGO_TARGET | (c <= 0x46 ? CHAR_MASK_HEX : 0);
  }
  for (let c = 0x61; c <= 0x7a; c += 1) {
    table[c] = CHAR_MASK_WORD | CHAR_MASK_CARGO_TARGET | (c <= 0x66 ? CHAR_MASK_HEX : 0);
  }
  table[0x5f] = CHAR_MASK_WORD | CHAR_MASK_CARGO_TARGET; // '_'
  table[0x20] = CHAR_MASK_HORIZ_WS | CHAR_MASK_ANY_WS; // ' '
  table[0x09] = CHAR_MASK_HORIZ_WS | CHAR_MASK_ANY_WS; // '\t'
  table[0x0a] = CHAR_MASK_ANY_WS; // '\n'
  table[0x0d] = CHAR_MASK_ANY_WS; // '\r'
  for (const ch of [0x3a, 0x3c, 0x3e, 0x2e, 0x2c, 0x2f, 0x2d]) {
    table[ch] |= CHAR_MASK_CARGO_TARGET;
  }
  return table;
})();

export function withinStringBytesLimit(str: string, maxBytes: number): boolean {
  if (str.length === 0 || str.length > maxBytes) return false;
  return str.length * 3 <= maxBytes || Buffer.byteLength(str, "utf8") <= maxBytes;
}

export function isHexChar(ch: number): boolean {
  return (ch & ~127) === 0 && (ASCII_CHAR_MASK[ch]! & CHAR_MASK_HEX) !== 0;
}


export function isAsciiDigit(ch: number): boolean {
  return (ch & ~127) === 0 && (ASCII_CHAR_MASK[ch]! & CHAR_MASK_DIGIT) !== 0;
}

export function isSpaceOrTab(ch: number): boolean {
  return (ch & ~127) === 0 && (ASCII_CHAR_MASK[ch]! & CHAR_MASK_HORIZ_WS) !== 0;
}

export function isAnyWsChar(ch: number): boolean {
  return (ch & ~127) === 0 && (ASCII_CHAR_MASK[ch]! & CHAR_MASK_ANY_WS) !== 0;
}

export function isAsciiWordChar(ch: number): boolean {
  return (ch & ~127) === 0 && (ASCII_CHAR_MASK[ch]! & CHAR_MASK_WORD) !== 0;
}

export function isCargoTargetChar(ch: number): boolean {
  return (ch & ~127) === 0 && (ASCII_CHAR_MASK[ch]! & CHAR_MASK_CARGO_TARGET) !== 0;
}

export function skipHorizWs(text: string, idx: number): number {
  let cursor = idx;
  while (cursor < text.length && isSpaceOrTab(text.charCodeAt(cursor))) cursor += 1;
  return cursor;
}

export function skipAnyWs(text: string, idx: number): number {
  let cursor = idx;
  while (cursor < text.length && isAnyWsChar(text.charCodeAt(cursor))) cursor += 1;
  return cursor;
}

export function hasHazardSignal(raw: string): boolean {
  const sample = raw.length > 4_096 ? raw.slice(0, 4_096) : raw;
  return HAZARD_SIGNAL_RE.test(sample);
}

export function isStackTraceLine(line: string): boolean {
  const indent = skipHorizWs(line, 0);
  const rest = indent > 0 ? line.slice(indent) : line;
  if (indent > 0 && rest.startsWith("at ") && rest.length > 3 && !isAnyWsChar(rest.charCodeAt(3))) {
    return true;
  }
  if (rest.startsWith('File "')) {
    const closeQuote = rest.indexOf('"', 6);
    if (closeQuote > 6 && rest.startsWith(', line ', closeQuote + 1)) {
      const numStart = closeQuote + 8;
      if (numStart < rest.length && isAsciiDigit(rest.charCodeAt(numStart))) {
        return true;
      }
    }
  }
  return line.startsWith("Caused by:") || line.startsWith("Traceback (");
}

export { MAX_CSI_BYTES, MAX_OSC_BYTES, MIN_JSON_COMPACT_SAVINGS, HAZARD_SIGNAL_RE, CHAR_MASK_DIGIT, CHAR_MASK_HEX, CHAR_MASK_HORIZ_WS, CHAR_MASK_ANY_WS, CHAR_MASK_WORD, CHAR_MASK_CARGO_TARGET, ASCII_CHAR_MASK };

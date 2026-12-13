import {
  MAX_CSI_BYTES,
  MAX_JSON_COMPACT_BYTES,
  MAX_JSON_NESTING_DEPTH,
  MAX_OSC_BYTES,
  MIN_JSON_COMPACT_SAVINGS,
  isAnyWsChar,
  isHexChar,
  withinStringBytesLimit,
} from "./constants";

const enum ContainerExpect {
  ObjFirstKeyOrEnd = 1,
  ObjKey = 2,
  ObjColon = 3,
  ObjValue = 4,
  ObjCommaOrEnd = 5,
  ArrFirstValOrEnd = 6,
  ArrValue = 7,
  ArrCommaOrEnd = 8,
}



/**
 * Strips ANSI CSI (`ESC [ ...`) and OSC (`ESC ] ... BEL/ST`) control sequences in O(n) single pass.
 */
export function stripAnsiControlSequences(input: string): string {
  const firstEsc = input.indexOf("\x1b");
  if (firstEsc === -1) return input;

  const chunks: string[] = [input.slice(0, firstEsc)];
  let pos = firstEsc;
  const len = input.length;

  while (pos < len) {
    if (input.charCodeAt(pos) !== 0x1b) {
      const nextEsc = input.indexOf("\x1b", pos);
      if (nextEsc === -1) {
        chunks.push(input.slice(pos));
        break;
      }
      chunks.push(input.slice(pos, nextEsc));
      pos = nextEsc;
      continue;
    }

    const codeAfter = pos + 1 < len ? input.charCodeAt(pos + 1) : -1;
    if (codeAfter === 0x5b) {
      const csiMax = Math.min(len, pos + MAX_CSI_BYTES);
      let cursor = pos + 2;
      while (cursor < csiMax) {
        const b = input.charCodeAt(cursor);
        if (b >= 0x20 && b <= 0x3f) {
          cursor += 1;
          continue;
        }
        break;
      }
      if (cursor < csiMax && cursor < len) {
        const finalByte = input.charCodeAt(cursor);
        if (finalByte >= 0x40 && finalByte <= 0x7e) {
          pos = cursor + 1;
          continue;
        }
      }
      pos += 2;
    } else if (codeAfter === 0x5d) {
      const oscMax = Math.min(len, pos + MAX_OSC_BYTES);
      let cursor = pos + 2;
      let closed = false;
      while (cursor < oscMax) {
        const ch = input.charCodeAt(cursor);
        if (ch === 0x0a || ch === 0x0d) break;
        if (ch === 0x07) {
          cursor += 1;
          closed = true;
          break;
        }
        if (ch === 0x1b && cursor + 1 < len && input.charCodeAt(cursor + 1) === 0x5c) {
          cursor += 2;
          closed = true;
          break;
        }
        cursor += 1;
      }
      pos = closed ? cursor : pos + 2;
    } else if (codeAfter === 0x0a || codeAfter === 0x0d) {
      pos += 1;
    } else {
      pos += codeAfter === -1 ? 1 : 2;
    }
  }

  return chunks.join("");
}

/**
 * Resolves carriage-return (`\r`) overwrites line-by-line and collapses excess blank runs (`\n{4,}`).
 */
export function normalizeToolLogText(input: string, stripAnsi: boolean): string {
  let text = stripAnsi ? stripAnsiControlSequences(input) : input;

  if (text.indexOf("\r") !== -1) {
    const normalizedLines: string[] = [];
    let start = 0;
    const len = text.length;
    while (start <= len) {
      const nl = text.indexOf("\n", start);
      const rawEnd = nl === -1 ? len : nl;
      let trimEnd = rawEnd;
      while (trimEnd > start && text.charCodeAt(trimEnd - 1) === 0x0d) {
        trimEnd -= 1;
      }
      const lastCr = text.lastIndexOf("\r", trimEnd - 1);
      const segmentStart = lastCr >= start ? lastCr + 1 : start;
      normalizedLines.push(text.slice(segmentStart, trimEnd));
      if (nl === -1) break;
      start = nl + 1;
    }
    text = normalizedLines.join("\n");
  }

  return text.indexOf("\n\n\n\n") === -1 ? text : text.replace(/\n{4,}/g, "\n\n\n");
}


function skipWs(src: string, idx: number): number {
  while (idx < src.length && isAnyWsChar(src.charCodeAt(idx))) idx += 1;
  return idx;
}

function readJsonStringEnd(src: string, openQuoteIdx: number): number {
  let idx = openQuoteIdx + 1;
  while (idx < src.length) {
    const ch = src.charCodeAt(idx);
    if (ch === 0x22) return idx + 1;
    if (ch < 0x20) return -1;
    if (ch === 0x5c) {
      if (idx + 1 >= src.length) return -1;
      const esc = src.charCodeAt(idx + 1);
      if (
        esc === 0x22 || esc === 0x5c || esc === 0x2f
        || esc === 0x62 || esc === 0x66 || esc === 0x6e
        || esc === 0x72 || esc === 0x74
      ) {
        idx += 2;
        continue;
      }
      if (esc === 0x75) {
        if (idx + 5 >= src.length) return -1;
        for (let k = 2; k <= 5; k += 1) {
          if (!isHexChar(src.charCodeAt(idx + k))) return -1;
        }
        idx += 6;
        continue;
      }
      return -1;
    }
    idx += 1;
  }
  return -1;
}

function readJsonNumberEnd(src: string, start: number): number {
  let idx = start;
  const len = src.length;
  if (idx < len && src.charCodeAt(idx) === 0x2d) idx += 1;
  if (idx >= len) return -1;

  const lead = src.charCodeAt(idx);
  if (lead === 0x30) {
    idx += 1;
    if (idx < len) {
      const next = src.charCodeAt(idx);
      if (next >= 0x30 && next <= 0x39) return -1;
    }
  } else if (lead >= 0x31 && lead <= 0x39) {
    idx += 1;
    while (idx < len) {
      const d = src.charCodeAt(idx);
      if (d < 0x30 || d > 0x39) break;
      idx += 1;
    }
  } else {
    return -1;
  }

  if (idx < len && src.charCodeAt(idx) === 0x2e) {
    idx += 1;
    if (idx >= len) return -1;
    const fracLead = src.charCodeAt(idx);
    if (fracLead < 0x30 || fracLead > 0x39) return -1;
    idx += 1;
    while (idx < len) {
      const d = src.charCodeAt(idx);
      if (d < 0x30 || d > 0x39) break;
      idx += 1;
    }
  }

  if (idx < len) {
    const exp = src.charCodeAt(idx);
    if (exp === 0x65 || exp === 0x45) {
      idx += 1;
      if (idx < len && (src.charCodeAt(idx) === 0x2b || src.charCodeAt(idx) === 0x2d)) {
        idx += 1;
      }
      if (idx >= len) return -1;
      const expLead = src.charCodeAt(idx);
      if (expLead < 0x30 || expLead > 0x39) return -1;
      idx += 1;
      while (idx < len) {
        const d = src.charCodeAt(idx);
        if (d < 0x30 || d > 0x39) break;
        idx += 1;
      }
    }
  }

  return idx;
}

/**
 * Minifies RFC 8259 JSON objects/arrays strictly at lexical token level using slice-run emission
 * and a fixed-depth Uint8Array stack so keys, duplicate entries, and exact numeric tokens hold.
 */
function lexMinifyRfc8259Json(src: string, startPos: number, maxDepth: number): string | null {
  const len = src.length;
  if (startPos >= len) return null;

  const firstCh = src.charCodeAt(startPos);
  if (firstCh !== 0x7b && firstCh !== 0x5b) return null;

  const stack = new Uint8Array(maxDepth);
  let depth = 0;

  const pushContainer = (initialState: number): boolean => {
    if (depth >= maxDepth) return false;
    stack[depth] = initialState;
    depth += 1;
    return true;
  };

  if (!pushContainer(firstCh === 0x7b ? ContainerExpect.ObjFirstKeyOrEnd : ContainerExpect.ArrFirstValOrEnd)) {
    return null;
  }

  let runStart = startPos;
  const chunks: string[] = [];
  let pos = startPos + 1;

  while (depth > 0) {
    const wsStart = pos;
    pos = skipWs(src, pos);
    if (pos >= len) return null;
    if (pos > wsStart) {
      if (wsStart > runStart) chunks.push(src.slice(runStart, wsStart));
      runStart = pos;
    }

    const topIdx = depth - 1;
    const state = stack[topIdx]!;
    const ch = src.charCodeAt(pos);

    if (state === ContainerExpect.ObjFirstKeyOrEnd || state === ContainerExpect.ObjKey) {
      if (ch === 0x7d && state === ContainerExpect.ObjFirstKeyOrEnd) {
        depth -= 1;
        pos += 1;
        continue;
      }
      if (ch !== 0x22) return null;
      const strEnd = readJsonStringEnd(src, pos);
      if (strEnd === -1) return null;
      pos = strEnd;
      stack[topIdx] = ContainerExpect.ObjColon;
      continue;
    }

    if (state === ContainerExpect.ObjColon) {
      if (ch !== 0x3a) return null;
      pos += 1;
      stack[topIdx] = ContainerExpect.ObjValue;
      continue;
    }

    if (state === ContainerExpect.ObjCommaOrEnd) {
      if (ch === 0x7d) {
        depth -= 1;
        pos += 1;
        continue;
      }
      if (ch === 0x2c) {
        pos += 1;
        stack[topIdx] = ContainerExpect.ObjKey;
        continue;
      }
      return null;
    }

    if (state === ContainerExpect.ArrFirstValOrEnd && ch === 0x5d) {
      depth -= 1;
      pos += 1;
      continue;
    }

    if (state === ContainerExpect.ArrCommaOrEnd) {
      if (ch === 0x5d) {
        depth -= 1;
        pos += 1;
        continue;
      }
      if (ch === 0x2c) {
        pos += 1;
        stack[topIdx] = ContainerExpect.ArrValue;
        continue;
      }
      return null;
    }

    stack[topIdx] = state === ContainerExpect.ObjValue
      ? ContainerExpect.ObjCommaOrEnd
      : ContainerExpect.ArrCommaOrEnd;

    if (ch === 0x7b) {
      if (!pushContainer(ContainerExpect.ObjFirstKeyOrEnd)) return null;
      pos += 1;
    } else if (ch === 0x5b) {
      if (!pushContainer(ContainerExpect.ArrFirstValOrEnd)) return null;
      pos += 1;
    } else if (ch === 0x22) {
      const strEnd = readJsonStringEnd(src, pos);
      if (strEnd === -1) return null;
      pos = strEnd;
    } else if (ch === 0x74 && src.startsWith("true", pos)) {
      pos += 4;
    } else if (ch === 0x66 && src.startsWith("false", pos)) {
      pos += 5;
    } else if (ch === 0x6e && src.startsWith("null", pos)) {
      pos += 4;
    } else if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) {
      const numEnd = readJsonNumberEnd(src, pos);
      if (numEnd === -1) return null;
      pos = numEnd;
    } else {
      return null;
    }
  }

  const endPos = pos;
  if (skipWs(src, endPos) !== len) return null;
  if (endPos > runStart) chunks.push(src.slice(runStart, endPos));
  return chunks.length === 1 ? chunks[0]! : chunks.join("");
}

export function compactJsonToolText(input: string): { text: string; compacted: boolean } {
  if (!withinStringBytesLimit(input, MAX_JSON_COMPACT_BYTES)) {
    return { text: input, compacted: false };
  }

  const firstPos = skipWs(input, 0);
  if (firstPos >= input.length) {
    return { text: input, compacted: false };
  }
  const lead = input.charCodeAt(firstPos);
  if (lead !== 0x7b && lead !== 0x5b) {
    return { text: input, compacted: false };
  }
  if (
    firstPos === 0
    && input.indexOf("\n") === -1
    && input.indexOf("  ") === -1
    && input.indexOf("\t") === -1
    && input.indexOf("\r") === -1
    && input.indexOf(" ") === -1
  ) {
    return { text: input, compacted: false };
  }

  const compact = lexMinifyRfc8259Json(input, firstPos, MAX_JSON_NESTING_DEPTH);
  if (compact === null || input.length - compact.length < MIN_JSON_COMPACT_SAVINGS) {
    return { text: input, compacted: false };
  }
  return { text: compact, compacted: true };
}

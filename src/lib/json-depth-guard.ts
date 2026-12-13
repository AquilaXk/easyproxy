export const DEFAULT_MAX_JSON_NESTING_DEPTH = 256;

export class JsonNestingDepthExceededError extends Error {
  readonly code = "json_nesting_depth_exceeded";
  readonly depth: number;
  readonly maxDepth: number;

  constructor(
    depth: number,
    maxDepth: number = DEFAULT_MAX_JSON_NESTING_DEPTH,
  ) {
    super(`JSON nesting depth exceeds maximum of ${maxDepth}`);
    this.name = "JsonNestingDepthExceededError";
    this.depth = depth;
    this.maxDepth = maxDepth;
  }
}

/**
 * Single-pass RFC 8259 UTF-8 byte scanner that rejects nesting beyond `maxDepth`
 * before `JSON.parse` allocates AST or stack frames. Uses O(1) auxiliary space.
 */
export function assertJsonNestingDepth(
  bytes: Uint8Array,
  maxDepth: number = DEFAULT_MAX_JSON_NESTING_DEPTH,
): void {
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 1) {
    throw new RangeError("maxDepth must be a positive safe integer");
  }
  const len = bytes.length;
  let depth = 0;
  for (let i = 0; i < len; i += 1) {
    const b = bytes[i]!;
    if (b === 0x22) {
      let pos = i + 1;
      for (;;) {
        const close = bytes.indexOf(0x22, pos);
        if (close === -1) return;
        let backslashes = 0;
        let k = close - 1;
        while (k >= pos && bytes[k] === 0x5c) {
          backslashes += 1;
          k -= 1;
        }
        if ((backslashes & 1) === 0) {
          i = close;
          break;
        }
        pos = close + 1;
      }
      continue;
    }
    if (b === 0x7b || b === 0x5b) {
      depth += 1;
      if (depth > maxDepth) {
        throw new JsonNestingDepthExceededError(depth, maxDepth);
      }
    } else if (b === 0x7d || b === 0x5d) {
      if (depth > 0) depth -= 1;
    }
  }
}

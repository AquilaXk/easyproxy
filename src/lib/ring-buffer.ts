/**
 * Power-of-two ring buffers and growable deque using bitmask index wrap (`& mask`)
 * to replace O(N) `Array.shift()` and `Array.splice(0, k)` shifts in hot paths.
 */

// WHY: largest power of two representable as a positive signed 32-bit integer for safe bitmask wrap.
const MAX_POWER_OF_TWO_CAPACITY = 0x4000_0000;

function nextPowerOfTwo(minCap: number): number {
  if (!Number.isFinite(minCap) || minCap <= 1) return 1;
  const target = Math.ceil(minCap);
  if (target > MAX_POWER_OF_TWO_CAPACITY) {
    throw new RangeError(`Ring buffer capacity ${minCap} exceeds maximum ${MAX_POWER_OF_TWO_CAPACITY}`);
  }
  return 1 << (32 - Math.clz32(target - 1));
}

export class Float64RingBuffer {
  private readonly buf: Float64Array;
  private readonly mask: number;
  private head = 0;
  private count = 0;

  constructor(minCapacity: number) {
    const cap = nextPowerOfTwo(Math.max(2, minCapacity));
    this.buf = new Float64Array(cap);
    this.mask = cap - 1;
  }

  get length(): number {
    return this.count;
  }

  push(value: number): void {
    const idx = (this.head + this.count) & this.mask;
    this.buf[idx] = value;
    if (this.count <= this.mask) {
      this.count += 1;
    } else {
      this.head = (this.head + 1) & this.mask;
    }
  }

  at(index: number): number | undefined {
    if (index < 0 || index >= this.count) return undefined;
    return this.buf[(this.head + index) & this.mask];
  }

  pop(): number | undefined {
    if (this.count === 0) return undefined;
    this.count -= 1;
    return this.buf[(this.head + this.count) & this.mask];
  }

  /**
   * Removes the most recent entry equal to `target` while preserving order.
   * Fast-path O(1) when removing the tail element; bounded linear shift otherwise.
   */
  removeLastEqual(target: number): boolean {
    if (this.count === 0) return false;
    const tailOffset = this.count - 1;
    if (this.buf[(this.head + tailOffset) & this.mask] === target) {
      this.count -= 1;
      return true;
    }
    for (let i = tailOffset - 1; i >= 0; i -= 1) {
      if (this.buf[(this.head + i) & this.mask] === target) {
        for (let j = i; j < tailOffset; j += 1) {
          this.buf[(this.head + j) & this.mask] = this.buf[(this.head + j + 1) & this.mask]!;
        }
        this.count -= 1;
        return true;
      }
    }
    return false;
  }

  /** Removes all leading entries `<= cutoff` in strictly non-decreasing timestamp order. */
  pruneLeq(cutoff: number): number {
    let drop = 0;
    while (drop < this.count && this.buf[(this.head + drop) & this.mask]! <= cutoff) {
      drop += 1;
    }
    if (drop > 0) {
      this.head = (this.head + drop) & this.mask;
      this.count -= drop;
    }
    return drop;
  }

  clear(): void {
    this.head = 0;
    this.count = 0;
  }
}

export class ObjectRingBuffer<T> {
  private readonly items: Array<T | undefined>;
  private readonly mask: number;
  private head = 0;
  private count = 0;

  constructor(minCapacity: number) {
    const cap = nextPowerOfTwo(Math.max(2, minCapacity));
    this.items = new Array<T | undefined>(cap);
    this.mask = cap - 1;
  }

  get length(): number {
    return this.count;
  }

  push(item: T): T | undefined {
    const tail = (this.head + this.count) & this.mask;
    if (this.count <= this.mask) {
      this.items[tail] = item;
      this.count += 1;
      return undefined;
    }
    const evicted = this.items[this.head];
    this.items[this.head] = item;
    this.head = (this.head + 1) & this.mask;
    return evicted;
  }

  peek(): T | undefined {
    return this.count === 0 ? undefined : this.items[this.head];
  }

  at(index: number): T | undefined {
    if (index < 0 || index >= this.count) return undefined;
    return this.items[(this.head + index) & this.mask];
  }

  includes(target: T): boolean {
    for (let i = 0; i < this.count; i += 1) {
      if (this.items[(this.head + i) & this.mask] === target) return true;
    }
    return false;
  }

  shift(): T | undefined {
    if (this.count === 0) return undefined;
    const value = this.items[this.head];
    this.items[this.head] = undefined;
    this.head = (this.head + 1) & this.mask;
    this.count -= 1;
    return value;
  }

  clear(): void {
    this.items.fill(undefined);
    this.head = 0;
    this.count = 0;
  }
}

/**
 * Growable power-of-two circular deque with O(1) amortized `push`, `unshift`, `shift`,
 * `peek`, `peekLast`, and `at` operations.
 */
export class RingDeque<T> {
  private items: Array<T | undefined>;
  private mask: number;
  private head = 0;
  private count = 0;

  constructor(initialCapacity = 16) {
    const cap = nextPowerOfTwo(Math.max(2, initialCapacity));
    this.items = new Array<T | undefined>(cap);
    this.mask = cap - 1;
  }

  get length(): number {
    return this.count;
  }

  peek(): T | undefined {
    return this.count === 0 ? undefined : this.items[this.head];
  }

  peekLast(): T | undefined {
    if (this.count === 0) return undefined;
    return this.items[(this.head + this.count - 1) & this.mask];
  }

  at(index: number): T | undefined {
    if (index < 0 || index >= this.count) return undefined;
    return this.items[(this.head + index) & this.mask];
  }

  setHead(item: T): void {
    if (this.count === 0) {
      this.push(item);
      return;
    }
    this.items[this.head] = item;
  }

  setLast(item: T): void {
    if (this.count === 0) {
      this.push(item);
      return;
    }
    this.items[(this.head + this.count - 1) & this.mask] = item;
  }

  push(item: T): void {
    if (this.count === this.items.length) this.grow();
    this.items[(this.head + this.count) & this.mask] = item;
    this.count += 1;
  }

  unshift(item: T): void {
    if (this.count === this.items.length) this.grow();
    this.head = (this.head - 1) & this.mask;
    this.items[this.head] = item;
    this.count += 1;
  }

  shift(): T | undefined {
    if (this.count === 0) return undefined;
    const value = this.items[this.head];
    this.items[this.head] = undefined;
    this.head = (this.head + 1) & this.mask;
    this.count -= 1;
    if (this.count === 0) this.head = 0;
    return value;
  }

  toArray(): T[] {
    const out = new Array<T>(this.count);
    for (let i = 0; i < this.count; i += 1) {
      out[i] = this.items[(this.head + i) & this.mask]!;
    }
    return out;
  }

  clear(): void {
    for (let i = 0; i < this.count; i += 1) {
      this.items[(this.head + i) & this.mask] = undefined;
    }
    this.head = 0;
    this.count = 0;
  }

  private grow(): void {
    const oldCap = this.items.length;
    const newCap = oldCap << 1;
    if (newCap <= 0 || newCap > MAX_POWER_OF_TWO_CAPACITY) {
      throw new RangeError(`RingDeque capacity exceeded maximum ${MAX_POWER_OF_TWO_CAPACITY}`);
    }
    const next = new Array<T | undefined>(newCap);
    for (let i = 0; i < this.count; i += 1) {
      next[i] = this.items[(this.head + i) & this.mask];
    }
    this.items = next;
    this.mask = newCap - 1;
    this.head = 0;
  }
}

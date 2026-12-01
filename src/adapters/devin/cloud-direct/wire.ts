import { gunzipSync, gzipSync } from "node:zlib";

export const MAX_CONNECT_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_VARINT_BYTES = 10;

export interface ProtoField {
  num: number;
  wire: number;
  value: bigint | Buffer;
}

export interface ConnectFrame {
  flags: number;
  payload: Buffer;
  eos: boolean;
}

function varintByteLength(n: bigint): number {
  let len = 1;
  let rem = n >> 7n;
  while (rem > 0n) {
    len++;
    rem >>= 7n;
  }
  return len;
}

function writeVarintAt(buf: Buffer, offset: number, value: bigint): number {
  let rem = value;
  let pos = offset;
  while (rem >= 0x80n) {
    buf[pos++] = Number(rem & 0x7fn) | 0x80;
    rem >>= 7n;
  }
  buf[pos++] = Number(rem);
  return pos;
}

export function encodeVarint(value: number | bigint): Buffer {
  const v = typeof value === "bigint" ? value : BigInt(value);
  if (v < 0n) throw new RangeError(`varint must be non-negative (got ${v})`);
  const out = Buffer.allocUnsafe(varintByteLength(v));
  writeVarintAt(out, 0, v);
  return out;
}

export function encodeTag(fieldNum: number, wire: number): Buffer {
  const tag = (BigInt(fieldNum) << 3n) | BigInt(wire & 0x7);
  return encodeVarint(tag);
}

export function encodeVarintField(fieldNum: number, value: number | bigint): Buffer {
  const tag = (BigInt(fieldNum) << 3n) | 0n;
  const v = typeof value === "bigint" ? value : BigInt(value);
  if (tag < 0n) throw new RangeError(`field number must be non-negative (got ${fieldNum})`);
  if (v < 0n) throw new RangeError(`varint must be non-negative (got ${v})`);
  const out = Buffer.allocUnsafe(varintByteLength(tag) + varintByteLength(v));
  const afterTag = writeVarintAt(out, 0, tag);
  writeVarintAt(out, afterTag, v);
  return out;
}

export function encodeFixed64Field(fieldNum: number, value: number): Buffer {
  const tag = (BigInt(fieldNum) << 3n) | 1n;
  if (tag < 0n) throw new RangeError(`field number must be non-negative (got ${fieldNum})`);
  const tagLen = varintByteLength(tag);
  const out = Buffer.allocUnsafe(tagLen + 8);
  writeVarintAt(out, 0, tag);
  out.writeDoubleLE(value, tagLen);
  return out;
}

export function encodeString(fieldNum: number, text: string): Buffer {
  const tag = (BigInt(fieldNum) << 3n) | 2n;
  if (tag < 0n) throw new RangeError(`field number must be non-negative (got ${fieldNum})`);
  const byteLen = Buffer.byteLength(text, "utf8");
  const bigLen = BigInt(byteLen);
  const out = Buffer.allocUnsafe(varintByteLength(tag) + varintByteLength(bigLen) + byteLen);
  let pos = writeVarintAt(out, 0, tag);
  pos = writeVarintAt(out, pos, bigLen);
  out.write(text, pos, "utf8");
  return out;
}

export function encodeMessage(fieldNum: number, body: Buffer): Buffer {
  const tag = (BigInt(fieldNum) << 3n) | 2n;
  if (tag < 0n) throw new RangeError(`field number must be non-negative (got ${fieldNum})`);
  const bigLen = BigInt(body.length);
  const out = Buffer.allocUnsafe(varintByteLength(tag) + varintByteLength(bigLen) + body.length);
  let pos = writeVarintAt(out, 0, tag);
  pos = writeVarintAt(out, pos, bigLen);
  body.copy(out, pos);
  return out;
}

export function encodeTimestampBody(nowMs = Date.now()): Buffer {
  const seconds = Math.floor(nowMs / 1000);
  const nanos = (nowMs % 1000) * 1_000_000;
  const secBuf = encodeVarintField(1, seconds);
  if (nanos <= 0) return secBuf;
  return Buffer.concat([secBuf, encodeVarintField(2, nanos)]);
}

export function decodeVarint(buf: Buffer, offset: number): [bigint, number] {
  if (!Number.isInteger(offset) || offset < 0) {
    throw new RangeError(`decodeVarint offset must be a non-negative integer (got ${offset})`);
  }
  let acc = 0n;
  let shift = 0n;
  let pos = offset;
  let count = 0;

  while (pos < buf.length) {
    if (count >= MAX_VARINT_BYTES) {
      throw new Error("varint exceeds 64-bit bound");
    }
    const byte = buf[pos++]!;
    if (count === MAX_VARINT_BYTES - 1 && byte > 1) {
      throw new Error("varint exceeds 64-bit bound");
    }
    acc |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return [acc, pos];
    }
    shift += 7n;
    count++;
  }

  throw new Error("truncated varint");
}

export function* iterFields(buf: Buffer): Generator<ProtoField> {
  let offset = 0;
  while (offset < buf.length) {
    let tag: bigint;
    let next: number;
    try {
      [tag, next] = decodeVarint(buf, offset);
    } catch {
      return;
    }
    if (tag > 0xffff_ffffn) return;
    offset = next;
    const wire = Number(tag & 0x7n);
    const num = Number(tag >> 3n);
    if (num === 0) return;

    if (wire === 0) {
      let val: bigint;
      try {
        [val, next] = decodeVarint(buf, offset);
      } catch {
        return;
      }
      offset = next;
      yield { num, wire, value: val };
    } else if (wire === 1) {
      if (offset + 8 > buf.length) return;
      const val = buf.subarray(offset, offset + 8);
      offset += 8;
      yield { num, wire, value: val };
    } else if (wire === 2) {
      let lenBig: bigint;
      try {
        [lenBig, next] = decodeVarint(buf, offset);
      } catch {
        return;
      }
      offset = next;
      const remaining = buf.length - offset;
      if (lenBig < 0n || lenBig > BigInt(remaining)) return;
      const len = Number(lenBig);
      const slice = buf.subarray(offset, offset + len);
      offset += len;
      yield { num, wire, value: slice };
    } else if (wire === 5) {
      if (offset + 4 > buf.length) return;
      const val = buf.subarray(offset, offset + 4);
      offset += 4;
      yield { num, wire, value: val };
    } else {
      return;
    }
  }
}

export function frameConnectStream(body: Buffer, compress = true): Buffer {
  const payload = compress ? gzipSync(body) : body;
  const out = Buffer.allocUnsafe(5 + payload.length);
  out[0] = compress ? 0x01 : 0x00;
  out.writeUInt32BE(payload.length, 1);
  payload.copy(out, 5);
  return out;
}

export function parseConnectFrames(buf: Buffer): ConnectFrame[] {
  const frames: ConnectFrame[] = [];
  let offset = 0;

  while (offset + 5 <= buf.length) {
    const flags = buf[offset]!;
    const len = buf.readUInt32BE(offset + 1);
    if (len > MAX_CONNECT_FRAME_BYTES) {
      throw new Error(`Connect frame exceeds ${MAX_CONNECT_FRAME_BYTES} byte limit (${len})`);
    }
    if (offset + 5 + len > buf.length) {
      break;
    }
    const raw = buf.subarray(offset + 5, offset + 5 + len);
    offset += 5 + len;
    const payload = (flags & 0x01) !== 0
      ? gunzipSync(raw, { maxOutputLength: MAX_CONNECT_FRAME_BYTES })
      : raw;
    frames.push({
      flags,
      payload,
      eos: (flags & 0x02) !== 0,
    });
  }

  return frames;
}

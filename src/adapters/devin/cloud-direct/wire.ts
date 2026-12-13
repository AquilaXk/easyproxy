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

// WHY: 29-bit field number limit for exact unsigned 32-bit tag packing `((fieldNum << 3) | wire) >>> 0`.
const MAX_SMI_FIELD_NUM = 0x1fff_ffff;
const MAX_UINT32 = 0xffff_ffff;

function varint32ByteLength(v: number): number {
  if (v < 0x80) return 1;
  if (v < 0x4000) return 2;
  if (v < 0x20_0000) return 3;
  if (v < 0x1000_0000) return 4;
  return 5;
}

function writeVarint32At(buf: Buffer, offset: number, value: number): number {
  let v = value >>> 0;
  let pos = offset;
  while (v >= 0x80) {
    buf[pos++] = (v & 0x7f) | 0x80;
    v >>>= 7;
  }
  buf[pos++] = v;
  return pos;
}

function varintBigByteLength(n: bigint): number {
  let len = 1;
  let rem = n >> 7n;
  while (rem > 0n) {
    len += 1;
    rem >>= 7n;
  }
  return len;
}

function writeVarintBigAt(buf: Buffer, offset: number, value: bigint): number {
  let rem = value;
  let pos = offset;
  while (rem >= 0x80n) {
    buf[pos++] = Number(rem & 0x7fn) | 0x80;
    rem >>= 7n;
  }
  buf[pos++] = Number(rem);
  return pos;
}

function isUint32Number(value: number | bigint): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_UINT32;
}

export class ProtoWriter {
  private buf: Buffer;
  private pos = 0;

  constructor(initialCapacity = 256) {
    this.buf = Buffer.allocUnsafe(Math.max(16, initialCapacity));
  }

  private ensure(extra: number): void {
    const needed = this.pos + extra;
    if (needed <= this.buf.length) return;
    let nextCap = this.buf.length << 1;
    while (nextCap < needed) nextCap = nextCap < 0x4000_0000 ? nextCap << 1 : needed;
    const grown = Buffer.allocUnsafe(nextCap);
    this.buf.copy(grown, 0, 0, this.pos);
    this.buf = grown;
  }

  private writeTag(fieldNum: number, wire: number): void {
    if (fieldNum < 0) throw new RangeError(`field number must be non-negative (got ${fieldNum})`);
    if (Number.isInteger(fieldNum) && fieldNum <= MAX_SMI_FIELD_NUM) {
      const tag = ((fieldNum << 3) | (wire & 0x7)) >>> 0;
      this.ensure(5);
      this.pos = writeVarint32At(this.buf, this.pos, tag);
      return;
    }
    const tag = (BigInt(fieldNum) << 3n) | BigInt(wire & 0x7);
    this.ensure(varintBigByteLength(tag));
    this.pos = writeVarintBigAt(this.buf, this.pos, tag);
  }

  private writeVarintValue(value: number | bigint): void {
    if (isUint32Number(value)) {
      this.ensure(5);
      this.pos = writeVarint32At(this.buf, this.pos, value);
      return;
    }
    const v = typeof value === "bigint" ? value : BigInt(value);
    if (v < 0n) throw new RangeError(`varint must be non-negative (got ${v})`);
    this.ensure(varintBigByteLength(v));
    this.pos = writeVarintBigAt(this.buf, this.pos, v);
  }

  varint(fieldNum: number, value: number | bigint): this {
    this.writeTag(fieldNum, 0);
    this.writeVarintValue(value);
    return this;
  }

  fixed64(fieldNum: number, value: number): this {
    this.writeTag(fieldNum, 1);
    this.ensure(8);
    this.buf.writeDoubleLE(value, this.pos);
    this.pos += 8;
    return this;
  }

  string(fieldNum: number, text: string): this {
    this.writeTag(fieldNum, 2);
    const byteLen = Buffer.byteLength(text, "utf8");
    this.ensure(5 + byteLen);
    this.pos = writeVarint32At(this.buf, this.pos, byteLen);
    this.buf.write(text, this.pos, "utf8");
    this.pos += byteLen;
    return this;
  }

  bytes(fieldNum: number, body: Buffer): this {
    this.writeTag(fieldNum, 2);
    const byteLen = body.length;
    this.ensure(5 + byteLen);
    this.pos = writeVarint32At(this.buf, this.pos, byteLen);
    body.copy(this.buf, this.pos);
    this.pos += byteLen;
    return this;
  }

  finish(): Buffer {
    return this.buf.subarray(0, this.pos);
  }
}

export function encodeVarint(value: number | bigint): Buffer {
  if (isUint32Number(value)) {
    const out = Buffer.allocUnsafe(varint32ByteLength(value));
    writeVarint32At(out, 0, value);
    return out;
  }
  const v = typeof value === "bigint" ? value : BigInt(value);
  if (v < 0n) throw new RangeError(`varint must be non-negative (got ${v})`);
  const out = Buffer.allocUnsafe(varintBigByteLength(v));
  writeVarintBigAt(out, 0, v);
  return out;
}

export function encodeTag(fieldNum: number, wire: number): Buffer {
  if (Number.isInteger(fieldNum) && fieldNum >= 0 && fieldNum <= MAX_SMI_FIELD_NUM) {
    return encodeVarint(((fieldNum << 3) | (wire & 0x7)) >>> 0);
  }
  const tag = (BigInt(fieldNum) << 3n) | BigInt(wire & 0x7);
  return encodeVarint(tag);
}

export function encodeVarintField(fieldNum: number, value: number | bigint): Buffer {
  if (fieldNum < 0) throw new RangeError(`field number must be non-negative (got ${fieldNum})`);
  if (Number.isInteger(fieldNum) && fieldNum <= MAX_SMI_FIELD_NUM && isUint32Number(value)) {
    const tag = ((fieldNum << 3) | 0) >>> 0;
    const out = Buffer.allocUnsafe(varint32ByteLength(tag) + varint32ByteLength(value));
    const afterTag = writeVarint32At(out, 0, tag);
    writeVarint32At(out, afterTag, value);
    return out;
  }
  const tag = (BigInt(fieldNum) << 3n) | 0n;
  const v = typeof value === "bigint" ? value : BigInt(value);
  if (v < 0n) throw new RangeError(`varint must be non-negative (got ${v})`);
  const out = Buffer.allocUnsafe(varintBigByteLength(tag) + varintBigByteLength(v));
  const afterTag = writeVarintBigAt(out, 0, tag);
  writeVarintBigAt(out, afterTag, v);
  return out;
}

export function encodeFixed64Field(fieldNum: number, value: number): Buffer {
  if (fieldNum < 0) throw new RangeError(`field number must be non-negative (got ${fieldNum})`);
  if (Number.isInteger(fieldNum) && fieldNum <= MAX_SMI_FIELD_NUM) {
    const tag = ((fieldNum << 3) | 1) >>> 0;
    const tagLen = varint32ByteLength(tag);
    const out = Buffer.allocUnsafe(tagLen + 8);
    writeVarint32At(out, 0, tag);
    out.writeDoubleLE(value, tagLen);
    return out;
  }
  const tag = (BigInt(fieldNum) << 3n) | 1n;
  const tagLen = varintBigByteLength(tag);
  const out = Buffer.allocUnsafe(tagLen + 8);
  writeVarintBigAt(out, 0, tag);
  out.writeDoubleLE(value, tagLen);
  return out;
}

export function encodeString(fieldNum: number, text: string): Buffer {
  if (fieldNum < 0) throw new RangeError(`field number must be non-negative (got ${fieldNum})`);
  const byteLen = Buffer.byteLength(text, "utf8");
  if (Number.isInteger(fieldNum) && fieldNum <= MAX_SMI_FIELD_NUM) {
    const tag = ((fieldNum << 3) | 2) >>> 0;
    const out = Buffer.allocUnsafe(varint32ByteLength(tag) + varint32ByteLength(byteLen) + byteLen);
    let pos = writeVarint32At(out, 0, tag);
    pos = writeVarint32At(out, pos, byteLen);
    out.write(text, pos, "utf8");
    return out;
  }
  const tag = (BigInt(fieldNum) << 3n) | 2n;
  const bigLen = BigInt(byteLen);
  const out = Buffer.allocUnsafe(varintBigByteLength(tag) + varintBigByteLength(bigLen) + byteLen);
  let pos = writeVarintBigAt(out, 0, tag);
  pos = writeVarintBigAt(out, pos, bigLen);
  out.write(text, pos, "utf8");
  return out;
}

export function encodeMessage(fieldNum: number, body: Buffer): Buffer {
  if (fieldNum < 0) throw new RangeError(`field number must be non-negative (got ${fieldNum})`);
  if (Number.isInteger(fieldNum) && fieldNum <= MAX_SMI_FIELD_NUM) {
    const tag = ((fieldNum << 3) | 2) >>> 0;
    const out = Buffer.allocUnsafe(varint32ByteLength(tag) + varint32ByteLength(body.length) + body.length);
    let pos = writeVarint32At(out, 0, tag);
    pos = writeVarint32At(out, pos, body.length);
    body.copy(out, pos);
    return out;
  }
  const tag = (BigInt(fieldNum) << 3n) | 2n;
  const bigLen = BigInt(body.length);
  const out = Buffer.allocUnsafe(varintBigByteLength(tag) + varintBigByteLength(bigLen) + body.length);
  let pos = writeVarintBigAt(out, 0, tag);
  pos = writeVarintBigAt(out, pos, bigLen);
  body.copy(out, pos);
  return out;
}

export function encodeTimestampBody(nowMs = Date.now()): Buffer {
  const seconds = Math.floor(nowMs / 1000);
  const nanos = (nowMs % 1000) * 1_000_000;
  const w = new ProtoWriter(16);
  w.varint(1, seconds);
  if (nanos > 0) w.varint(2, nanos);
  return w.finish();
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

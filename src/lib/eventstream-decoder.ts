/**
 * `application/vnd.amazon.eventstream` decoder.
 *
 * Framing logic ported from jawcode `packages/ai/src/providers/aws-eventstream.ts`.
 * Foundational dependency for AWS-eventstream providers: kiro (CodeWhisperer
 * GenerateAssistantResponse) and amazon-bedrock (Converse). Checksums use Bun's
 * native CRC32; framing uses Buffer / DataView / TextDecoder.
 *
 * Wire format (all integers big-endian):
 *
 *   [total length     u32]
 *   [headers length   u32]
 *   [prelude CRC32    u32]   <- CRC over the first 8 bytes
 *   [headers          headers_length]
 *   [payload          total_length - headers_length - 16]
 *   [message CRC32    u32]   <- CRC over the entire message minus the trailing 4 bytes
 *
 * Headers: a sequence of `[name_len u8][name utf8][value_type u8][value …]`.
 */

const PRELUDE_LEN = 8;
const PRELUDE_CRC_LEN = 4;
const MESSAGE_CRC_LEN = 4;
const HEADER_BLOCK_OFFSET = PRELUDE_LEN + PRELUDE_CRC_LEN;
const MIN_MESSAGE_LEN = HEADER_BLOCK_OFFSET + MESSAGE_CRC_LEN;
const MAX_MESSAGE_LEN = 16 * 1024 * 1024;
const MAX_HEADERS_LEN = 128 * 1024;

const UTF8_DECODER = new TextDecoder();
const UTF8_ENCODER = new TextEncoder();

// WHY: 256-entry hex byte LUT avoids per-byte toString/padStart/array/join allocations when formatting UUID headers.
const HEX_BYTE_LUT: readonly string[] = /* @__PURE__ */ Array.from(
	{ length: 256 },
	(_, i) => i.toString(16).padStart(2, "0"),
);

// WHY: reusable 8-byte scratch buffer + DataView reads big-endian int64 headers via getBigInt64 with zero per-frame allocation.
const I64_SCRATCH_BYTES = new Uint8Array(8);
const I64_SCRATCH_VIEW = new DataView(I64_SCRATCH_BYTES.buffer);

function readUint16BE(buf: Uint8Array, offset: number): number {
	return (buf[offset]! << 8) | buf[offset + 1]!;
}

function readInt16BE(buf: Uint8Array, offset: number): number {
	return (((buf[offset]! << 8) | buf[offset + 1]!) << 16) >> 16;
}

function readUint32BE(buf: Uint8Array, offset: number): number {
	return (((buf[offset]! << 24) | (buf[offset + 1]! << 16) | (buf[offset + 2]! << 8) | buf[offset + 3]!) >>> 0);
}

function readInt32BE(buf: Uint8Array, offset: number): number {
	return (buf[offset]! << 24) | (buf[offset + 1]! << 16) | (buf[offset + 2]! << 8) | buf[offset + 3]!;
}

function readInt64BE(buf: Uint8Array, offset: number): bigint {
	I64_SCRATCH_BYTES[0] = buf[offset]!;
	I64_SCRATCH_BYTES[1] = buf[offset + 1]!;
	I64_SCRATCH_BYTES[2] = buf[offset + 2]!;
	I64_SCRATCH_BYTES[3] = buf[offset + 3]!;
	I64_SCRATCH_BYTES[4] = buf[offset + 4]!;
	I64_SCRATCH_BYTES[5] = buf[offset + 5]!;
	I64_SCRATCH_BYTES[6] = buf[offset + 6]!;
	I64_SCRATCH_BYTES[7] = buf[offset + 7]!;
	return I64_SCRATCH_VIEW.getBigInt64(0, false);
}

function writeUint16BE(buf: Uint8Array, offset: number, value: number): void {
	buf[offset] = (value >>> 8) & 0xff;
	buf[offset + 1] = value & 0xff;
}

function writeUint32BE(buf: Uint8Array, offset: number, value: number): void {
	buf[offset] = (value >>> 24) & 0xff;
	buf[offset + 1] = (value >>> 16) & 0xff;
	buf[offset + 2] = (value >>> 8) & 0xff;
	buf[offset + 3] = value & 0xff;
}

export interface EventStreamMessage {
	/** Header casing is preserved verbatim (e.g. `:event-type`, `:message-type`). */
	headers: Record<string, string>;
	payload: Uint8Array;
}

/** Unsigned IEEE CRC32 over this byte view; the seed may continue a previous checksum. */
export function crc32(bytes: Uint8Array, seed = 0): number {
	return Bun.hash.crc32(bytes, seed >>> 0);
}

function decodeValidatedMessage(frame: Uint8Array, total: number, headersLen: number): EventStreamMessage {
	const msgCrc = readUint32BE(frame, total - MESSAGE_CRC_LEN);
	const computedMsgCrc = crc32(frame.subarray(0, total - MESSAGE_CRC_LEN));
	if (computedMsgCrc !== msgCrc) throw new Error("eventstream: message CRC mismatch");

	const headersBytes = frame.subarray(HEADER_BLOCK_OFFSET, HEADER_BLOCK_OFFSET + headersLen);
	const payload = frame.subarray(HEADER_BLOCK_OFFSET + headersLen, total - MESSAGE_CRC_LEN);
	return { headers: parseHeaders(headersBytes), payload };
}

/**
 * Decode a single, fully buffered eventstream message. Throws if the framing is
 * malformed or either CRC mismatches.
 */
export function decodeMessage(frame: Uint8Array): EventStreamMessage {
	if (frame.length < MIN_MESSAGE_LEN) throw new Error("eventstream: frame too short");
	const total = readUint32BE(frame, 0);
	if (total !== frame.length) throw new Error(`eventstream: framed length ${total} != buffer ${frame.length}`);
	if (total > MAX_MESSAGE_LEN) throw new Error(`eventstream: total length ${total} exceeds maximum`);
	const headersLen = validatePrelude(frame, total);
	return decodeValidatedMessage(frame, total, headersLen);
}

function parseHeaders(buf: Uint8Array): Record<string, string> {
	const out: Record<string, string> = {};
	let p = 0;
	const need = (n: number, label: string) => {
		if (p + n > buf.length) throw new Error(`eventstream: truncated header ${label}`);
	};
	while (p < buf.length) {
		need(1, "name length");
		const nameLen = buf[p]!;
		p += 1;
		need(nameLen, "name");
		const name = UTF8_DECODER.decode(buf.subarray(p, p + nameLen));
		p += nameLen;
		need(1, "type");
		const type = buf[p]!;
		p += 1;
		switch (type) {
			case 0: // bool true
				out[name] = "true";
				break;
			case 1: // bool false
				out[name] = "false";
				break;
			case 2: // byte
				need(1, "byte value");
				out[name] = String((buf[p]! << 24) >> 24);
				p += 1;
				break;
			case 3: // short
				need(2, "short value");
				out[name] = String(readInt16BE(buf, p));
				p += 2;
				break;
			case 4: // integer
				need(4, "integer value");
				out[name] = String(readInt32BE(buf, p));
				p += 4;
				break;
			case 5: // long — decimal string to avoid precision loss
				need(8, "long value");
				out[name] = readInt64BE(buf, p).toString();
				p += 8;
				break;
			case 6: {
				// byte array — base64 for safe transport
				need(2, "byte-array length");
				const len = readUint16BE(buf, p);
				p += 2;
				need(len, "byte-array value");
				out[name] = Buffer.from(buf.buffer, buf.byteOffset + p, len).toString("base64");
				p += len;
				break;
			}
			case 7: {
				// string
				need(2, "string length");
				const len = readUint16BE(buf, p);
				p += 2;
				need(len, "string value");
				out[name] = UTF8_DECODER.decode(buf.subarray(p, p + len));
				p += len;
				break;
			}
			case 8: // timestamp (ms since epoch as i64)
				need(8, "timestamp value");
				out[name] = new Date(Number(readInt64BE(buf, p))).toISOString();
				p += 8;
				break;
			case 9: {
				// uuid
				need(16, "uuid value");
				out[name] =
					`${HEX_BYTE_LUT[buf[p]!]!}${HEX_BYTE_LUT[buf[p + 1]!]!}${HEX_BYTE_LUT[buf[p + 2]!]!}${HEX_BYTE_LUT[buf[p + 3]!]!}-${HEX_BYTE_LUT[buf[p + 4]!]!}${HEX_BYTE_LUT[buf[p + 5]!]!}-${HEX_BYTE_LUT[buf[p + 6]!]!}${HEX_BYTE_LUT[buf[p + 7]!]!}-${HEX_BYTE_LUT[buf[p + 8]!]!}${HEX_BYTE_LUT[buf[p + 9]!]!}-${HEX_BYTE_LUT[buf[p + 10]!]!}${HEX_BYTE_LUT[buf[p + 11]!]!}${HEX_BYTE_LUT[buf[p + 12]!]!}${HEX_BYTE_LUT[buf[p + 13]!]!}${HEX_BYTE_LUT[buf[p + 14]!]!}${HEX_BYTE_LUT[buf[p + 15]!]!}`;
				p += 16;
				break;
			}
			default:
				throw new Error(`eventstream: unknown header value type ${type}`);
		}
	}
	return out;
}

function frameLength(bytes: Uint8Array): number {
	const total = readUint32BE(bytes, 0);
	if (total < MIN_MESSAGE_LEN) throw new Error(`eventstream: total length ${total} below minimum`);
	if (total > MAX_MESSAGE_LEN) throw new Error(`eventstream: total length ${total} exceeds maximum`);
	return total;
}

function validatePrelude(bytes: Uint8Array, total: number): number {
	const headersLen = readUint32BE(bytes, 4);
	if (crc32(bytes.subarray(0, PRELUDE_LEN)) !== readUint32BE(bytes, 8)) {
		throw new Error("eventstream: prelude CRC mismatch");
	}
	if (headersLen > MAX_HEADERS_LEN) throw new Error(`eventstream: headers length ${headersLen} exceeds maximum`);
	if (headersLen > total - MIN_MESSAGE_LEN) throw new Error("eventstream: headers length exceeds frame payload");
	return headersLen;
}

/**
 * Async generator that consumes a `ReadableStream<Uint8Array>` (a fetch response
 * body) and yields fully-framed messages, handling arbitrary chunk boundaries.
 */
export async function* decodeEventStream(source: ReadableStream<Uint8Array>): AsyncGenerator<EventStreamMessage> {
	const reader = source.getReader();
	const empty = new Uint8Array(0);
	let carry: Uint8Array = empty;
	let used = 0;
	let total = 0;
	let headersLen = 0;
	const append = (bytes: Uint8Array): void => {
		if (bytes.length === 0) return;
		const required = used + bytes.length;
		if (required > carry.length) {
			// The prelude is tiny; grow payload storage only as bytes actually arrive.
			const capacity = Math.min(total || HEADER_BLOCK_OFFSET,
				Math.max(required, carry.length < HEADER_BLOCK_OFFSET ? HEADER_BLOCK_OFFSET : Math.max(4096, carry.length * 2)));
			const grown = new Uint8Array(capacity);
			grown.set(carry.subarray(0, used));
			carry = grown;
		}
		carry.set(bytes, used);
		used = required;
	};
	try {
		while (true) {
			const { value, done } = await reader.read();
			let offset = 0;
			while (value && offset < value.length) {
				if (used === 0 && value.length - offset >= HEADER_BLOCK_OFFSET) {
					const remaining = value.subarray(offset);
					total = frameLength(remaining);
					headersLen = validatePrelude(remaining, total);
					if (remaining.length >= total) {
						// Complete frames borrow the source chunk without a working copy.
						const frameTotal = total;
						const frameHeadersLen = headersLen;
						total = 0;
						headersLen = 0;
						yield decodeValidatedMessage(remaining.subarray(0, frameTotal), frameTotal, frameHeadersLen);
						offset += frameTotal;
						continue;
					}
					append(remaining);
					offset = value.length;
					continue;
				}
				if (used < 4) {
					const end = Math.min(value.length, offset + 4 - used);
					append(value.subarray(offset, end));
					offset = end;
					if (used < 4) continue;
					total = frameLength(carry);
				}
				if (used < HEADER_BLOCK_OFFSET) {
					const end = Math.min(value.length, offset + HEADER_BLOCK_OFFSET - used);
					append(value.subarray(offset, end));
					offset = end;
					if (used < HEADER_BLOCK_OFFSET) continue;
					headersLen = validatePrelude(carry, total);
				}
				const end = Math.min(value.length, offset + total - used);
				append(value.subarray(offset, end));
				offset = end;
				if (used === total) {
					const frame = carry.subarray(0, used);
					const frameTotal = total;
					const frameHeadersLen = headersLen;
					// A yielded payload owns this allocation; never overwrite it for a later frame.
					carry = empty;
					used = 0;
					total = 0;
					headersLen = 0;
					yield decodeValidatedMessage(frame, frameTotal, frameHeadersLen);
				}
			}
			if (done) break;
		}
		if (used > 0) throw new Error("eventstream: truncated message at end of stream");
	} finally {
		// Early termination (consumer break/return, turn abort, or an HTTP/2 mid-body reset) can leave
		// an in-flight `reader.read()` pending when this generator's `finally` runs. Releasing the lock
		// does NOT settle that orphaned read — Bun then surfaces it as an off-path
		// `unhandledRejection: TypeError: null is not an object` that no caller try/catch can intercept.
		// Initiate cancellation before releasing; a hung transport cancellation must not block return.
		// Observe its rejection without waiting for physical cleanup. On a clean `done`
		// finish the read is already settled, so cancel() is a harmless no-op.
		try { // NOSONAR: a non-conforming stream can throw synchronously from cancel(); its rejection is handled by the .catch on the same statement
			void reader.cancel().catch(() => { /* best-effort transport cleanup */ });
		} catch {
			/* body already errored/closed — nothing to cancel */
		}
		try {
			reader.releaseLock();
		} catch {
			/* lock already released by cancel() on some runtimes */
		}
	}
}

/** Build a single eventstream frame (string headers only) — used by tests and fixtures. */
export function encodeMessage(headers: Record<string, string>, payload: Uint8Array): Uint8Array {
	const headerParts: Uint8Array[] = [];
	for (const [name, value] of Object.entries(headers)) {
		const nameBytes = UTF8_ENCODER.encode(name);
		const valueBytes = UTF8_ENCODER.encode(value);
		const head = new Uint8Array(1 + nameBytes.length + 1 + 2);
		head[0] = nameBytes.length;
		head.set(nameBytes, 1);
		head[1 + nameBytes.length] = 7; // string type
		writeUint16BE(head, 1 + nameBytes.length + 1, valueBytes.length);
		headerParts.push(head, valueBytes);
	}
	const headersBytes = Buffer.concat(headerParts.map(p => Buffer.from(p)));
	const total = HEADER_BLOCK_OFFSET + headersBytes.length + payload.length + MESSAGE_CRC_LEN;
	const frame = new Uint8Array(total);
	writeUint32BE(frame, 0, total);
	writeUint32BE(frame, 4, headersBytes.length);
	writeUint32BE(frame, 8, crc32(frame.subarray(0, PRELUDE_LEN)));
	frame.set(headersBytes, HEADER_BLOCK_OFFSET);
	frame.set(payload, HEADER_BLOCK_OFFSET + headersBytes.length);
	writeUint32BE(frame, total - MESSAGE_CRC_LEN, crc32(frame.subarray(0, total - MESSAGE_CRC_LEN)));
	return frame;
}

import { idleDeadline } from "./abort";
import { assertJsonNestingDepth } from "./json-depth-guard";

/** Maximum number of response-body bytes that may be retained for an error. */
export const BOUNDED_BODY_MAX_BYTES = 65_536;

// WHY: OAuth/token/quota responses fit well under 256 KiB; catalog JSON fits under 4 MiB.
export const DEFAULT_UPSTREAM_JSON_MAX_BYTES = 256 * 1024;
export const CATALOG_UPSTREAM_JSON_MAX_BYTES = 4 * 1024 * 1024;

/** Default wall-clock and continuous-silence deadlines. */
export const BOUNDED_BODY_TIMEOUT_MS = 5_000;

export interface BoundedBodyOptions {
	/** Abort the read with this signal. Its reason is rethrown by identity. */
	signal?: AbortSignal;
	/**
	 * Reject the returned promise with TypeError on malformed or truncated UTF-8
	 * instead of replacing invalid bytes, including during timeout-path flushes.
	 * Reader cancellation and lock release still run. Defaults to false.
	 */
	fatalUtf8?: boolean;
	/** Report UTF-8 validity without rejecting malformed bodies. */
	reportUtf8Validity?: boolean;
	/**
	 * Byte ceiling for retained body data. Defaults to BOUNDED_BODY_MAX_BYTES (64 KiB),
	 * which suits error bodies; callers materializing whole success payloads (e.g. a
	 * non-streaming upstream JSON completion) pass a larger explicit budget.
	 */
	maxBytes?: number;
	/** Total wall-clock deadline. Exposed for focused tests. */
	totalTimeoutMs?: number;
	/** Deadline between non-empty raw chunks. Exposed for focused tests. */
	inactivityTimeoutMs?: number;
	/** Deadline for the first non-empty raw chunk. Defaults to inactivityTimeoutMs. */
	firstByteTimeoutMs?: number;
}

export interface BoundedBodyResult {
	/** UTF-8 text retained from the response. Empty when the size limit was exceeded. */
	text: string;
	/** True when EOF was not observed. */
	truncated: boolean;
	/** True for either total-deadline or inactivity-deadline expiry. */
	timedOut: boolean;
	/** Distinguishes the wall-clock deadline from an inactivity deadline. */
	totalTimedOut: boolean;
	/** True only when continuous inactivity caused the timeout. */
	inactivityTimedOut: boolean;
	/** True when the body was observed to exceed the byte cap. */
	oversized: boolean;
	/** False means callers should use a status-only fallback, not `text`. */
	displaySafe: boolean;
	/** Present when reportUtf8Validity was requested and the retained body reached EOF. */
	utf8Valid?: boolean;
}

export interface BoundedBytesOptions {
	/** Abort the read with this signal. Its reason is rethrown by identity. */
	signal?: AbortSignal;
	/** Maximum number of raw bytes retained from the response body. */
	maxBytes: number;
	/** Deadline between non-empty raw chunks. Omitted means no body-read deadline. */
	inactivityTimeoutMs?: number;
}

export interface BoundedBytesResult {
	/**
	 * Exact raw bytes retained from the response. Empty when the cap was exceeded.
	 *
	 * This is a view over internal storage, so `bytes.buffer.byteLength` can exceed
	 * `bytes.byteLength`. Consumers must honor the view's byteOffset and byteLength
	 * instead of reading or transferring the backing buffer directly.
	 */
	bytes: Uint8Array<ArrayBuffer>;
	/** True when the body was observed to exceed the byte cap. */
	oversized: boolean;
}

const TOTAL_TIMEOUT = Symbol("bounded body total timeout");
const INACTIVITY_TIMEOUT = Symbol("bounded body inactivity timeout");

/**
 * Test-only instrumentation: how many times the retained buffer was reallocated
 * during the most recent read. The accumulator grows geometrically, so this is
 * logarithmic in the body size and independent of how many chunks the peer sends.
 * The per-chunk array it replaced retained one object per chunk instead, which a
 * fragmenting peer can inflate far past the payload ceiling — a property no
 * correctness assertion can see, which is why it is observable here.
 */
let bufferGrowthsForTests = 0;
export function boundedBodyBufferGrowthsForTests(): number {
	return bufferGrowthsForTests;
}

function bodyDeadline(ms: number, onTimeout: () => void): { clear: () => void } {
	// A non-positive budget is the "disabled" sentinel (same rule as fetchWithHeaderTimeout and
	// clearableDeadline): arm no timer so a slow-but-alive body — e.g. a local model streaming a
	// buffered JSON response over many seconds — is bounded only by the caller's abort signal.
	if (!(ms > 0)) {
		return { clear: () => {} };
	}
	const timer = setTimeout(onTimeout, ms);
	return {
		clear: () => clearTimeout(timer),
	};
}

/**
 * A reader is consumed serially. Deadlines and abort own only its current wait,
 * never a promise raced against every read: those reactions retain completed
 * read results (including empty chunks) until the long-lived promise settles.
 */
function interruptibleRead<T = never>(reader: ReadableStreamDefaultReader<Uint8Array>) {
	type Outcome = Awaited<ReturnType<typeof reader.read>> | T;
	type Interruption = { value: T } | { error: unknown };
	let interruption: Interruption | undefined;
	let pending: { resolve: (value: Outcome) => void; reject: (error: unknown) => void } | undefined;
	const interrupt = (outcome: Interruption) => {
		// Latch an interruption even between reads or before the first wait.
		interruption ??= outcome;
		if ("error" in interruption) pending?.reject(interruption.error);
		else pending?.resolve(interruption.value);
	};
	return {
		interrupt,
		async read(): Promise<Outcome> {
			try {
				return await new Promise<Outcome>((resolve, reject) => {
					pending = { resolve, reject };
					if (interruption) {
						interrupt(interruption);
						return;
					}
					// Both reactions belong to this read only. A late rejection stays
					// observed after interruption, even if cancel throws or never settles.
					void reader.read().then(resolve, reject);
				});
			} finally {
				pending = undefined;
			}
		},
	};
}

/**
 * Shared interruptible reader handle for single-consumer stream loops (`bounded-body.ts`
 * and `mcp-protocol-framing.ts`). Deadlines and abort own only the current read wait,
 * avoiding a long-lived `Promise.race` that retains settled chunks.
 */
export function createInterruptibleStreamReader<T = never>(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	signal?: AbortSignal,
	toAbortError?: (signal: AbortSignal) => unknown,
) {
	const waiting = interruptibleRead<T>(reader);
	const onAbort = () => waiting.interrupt({ error: signal ? (toAbortError ? toAbortError(signal) : signal.reason) : undefined });
	signal?.addEventListener("abort", onAbort, { once: true });
	if (signal?.aborted) onAbort();
	return {
		interrupt: waiting.interrupt,
		read: waiting.read,
		dispose: () => { signal?.removeEventListener("abort", onAbort); },
	};
}

/**
 * Consume up to `maxBytes` of a response body and return the retained prefix (truncating
 * cleanly instead of discarding on oversize), cancelling the underlying reader afterwards.
 */
export async function readBoundedResponsePrefixBytes(
	response: Response,
	maxBytes: number,
	signal?: AbortSignal,
): Promise<Uint8Array> {
	const body = response.body;
	if (signal?.aborted) {
		if (body) cancelBodyWithoutWaiting(body, signal.reason);
		throw signal.reason;
	}
	if (!body || maxBytes <= 0) return new Uint8Array(0);
	const reader = body.getReader();
	let retained = new Uint8Array(Math.min(maxBytes, 64 * 1024));
	let retainedBytes = 0;
	const waiting = createInterruptibleStreamReader(reader, signal);
	try {
		while (retainedBytes < maxBytes) {
			const { value, done } = await waiting.read();
			if (signal?.aborted) throw signal.reason;
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			const remaining = maxBytes - retainedBytes;
			const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
			if (retainedBytes + slice.byteLength > retained.length) {
				const grown = new Uint8Array(
					Math.min(maxBytes, Math.max(retained.length * 2, retainedBytes + slice.byteLength)),
				);
				grown.set(retained.subarray(0, retainedBytes));
				retained = grown;
			}
			retained.set(slice, retainedBytes);
			retainedBytes += slice.byteLength;
		}
		return retained.subarray(0, retainedBytes);
	} finally {
		waiting.dispose();
		cancelWithoutWaiting(reader, signal?.aborted ? signal.reason : undefined);
		try { reader.releaseLock(); } catch { /* already released */ }
	}
}

function cancelWithoutWaiting(reader: ReadableStreamDefaultReader<Uint8Array>, reason?: unknown): void {
	// A hostile/broken stream may reject or never settle cancel(). Neither should
	// escape as an unhandled rejection or extend this primitive's own deadline.
	try { // NOSONAR: a non-conforming stream can throw synchronously from cancel(); its rejection is handled by the .catch on the same statement
		void reader.cancel(reason).catch(() => undefined);
	} catch {
		// Some stream implementations throw synchronously from cancel().
	}
}

function cancelBodyWithoutWaiting(body: ReadableStream<Uint8Array>, reason?: unknown): void {
	// A signal can already be aborted before a reader is attached. Still settle the
	// original body so fetch-backed streams cannot retain a rejected read in that gap.
	try { // NOSONAR: a non-conforming stream can throw synchronously from cancel(); its rejection is handled by the .catch on the same statement
		void body.cancel(reason).catch(() => undefined);
	} catch {
		// A locked or non-conforming stream may throw synchronously from cancel().
	}
}

/**
 * Consume the original response body as raw bytes under a strict memory ceiling.
 *
 * The caller owns any wall-clock deadline through `signal`, which lets one budget
 * cover both response headers and body consumption. No decoding, cloning, or teeing
 * occurs, so arbitrary upstream bytes remain unchanged.
 */
export async function readBoundedResponseBytes(
	response: Pick<Response, "body">,
	options: BoundedBytesOptions,
): Promise<BoundedBytesResult> {
	const signal = options.signal;
	const body = response.body;
	if (signal?.aborted) {
		if (body) cancelBodyWithoutWaiting(body, signal.reason);
		throw signal.reason;
	}
	if (!body) return { bytes: new Uint8Array(0), oversized: false };

	const reader = body.getReader();
	const maxBytes = options.maxBytes;
	let retained = new Uint8Array(Math.min(maxBytes, 64 * 1024));
	let retainedBytes = 0;
	let mustCancel = false;
	let cancelReason: unknown;
	const inactivityReason = new DOMException("Response body stalled", "TimeoutError");
	const waiting = interruptibleRead(reader);
	const inactivity = options.inactivityTimeoutMs === undefined
		? null
		: idleDeadline(options.inactivityTimeoutMs, () => waiting.interrupt({ error: inactivityReason }));
	inactivity?.reset();

	const onAbort = () => waiting.interrupt({ error: signal?.reason });
	signal?.addEventListener("abort", onAbort, { once: true });
	// Close the narrow race between the preflight check and listener install.
	if (signal?.aborted) onAbort();

	try {
		while (true) {
			const outcome = await waiting.read();
			if (signal?.aborted) {
				mustCancel = true;
				cancelReason = signal.reason;
				throw signal.reason;
			}

			const { value, done } = outcome;
			if (done) {
				return { bytes: retained.subarray(0, retainedBytes), oversized: false };
			}
			if (!value || value.byteLength === 0) continue;
			inactivity?.reset();

			if (value.byteLength > maxBytes - retainedBytes) {
				mustCancel = true;
				cancelReason = new DOMException("Response body size limit reached", "QuotaExceededError");
				retained = new Uint8Array(0);
				retainedBytes = 0;
				return { bytes: retained, oversized: true };
			}

			if (retainedBytes + value.byteLength > retained.length) {
				const grown = new Uint8Array(
					Math.min(maxBytes, Math.max(retained.length * 2, retainedBytes + value.byteLength)),
				);
				grown.set(retained.subarray(0, retainedBytes));
				retained = grown;
			}
			retained.set(value, retainedBytes);
			retainedBytes += value.byteLength;
		}
	} catch (error) {
		mustCancel = true;
		cancelReason = error;
		throw error;
	} finally {
		inactivity?.cancel();
		signal?.removeEventListener("abort", onAbort);
		if (mustCancel) cancelWithoutWaiting(reader, cancelReason);
		try {
			reader.releaseLock();
		} catch {
			// A pending read can keep the lock briefly while cancel settles.
		}
	}
}

// Mark only exceptions thrown by our decoder, preserving their identity and TypeError contract.
// Timeout-path flushing may fail too; retain that origin so callers do not lose the deadline.
const decodeFailures = new WeakMap<object, "invalid_utf8" | "timeout">();

export function boundedBodyDecodeFailure(error: unknown): "invalid_utf8" | "timeout" | undefined {
	return error !== null && typeof error === "object" ? decodeFailures.get(error) : undefined;
}

function decodeUtf8(chunks: readonly Uint8Array[], fatal: boolean, timedOut = false): string {
	const decoder = new TextDecoder("utf-8", { fatal });
	try {
		let text = "";
		for (const chunk of chunks) text += decoder.decode(chunk, { stream: true });
		// Flush an incomplete trailing UTF-8 sequence deterministically.
		text += decoder.decode();
		return text;
	} catch (error) {
		if (error !== null && typeof error === "object") {
			decodeFailures.set(error, timedOut ? "timeout" : "invalid_utf8");
		}
		throw error;
	}
}

function decodeUtf8WithValidity(bytes: Uint8Array): { text: string; utf8Valid: boolean } {
	try {
		return { text: decodeUtf8([bytes], true), utf8Valid: true };
	} catch {
		return { text: decodeUtf8([bytes], false), utf8Valid: false };
	}
}

/**
 * Consume the original response body under strict memory and time bounds.
 *
 * This deliberately calls `getReader()` on `response.body`: it never clones or
 * tees the response. Once an over-limit byte is observed, all retained raw data
 * is discarded so an untrusted prefix can never become a client-facing error.
 */
export async function readBoundedResponseBody(
	response: Response,
	options: BoundedBodyOptions = {},
): Promise<BoundedBodyResult> {
	const signal = options.signal;
	const body = response.body;
	if (signal?.aborted) {
		if (body) cancelBodyWithoutWaiting(body, signal.reason);
		throw signal.reason;
	}
	if (!body) {
		return {
			text: "",
			truncated: false,
			timedOut: false,
			totalTimedOut: false,
			inactivityTimedOut: false,
			oversized: false,
			displaySafe: true,
		};
	}

	const reader = body.getReader();
	const maxBytes = options.maxBytes ?? BOUNDED_BODY_MAX_BYTES;
	// Geometrically growing single buffer: per-chunk arrays would retain one object per
	// transport chunk, which a hostile peer could inflate into metadata amplification far
	// beyond the payload ceiling on large budgets.
	let retained = new Uint8Array(Math.min(maxBytes, 64 * 1024));
	let retainedBytes = 0;
	bufferGrowthsForTests = 0;
	let mustCancel = false;
	let cancelReason: unknown;
	const waiting = interruptibleRead<symbol>(reader);
	const total = bodyDeadline(
		options.totalTimeoutMs ?? BOUNDED_BODY_TIMEOUT_MS,
		() => waiting.interrupt({ value: TOTAL_TIMEOUT }),
	);
	let inactivity = bodyDeadline(
		options.firstByteTimeoutMs ?? options.inactivityTimeoutMs ?? BOUNDED_BODY_TIMEOUT_MS,
		() => waiting.interrupt({ value: INACTIVITY_TIMEOUT }),
	);

	const onAbort = () => waiting.interrupt({ error: signal?.reason });
	signal?.addEventListener("abort", onAbort, { once: true });
	// Close the narrow race between the preflight check and listener install.
	if (signal?.aborted) onAbort();

	try {
		while (true) {
			const outcome = await waiting.read();
			// Cancellation owns the body lifetime even when EOF/readability settles in
			// the same turn, even if the read settled before the abort callback.
			if (signal?.aborted) {
				mustCancel = true;
				cancelReason = signal.reason;
				throw signal.reason;
			}

			if (outcome === TOTAL_TIMEOUT || outcome === INACTIVITY_TIMEOUT) {
				mustCancel = true;
				cancelReason = new DOMException(
					outcome === TOTAL_TIMEOUT ? "Error body total timeout" : "Error body inactivity timeout",
					"TimeoutError",
				);
				return {
					text: decodeUtf8([retained.subarray(0, retainedBytes)], options.fatalUtf8 === true, true),
					truncated: true,
					timedOut: true,
					totalTimedOut: outcome === TOTAL_TIMEOUT,
					inactivityTimedOut: outcome === INACTIVITY_TIMEOUT,
					oversized: false,
					displaySafe: false,
				};
			}

			const { value, done } = outcome as ReadableStreamReadResult<Uint8Array>;
			if (done) {
				if (options.reportUtf8Validity) {
					const bytes = retained.subarray(0, retainedBytes);
					// A fatal decode that returned already proved the bytes valid; still
					// honour the reporting contract instead of dropping utf8Valid.
					const decoded = options.fatalUtf8 === true
						? { text: decodeUtf8([bytes], true), utf8Valid: true }
						: decodeUtf8WithValidity(bytes);
					return {
						text: decoded.text,
						truncated: false,
						timedOut: false,
						totalTimedOut: false,
						inactivityTimedOut: false,
						oversized: false,
						displaySafe: true,
						utf8Valid: decoded.utf8Valid,
					};
				}
				return {
					text: decodeUtf8([retained.subarray(0, retainedBytes)], options.fatalUtf8 === true),
					truncated: false,
					timedOut: false,
					totalTimedOut: false,
					inactivityTimedOut: false,
					oversized: false,
					displaySafe: true,
				};
			}

			if (!value || value.byteLength === 0) continue;

			inactivity.clear();
			inactivity = bodyDeadline(
				options.inactivityTimeoutMs ?? BOUNDED_BODY_TIMEOUT_MS,
				() => waiting.interrupt({ value: INACTIVITY_TIMEOUT }),
			);

			if (value.byteLength > maxBytes - retainedBytes) {
				mustCancel = true;
				cancelReason = new DOMException("Error body size limit reached", "QuotaExceededError");
				retained = new Uint8Array(0);
				retainedBytes = 0;
				return {
					text: "",
					truncated: true,
					timedOut: false,
					totalTimedOut: false,
					inactivityTimedOut: false,
					oversized: true,
					displaySafe: false,
				};
			}

			if (retainedBytes + value.byteLength > retained.length) {
				const grown = new Uint8Array(
					Math.min(maxBytes, Math.max(retained.length * 2, retainedBytes + value.byteLength)),
				);
				grown.set(retained.subarray(0, retainedBytes));
				retained = grown;
				bufferGrowthsForTests += 1;
			}
			retained.set(value, retainedBytes);
			retainedBytes += value.byteLength;
		}
	} catch (error) {
		mustCancel = true;
		cancelReason = error;
		throw error;
	} finally {
		total.clear();
		inactivity.clear();
		signal?.removeEventListener("abort", onAbort);
		if (mustCancel) cancelWithoutWaiting(reader, cancelReason);
		try {
			reader.releaseLock();
		} catch {
			// A pending read can keep the lock briefly while cancel settles.
		}
	}
}

/**
 * Consume an upstream JSON response under strict byte and nesting-depth bounds
 * before `JSON.parse` materializes an object graph.
 */
export async function readBoundedResponseJson<T = unknown>(
	response: Response,
	options: Omit<BoundedBytesOptions, "maxBytes"> & { maxBytes?: number; maxDepth?: number } = {},
): Promise<T> {
	// Respect explicit own-property `.json` hooks installed by deterministic unit tests;
	// real Fetch Response instances inherit `Response.prototype.json` and always run bounded.
	if (Object.hasOwn(response, "json") && typeof response.json === "function") {
		return await response.json() as T;
	}
	const maxBytes = options.maxBytes ?? DEFAULT_UPSTREAM_JSON_MAX_BYTES;
	const rawContentLength = response.headers?.get?.("content-length") ?? null;
	if (rawContentLength !== null) {
		const contentLength = Number(rawContentLength.trim());
		if (Number.isFinite(contentLength) && contentLength > maxBytes) {
			if (response.body) {
				cancelBodyWithoutWaiting(
					response.body,
					new DOMException("Response body size limit reached", "QuotaExceededError"),
				);
			}
			throw new Error(`upstream JSON response exceeded ${maxBytes} bytes`);
		}
	}
	const { bytes, oversized } = await readBoundedResponseBytes(response, { ...options, maxBytes });
	if (oversized) {
		throw new Error(`upstream JSON response exceeded ${maxBytes} bytes`);
	}
	assertJsonNestingDepth(bytes, options.maxDepth);
	return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

/**
 * Consume an upstream text response under strict byte and timeout bounds.
 */
export async function readBoundedResponseText(
	response: Response,
	options: BoundedBodyOptions & { rejectOversized?: boolean } = {},
): Promise<string> {
	const maxBytes = options.maxBytes ?? DEFAULT_UPSTREAM_JSON_MAX_BYTES;
	const result = await readBoundedResponseBody(response, { ...options, maxBytes });
	if (result.oversized && options.rejectOversized) {
		throw new Error(`upstream text response exceeded ${maxBytes} bytes`);
	}
	return result.text;
}

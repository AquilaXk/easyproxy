/**
 * Leaf builders for Gemini- and Ollama-shaped JSON error responses.
 * Kept separate from inbound route handlers so direct passthrough and inbound
 * modules share error formatting without introducing import cycles.
 */
import { NATIVE_MAX_RETRY_AFTER_SECONDS, nativeRetryAfter } from "./native-chat-bridge";

const GEMINI_STATUS_NAMES: Readonly<Record<number, string>> = {
  400: "INVALID_ARGUMENT",
  401: "UNAUTHENTICATED",
  403: "PERMISSION_DENIED",
  404: "NOT_FOUND",
  413: "INVALID_ARGUMENT",
  429: "RESOURCE_EXHAUSTED",
  499: "CANCELLED",
  501: "UNIMPLEMENTED",
  503: "UNAVAILABLE",
  504: "DEADLINE_EXCEEDED",
  // google.rpc.Code by HTTP mapping; 402 has no canonical code, so the closest precondition.
  402: "FAILED_PRECONDITION",
  405: "UNIMPLEMENTED",
  408: "DEADLINE_EXCEEDED",
  409: "ABORTED",
  422: "INVALID_ARGUMENT",
  500: "INTERNAL",
  502: "UNAVAILABLE",
};

export function geminiErrorBody(
  status: number,
  message: string,
): { error: { code: number; message: string; status: string } } {
  return { error: { code: status, message, status: GEMINI_STATUS_NAMES[status] ?? "INTERNAL" } };
}

/**
 * Every Gemini error response is built from scratch: content type, our own error text, and
 * optionally a reformatted Retry-After. Callers add CORS and the request-log id.
 */
export function geminiError(status: number, message: string, retryAfter?: string | null): Response {
  const headers = new Headers({ "content-type": "application/json" });
  const advice = nativeRetryAfter(retryAfter);
  if (advice !== undefined) headers.set("Retry-After", advice);
  return new Response(JSON.stringify(geminiErrorBody(status, message)), { status, headers });
}

/** Upper bound for the retry advice the Ollama surface passes on. */
export const OLLAMA_MAX_RETRY_AFTER_SECONDS = NATIVE_MAX_RETRY_AFTER_SECONDS;

/** Retry-After as an integer we format ourselves; see nativeRetryAfter. */
export const ollamaRetryAfter = nativeRetryAfter;

/**
 * Every Ollama error response is built from scratch: content type, our own error text, and
 * optionally a reformatted Retry-After. Callers add CORS and the request-log id; nothing is
 * copied from another response.
 */
export function ollamaError(status: number, message: string, retryAfter?: string | null): Response {
  const headers = new Headers({ "content-type": "application/json" });
  const advice = ollamaRetryAfter(retryAfter);
  if (advice !== undefined) headers.set("Retry-After", advice);
  return new Response(JSON.stringify({ error: message }), { status, headers });
}

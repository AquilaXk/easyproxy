/** Inject W3C traceparent onto mutable outbound header records or Headers without overriding an explicit value. */
export function injectOtlpTraceparent(headers: Record<string, string> | Headers, traceparent?: string): void {
  if (!traceparent) return;
  if (headers instanceof Headers) {
    if (!headers.has("traceparent")) headers.set("traceparent", traceparent);
    return;
  }
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase() === "traceparent") return;
  }
  headers.traceparent = traceparent;
}

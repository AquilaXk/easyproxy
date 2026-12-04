import { describe, expect, test } from "bun:test";
import {
  extractGoogleRetryAfterSeconds,
  isGoogleQuotaExhaustedText,
  isQuotaExhaustedBody,
  safeGoogleHttpErrorMessage,
  safeVertexHttpErrorMessage,
} from "../../../src/adapters/google-errors";
import { adapterFailureFromMessage, classifyError } from "../../../src/lib/errors";

describe("Google input token overflow", () => {
  for (const [label, format] of [["Vertex", safeVertexHttpErrorMessage]] as const) {
    test.each([
      "The input token count exceeds the maximum number of tokens allowed 1048576.",
      "The input token count (1,100,000) exceeds the maximum number of tokens allowed (1048576).",
      "The input token count\nexceeds the maximum number of tokens allowed 1048576.",
    ])(`${label} preserves context overflow through the adapter error envelope: %s`, detail => {
      const message = format(400, JSON.stringify({ error: { code: 400, status: "INVALID_ARGUMENT", message: detail } }));
      expect(classifyError(400, "invalid_request_error", message).code).toBe("context_length_exceeded");
      expect(adapterFailureFromMessage(message)).toMatchObject({
        httpStatus: 400, error: { type: "invalid_request_error", code: "context_length_exceeded", message },
      });
    });
  }
  test("output limits and protected statuses do not become input overflow", () => {
    const output = safeVertexHttpErrorMessage(400, "The output token count exceeds the maximum number of tokens allowed 65536.");
    expect(adapterFailureFromMessage(output).error.code).not.toBe("context_length_exceeded");
    const detail = "The input token count exceeds the maximum number of tokens allowed 1048576.";
    for (const [status, upstreamStatus, type] of [[401, "UNAUTHENTICATED", "authentication_error"],
      [403, "PERMISSION_DENIED", "permission_error"], [429, "RESOURCE_EXHAUSTED", "rate_limit_error"]] as const) {
      const message = safeVertexHttpErrorMessage(status, JSON.stringify({ error: { code: status, status: upstreamStatus, message: detail } }));
      expect(classifyError(status, type, detail).type).toBe(type);
      expect(adapterFailureFromMessage(message).error.code).not.toBe("context_length_exceeded");
    }
  });
});

describe("google error classification & quota exhaustion", () => {
  const quotaPhrases = [
    "Individual quota reached. Please try again later.",
    "Quota exceeded for model gemini-3.7-flash",
    "You have exceeded your current quota.",
    "Please enable overages in your Cloud billing console.",
    "You have exhausted your capacity for this period.",
    "Daily limit reached for this account.",
    "Weekly limit reached.",
    "RESOURCE_EXHAUSTED: quotafailure at billing account",
  ];

  for (const phrase of quotaPhrases) {
    test(`recognizes quota phrase: "${phrase}"`, () => {
      expect(isGoogleQuotaExhaustedText(phrase)).toBe(true);
      const jsonBodyWithStatus = JSON.stringify({
        error: {
          code: 429,
          status: "RESOURCE_EXHAUSTED",
          message: phrase,
        },
      });
      expect(isQuotaExhaustedBody(jsonBodyWithStatus)).toBe(true);
      expect(safeVertexHttpErrorMessage(429, jsonBodyWithStatus)).toContain("Vertex AI quota exhausted");

      // Also verify when JSON does not have an explicit status field (common in some proxies)
      const jsonBodyNoStatus = JSON.stringify({
        error: {
          code: 429,
          message: phrase,
        },
      });
      expect(isQuotaExhaustedBody(jsonBodyNoStatus)).toBe(true);
      expect(safeVertexHttpErrorMessage(429, jsonBodyNoStatus)).toContain("Vertex AI quota exhausted");

      // Also verify raw plain text payload
      expect(isQuotaExhaustedBody(phrase)).toBe(true);
      expect(safeVertexHttpErrorMessage(429, phrase)).toContain("Vertex AI quota exhausted");
    });
  }

  test("does not classify transient rate limit as hard quota exhaustion", () => {
    const transientPhrases = [
      "Rate limit exceeded. Please retry with exponential backoff.",
      "Too many requests per minute (RPM).",
      "Concurrent request limit reached, try again in a few seconds.",
      "Per-minute quota exceeded, retry later.",
      "Quota exceeded per minute (RPM).",
      // Upstream writes the header name unspaced in prose. Matching only "retry after" let
      // this fall through to the exhaustion needles and suppress a retry for a transient 429.
      "Quota exceeded; retry-after: 60",
      "RESOURCE_EXHAUSTED: quota exceeded. Retry-After: 30",
    ];

    for (const phrase of transientPhrases) {
      expect(isGoogleQuotaExhaustedText(phrase)).toBe(false);
      const jsonBody = JSON.stringify({
        error: {
          code: 429,
          status: "RESOURCE_EXHAUSTED",
          message: phrase,
        },
      });
      expect(isQuotaExhaustedBody(jsonBody)).toBe(false);
      expect(safeVertexHttpErrorMessage(429, jsonBody)).toContain("Vertex AI rate limit exceeded");
    }
  });

  test("non-RESOURCE_EXHAUSTED status is not quota exhaustion even with quota keyword", () => {
    const jsonBody = JSON.stringify({
      error: {
        code: 400,
        status: "INVALID_ARGUMENT",
        message: "quota configuration invalid",
      },
    });
    expect(isQuotaExhaustedBody(jsonBody)).toBe(false);
  });
});

describe("google location denial classification (#3467)", () => {
  const locationBody = JSON.stringify({
    error: {
      code: 400,
      status: "FAILED_PRECONDITION",
      message: "User location is not supported for the API use.",
    },
  });

  test("HTTP 400 FAILED_PRECONDITION location denial is not an invalid request", () => {
    expect(safeVertexHttpErrorMessage(400, locationBody))
      .toBe("Vertex AI location not supported: User location is not supported for the API use.");
    expect(safeVertexHttpErrorMessage(400, locationBody)).toContain("Vertex AI location not supported");
    expect(safeGoogleHttpErrorMessage("Gemini", 400, locationBody)).toContain("Gemini location not supported");
  });

  test("alternate location / region / country phrasings classify the same way", () => {
    for (const message of [
      "unsupported location for this API",
      "The region is not supported",
      "This model is not supported in your country",
    ]) {
      const body = JSON.stringify({ error: { code: 400, status: "FAILED_PRECONDITION", message } });
      expect(safeVertexHttpErrorMessage(400, body)).toContain("Vertex AI location not supported");
    }
  });

  test("a generic FAILED_PRECONDITION without location wording stays an invalid request", () => {
    const body = JSON.stringify({
      error: { code: 400, status: "FAILED_PRECONDITION", message: "Precondition check failed." },
    });
    expect(safeVertexHttpErrorMessage(400, body)).toContain("Vertex AI invalid request");
  });

  test("auth, quota and permission enums keep precedence over location wording", () => {
    const unauth = JSON.stringify({
      error: { code: 401, status: "UNAUTHENTICATED", message: "location is not supported (token expired)" },
    });
    expect(safeVertexHttpErrorMessage(401, unauth)).toContain("Vertex AI authentication failed");

    const exhausted = JSON.stringify({
      error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Rate limit hit; location not supported" },
    });
    expect(safeVertexHttpErrorMessage(429, exhausted)).toContain("Vertex AI rate limit exceeded");

    const denied = JSON.stringify({
      error: { code: 403, status: "PERMISSION_DENIED", message: "location is not supported for this project" },
    });
    expect(safeVertexHttpErrorMessage(403, denied)).toContain("Vertex AI access denied (PERMISSION_DENIED)");
  });

  test("preserves an explicit permission enum through downstream error classification", () => {
    const body = JSON.stringify({
      error: {
        code: 400,
        status: "PERMISSION_DENIED",
        message: "User location is not supported for this project",
      },
    });
    const message = safeVertexHttpErrorMessage(400, body);

    expect(message).toBe(
      "Vertex AI access denied (PERMISSION_DENIED): User location is not supported for this project",
    );
    expect(classifyError(400, "upstream_error", message)).toMatchObject({
      type: "permission_error",
      code: "permission_denied",
    });
  });

  test("server statuses and explicit non-location enums do not infer a location reason", () => {
    const message = "User location is not supported for the API use.";
    expect(safeVertexHttpErrorMessage(400, `PERMISSION_DENIED: ${message}`))
      .toBe(`Vertex AI access denied: PERMISSION_DENIED: ${message}`);
    for (const status of [500, 502, 503, 504]) {
      const body = JSON.stringify({ error: { code: status, status: "FAILED_PRECONDITION", message } });
      expect(safeVertexHttpErrorMessage(status, body)).toBe(
        `Vertex AI ${status === 503 ? "server overloaded" : "upstream error"}: ${message}`,
      );
    }
    for (const [status, prefix] of [
      ["PERMISSION_DENIED", "access denied (PERMISSION_DENIED)"],
      ["INVALID_ARGUMENT", "invalid request"],
      ["UNAVAILABLE", "server overloaded"],
    ]) {
      const body = JSON.stringify({ error: { code: 400, status, message } });
      expect(safeVertexHttpErrorMessage(400, body)).toBe(`Vertex AI ${prefix}: ${message}`);
    }
  });

  test("extractGoogleRetryAfterSeconds parses RetryInfo.retryDelay and ErrorInfo.metadata.quotaResetDelay", () => {
    expect(extractGoogleRetryAfterSeconds(JSON.stringify({
      error: {
        code: 429,
        details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "42.5s" }],
      },
    }))).toBe("43");
    expect(extractGoogleRetryAfterSeconds(JSON.stringify({
      error: {
        code: 429,
        details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", metadata: { quotaResetDelay: "180s" } }],
      },
    }))).toBe("180");
    expect(extractGoogleRetryAfterSeconds("{}")).toBeUndefined();
  });
});


describe("structured Google error reasons", () => {
  const ERROR_INFO = "type.googleapis.com/google.rpc.ErrorInfo";
  const body = (reason: string, message: string, extra: Record<string, unknown> = {}) => JSON.stringify({ error: {
    code: 429, status: "RESOURCE_EXHAUSTED", message, details: [{ "@type": ERROR_INFO, reason, ...extra }],
  } });

  test("QUOTA_EXHAUSTED and INSUFFICIENT_G1_CREDITS_BALANCE are exhaustion whatever the prose says", () => {
    for (const reason of ["QUOTA_EXHAUSTED", "INSUFFICIENT_G1_CREDITS_BALANCE"]) {
      expect(isQuotaExhaustedBody(body(reason, "Too many requests"))).toBe(true);
      expect(safeGoogleHttpErrorMessage("Vertex AI", 429, body(reason, "slow down"))).toStartWith("Vertex AI quota exhausted:");
    }
  });

  test("RATE_LIMIT_EXCEEDED with daily-quota prose is still decided by the prose", () => {
    const daily = body("RATE_LIMIT_EXCEEDED", "Daily limit reached for this project");
    expect(isQuotaExhaustedBody(daily)).toBe(true);
    expect(safeGoogleHttpErrorMessage("Vertex AI", 429, daily)).toStartWith("Vertex AI quota exhausted:");
  });

  test("a Go-style quotaResetDelay reaches Retry-After in seconds", () => {
    expect(extractGoogleRetryAfterSeconds(body("QUOTA_EXHAUSTED", "x", { metadata: { quotaResetDelay: "1h2m3s" } }))).toBe("3723");
    expect(extractGoogleRetryAfterSeconds(body("QUOTA_EXHAUSTED", "x", { metadata: { quotaResetDelay: "0.2s" } }))).toBe("1");
  });
});

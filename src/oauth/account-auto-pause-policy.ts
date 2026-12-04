import type { AccountPauseEvidence, AccountPauseReason } from "../types/account-auto-pause";
import { readBoundedResponseBody } from "../lib/bounded-body";
import { sanitizeUpstreamErrorText } from "../adapters/upstream-http-error";

/** Only whole, account-scoped messages are authority; model/resource policy errors are not. */
export function classifyPermanentAccountRefusal(status: number, payload: unknown): AccountPauseReason | undefined {
  if (status !== 401 && status !== 403 || !payload || typeof payload !== "object" || Array.isArray(payload)) return;
  const error = (payload as { error?: unknown }).error;
  if (!error || typeof error !== "object" || Array.isArray(error)) return;
  const { type: rawType, code, message, status: googleStatus } = error as Record<string, unknown>;
  const google = googleStatus === "PERMISSION_DENIED" || googleStatus === "UNAUTHENTICATED";
  const type = rawType ?? (googleStatus === "PERMISSION_DENIED" ? "permission_error" : googleStatus === "UNAUTHENTICATED" ? "authentication_error" : undefined);
  if (typeof message !== "string" || !["permission_error", "authentication_error", "invalid_request_error"].includes(String(type))) return;
  if (code != null && !(google && code === status) && !["permission_error", "permission_denied", "subscription_inactive", "subscription_expired", "subscription_required", "plan_downgraded"].includes(String(code))) return;
  const text = message.trim();
  if (/^OAuth authentication is (?:currently )?not allowed for this organi[sz]ation[.!]?$/i.test(text)) return "oauth_organization_disabled";
  if (/^(?:Your |The )?(?:Claude |ChatGPT )?subscription (?:has expired|is expired)[.!]?$/i.test(text)) return "subscription_expired";
  if (/^(?:(?:Your |The )?(?:Claude |ChatGPT )?subscription is inactive|Your account does not have an active subscription)[.!]?$/i.test(text)) return "subscription_inactive";
  if (/^Your (?:account|plan) (?:has been |was )?downgraded to (?:the )?free(?: plan)? (?:and |with )?(?:has )?(?:no|without) (?:remaining )?credits[.!]?$/i.test(text)) return "plan_downgraded";
  if (type === "permission_error" && /^Your account (?:does not have access to Claude Code|is (?:disabled|suspended)|is not permitted to use (?:the |this )?API)[.!]?$/i.test(text)) return "account_permission_denied";
}

export interface PermanentAccountRefusalEvidence extends AccountPauseEvidence {
  reason: AccountPauseReason;
}

/** Preserve line breaks for the first redaction pass, then redact again before capping. */
export function pauseEvidenceMessage(raw: string): string {
  const redacted = sanitizeUpstreamErrorText(raw);
  const normalized = redacted.replace(/\s+/g, " ").trim();
  return sanitizeUpstreamErrorText(normalized).slice(0, 300);
}

export async function permanentAccountRefusalEvidence(
  response: Response, signal?: AbortSignal,
): Promise<PermanentAccountRefusalEvidence | undefined> {
  if (response.status !== 401 && response.status !== 403) return;
  try {
    const body = await readBoundedResponseBody(response.clone(), { signal, fatalUtf8: true,
      maxBytes: 16_384, totalTimeoutMs: 250, inactivityTimeoutMs: 250 });
    if (!body.displaySafe || body.truncated) return;
    const payload: unknown = JSON.parse(body.text);
    const reason = classifyPermanentAccountRefusal(response.status, payload);
    if (!reason) return;
    const raw = (payload as { error?: { message?: unknown } }).error?.message;
    const message = typeof raw === "string" ? pauseEvidenceMessage(raw) : "";
    return { reason, statusCode: response.status, ...(message ? { message } : {}) };
  } catch { return; }
}

export async function permanentAccountRefusal(response: Response, signal?: AbortSignal): Promise<AccountPauseReason | undefined> {
  return (await permanentAccountRefusalEvidence(response, signal))?.reason;
}

type Streak = { incarnation: string; count: number; tail: Promise<unknown>; paused: boolean };
/** Process-local streaks, serialized in response-arrival order, including asynchronous reads/writes. */
export class AccountRefusalStreaks {
  private readonly accounts = new Map<string, Streak>();
  observe(key: string, incarnation: string, threshold: number, verdict: Promise<PermanentAccountRefusalEvidence | undefined>, success: boolean,
    current: () => boolean, pause: (refusal: PermanentAccountRefusalEvidence) => Promise<boolean>): Promise<boolean> {
    if (!current()) return Promise.resolve(false);
    let streak = this.accounts.get(key);
    if (!streak || streak.incarnation !== incarnation) {
      // Capacity refusal forgets no live streak and never pauses on incomplete evidence.
      if (!streak && this.accounts.size >= 2048) return Promise.resolve(false);
      streak = { incarnation, count: 0, tail: Promise.resolve(), paused: false };
      this.accounts.set(key, streak);
    }
    const owned = streak;
    const result = owned.tail.catch(() => undefined).then(async () => {
      const refusal = await verdict;
      if (this.accounts.get(key) !== owned || owned.paused || !current()) return false;
      if (success) { owned.count = 0; return false; }
      if (!refusal) return false;
      owned.count = Math.min(owned.count + 1, threshold);
      if (owned.count < threshold) return false;
      owned.paused = await pause(refusal);
      return owned.paused;
    });
    owned.tail = result;
    return result;
  }
}

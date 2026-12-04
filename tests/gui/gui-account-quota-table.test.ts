import { describe, expect, test } from "bun:test";
import { buildQuotaTable, formatCountdown, planDisplayName, type QuotaTableAccount } from "../../gui/src/provider-workspace/account-quota-table";

const NOW = Date.parse("2026-11-13T12:00:00Z");
const HOUR = 3_600_000;

function account(id: string, overrides: Partial<QuotaTableAccount> = {}, quota: QuotaTableAccount["quota"] = {}): QuotaTableAccount {
  return { id, label: id, plan: "plus", active: false, paused: false, quota, ...overrides };
}

/** A subscription quota whose weekly window resets `hours` from NOW with `percent` used. */
const weekly = (percent: number, hours: number): QuotaTableAccount["quota"] =>
  ({ weeklyPercent: percent, weeklyResetAt: NOW + hours * HOUR });

describe("account quota table", () => {
  test("Codex and Anthropic five-hour and weekly fields form the scarce subscription pool", () => {
    const table = buildQuotaTable([{
      id: "c", label: "c", plan: "plus", active: true, paused: false,
      quota: { fiveHourPercent: 64, fiveHourResetAt: (NOW + HOUR) / 1000, weeklyPercent: 12, weeklyResetAt: NOW + 72 * HOUR },
    }], NOW);
    expect(table.pools.map(pool => [pool.key, pool.scarce])).toEqual([["subscription", true]]);
    expect(table.rows[0]!.cells.subscription).toEqual({
      fiveHour: { remaining: 36, resetAt: NOW + HOUR },
      weekly: { remaining: 88, resetAt: NOW + 72 * HOUR },
    });
  });

  test("custom windows never become a pool column", () => {
    const table = buildQuotaTable([account("a", {}, { customWindows: [{ label: "gemini-3-pro · free", percent: 50, resetAt: NOW + HOUR }] })], NOW);
    expect(table.pools).toEqual([]);
    expect(table.rows[0]!.cells).toEqual({});
  });

  test("under reset-first the scarce pool's next account resets soonest among usable accounts with headroom", () => {
    const accounts = [
      account("late", {}, weekly(10, 90)),
      account("soon", {}, weekly(10, 20)),
      account("empty", {}, weekly(100, 5)),
      account("paused", { paused: true }, weekly(0, 2)),
      account("limited", { health: { status: "cooldown", reason: "rate_limit" } }, weekly(0, 3)),
    ];
    const marked = (strategy?: string) => buildQuotaTable(accounts, NOW, strategy).rows
      .filter(row => row.next.length > 0).map(row => [row.account.id, row.next]);
    expect(marked("reset-first")).toEqual([["soon", ["subscription"]]]);
    // Any other or unknown strategy picks differently, so the table names no account.
    expect(marked("quota")).toEqual([]);
    expect(marked()).toEqual([]);
  });

  test("flags distinguish missing quota from a failed refresh with cached quota", () => {
    const flags = buildQuotaTable([
      account("p", { paused: true, needsReauth: true }),
      account("r", { needsReauth: true }),
      account("q", { health: { status: "cooldown", reason: "quota" } }),
      account("u", { quotaUnavailable: true, quota: null }),
      account("w", { quotaUnavailable: true }, weekly(20, 1)),
      account("h"),
    ], NOW).rows.map(row => [row.account.id, row.flag]);
    expect(flags).toEqual([
      ["p", "paused"], ["r", "reauth"], ["q", "quotaLimited"], ["u", "stale"], ["w", "warning"], ["h", "ok"],
    ]);
  });

  test("plan names come from the upstream tier field; missing tier stays unknown", () => {
    expect(planDisplayName("pro")).toBe("Pro");
    expect(planDisplayName("free")).toBe("Free");
    expect(planDisplayName("g1-ultra-tier")).toBe("g1-ultra-tier");
    expect(planDisplayName("max_5x", "Max 5x")).toBe("Max 5x");
    expect(planDisplayName(null)).toBeNull();
    expect(planDisplayName("  ")).toBeNull();
  });

  test("a reset already in the past shows no countdown", () => {
    const table = buildQuotaTable([account("a", {}, { weeklyPercent: 10, weeklyResetAt: NOW - HOUR })], NOW);
    expect(table.rows[0]!.cells.subscription?.weekly).toEqual({ remaining: 90 });
  });

  test("countdown text", () => {
    expect(formatCountdown(NOW + 30_000, NOW)).toBe("<1m");
    expect(formatCountdown(NOW + 45 * 60_000, NOW)).toBe("45m");
    expect(formatCountdown(NOW + 3 * HOUR + 12 * 60_000, NOW)).toBe("3h 12m");
    expect(formatCountdown(NOW + 53 * HOUR, NOW)).toBe("2d 5h");
  });

  test("an account refused upstream reads as banned before paused, and a refused token as reauth", () => {
    const table = buildQuotaTable([
      account("banned", { paused: true, banned: { message: "ToS", pausedAt: NOW, statusCode: 403 } }, weekly(10, 1)),
      account("paused", { paused: true }),
      account("reauth", { needsReauth: true }),
    ], NOW);
    expect(table.rows.map(row => row.flag)).toEqual(["banned", "paused", "reauth"]);
  });
});

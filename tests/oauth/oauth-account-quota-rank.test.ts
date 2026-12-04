import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  rankAccountsByHeadroom,
  rankAccountsByResetFirst,
} from "../../src/oauth/account-quota-rank";
import {
  clearPoolRotationState,
} from "../../src/oauth/pool-kernel";
import {
  clearGenericFailoverHealth,
  preferredInitialAccount,
  rotateGenericOAuthAccountOn429,
} from "../../src/oauth/generic-account-failover";
import {
  clearAccountQuotaCache,
  setCachedProviderAccountQuotaForTests,
} from "../../src/providers/quota";
import { accountQuotaCache } from "../../src/providers/quota/account-cache";
import {
  clearKiroAccountUsageState,
  commitKiroAccountUsageState,
} from "../../src/providers/kiro-usage";
import { kiroEvidenceIdentity } from "../../src/providers/kiro-account-state-disk";
import type { ProviderAccount } from "../../src/oauth/types";
import {
  getAccountSet,
  saveCredential,
  setActiveAccount,
} from "../../src/oauth/store";
import type { EpxConfig, EpxProviderConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const originalHome = process.env.EASYPROXY_HOME;
let home: string;

beforeEach(() => {
  clearPoolRotationState();
  home = mkdtempSync(join(tmpdir(), "epx-quota-rank-"));
  process.env.EASYPROXY_HOME = home;
  clearGenericFailoverHealth();
});

afterEach(() => {
  clearPoolRotationState();
  clearGenericFailoverHealth();
  clearAccountQuotaCache("xai");
  clearAccountQuotaCache("kiro");
  clearKiroAccountUsageState();
  if (originalHome === undefined) delete process.env.EASYPROXY_HOME;
  else process.env.EASYPROXY_HOME = originalHome;
  removeTreeWithRetry(home);
});

const PROVIDER = {
  adapter: "openai-chat",
  authMode: "oauth",
} as unknown as EpxProviderConfig;

describe("reset-first weekly prioritization", () => {
  test("prefers account whose weekly allowance resets earliest, even with less headroom", () => {
    const now = Date.now();
    setCachedProviderAccountQuotaForTests("xai", "a", {
      updatedAt: now,
      customWindows: [
        { label: "Gem", percent: 45, resetAt: now + 2 * 3600_000 },
        { label: "Gem (Weekly)", percent: 99, resetAt: now + 2 * 86400_000 },
      ],
    });
    setCachedProviderAccountQuotaForTests("xai", "b", {
      updatedAt: now,
      customWindows: [
        { label: "Gem", percent: 0, resetAt: now + 5 * 3600_000 },
        { label: "Gem (Weekly)", percent: 5, resetAt: now + 7 * 86400_000 },
      ],
    });
    expect(rankAccountsByHeadroom("xai", ["a", "b"])[0]).toBe("b");
    expect(rankAccountsByResetFirst("xai", ["b", "a"], now)[0]).toBe("a");
  });

  async function seedResetFirstPair(now: number): Promise<string[]> {
    for (const accountId of ["acct-soon", "acct-later"]) {
      await saveCredential("xai", {
        access: "access-" + accountId,
        refresh: "refresh-" + accountId,
        expires: now + 3_600_000,
        accountId,
      } as never);
    }
    const ids = getAccountSet("xai")?.accounts.map(a => a.id) ?? [];
    expect(ids.length).toBe(2);
    setCachedProviderAccountQuotaForTests("xai", ids[0]!, {
      updatedAt: now,
      customWindows: [
        { label: "Gem", percent: 20 },
        { label: "Gem (Weekly)", percent: 80, resetAt: now + 2 * 86400_000 },
      ],
    });
    setCachedProviderAccountQuotaForTests("xai", ids[1]!, {
      updatedAt: now,
      customWindows: [
        { label: "Gem", percent: 0 },
        { label: "Gem (Weekly)", percent: 10, resetAt: now + 7 * 86400_000 },
      ],
    });
    return ids;
  }

  function resetFirstConfig(kernel: boolean): EpxConfig {
    return {
      providers: {
        "xai": {
          ...PROVIDER,
          oauthAccountFailover: { enabled: true, strategy: "reset-first" },
        },
      },
      oauthAccountFailover: { enabled: true },
      pool: { kernel },
    } as unknown as EpxConfig;
  }

  test("preferredInitialAccount selects soonest reset and sticks until failure", async () => {
    const now = Date.now();
    const ids = await seedResetFirstPair(now);
    const cfg = resetFirstConfig(true);
    await setActiveAccount("xai", ids[1]!);
    expect(preferredInitialAccount(cfg, "xai", now)).toBe(ids[0]);
    await setActiveAccount("xai", ids[0]!);
    expect(preferredInitialAccount(cfg, "xai", now)).toBeNull();
    expect(rotateGenericOAuthAccountOn429(cfg, "xai", ids[0]!, null, now)).toBe(ids[1]);
  });

  test("a stored reset-first is inert while pool.kernel is off", async () => {
    const now = Date.now();
    const ids = await seedResetFirstPair(now);
    // The healthy active account keeps the request on the quota path; reset-first would move it.
    await setActiveAccount("xai", ids[1]!);
    expect(preferredInitialAccount(resetFirstConfig(false), "xai", now)).toBeNull();
  });

  test("preserves ring order for exhausted tail candidates across headroom and reset-first (both < 2 and >= 2 healthy)", () => {
    const now = Date.now();
    // Two exhausted accounts with different negative/zero headrooms: e-deep (-20) then e-zero (0).
    setCachedProviderAccountQuotaForTests("xai", "e-deep", {
      updatedAt: now,
      customWindows: [
        { label: "Gem", percent: 120, resetAt: now + 3_600_000 },
        { label: "Gem (Weekly)", percent: 120, resetAt: now + 86_400_000 },
      ],
    });
    setCachedProviderAccountQuotaForTests("xai", "e-zero", {
      updatedAt: now,
      customWindows: [
        { label: "Gem", percent: 100, resetAt: now + 3_600_000 },
        { label: "Gem (Weekly)", percent: 100, resetAt: now + 86_400_000 },
      ],
    });
    setCachedProviderAccountQuotaForTests("xai", "h-soon", {
      updatedAt: now,
      customWindows: [
        { label: "Gem", percent: 10, resetAt: now + 3_600_000 },
        { label: "Gem (Weekly)", percent: 50, resetAt: now + 2 * 86_400_000 },
      ],
    });
    setCachedProviderAccountQuotaForTests("xai", "h-later", {
      updatedAt: now,
      customWindows: [
        { label: "Gem", percent: 5, resetAt: now + 3_600_000 },
        { label: "Gem (Weekly)", percent: 10, resetAt: now + 7 * 86_400_000 },
      ],
    });

    // Ring order of exhausted entries ("e-deep" before "e-zero") must hold identically across all three paths.
    expect(
      rankAccountsByHeadroom("xai", ["e-deep", "h-soon", "e-zero", "h-later"], undefined, now),
    ).toEqual(["h-later", "h-soon", "e-deep", "e-zero"]);
    expect(
      rankAccountsByResetFirst("xai", ["e-deep", "h-soon", "e-zero"], now),
    ).toEqual(["h-soon", "e-deep", "e-zero"]);
    expect(
      rankAccountsByResetFirst("xai", ["e-deep", "h-later", "e-zero", "h-soon"], now),
    ).toEqual(["h-soon", "h-later", "e-deep", "e-zero"]);
    expect(
      rankAccountsByResetFirst("xai", ["e-deep", "u-1", "e-zero", "h-soon", "u-2"], now),
    ).toEqual(["h-soon", "u-1", "u-2", "e-deep", "e-zero"]);
    expect(
      rankAccountsByResetFirst("xai", ["e-deep", "u-1", "e-zero"], now),
    ).toEqual(["u-1", "e-deep", "e-zero"]);

    // Kiro exhausted accounts with differing remaining percentages (0% vs 95%) also keep ring order in exhausted tail,
    // while an explicit non-exhausted overage account at 100% stays ahead of unmeasured and exhausted accounts.
    const kiroAccount = (id: string): ProviderAccount => ({
      id,
      credential: { access: `acc-${id}`, refresh: `ref-${id}`, expires: now + 3_600_000 },
    });
    const kiroRoster = new Map<string, ProviderAccount>([
      ["k-exh-100", kiroAccount("k-exh-100")],
      ["k-exh-5", kiroAccount("k-exh-5")],
      ["k-ok-1", kiroAccount("k-ok-1")],
      ["k-ok-2", kiroAccount("k-ok-2")],
      ["k-overage", kiroAccount("k-overage")],
      ["k-unknown", kiroAccount("k-unknown")],
    ]);
    const seedKiro = (id: string, monthlyPercent: number, exhausted: boolean) => {
      const acct = kiroRoster.get(id)!;
      const identity = kiroEvidenceIdentity(acct);
      setCachedProviderAccountQuotaForTests("kiro", id, { monthlyPercent, updatedAt: Date.now() });
      accountQuotaCache.get(`kiro\u0000${id}`)!.identity = identity;
      commitKiroAccountUsageState(`kiro\u0000${id}`, { exhausted }, identity);
    };
    seedKiro("k-exh-100", 100, true);
    seedKiro("k-exh-5", 5, true);
    seedKiro("k-ok-1", 30, false);
    seedKiro("k-ok-2", 10, false);
    seedKiro("k-overage", 100, false);
    // Capture evaluation clock after commitKiroAccountUsageState so observedAt <= kiroEvalNow under load.
    const kiroEvalNow = Date.now();

    expect(
      rankAccountsByHeadroom("kiro", ["k-exh-100", "k-ok-1", "k-exh-5", "k-ok-2"], kiroRoster, kiroEvalNow),
    ).toEqual(["k-ok-2", "k-ok-1", "k-exh-100", "k-exh-5"]);
    expect(
      rankAccountsByResetFirst("kiro", ["k-exh-100", "k-ok-1", "k-exh-5", "k-ok-2"], kiroEvalNow, kiroRoster),
    ).toEqual(["k-ok-2", "k-ok-1", "k-exh-100", "k-exh-5"]);
    expect(
      rankAccountsByResetFirst("kiro", ["k-exh-100", "k-unknown", "k-exh-5", "k-overage"], kiroEvalNow, kiroRoster),
    ).toEqual(["k-overage", "k-unknown", "k-exh-100", "k-exh-5"]);
  });
});

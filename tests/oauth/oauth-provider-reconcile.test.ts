import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getConfigPath,
  loadConfig,
  saveConfig,
  setPersistedConfigMutationBeforeCommitForTests,
} from "../../src/config";
import { OAUTH_PROVIDERS, reconcileOAuthProviders } from "../../src/oauth";
import { routeModel } from "../../src/router";
import { CURSOR_NO_VISION_MODELS, CURSOR_STATIC_MODELS, cursorModelIds } from "../../src/adapters/cursor/discovery";
import { modelInList } from "../../src/types";
import type { EpxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const originalHome = process.env.EASYPROXY_HOME;
const homes: string[] = [];

afterEach(() => {
  setPersistedConfigMutationBeforeCommitForTests(null);
  if (originalHome === undefined) delete process.env.EASYPROXY_HOME;
  else process.env.EASYPROXY_HOME = originalHome;
  for (const home of homes.splice(0)) removeTreeWithRetry(home);
});

describe("OAuth provider reconciliation", () => {
  test("heals a stale Cursor all-models noVisionModels stamp down to the curated list", () => {
    const home = mkdtempSync(join(tmpdir(), "epx-cursor-novision-reconcile-"));
    homes.push(home);
    process.env.EASYPROXY_HOME = home;
    const preset = OAUTH_PROVIDERS.cursor.providerConfig;
    const stale = cursorModelIds(CURSOR_STATIC_MODELS);
    expect(stale.length).toBeGreaterThan((preset.noVisionModels ?? []).length);
    const config = {
      port: 10100,
      defaultProvider: "cursor",
      providers: {
        cursor: {
          ...structuredClone(preset),
          authMode: "oauth",
          noVisionModels: [...stale],
        },
      },
    } satisfies EpxConfig;
    saveConfig(config);

    expect(reconcileOAuthProviders(config)).toBe(true);
    expect(config.providers.cursor.noVisionModels).toEqual(preset.noVisionModels);
    expect(config.providers.cursor.noVisionModels).toEqual([...CURSOR_NO_VISION_MODELS]);
    expect(config.providers.cursor.noVisionModels).not.toContain("grok-4.5");
    expect(config.providers.cursor.noVisionModels).toContain("auto");
    expect(modelInList(config.providers.cursor.noVisionModels, "composer-2.5")).toBe(true);
    expect(reconcileOAuthProviders(config)).toBe(false);
  });

  // RED on dev (#3524): dev mutates the live object then calls saveConfig(config), so the
  // startup snapshot overwrites whatever an operator wrote after loadConfig() returned.
  test("rebases startup reconciliation over a concurrent provider edit", () => {
    const home = mkdtempSync(join(tmpdir(), "epx-oauth-reconcile-race-"));
    homes.push(home);
    process.env.EASYPROXY_HOME = home;
    const preset = OAUTH_PROVIDERS.cursor.providerConfig;
    const config = {
      port: 10100,
      defaultProvider: "cursor",
      providers: {
        cursor: {
          ...structuredClone(preset),
          authMode: "oauth",
          noVisionModels: cursorModelIds(CURSOR_STATIC_MODELS),
        },
      },
    } satisfies EpxConfig;
    saveConfig(config);
    setPersistedConfigMutationBeforeCommitForTests(() => {
      const concurrent = loadConfig();
      concurrent.providers.cursor.note = "concurrent-operator-edit";
      writeFileSync(getConfigPath(), JSON.stringify(concurrent, null, 2) + "\n");
    });

    expect(reconcileOAuthProviders(config)).toBe(true);

    expect(config.providers.cursor.noVisionModels).toEqual(preset.noVisionModels);
    expect(config.providers.cursor.note).toBe("concurrent-operator-edit");
    const persisted = loadConfig();
    expect(persisted.providers.cursor.noVisionModels).toEqual(preset.noVisionModels);
    expect(persisted.providers.cursor.note).toBe("concurrent-operator-edit");
  });

  // #3524 threw here, on a call site startServer() does not guard. Reconciliation is a
  // best-effort startup refresh: an unwritable config must degrade, never kill boot.
  test("a config removed between load and reconcile warns and degrades to an in-memory apply", () => {
    const home = mkdtempSync(join(tmpdir(), "epx-oauth-reconcile-unavailable-"));
    homes.push(home);
    process.env.EASYPROXY_HOME = home;
    const preset = OAUTH_PROVIDERS.cursor.providerConfig;
    const config = {
      port: 10100,
      defaultProvider: "cursor",
      providers: {
        cursor: {
          ...structuredClone(preset),
          authMode: "oauth",
          noVisionModels: cursorModelIds(CURSOR_STATIC_MODELS),
        },
      },
    } satisfies EpxConfig;
    saveConfig(config);
    rmSync(getConfigPath());
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      let changed: boolean | undefined;
      expect(() => { changed = reconcileOAuthProviders(config); }).not.toThrow();
      expect(changed).toBe(true);
      // The running process still gets a correct catalog even though nothing was written.
      expect(config.providers.cursor.noVisionModels).toEqual(preset.noVisionModels);
      expect(warn.mock.calls.some(([first]) => typeof first === "string"
        && first.includes("OAuth provider reconciliation could not be persisted (missing)"))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  test("a malformed config degrades without writing and without throwing", () => {
    const home = mkdtempSync(join(tmpdir(), "epx-oauth-reconcile-invalid-"));
    homes.push(home);
    process.env.EASYPROXY_HOME = home;
    const preset = OAUTH_PROVIDERS.cursor.providerConfig;
    const config = {
      port: 10100,
      defaultProvider: "cursor",
      providers: {
        cursor: {
          ...structuredClone(preset),
          authMode: "oauth",
          noVisionModels: cursorModelIds(CURSOR_STATIC_MODELS),
        },
      },
    } satisfies EpxConfig;
    saveConfig(config);
    writeFileSync(getConfigPath(), "{ this is not json");
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(reconcileOAuthProviders(config)).toBe(true);
      expect(config.providers.cursor.noVisionModels).toEqual(preset.noVisionModels);
      expect(warn.mock.calls.some(([first]) => typeof first === "string"
        && first.includes("OAuth provider reconciliation could not be persisted"))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  test("a fresh install with nothing to reconcile neither writes nor warns", () => {
    const home = mkdtempSync(join(tmpdir(), "epx-oauth-reconcile-fresh-"));
    homes.push(home);
    process.env.EASYPROXY_HOME = home;
    const config = {
      port: 10100,
      defaultProvider: "cursor",
      providers: { cursor: { ...structuredClone(OAUTH_PROVIDERS.cursor.providerConfig), authMode: "oauth" } },
    } satisfies EpxConfig;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      // No config.json on disk at all: an unchanged projection must short-circuit before
      // persistence is ever consulted, so "missing" never becomes a startup warning.
      expect(reconcileOAuthProviders(config)).toBe(false);
      expect(warn.mock.calls.some(([first]) => typeof first === "string"
        && first.includes("OAuth provider reconciliation"))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  test("persist=false adopts the projection in memory and leaves the file untouched", () => {
    const home = mkdtempSync(join(tmpdir(), "epx-oauth-reconcile-no-persist-"));
    homes.push(home);
    process.env.EASYPROXY_HOME = home;
    const preset = OAUTH_PROVIDERS.cursor.providerConfig;
    const config = {
      port: 10100,
      defaultProvider: "cursor",
      providers: {
        cursor: {
          ...structuredClone(preset),
          authMode: "oauth",
          noVisionModels: cursorModelIds(CURSOR_STATIC_MODELS),
        },
      },
    } satisfies EpxConfig;
    saveConfig(config);
    const before = Bun.file(getConfigPath());
    const beforeBytes = before.size;

    expect(reconcileOAuthProviders(config, false)).toBe(true);
    expect(config.providers.cursor.noVisionModels).toEqual(preset.noVisionModels);
    expect(Bun.file(getConfigPath()).size).toBe(beforeBytes);
  });

  test("an untouched provider row keeps its live object identity across reconciliation", () => {
    const home = mkdtempSync(join(tmpdir(), "epx-oauth-reconcile-identity-"));
    homes.push(home);
    process.env.EASYPROXY_HOME = home;
    const preset = OAUTH_PROVIDERS.cursor.providerConfig;
    const config = {
      port: 10100,
      defaultProvider: "cursor",
      providers: {
        cursor: {
          ...structuredClone(preset),
          authMode: "oauth",
          noVisionModels: cursorModelIds(CURSOR_STATIC_MODELS),
        },
        untouched: {
          adapter: "openai",
          baseUrl: "http://127.0.0.1:9999/v1",
          allowPrivateNetwork: true,
          models: ["local-live"],
        },
      },
    } satisfies EpxConfig;
    saveConfig(config);
    const liveUntouched = config.providers.untouched;

    expect(reconcileOAuthProviders(config)).toBe(true);
    // A wholesale clear-and-reassign would silently detach every reference a caller still
    // holds; only the rows the projection actually changed may be replaced.
    expect(config.providers.untouched).toBe(liveUntouched);
  });
  test("preserves an explicit requiresReasoningPlaceholderModels opt-out on OAuth providers", () => {
    // No OAuth preset seeds the new field, so reconcile must never delete an
    // explicit `[]` opt-out on startup (chatgpt-codex-connector P2 on #1205).
    const config = {
      port: 10100,
      defaultProvider: "kimi",
      providers: {
        kimi: {
          ...structuredClone(OAUTH_PROVIDERS.kimi.providerConfig),
          requiresReasoningPlaceholderModels: [],
        },
      },
    } satisfies EpxConfig;

    reconcileOAuthProviders(config, false);
    expect(config.providers.kimi.requiresReasoningPlaceholderModels).toEqual([]);
  });

  test("preserves an operator output budget that no OAuth preset declares", () => {
    // The devin preset declares neither output field, so the delete branch was
    // the only branch either of them ever took: a hand-edited budget was gone
    // before the next startup finished, leaving the adapter's own fallback as
    // the only reachable cap (#5190). Input limits are operator-owned too (#7092).
    const preset = OAUTH_PROVIDERS.devin.providerConfig;
    expect(preset.defaultMaxOutputTokens).toBeUndefined();
    expect(preset.modelMaxOutputTokens).toBeUndefined();
    const config = {
      port: 10100,
      defaultProvider: "devin",
      providers: {
        devin: {
          ...structuredClone(preset),
          defaultMaxOutputTokens: 64_000,
          modelMaxOutputTokens: { "swe-2": 32_000 },
          modelContextWindows: { "swe-2": 1 },
        },
      },
    } satisfies EpxConfig;

    reconcileOAuthProviders(config, false);

    expect(config.providers.devin.defaultMaxOutputTokens).toBe(64_000);
    expect(config.providers.devin.modelMaxOutputTokens).toEqual({ "swe-2": 32_000 });
    expect(config.providers.devin.modelContextWindows).toMatchObject({ "swe-2": 1 });

    // Later operator edits remain authoritative through another reconciliation.
    config.providers.devin.defaultMaxOutputTokens = 1;
    reconcileOAuthProviders(config, false);
    expect(config.providers.devin.defaultMaxOutputTokens).toBe(1);
    expect(OAUTH_PROVIDERS.anthropic.providerConfig.defaultMaxOutputTokens).toBeGreaterThan(0);
  });

  test("refreshes Grok 4.6 levels while runtime fills the default without overwriting user intent", () => {
    const home = mkdtempSync(join(tmpdir(), "epx-grok-46-reconcile-"));
    homes.push(home);
    process.env.EASYPROXY_HOME = home;
    const staleXai = structuredClone(OAUTH_PROVIDERS.xai.providerConfig);
    staleXai.modelReasoningEfforts = {
      "grok-4.6": ["low", "medium", "high"],
      "grok-4.5": ["low", "medium", "high"],
    };
    delete staleXai.modelDefaultReasoningEfforts;
    const config = {
      port: 10100,
      defaultProvider: "xai",
      providers: {
        xai: {
          ...staleXai,
          note: "user-owned-note",
        },
      },
    } satisfies EpxConfig;
    saveConfig(config);

    expect(reconcileOAuthProviders(config)).toBe(true);
    expect(config.providers.xai.modelReasoningEfforts?.["grok-4.6"])
      .toEqual(["low", "medium", "high", "xhigh"]);
    expect(config.providers.xai.modelDefaultReasoningEfforts).toBeUndefined();
    expect(routeModel(config, "xai/grok-4.6").provider.modelDefaultReasoningEfforts?.["grok-4.6"])
      .toBe("high");
    expect(config.providers.xai.note).toBe("user-owned-note");
    expect(reconcileOAuthProviders(config)).toBe(false);

    config.providers.xai.modelDefaultReasoningEfforts = { "grok-4.6": "medium" };
    expect(reconcileOAuthProviders(config)).toBe(false);
    expect(routeModel(config, "xai/grok-4.6").provider.modelDefaultReasoningEfforts?.["grok-4.6"])
      .toBe("medium");
  });
});

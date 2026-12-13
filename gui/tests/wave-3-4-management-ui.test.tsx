import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import GatewayGuardrailsPanel from "../src/components/GatewayGuardrailsPanel";
import { ApiKeyBudgetCard, type ApiKeyBudgetPatch } from "../src/components/apikeys-workspace/ApiKeyBudgetCard";
import EcosystemSyncPage from "../src/pages/integrations/EcosystemSyncPage";
import { isApiKeyBudgetFields } from "../src/pages/api-keys-utils";
import {
  COMBO_STRATEGIES,
  draftEquals,
  parseComboList,
  toPutBody,
} from "../src/combo-workspace-data";
import { LanguageProvider } from "../src/i18n/provider";
import { uxT } from "../src/i18n/ux-overhaul-copy";

const GLOBALS = ["document", "window", "navigator", "localStorage", "sessionStorage", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT"] as const;
let savedGlobals: Record<(typeof GLOBALS)[number], PropertyDescriptor | undefined>;
let prevFetch: typeof globalThis.fetch;
let win: Window;
let root: Root | undefined;

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el.tagName === "TEXTAREA" ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new win.Event("input", { bubbles: true }));
}

beforeEach(() => {
  savedGlobals = Object.fromEntries(GLOBALS.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)])) as typeof savedGlobals;
  prevFetch = globalThis.fetch;
  win = new Window({ url: "http://127.0.0.1:8787/" });
  win.localStorage.setItem("epx-lang", "en");
  for (const k of GLOBALS) {
    Object.defineProperty(globalThis, k, {
      configurable: true,
      writable: true,
      value: k === "IS_REACT_ACT_ENVIRONMENT" ? true : Reflect.get(win, k),
    });
  }
});

afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = undefined;
  globalThis.fetch = prevFetch;
  win.close();
  for (const k of GLOBALS) {
    const desc = savedGlobals[k];
    if (desc) Object.defineProperty(globalThis, k, desc);
    else Reflect.deleteProperty(globalThis, k);
  }
});

describe("Wave 3/4 management GUI surfaces", () => {
  test("GatewayGuardrailsPanel renders and saves responseCache, piiMasking, mcpGateway, notifications, and pricingSync", async () => {
    let savedPayload: Record<string, unknown> | null = null;
    const baseResponse = {
      outboundSecretGuard: { mode: "redact" },
      toolOutputCompression: { enabled: false, minChars: 12000, headChars: 4000, tailChars: 4000, stripAnsi: true },
      promptCacheInjection: { enabled: false, ttl: "auto", stripVolatileSystemTimestamps: false },
      piiMasking: { enabled: false, entities: ["email", "phone", "card"] },
      responseCache: {
        enabled: false,
        ttlSec: 300,
        maxEntries: 1024,
        semantic: { enabled: false, threshold: 0.96, maxCandidates: 4096 },
      },
      mcpGateway: { enabled: false, maxConcurrentCalls: 16, serverCount: 2, serverNames: ["github", "fs"] },
      notifications: {
        enabled: false,
        events: ["secret_guard_blocked"],
        webhookConfigured: false,
        allowPrivateNetwork: false,
        cooldownMs: 60000,
      },
      pricingSync: { synced: true, source: "models.dev", syncedAt: "2026-12-10T00:00:00Z", modelCount: 240 },
      stats: { scannedRequests: 0, secretDetections: 0, secretBlocks: 0, compressedToolOutputs: 0, savedChars: 0 },
    };

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT") {
        savedPayload = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        return Response.json(baseResponse);
      }
      return Response.json(baseResponse);
    }) as unknown as typeof fetch;

    const host = document.createElement("div");
    document.body.append(host);
    const { createRoot } = await import("react-dom/client");
    root = createRoot(host);
    await act(async () => {
      root!.render(<LanguageProvider><GatewayGuardrailsPanel apiBase="http://127.0.0.1:8787" /></LanguageProvider>);
      await new Promise(r => setTimeout(r, 15));
    });

    expect(host.textContent).toContain("models.dev");
    expect(host.textContent).toContain("github");
    expect(host.textContent).toContain("fs");

    // Toggle exact response cache, semantic cache, PII masking, MCP gateway, and notifications
    const findSwitch = (needle: string) => {
      const switches = [...host.querySelectorAll<HTMLButtonElement>('button[role="switch"]')];
      const match = switches.find(sw => {
        const ariaLabel = sw.getAttribute("aria-label") ?? "";
        const text = sw.textContent ?? "";
        return ariaLabel.includes(needle) || text.includes(needle);
      });
      if (!match) throw new Error(`Switch not found: ${needle}`);
      return match;
    };

    await act(async () => {
      findSwitch("exact-match response cache").click();
      findSwitch("Mask PII").click();
      findSwitch("Streamable HTTP /mcp").click();
      findSwitch("operational webhook alerts").click();
    });

    await act(async () => { findSwitch("semantic cache").click(); });

    const webhookInput = host.querySelector<HTMLInputElement>("#guardrails-notif-webhook")!;
    await act(async () => { setInputValue(webhookInput, "https://hooks.example.com/alerts"); });

    const saveBtn = [...host.querySelectorAll("button")].find(b => b.textContent === uxT("en", "guardrails.save"))!;
    await act(async () => {
      saveBtn.click();
      await new Promise(r => setTimeout(r, 15));
    });

    expect(savedPayload).not.toBeNull();
    expect(savedPayload!.responseCache).toEqual({
      enabled: true,
      ttlSec: 300,
      maxEntries: 1024,
      semantic: { enabled: true, threshold: 0.96 },
    });
    expect(savedPayload!.piiMasking).toEqual({
      enabled: true,
      entities: ["email", "phone", "card"],
    });
    expect(savedPayload!.mcpGateway).toEqual({
      enabled: true,
      maxConcurrentCalls: 16,
    });
    expect(savedPayload!.notifications).toEqual({
      enabled: true,
      events: ["secret_guard_blocked"],
      allowPrivateNetwork: false,
      webhookUrl: "https://hooks.example.com/alerts",
    });
  });

  test("EcosystemSyncPage renders expanded 9-CLI targets, prompts kind, and wslHome propagation", async () => {
    const requests: Array<{ url: string; body?: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      requests.push({ url, body });
      if (url.includes("/api/ecosystem/sync/preview")) {
        return Response.json({
          schemaVersion: 1,
          source: "claude",
          targets: ["codex", "cursor"],
          sourceMcpCount: 1,
          sourceSkillCount: 0,
          plans: {
            cursor: { target: "cursor", mcp: [], skills: [], prompt: { action: "create", bytes: 128 } },
          },
        });
      }
      return Response.json({
        schemaVersion: 1,
        clis: {
          claude: { cli: "claude", installed: true, mcpCount: 1, skillCount: 0, prompt: { bytes: 128, digest: "aa" }, mcp: [], skills: [], unsupportedMcp: [], warnings: [] },
          cursor: { cli: "cursor", installed: true, mcpCount: 0, skillCount: 0, mcp: [], skills: [], unsupportedMcp: [], warnings: [] },
          windsurf: { cli: "windsurf", installed: false, mcpCount: 0, skillCount: 0, mcp: [], skills: [], unsupportedMcp: [], warnings: [] },
          cline: { cli: "cline", installed: false, mcpCount: 0, skillCount: 0, mcp: [], skills: [], unsupportedMcp: [], warnings: [] },
          zed: { cli: "zed", installed: false, mcpCount: 0, skillCount: 0, mcp: [], skills: [], unsupportedMcp: [], warnings: [] },
          kilo: { cli: "kilo", installed: false, mcpCount: 0, skillCount: 0, mcp: [], skills: [], unsupportedMcp: [], warnings: [] },
        },
        batches: [],
      });
    }) as unknown as typeof fetch;

    const host = document.createElement("div");
    document.body.append(host);
    const { createRoot } = await import("react-dom/client");
    root = createRoot(host);
    await act(async () => {
      root!.render(<LanguageProvider><EcosystemSyncPage apiBase="" active /></LanguageProvider>);
      await new Promise(r => setTimeout(r, 15));
    });

    expect(host.textContent).toContain("Cursor");
    expect(host.textContent).toContain("Windsurf");
    expect(host.textContent).toContain("Cline");
    expect(host.textContent).toContain("Zed");
    expect(host.textContent).toContain("Kilo");
    expect(host.textContent).toContain("Prompt 128 B");

    const promptsBox = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
      .find(cb => cb.parentElement?.textContent?.includes("CLAUDE.md"))!;
    const wslInput = host.querySelector<HTMLInputElement>("#eco-sync-wsl-home")!;
    await act(async () => {
      promptsBox.click();
      setInputValue(wslInput, "/mnt/c/Users/alice");
    });

    const previewBtn = [...host.querySelectorAll("button")].find(b => b.textContent === "Preview sync")!;
    await act(async () => {
      previewBtn.click();
      await new Promise(r => setTimeout(r, 15));
    });

    const previewReq = requests.find(r => r.url.endsWith("/api/ecosystem/sync/preview"));
    expect(previewReq?.body?.kinds).toEqual(["mcp", "skills", "prompts"]);
    expect(previewReq?.body?.wslHome).toBe("/mnt/c/Users/alice");
    expect(host.textContent).toContain("prompt (create)");
  });

  test("ApiKeyBudgetCard edits monthly/lifetime/concurrency caps and allowedMcpTools, and validates fields", async () => {
    expect(isApiKeyBudgetFields({
      monthlyCostLimitUsd: 50,
      lifetimeCostLimitUsd: 500,
      maxConcurrentRequests: 4,
      allowedMcpTools: ["github__*"],
      budgetUsage: {
        rpmCurrent: 0,
        dailyRequestsUsed: 0,
        dailyTokensUsed: 0,
        monthlyCostUsdUsed: 12.5,
        lifetimeCostUsdUsed: 80,
        inFlightRequests: 1,
      },
    })).toBe(true);
    expect(isApiKeyBudgetFields({ maxConcurrentRequests: 0 })).toBe(false);
    expect(isApiKeyBudgetFields({ allowedMcpTools: [123] })).toBe(false);

    const patches: ApiKeyBudgetPatch[] = [];
    const host = document.createElement("div");
    document.body.append(host);
    const { createRoot } = await import("react-dom/client");
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <LanguageProvider>
          <ApiKeyBudgetCard
            entry={{
              id: "k-wave",
              name: "Wave Key",
              prefix: "epx_wave...",
              createdAt: "2026-12-01T00:00:00Z",
              usage: { requests7d: 0, totalRequests: 0 },
            }}
            onSave={async (_id, patch) => {
              patches.push(patch);
              return true;
            }}
          />
        </LanguageProvider>,
      );
    });

    await act(async () => {
      setInputValue(host.querySelector<HTMLInputElement>("#awi-budget-monthly-cost")!, "25");
      setInputValue(host.querySelector<HTMLInputElement>("#awi-budget-lifetime-cost")!, "250");
      setInputValue(host.querySelector<HTMLInputElement>("#awi-budget-max-concurrent")!, "8");
      setInputValue(host.querySelector<HTMLInputElement>("#awi-budget-allowed-mcp-tools")!, "github__*, fs__read");
    });

    const saveBtn = [...host.querySelectorAll("button")].find(b => b.textContent === "Save budgets")!;
    await act(async () => { saveBtn.click(); });

    expect(patches).toHaveLength(1);
    expect(patches[0]).toMatchObject({
      monthlyCostLimitUsd: 25,
      lifetimeCostLimitUsd: 250,
      maxConcurrentRequests: 8,
      allowedMcpTools: ["github__*", "fs__read"],
    });
  });

  test("combo-workspace-data supports lowest-cost strategy and hedgeAfterMs round-trip", () => {
    expect(COMBO_STRATEGIES).toContain("lowest-cost");
    const parsed = parseComboList({
      combos: [{
        id: "cheap-fast",
        strategy: "lowest-cost",
        hedgeAfterMs: 1500,
        targets: [{ provider: "openai", model: "gpt-5-mini" }, { provider: "google", model: "gemini-2.5-flash" }],
      }],
    });
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.strategy).toBe("lowest-cost");
    expect(parsed[0]!.hedgeAfterMs).toBe(1500);
    expect(toPutBody(parsed[0]!).combo.strategy).toBe("lowest-cost");
    expect(toPutBody(parsed[0]!).combo.hedgeAfterMs).toBe(1500);
    expect(draftEquals(parsed[0]!, { ...parsed[0]!, hedgeAfterMs: 2500 })).toBe(false);
    expect(toPutBody({ ...parsed[0]!, hedgeAfterMs: null }).combo.hedgeAfterMs).toBeNull();
  });
});

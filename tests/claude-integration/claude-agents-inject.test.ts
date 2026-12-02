import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildClaudeAgentDefs, injectClaudeAgentDefs, syncClaudeAgentDefs } from "../../src/claude/agents-inject";
import { buildClaudeContextWindows } from "../../src/claude/context-windows";
import { buildDesktop3pRegistry, desktop3pAlias } from "../../src/claude/desktop-3p";
import { fetchProviderModels } from "../../src/codex/catalog/provider-fetch";
import { OAUTH_PROVIDERS } from "../../src/oauth";
import type { EpxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { DEFAULT_SUBAGENT_MODELS } from "../../src/config/subagent-models";

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "epx-agents-"));
  dirs.push(d);
  return d;
}
afterEach(() => { for (const d of dirs.splice(0)) removeTreeWithRetry(d); });

function cfg(extra?: Partial<EpxConfig>): EpxConfig {
  return { port: 10100, defaultProvider: "mock", providers: {}, ...extra } as EpxConfig;
}

function generatedBodies(config: EpxConfig, dir: string): string[] {
  const defs = buildClaudeAgentDefs(config, {}, dir);
  syncClaudeAgentDefs(defs, dir);
  return defs.map(def => readFileSync(join(dir, "agents", def.file), "utf8"));
}

describe("buildClaudeAgentDefs (devlog 070 + audit 071)", () => {
  test("roster + pinned self mark only authoritative 1M windows; name collision suffix", () => {
    const windows = { "epx-claude-native--gpt-5.6-sol": 372_000, "epx-claude-cursor--gpt-5.6-sol": 1_000_000 };
    const dir = tempDir();
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ model: "epx-claude-native--gpt-5.6-sol[1m]" }));
    const defs = buildClaudeAgentDefs(cfg({
      subagentModels: ["gpt-5.6-sol", "cursor/gpt-5.6-sol"],
      claudeCode: { autoContext: true },
    }), windows, dir);
    const byName = Object.fromEntries(defs.map(d => [d.name, d]));
    // 372K >= 350K compact default marks the MAIN session (env slots pair with the
    // compact window), but a generated subagent has no such pairing — it stays bare.
    expect(byName["epx-gpt-5-6-sol"]!.model).toBe("epx-claude-native--gpt-5.6-sol");
    expect(byName["epx-gpt-5-6-sol-2"]!.model).toBe("epx-claude-cursor--gpt-5.6-sol[1m]"); // collision suffix
    // Self pins the picker-saved default but cannot inherit an unsafe auto-context marker.
    expect(byName["epx-self"]!.model).toBe("epx-claude-native--gpt-5.6-sol");
    expect(defs).toHaveLength(3);
    // Dispatcher directive (live repro: model:"fable" override broke inherit).
    for (const d of defs) expect(d.description).toContain("`model` argument is ignored");
  });

  test("generated profiles retain catalog-derived 1M markers for Claude 4.6 and 4.7", async () => {
    const anthropic = structuredClone(OAUTH_PROVIDERS.anthropic.providerConfig);
    anthropic.liveModels = false;
    const config = cfg({
      defaultProvider: "anthropic",
      providers: { anthropic },
      subagentModels: ["anthropic/claude-sonnet-4-6", "anthropic/claude-opus-4-6", "anthropic/claude-opus-4-7"],
    });
    const catalog = await fetchProviderModels("anthropic", anthropic, 0);
    const windows = buildClaudeContextWindows([], catalog);
    const defs = buildClaudeAgentDefs(config, windows, tempDir());
    const models = Object.fromEntries(defs.map(def => [def.name, def.model]));

    expect(models).toEqual({
      "epx-claude-sonnet-4-6": "claude-sonnet-4-6[1m]",
      "epx-claude-opus-4-6": "claude-opus-4-6[1m]",
      "epx-claude-opus-4-7": "claude-opus-4-7[1m]",
    });
  });

  test("generated profiles preserve genuine routed [1m] ids and honor provider caps", async () => {
    const kimi = structuredClone(OAUTH_PROVIDERS.kimi.providerConfig);
    kimi.liveModels = false;
    const config = cfg({
      defaultProvider: "kimi",
      providers: { kimi },
      subagentModels: ["kimi/k3[1m]"],
    });
    const catalog = await fetchProviderModels("kimi", kimi, 0);
    const windows = buildClaudeContextWindows([], catalog);
    const dir = tempDir();
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ model: "epx-claude-kimi--k3[1m]" }));
    const defs = buildClaudeAgentDefs(config, windows, dir);
    const models = Object.fromEntries(defs.map(def => [def.name, def.model]));

    expect(windows["epx-claude-kimi--k3"]).toBe(262_144);
    expect(windows["epx-claude-kimi--k3[1m]"]).toBe(1_048_576);
    expect(models).toEqual({
      "epx-k3-1m": "epx-claude-kimi--k3[1m]",
      "epx-self": "epx-claude-kimi--k3[1m]",
    });

    // A provider cap below 1M unmarks the same selector.
    const cappedCatalog = await fetchProviderModels("kimi", kimi, 0, 350_000);
    const cappedWindows = buildClaudeContextWindows([], cappedCatalog);
    const cappedDir = tempDir();
    writeFileSync(join(cappedDir, "settings.json"), JSON.stringify({ model: "epx-claude-kimi--k3[1m]" }));
    const cappedDefs = buildClaudeAgentDefs(config, cappedWindows, cappedDir);

    expect(cappedWindows["epx-claude-kimi--k3[1m]"]).toBe(350_000);
    expect(Object.fromEntries(cappedDefs.map(def => [def.name, def.model]))).toEqual({
      "epx-k3-1m": "epx-claude-kimi--k3",
      "epx-self": "epx-claude-kimi--k3",
    });
  });

  test("marker case is honored and unknown windows keep the selector as-was", () => {
    const windows = { "epx-claude-cursor--gpt-5.6-sol": 1_000_000 };
    const dir = tempDir();
    // Uppercase [1M] spelling is a genuine marker (the CLI matches /\[1m\]/i).
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ model: "epx-claude-cursor--gpt-5.6-sol[1M]" }));
    const defs = buildClaudeAgentDefs(cfg({ subagentModels: ["cursor/gpt-5.6-sol", "cursor/unknown-model"] }), windows, dir);
    const byName = Object.fromEntries(defs.map(d => [d.name, d]));
    expect(byName["epx-gpt-5-6-sol"]!.model).toBe("epx-claude-cursor--gpt-5.6-sol[1m]");
    // Incomplete metadata: no window entry -> selector preserved, never unmarked.
    expect(byName["epx-unknown-model"]!.model).toBe("epx-claude-cursor--unknown-model");
    expect(byName["epx-self"]!.model).toBe("epx-claude-cursor--gpt-5.6-sol[1M]");
  });

  test("placeholder guidance recommends haiku, never sonnet (issue #252)", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ model: "epx-claude-native--gpt-5.6-sol" }));
    const defs = buildClaudeAgentDefs(cfg({ subagentModels: ["gpt-5.6-sol"] }), {}, dir);
    expect(defs.length).toBeGreaterThan(0);
    for (const d of defs) {
      // A sonnet-labeled placeholder is indistinguishable from a genuine Sonnet
      // call in the Claude Code UI; guidance must steer to the haiku placeholder
      // while accurately noting that explicit gateway selectors take precedence.
      expect(d.description).toContain('model: "haiku"');
      expect(d.description).not.toContain('model: "sonnet"');
      expect(d.description).toContain("explicit easyproxy gateway selectors on the wire");
      expect(d.description).toContain("take precedence");
      expect(d.description).not.toContain("unaffected either way");
    }
  });

  test("routed haiku tier aliases switch guidance to omit model instead of recommending haiku placeholder", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ model: "epx-claude-native--gpt-5.6-sol" }));

    for (const claudeCode of [
      { tierModels: { haiku: "epx-claude-cursor--gpt-5.6-luna" } },
      { tierModels: { haiku: "claude-epx-cursor--gpt-5.6-luna[1m]" } },
      { smallFastModel: "epx-claude-cursor--gpt-5.6-luna" },
    ]) {
      const defs = buildClaudeAgentDefs(cfg({ subagentModels: ["gpt-5.6-sol"], claudeCode }), {}, dir);
      expect(defs.length).toBeGreaterThan(0);
      for (const d of defs) {
        expect(d.description).toContain("omit the `model` argument");
        expect(d.description).not.toContain('Pass model: "haiku"');
        expect(d.description).not.toContain('model: "sonnet"');
      }
    }

    // Desktop 3P alias in tierModels.haiku also overrides epx-route on the wire.
    const desktopAlias = desktop3pAlias("kimi", "k3");
    buildDesktop3pRegistry([], [{ provider: "kimi", id: "k3" }]);
    try {
      const desktopDefs = buildClaudeAgentDefs(cfg({
        subagentModels: ["gpt-5.6-sol"],
        claudeCode: { tierModels: { haiku: desktopAlias } },
      }), {}, dir);
      expect(desktopDefs.length).toBeGreaterThan(0);
      for (const d of desktopDefs) {
        expect(d.description).toContain("omit the `model` argument");
        expect(d.description).not.toContain('Pass model: "haiku"');
      }
      // Bare Claude or direct provider/model keeps the haiku placeholder.
      const bareDefs = buildClaudeAgentDefs(cfg({
        subagentModels: ["gpt-5.6-sol"],
        claudeCode: { tierModels: { haiku: "claude-haiku-4-5-20251001" } },
      }), {}, dir);
      const directDefs = buildClaudeAgentDefs(cfg({
        subagentModels: ["gpt-5.6-sol"],
        claudeCode: { tierModels: { haiku: "gemini/gemini-3-flash" } },
      }), {}, dir);
      for (const d of [...bareDefs, ...directDefs]) {
        expect(d.description).toContain('Pass model: "haiku"');
      }
    } finally {
      buildDesktop3pRegistry([], []);
    }
  });

  test("unset roster seeds the defaults; explicit [] respected; no default model -> no self", () => {
    const dir = tempDir(); // empty: no settings.json, no claudeCode.model
    const seeded = buildClaudeAgentDefs(cfg(), {}, dir);
    expect(seeded.length).toBe(DEFAULT_SUBAGENT_MODELS.length); // the defaults, no self (unresolvable)
    const explicit = buildClaudeAgentDefs(cfg({ subagentModels: [], claudeCode: { model: "mock/big" } }), {}, dir);
    expect(explicit.map(d => d.name)).toEqual(["epx-self"]);
    expect(explicit[0]!.model).toBe("mock/big"); // config fallback when settings absent
  });

  test("rendered frontmatter quotes every scalar and parses back", () => {
    const dir = tempDir();
    const [def] = buildClaudeAgentDefs(cfg({ subagentModels: ["gpt-5.6-sol"] }), {}, dir);
    syncClaudeAgentDefs([def!], dir);
    const body = readFileSync(join(dir, "agents", def!.file), "utf8");
    const fm = body.split("---")[1]!;
    const fields: Record<string, string> = {};
    for (const line of fm.trim().split("\n")) {
      const idx = line.indexOf(": ");
      fields[line.slice(0, idx)] = JSON.parse(line.slice(idx + 2));
    }
    expect(fields.name).toBe(def!.name);
    expect(fields.model).toBe(def!.model);
    expect(fields.effort).toBeUndefined();
    expect(typeof fields.description).toBe("string");
    expect(body).toContain("generated-by: easyproxy");
    expect(body).toContain(`epx-route: ${def!.model}`);
    expect(body).toContain("IDENTITY: your ACTUAL underlying model");
  });

  test("configured Claude Code subagent effort is rendered for roster and self definitions", () => {
    const levels = ["low", "medium", "high", "xhigh", "max"] as const;
    for (const effort of levels) {
      const dir = tempDir();
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ model: "epx-claude-native--gpt-5.6-sol" }));
      const defs = buildClaudeAgentDefs(cfg({
        subagentModels: ["gpt-5.6-sol"],
        claudeCode: { subagentEffort: effort },
      }), {}, dir);
      expect(defs).toHaveLength(2);
      expect(defs.every(def => def.effort === effort)).toBe(true);
      syncClaudeAgentDefs(defs, dir);
      for (const def of defs) {
        const body = readFileSync(join(dir, "agents", def.file), "utf8");
        expect(body.match(new RegExp(`^effort: ${JSON.stringify(effort)}$`, "gm"))).toHaveLength(1);
        expect(body).toContain(`<!-- epx-effort: ${effort} -->`);
      }
    }
  });

  test("regeneration removes a previously configured effort when the option is cleared", () => {
    const dir = tempDir();
    const configured = cfg({ subagentModels: ["gpt-5.6-sol"], claudeCode: { subagentEffort: "max" } });
    injectClaudeAgentDefs(configured, {}, dir);
    const target = join(dir, "agents", "epx-gpt-5-6-sol.md");
    expect(readFileSync(target, "utf8")).toContain('effort: "max"');

    injectClaudeAgentDefs(cfg({ subagentModels: ["gpt-5.6-sol"] }), {}, dir);
    expect(readFileSync(target, "utf8")).not.toContain("effort:");
  });

  test("generated routed agents refuse the default blocked skill before its bundle expands", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ model: "epx-claude-native--gpt-5.6-sol" }));
    const bodies = generatedBodies(cfg({ subagentModels: ["gpt-5.6-sol"] }), dir);
    expect(bodies).toHaveLength(2); // roster + epx-self
    for (const body of bodies) {
      expect(body).toContain("Do not invoke blocked Claude Code skills");
      expect(body).toContain(JSON.stringify("claude-api"));
    }
  });

  test("generated blocked-skill guard mirrors custom names and honors explicit opt-out", () => {
    const customDir = tempDir();
    writeFileSync(join(customDir, "settings.json"), JSON.stringify({ model: "epx-claude-native--gpt-5.6-sol" }));
    const customBodies = generatedBodies(cfg({
      subagentModels: ["gpt-5.6-sol"],
      claudeCode: { blockedSkills: [" My-Skill "] },
    }), customDir);
    expect(customBodies).toHaveLength(2);
    for (const body of customBodies) {
      expect(body).toContain("Do not invoke blocked Claude Code skills");
      expect(body).toContain(JSON.stringify("my-skill"));
      expect(body).not.toContain(JSON.stringify("claude-api"));
    }

    const offDir = tempDir();
    writeFileSync(join(offDir, "settings.json"), JSON.stringify({ model: "epx-claude-native--gpt-5.6-sol" }));
    const offBodies = generatedBodies(cfg({
      subagentModels: ["gpt-5.6-sol"],
      claudeCode: { blockedSkills: [] },
    }), offDir);
    expect(offBodies).toHaveLength(2);
    for (const body of offBodies) expect(body).not.toContain("Do not invoke blocked Claude Code skills");
  });

  test("blocked-skill names cannot inject Markdown structure into generated agents", () => {
    const dir = tempDir();
    const hostile = "My\"\n```<!-- injected -->`";
    const [body] = generatedBodies(cfg({
      subagentModels: ["gpt-5.6-sol"],
      claudeCode: { blockedSkills: [hostile] },
    }), dir);
    expect(body).toContain("\"my\\\"\\n\\u0060\\u0060\\u0060\\u003c!-- injected --\\u003e\\u0060\"");
    expect(body).not.toContain(hostile.toLowerCase());
  });

  test("native Claude self keeps skills; a modelMap-claimed Claude self gets the routed guard", () => {
    const nativeDir = tempDir();
    writeFileSync(join(nativeDir, "settings.json"), JSON.stringify({ model: "claude-sonnet-5" }));
    const [nativeBody] = generatedBodies(cfg({ subagentModels: [] }), nativeDir);
    expect(nativeBody).not.toContain("Do not invoke blocked Claude Code skills");

    const routedDir = tempDir();
    writeFileSync(join(routedDir, "settings.json"), JSON.stringify({ model: "claude-sonnet-5" }));
    const [routedBody] = generatedBodies(cfg({
      subagentModels: [],
      claudeCode: { modelMap: { "claude-sonnet-5": "anthropic/claude-sonnet-5" } },
    }), routedDir);
    expect(routedBody).toContain("Do not invoke blocked Claude Code skills");
  });

  test("direct provider self and disabled native passthrough keep the routed guard", () => {
    const directDir = tempDir();
    const [directBody] = generatedBodies(cfg({
      subagentModels: [],
      claudeCode: { model: "mock/big" },
    }), directDir);
    expect(directBody).toContain("Do not invoke blocked Claude Code skills");

    const disabledDir = tempDir();
    writeFileSync(join(disabledDir, "settings.json"), JSON.stringify({ model: "claude-sonnet-5" }));
    const [disabledBody] = generatedBodies(cfg({
      subagentModels: [],
      claudeCode: { nativePassthrough: false },
    }), disabledDir);
    expect(disabledBody).toContain("Do not invoke blocked Claude Code skills");
  });
});

describe("syncClaudeAgentDefs ownership contract (audit 071 #2/#3)", () => {
  test("empty sync leaves an absent agents directory absent", () => {
    const dir = tempDir();
    expect(syncClaudeAgentDefs([], dir)).toEqual([]);
    expect(existsSync(join(dir, "agents"))).toBe(false);
  });

  test("writes, overwrites, and prunes ONLY marker-verified epx files", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ model: "epx-claude-native--gpt-5.6-sol" }));
    const defs = buildClaudeAgentDefs(cfg({ subagentModels: ["gpt-5.6-sol"] }), {}, dir);
    expect(syncClaudeAgentDefs(defs, dir)!.length).toBe(2);
    const agentsDir = join(dir, "agents");
    // User-authored file with our prefix but no marker: untouched by prune AND by write.
    writeFileSync(join(agentsDir, "epx-custom.md"), "---\nname: epx-custom\n---\nuser file");
    writeFileSync(join(agentsDir, "epx-gpt-5-6-sol.md"), "user replaced this — no marker");
    const second = syncClaudeAgentDefs(buildClaudeAgentDefs(cfg({ subagentModels: [] }), {}, dir), dir)!;
    expect(second).toEqual(["epx-self.md"]);
    const remaining = readdirSync(agentsDir).sort();
    // epx-self rewritten; unowned epx-custom + user-replaced sol file both preserved.
    expect(remaining).toEqual(["epx-custom.md", "epx-gpt-5-6-sol.md", "epx-self.md"]);
    expect(readFileSync(join(agentsDir, "epx-gpt-5-6-sol.md"), "utf8")).toBe("user replaced this — no marker");
  });

  // Capability probe: Windows without elevated symlink rights throws EPERM. Detect once
  // so the test reports a visible skip instead of a silent pass-shaped early return.
  const canSymlink = (() => {
    const dir = tempDir();
    try {
      symlinkSync(join(dir, "probe-target"), join(dir, "probe-link"));
      return true;
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException).code === "EPERM") return false;
      throw e;
    }
  })();

  test.skipIf(!canSymlink)("symlinks are never followed or pruned", () => {
    const dir = tempDir();
    const agentsDir = join(dir, "agents");
    mkdirSync(agentsDir, { recursive: true });
    const victim = join(dir, "victim.md");
    writeFileSync(victim, "precious");
    try {
      symlinkSync(victim, join(agentsDir, "epx-linked.md"));
    } catch (err) {
      // Windows without Developer Mode / elevated privileges cannot create symlinks.
      if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") {
        return;
      }
      throw err;
    }
    syncClaudeAgentDefs([], dir); // prune pass
    expect(readFileSync(victim, "utf8")).toBe("precious");
    expect(readdirSync(agentsDir)).toContain("epx-linked.md");
  });

  test("injectClaudeAgentDefs prunes owned files when disabled (audit 071 #3)", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ model: "epx-claude-native--gpt-5.6-sol" }));
    injectClaudeAgentDefs(cfg({ subagentModels: ["gpt-5.6-sol"] }), {}, dir);
    expect(readdirSync(join(dir, "agents")).length).toBe(2);
    injectClaudeAgentDefs(cfg({ subagentModels: ["gpt-5.6-sol"], claudeCode: { injectAgents: false } }), {}, dir);
    expect(readdirSync(join(dir, "agents"))).toEqual([]);
    injectClaudeAgentDefs(cfg({ subagentModels: ["gpt-5.6-sol"] }), {}, dir);
    injectClaudeAgentDefs(cfg({ subagentModels: ["gpt-5.6-sol"], claudeCode: { enabled: false } }), {}, dir);
    expect(readdirSync(join(dir, "agents"))).toEqual([]);
  });
});


test("stale Desktop selectors retain the roster and configured blocked skills", () => {
  const model = "claude-opus-4-8-20260702";
  buildDesktop3pRegistry([], []);
  try {
    const directory = tempDir();
    writeFileSync(join(directory, "settings.json"), JSON.stringify({ model }));
    const defs = buildClaudeAgentDefs(cfg({
      subagentModels: [],
      claudeCode: { blockedSkills: ["restricted-test-skill"] },
    }), {}, directory);
    const stale = defs.find(def => def.name === "epx-self");
    expect(stale).toBeDefined();
    expect(stale!.model).toBe(model);
    expect(stale!.blockedSkills).toEqual(["restricted-test-skill"]);
    expect(defs.length).toBeGreaterThan(0);
  } finally { buildDesktop3pRegistry([], []); }
});

test("unexpected resolver errors still propagate from roster construction", () => {
  const model = "claude-opus-4-8-20260702";
  const modelMap: Record<string, string> = {};
  // Fault injection at the resolver's exact-map read; only its expected request
  // error may be converted into conservative blocked-skill policy.
  Object.defineProperty(modelMap, model, {
    get() { throw new Error("injected-resolver-failure"); },
  });
  buildDesktop3pRegistry([], []);
  try {
    const directory = tempDir();
    writeFileSync(join(directory, "settings.json"), JSON.stringify({ model }));
    expect(() => buildClaudeAgentDefs(cfg({
      subagentModels: [], claudeCode: { modelMap, blockedSkills: ["restricted-test-skill"] },
    }), {}, directory)).toThrow("injected-resolver-failure");
  } finally { buildDesktop3pRegistry([], []); }
});

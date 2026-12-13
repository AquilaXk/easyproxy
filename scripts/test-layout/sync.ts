import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { compareCodeUnits } from "../../src/lib/code-unit-order.mjs";
import { listTestFiles, repoRootFromHere } from "./plan";
import { LAYOUT_PATH, loadLayout, resolveTarget } from "./schema";

const ENTRIES_PER_LINE = 4;

interface RawLayoutFile {
  version: 1;
  root: "tests";
  explicitShards?: string[];
  explicit: Record<string, string>;
}

export interface LayoutSyncOptions {
  root?: string;
  layoutPath?: string;
  expectedPath?: string;
  check?: boolean;
}

export interface LayoutSyncResult {
  added: Array<{ name: string; domain: string }>;
  updated: Array<{ name: string; from: string; to: string }>;
  removed: Array<{ name: string; domain: string }>;
  misplaced: string[];
  expectedDrifted: boolean;
  ok: boolean;
}

function formatPackedJsonMap(entries: ReadonlyArray<readonly [string, string]>, indent: string): string {
  if (entries.length === 0) return "{}";
  const lines: string[] = [];
  for (let i = 0; i < entries.length; i += ENTRIES_PER_LINE) {
    const chunk = entries
      .slice(i, i + ENTRIES_PER_LINE)
      .map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`)
      .join(", ");
    const suffix = i + ENTRIES_PER_LINE < entries.length ? "," : "";
    lines.push(`${indent}${chunk}${suffix}`);
  }
  return `{\n${lines.join("\n")}\n${indent.slice(2)}}`;
}

function formatLayoutJson(raw: RawLayoutFile): string {
  const entries = Object.entries(raw.explicit).sort(([a], [b]) => compareCodeUnits(a, b));
  const lines: string[] = [
    "{",
    `  "version": ${raw.version},`,
    `  "root": ${JSON.stringify(raw.root)},`,
  ];
  if (raw.explicitShards) {
    lines.push(`  "explicitShards": ${JSON.stringify(raw.explicitShards)},`);
  }
  lines.push(`  "explicit": ${formatPackedJsonMap(entries, "    ")}`);
  lines.push("}");
  return `${lines.join("\n")}\n`;
}

function formatExpectedJson(map: Record<string, string>): string {
  const entries = Object.entries(map).sort(([a], [b]) => compareCodeUnits(a, b));
  return `${formatPackedJsonMap(entries, "  ")}\n`;
}

export function syncTestLayout(options: LayoutSyncOptions = {}): LayoutSyncResult {
  const root = options.root ?? repoRootFromHere();
  const layoutPath = options.layoutPath ?? LAYOUT_PATH;
  const expectedPath = options.expectedPath ?? join(root, "tests", "fixtures", "test-layout-expected.json");
  const checkOnly = options.check ?? false;

  const layout = loadLayout(layoutPath);
  const rawLayout = JSON.parse(readFileSync(layoutPath, "utf8")) as RawLayoutFile;
  const shardDir = dirname(layoutPath);
  const shardMaps = new Map<string, Record<string, string>>();
  const ownerByTest = new Map<string, string>();

  for (const key of Object.keys(rawLayout.explicit)) {
    ownerByTest.set(key, layoutPath);
  }
  for (const shardName of rawLayout.explicitShards ?? []) {
    const shardPath = join(shardDir, shardName);
    const parsed = JSON.parse(readFileSync(shardPath, "utf8")) as Record<string, string>;
    shardMaps.set(shardPath, parsed);
    for (const key of Object.keys(parsed)) {
      ownerByTest.set(key, shardPath);
    }
  }

  const liveFiles = listTestFiles(root);
  const liveByName = new Map<string, string>();
  const misplaced: string[] = [];

  for (const rel of liveFiles) {
    const name = basename(rel);
    const sub = relative("tests", dirname(rel)).split(sep).join("/");
    if (layout.keepAtRoot.includes(name)) {
      if (sub !== "") misplaced.push(`${rel} -> keepAtRoot`);
      continue;
    }
    if (sub === "" || /^(helpers|fixtures)(\/|$)/.test(sub)) {
      misplaced.push(`${rel} -> must live under tests/<domain>/`);
      continue;
    }
    if (liveByName.has(name)) {
      misplaced.push(`duplicate test basename: ${name} (${liveByName.get(name)} and ${sub})`);
      continue;
    }
    liveByName.set(name, sub);
  }

  const added: LayoutSyncResult["added"] = [];
  const updated: LayoutSyncResult["updated"] = [];
  const removed: LayoutSyncResult["removed"] = [];
  const dirtyShards = new Set<string>();
  let layoutDirty = false;

  for (const [name, liveDomain] of [...liveByName.entries()].sort(([a], [b]) => compareCodeUnits(a, b))) {
    const existing = layout.explicit[name];
    if (existing === undefined) {
      added.push({ name, domain: liveDomain });
      rawLayout.explicit[name] = liveDomain;
      layoutDirty = true;
      continue;
    }
    if (existing !== liveDomain) {
      updated.push({ name, from: existing, to: liveDomain });
      const owner = ownerByTest.get(name) ?? layoutPath;
      if (owner === layoutPath) {
        rawLayout.explicit[name] = liveDomain;
        layoutDirty = true;
      } else {
        const shard = shardMaps.get(owner);
        if (shard) {
          shard[name] = liveDomain;
          dirtyShards.add(owner);
        }
      }
    }
  }

  for (const [name, domain] of Object.entries(layout.explicit).sort(([a], [b]) => compareCodeUnits(a, b))) {
    if (liveByName.has(name)) continue;
    removed.push({ name, domain });
    const owner = ownerByTest.get(name) ?? layoutPath;
    if (owner === layoutPath) {
      delete rawLayout.explicit[name];
      layoutDirty = true;
    } else {
      const shard = shardMaps.get(owner);
      if (shard) {
        delete shard[name];
        dirtyShards.add(owner);
      }
    }
  }

  const mergedExplicit: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawLayout.explicit)) mergedExplicit[k] = v;
  for (const shard of shardMaps.values()) {
    for (const [k, v] of Object.entries(shard)) mergedExplicit[k] = v;
  }

  let expectedDrifted = false;
  if (!existsSync(expectedPath)) {
    expectedDrifted = true;
  } else {
    const currentExpected = JSON.parse(readFileSync(expectedPath, "utf8")) as Record<string, string>;
    const mergedKeys = Object.keys(mergedExplicit).sort(compareCodeUnits);
    const expectedKeys = Object.keys(currentExpected).sort(compareCodeUnits);
    if (
      mergedKeys.length !== expectedKeys.length
      || mergedKeys.some((k, idx) => k !== expectedKeys[idx] || mergedExplicit[k] !== currentExpected[k])
    ) {
      expectedDrifted = true;
    }
  }

  // Verify every live file resolves back to its actual directory under the synced map.
  const syncedLayout = { ...layout, explicit: mergedExplicit };
  for (const [name, liveDomain] of liveByName) {
    const resolved = resolveTarget(syncedLayout, name);
    if (resolved !== liveDomain) {
      misplaced.push(`${name}: resolves to ${resolved ?? "null"}, expected ${liveDomain}`);
    }
  }

  if (!checkOnly) {
    if (layoutDirty) {
      writeFileSync(layoutPath, formatLayoutJson(rawLayout));
    }
    for (const shardPath of dirtyShards) {
      const shard = shardMaps.get(shardPath)!;
      const entries = Object.entries(shard).sort(([a], [b]) => compareCodeUnits(a, b));
      writeFileSync(shardPath, `${formatPackedJsonMap(entries, "  ")}\n`);
    }
    if (expectedDrifted || layoutDirty || dirtyShards.size > 0) {
      writeFileSync(expectedPath, formatExpectedJson(mergedExplicit));
    }
  }

  const ok =
    misplaced.length === 0
    && (!checkOnly || (added.length === 0 && updated.length === 0 && removed.length === 0 && !expectedDrifted));

  return { added, updated, removed, misplaced, expectedDrifted, ok };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const result = syncTestLayout({ check });
  for (const m of result.misplaced) console.error(`MISPLACED ${m}`);
  for (const a of result.added) console.log(`${check ? "UNREGISTERED" : "ADDED"} ${a.name} -> ${a.domain}`);
  for (const u of result.updated) console.log(`${check ? "MISMATCH" : "UPDATED"} ${u.name}: ${u.from} -> ${u.to}`);
  for (const r of result.removed) console.log(`${check ? "STALE" : "REMOVED"} ${r.name} (was ${r.domain})`);
  if (result.expectedDrifted) {
    console.log(check ? "DRIFT tests/fixtures/test-layout-expected.json differs from layout explicit map" : "SYNCED tests/fixtures/test-layout-expected.json");
  }
  if (!result.ok) {
    if (check) {
      console.error("Test layout check failed. Run `bun run test:layout:sync` to update layout manifests.");
    }
    process.exit(1);
  }
  console.log(check ? "Test layout check passed." : "Test layout synced.");
}

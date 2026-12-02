import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { repoPath } from "../helpers/repo-root";

export interface PackageManifestInput {
  label: string;
  manifest: {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    overrides?: Record<string, string>;
    resolutions?: Record<string, string>;
  };
  lockfile?: {
    packages?: Record<string, unknown[]>;
  };
}

const DEP_SECTIONS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "overrides",
  "resolutions",
] as const;

// Intentional cross-package split: root uses TS 7 native preview while gui/ Vite + oxlint target TS 6.
const ALLOWLISTED_SPLITS = new Set<string>(["typescript"]);

function normalizeVersionBase(spec: string): string {
  return spec.trim().replace(/^[\^~]/, "");
}

function lockfileResolvedVersion(
  lockfile: PackageManifestInput["lockfile"] | undefined,
  pkg: string,
): string | null {
  const tuple = lockfile?.packages?.[pkg];
  if (!Array.isArray(tuple) || typeof tuple[0] !== "string") return null;
  const entry = tuple[0];
  const atIdx = entry.lastIndexOf("@");
  if (atIdx <= 0) return null;
  return entry.slice(atIdx + 1);
}

export function findPackageVersionParityViolations(
  inputs: readonly PackageManifestInput[],
): string[] {
  const violations: string[] = [];
  const declaredByPkg = new Map<
    string,
    Array<{ label: string; section: string; spec: string; base: string }>
  >();

  for (const input of inputs) {
    for (const section of DEP_SECTIONS) {
      const table = input.manifest[section];
      if (!table) continue;
      for (const [pkg, spec] of Object.entries(table)) {
        if (typeof spec !== "string") continue;
        const list = declaredByPkg.get(pkg) ?? [];
        list.push({ label: input.label, section, spec, base: normalizeVersionBase(spec) });
        declaredByPkg.set(pkg, list);
      }
    }
  }

  for (const [pkg, entries] of declaredByPkg) {
    if (entries.length < 2 || ALLOWLISTED_SPLITS.has(pkg)) continue;
    const bases = new Set(entries.map((entry) => entry.base));
    if (bases.size > 1) {
      const detail = entries
        .map((e) => `${e.label} (${e.section}: ${e.spec})`)
        .join(" vs ");
      violations.push(`Declared version mismatch for ${pkg}: ${detail}`);
    }
  }

  // Also compare resolved versions across lockfiles for any package declared in 2+ manifests.
  for (const [pkg, entries] of declaredByPkg) {
    if (ALLOWLISTED_SPLITS.has(pkg)) continue;
    const distinctLabels = [...new Set(entries.map((entry) => entry.label))];
    if (distinctLabels.length < 2) continue;
    const resolved: Array<{ label: string; version: string }> = [];
    for (const label of distinctLabels) {
      const input = inputs.find((item) => item.label === label);
      const version = lockfileResolvedVersion(input?.lockfile, pkg);
      if (version) resolved.push({ label, version });
    }
    if (resolved.length >= 2) {
      const versions = new Set(resolved.map((item) => item.version));
      if (versions.size > 1) {
        const detail = resolved.map((r) => `${r.label}=${r.version}`).join(" vs ");
        violations.push(`Lockfile resolved version mismatch for ${pkg}: ${detail}`);
      }
    }
  }

  return violations;
}

function readJson(relPath: string) {
  return JSON.parse(readFileSync(repoPath(relPath), "utf8"));
}

function readJsonc(relPath: string) {
  return Bun.JSONC.parse(readFileSync(repoPath(relPath), "utf8"));
}

describe("package version and override parity across root, gui, and docs-site", () => {
  test("shared dependencies and overrides match across package.json manifests and bun.lock", () => {
    const inputs: PackageManifestInput[] = [
      { label: "package.json", manifest: readJson("package.json"), lockfile: readJsonc("bun.lock") },
      { label: "gui/package.json", manifest: readJson("gui/package.json"), lockfile: readJsonc("gui/bun.lock") },
      {
        label: "docs-site/package.json",
        manifest: readJson("docs-site/package.json"),
        lockfile: readJsonc("docs-site/bun.lock"),
      },
    ];
    expect(findPackageVersionParityViolations(inputs)).toEqual([]);
  });

  test("detects declared dependency, override, and lockfile version drift", () => {
    const drifted = findPackageVersionParityViolations([
      {
        label: "gui/package.json",
        manifest: {
          dependencies: { "wanted-sans": "^1.0.3" },
          overrides: { postcss: "8.5.26" },
        },
        lockfile: { packages: { nanoid: ["nanoid@3.3.18"] } },
      },
      {
        label: "docs-site/package.json",
        manifest: {
          dependencies: { "wanted-sans": "^1.0.4", nanoid: "^3.3.18" },
          overrides: { postcss: "8.5.25" },
        },
        lockfile: { packages: { nanoid: ["nanoid@3.3.19"] } },
      },
      {
        label: "package.json",
        manifest: { devDependencies: { nanoid: "3.3.18", typescript: "7.0.2" } },
        lockfile: { packages: { nanoid: ["nanoid@3.3.18"] } },
      },
    ]);
    expect(drifted.some((item) => item.includes("wanted-sans"))).toBe(true);
    expect(drifted.some((item) => item.includes("postcss"))).toBe(true);
    expect(drifted.some((item) => item.includes("Lockfile resolved version mismatch for nanoid"))).toBe(true);
    expect(drifted.some((item) => item.includes("typescript"))).toBe(false);
  });
});

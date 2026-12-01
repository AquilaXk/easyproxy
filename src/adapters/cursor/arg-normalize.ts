/**
 * Schema-driven argument key normalization for Cursor tool calls.
 *
 * Models invoked through Cursor sometimes emit parameter names that differ in casing,
 * separator style, or common synonym from a tool's declared JSON Schema (for example
 * `FilePath` or `filepath` for `path`, `oldstring` for `old_string`, or `cmd` for
 * `command`). Keys are rewritten only to properties explicitly declared on the schema;
 * declared keys already supplied in the payload always win over aliases.
 */

interface SynonymGroup {
  readonly canonical: readonly string[];
  readonly aliases: readonly string[];
}

const SYNONYM_GROUPS: readonly SynonymGroup[] = [
  {
    canonical: ["path", "file_path"],
    aliases: [
      "filepath",
      "filename",
      "file",
      "targetpath",
      "targetfile",
      "dir",
      "directory",
      "directorypath",
      "targetdirectory",
      "folder",
    ],
  },
  {
    canonical: ["command"],
    aliases: ["cmd", "script", "shellcommand", "terminalcommand"],
  },
  {
    canonical: ["cwd", "workdir"],
    aliases: ["workdir", "workingdirectory", "currentdirectory"],
  },
  {
    canonical: ["pattern"],
    aliases: ["globpattern", "filepattern", "searchpattern"],
  },
  {
    canonical: ["include"],
    aliases: ["includepattern"],
  },
  {
    canonical: ["content"],
    aliases: ["contents", "text", "body", "data", "payload", "streamcontent"],
  },
  {
    canonical: ["old_string"],
    aliases: ["oldtext", "oldcontent"],
  },
  {
    canonical: ["new_string"],
    aliases: ["newtext", "newcontent"],
  },
  {
    canonical: ["force"],
    aliases: ["recursive"],
  },
];

const SYNONYM_BY_FOLDED_ALIAS = new Map<string, SynonymGroup>();
for (const group of SYNONYM_GROUPS) {
  for (const alias of group.aliases) {
    SYNONYM_BY_FOLDED_ALIAS.set(alias, group);
  }
}

function foldIdentifier(key: string): string {
  return key.toLowerCase().replace(/[_-]+/g, "");
}

function declaredProperties(schema: unknown): Record<string, unknown> | undefined {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return undefined;
  const props = (schema as Record<string, unknown>).properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return undefined;
  return props as Record<string, unknown>;
}

function indexFoldedProperties(declaredKeys: readonly string[]): Map<string, string | null> {
  const index = new Map<string, string | null>();
  for (const key of declaredKeys) {
    const folded = foldIdentifier(key);
    if (!folded) continue;
    index.set(folded, index.has(folded) ? null : key);
  }
  return index;
}

function resolveDeclaredTarget(
  rawKey: string,
  props: Record<string, unknown>,
  foldedIndex: ReadonlyMap<string, string | null>,
): string | undefined {
  const folded = foldIdentifier(rawKey);
  if (!folded) return undefined;

  // Step 1: unambiguous case/separator match against the tool's own declared schema keys.
  const foldedMatch = foldedIndex.get(folded);
  if (typeof foldedMatch === "string") return foldedMatch;

  // Step 2: unique declared canonical target from the semantic synonym group.
  const group = SYNONYM_BY_FOLDED_ALIAS.get(folded);
  if (!group) return undefined;
  let target: string | undefined;
  for (const candidate of group.canonical) {
    if (!Object.hasOwn(props, candidate)) continue;
    if (target !== undefined) return undefined;
    target = candidate;
  }
  return target;
}

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
    return;
  }
  target[key] = value;
}

/**
 * Normalize argument keys against a tool's declared JSON Schema `properties`.
 *
 * Returns the original `args` reference untouched when no keys need rewriting or deduplicating.
 */
export function normalizeArgKeys(
  args: Record<string, unknown>,
  toolSchema: unknown,
): Record<string, unknown> {
  const props = declaredProperties(toolSchema);
  if (!props) return args;

  const declaredKeys = Object.keys(props);
  if (declaredKeys.length === 0) return args;

  const argEntries = Object.entries(args);
  if (argEntries.every(([key]) => Object.hasOwn(props, key))) return args;

  const foldedIndex = indexFoldedProperties(declaredKeys);
  let changed = false;
  const normalized: Record<string, unknown> = {};

  for (const [key, value] of argEntries) {
    if (Object.hasOwn(props, key)) {
      setOwnProperty(normalized, key, value);
      continue;
    }

    const target = resolveDeclaredTarget(key, props, foldedIndex);
    if (target !== undefined) {
      // Drop aliases whenever the canonical key is explicitly present in any order,
      // or when an earlier alias already populated that canonical slot.
      if (Object.hasOwn(args, target) || Object.hasOwn(normalized, target)) {
        changed = true;
        continue;
      }
      setOwnProperty(normalized, target, value);
      changed = true;
      continue;
    }

    setOwnProperty(normalized, key, value);
  }

  return changed ? normalized : args;
}

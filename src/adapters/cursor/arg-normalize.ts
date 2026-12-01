/**
 * Schema-driven argument key normalization for Cursor tool calls.
 *
 * Models invoked through Cursor sometimes emit parameter names that differ in casing,
 * separator style, or common synonym from a tool's declared JSON Schema (for example
 * `FilePath` or `filepath` for `path`, `oldstring` for `old_string`, `cmd` for `command`,
 * or `cwd` for `workdir`). Keys are rewritten only to properties explicitly declared on the
 * schema; ambiguous matches fail closed, and explicitly supplied canonical keys always win.
 */

/**
 * Symmetric parameter synonym families grounded in EasyProxy's file, shell, search, and edit
 * tool schemas. Each entry is already folded (lowercase with internal separators removed).
 */
const PARAMETER_SYNONYM_SETS: readonly (readonly string[])[] = [
  ["path", "filepath", "filename", "file", "targetpath", "targetfile", "dir", "directory", "folder"],
  ["command", "cmd", "script", "shellcommand"],
  ["cwd", "workdir", "workingdirectory"],
  ["pattern", "globpattern", "filepattern", "searchpattern"],
  ["oldstring", "oldtext", "oldcontent"],
  ["newstring", "newtext", "newcontent"],
  ["content", "contents", "text", "body"],
];

const SYNONYM_GROUP_BY_FOLDED = new Map<string, number>();
for (let groupIndex = 0; groupIndex < PARAMETER_SYNONYM_SETS.length; groupIndex += 1) {
  for (const member of PARAMETER_SYNONYM_SETS[groupIndex]!) {
    SYNONYM_GROUP_BY_FOLDED.set(member, groupIndex);
  }
}

interface SchemaKeyLookup {
  readonly foldedToDeclared: ReadonlyMap<string, string | null>;
  readonly groupToDeclared: ReadonlyMap<number, string | null>;
}

/**
 * Fold casing and internal `_`/`-` word separators while preserving leading/trailing
 * underscores so sentinel keys such as `__proto__` never collapse onto ordinary names.
 */
function foldParamKey(key: string): string {
  return key.replace(/(?<=[A-Za-z0-9])[_-]+(?=[A-Za-z0-9])/g, "").toLowerCase();
}

function declaredProperties(schema: unknown): Record<string, unknown> | undefined {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return undefined;
  const props = Object.hasOwn(schema, "properties")
    ? (schema as Record<string, unknown>).properties
    : undefined;
  if (!props || typeof props !== "object" || Array.isArray(props)) return undefined;
  return props as Record<string, unknown>;
}

function buildSchemaLookup(declaredKeys: readonly string[]): SchemaKeyLookup {
  const foldedToDeclared = new Map<string, string | null>();
  const groupToDeclared = new Map<number, string | null>();
  for (const key of declaredKeys) {
    const folded = foldParamKey(key);
    if (!folded) continue;
    foldedToDeclared.set(folded, foldedToDeclared.has(folded) ? null : key);
    const groupId = SYNONYM_GROUP_BY_FOLDED.get(folded);
    if (groupId !== undefined) {
      groupToDeclared.set(groupId, groupToDeclared.has(groupId) ? null : key);
    }
  }
  return { foldedToDeclared, groupToDeclared };
}

function resolveDeclaredTarget(
  rawKey: string,
  lookup: SchemaKeyLookup,
): string | undefined {
  if (rawKey === "__proto__") return undefined;
  const folded = foldParamKey(rawKey);
  if (!folded) return undefined;

  // Step 1: exact case/separator match against the tool's declared schema keys.
  // An explicit `null` marks an ambiguous schema collision and fails closed immediately.
  const foldedMatch = lookup.foldedToDeclared.get(folded);
  if (foldedMatch !== undefined) return foldedMatch ?? undefined;

  // Step 2: symmetric semantic synonym family when the schema declares a unique member.
  const groupId = SYNONYM_GROUP_BY_FOLDED.get(folded);
  if (groupId === undefined) return undefined;
  return lookup.groupToDeclared.get(groupId) ?? undefined;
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

  const lookup = buildSchemaLookup(declaredKeys);
  let changed = false;
  const normalized: Record<string, unknown> = {};

  for (const [key, value] of argEntries) {
    if (Object.hasOwn(props, key)) {
      setOwnProperty(normalized, key, value);
      continue;
    }

    const target = resolveDeclaredTarget(key, lookup);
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

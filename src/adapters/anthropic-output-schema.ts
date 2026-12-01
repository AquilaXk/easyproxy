/**
 * Normalize a JSON Schema into the documented Anthropic Structured Outputs subset:
 * - Objects emit an explicit `properties` map and `additionalProperties: false`.
 * - Root `$defs` stay alongside a root `$ref` so local references resolve.
 * - At most one composition keyword is preserved (`anyOf`, `oneOf` mapped to `anyOf`, or `allOf`);
 *   otherwise an own `type` keyword is required.
 * - Only Anthropic's documented string `format` values and array `minItems` of `0` or `1` remain
 *   native; unsupported constraints are serialized into `description` as model guidance.
 * - Nesting depth, circular references, non-JSON values, and prototype-inherited keywords are
 *   rejected fail-closed across both normalization and OpenAI strict compatibility checks.
 */
const ANTHROPIC_STRING_FORMATS = new Set([
  "date-time",
  "time",
  "date",
  "duration",
  "email",
  "hostname",
  "uri",
  "ipv4",
  "ipv6",
  "uuid",
]);

const COMPOSITION_KEYWORD_MAP = [
  ["anyOf", "anyOf"],
  ["oneOf", "anyOf"],
  ["allOf", "allOf"],
] as const;

const METADATA_KEYS = ["description", "title"] as const;

const MAX_SCHEMA_DEPTH = 64;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function ownProperty(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
    return;
  }
  target[key] = value;
}

function assertBoundedAcyclicJsonValue(
  value: unknown,
  depth: number,
  ancestors: Set<object>,
): void {
  if (depth > MAX_SCHEMA_DEPTH) {
    throw new Error(`JSON schema exceeds maximum nesting depth of ${MAX_SCHEMA_DEPTH}`);
  }
  if (
    value === null
    || value === undefined
    || typeof value === "string"
    || typeof value === "number"
    || typeof value === "boolean"
  ) {
    return;
  }
  if (typeof value !== "object") {
    throw new Error("JSON schema contains a non-JSON value");
  }
  if (ancestors.has(value)) {
    throw new Error("JSON schema contains a circular reference");
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        assertBoundedAcyclicJsonValue(value[i], depth + 1, ancestors);
      }
    } else {
      for (const entry of Object.values(value as Record<string, unknown>)) {
        assertBoundedAcyclicJsonValue(entry, depth + 1, ancestors);
      }
    }
  } finally {
    ancestors.delete(value);
  }
}

function cloneBoundedJsonValue(
  value: unknown,
  depth: number,
  ancestors: Set<object>,
): unknown {
  if (depth > MAX_SCHEMA_DEPTH) {
    throw new Error(`JSON schema exceeds maximum nesting depth of ${MAX_SCHEMA_DEPTH}`);
  }
  if (
    value === null
    || value === undefined
    || typeof value === "string"
    || typeof value === "number"
    || typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value !== "object") {
    throw new Error("JSON schema contains a non-JSON value");
  }
  if (ancestors.has(value)) {
    throw new Error("JSON schema contains a circular reference");
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const cloned: unknown[] = new Array(value.length);
      for (let i = 0; i < value.length; i += 1) {
        cloned[i] = cloneBoundedJsonValue(value[i], depth + 1, ancestors);
      }
      return cloned;
    }
    const cloned: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      setOwnProperty(cloned, key, cloneBoundedJsonValue(entry, depth + 1, ancestors));
    }
    return cloned;
  } finally {
    ancestors.delete(value);
  }
}

function compileSubschema(value: unknown, depth: number, ancestors: Set<object>): unknown {
  return isRecord(value)
    ? compileAnthropicSchemaNode(value, depth, ancestors)
    : cloneBoundedJsonValue(value, depth, ancestors);
}

function compileSchemaMap(
  entries: Record<string, unknown>,
  depth: number,
  ancestors: Set<object>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(entries)) {
    setOwnProperty(out, key, compileSubschema(entry, depth, ancestors));
  }
  return out;
}

function applyTypeSpecificKeywords(
  declaredType: unknown,
  source: Record<string, unknown>,
  out: Record<string, unknown>,
  consumed: Set<string>,
  depth: number,
  ancestors: Set<object>,
): void {
  if (declaredType === "object") {
    consumed.add("properties");
    consumed.add("additionalProperties");
    const rawProps = ownProperty(source, "properties");
    out.properties = isRecord(rawProps) ? compileSchemaMap(rawProps, depth + 1, ancestors) : {};
    out.additionalProperties = false;
    if (Object.hasOwn(source, "required")) {
      consumed.add("required");
      if (source.required !== undefined) {
        out.required = cloneBoundedJsonValue(source.required, depth + 1, ancestors);
      }
    }
    return;
  }

  if (declaredType === "string") {
    const format = ownProperty(source, "format");
    if (typeof format === "string" && ANTHROPIC_STRING_FORMATS.has(format)) {
      consumed.add("format");
      out.format = format;
    }
    return;
  }

  if (declaredType === "array") {
    if (Object.hasOwn(source, "items")) {
      consumed.add("items");
      if (source.items !== undefined) {
        out.items = compileSubschema(source.items, depth + 1, ancestors);
      }
    }
    const minItems = ownProperty(source, "minItems");
    if (minItems === 0 || minItems === 1) {
      consumed.add("minItems");
      out.minItems = minItems;
    }
  }
}

function mergeResidualDescription(
  existingDescription: unknown,
  residuals: readonly [string, unknown][],
  depth: number,
  ancestors: Set<object>,
): string {
  const parts: string[] = [];
  for (const [key, value] of residuals) {
    assertBoundedAcyclicJsonValue(value, depth + 1, ancestors);
    parts.push(`${key}: ${JSON.stringify(value)}`);
  }
  const note = `{${parts.join(", ")}}`;
  return typeof existingDescription === "string" ? `${existingDescription}\n\n${note}` : note;
}

function compileAnthropicSchemaNode(
  source: Record<string, unknown>,
  depth: number,
  ancestors: Set<object>,
): Record<string, unknown> {
  if (depth > MAX_SCHEMA_DEPTH) {
    throw new Error(`JSON schema exceeds maximum nesting depth of ${MAX_SCHEMA_DEPTH}`);
  }
  if (ancestors.has(source)) {
    throw new Error("JSON schema contains a circular reference");
  }

  ancestors.add(source);
  try {
    const out: Record<string, unknown> = {};
    const consumed = new Set<string>();

    if (Object.hasOwn(source, "$defs")) {
      consumed.add("$defs");
      if (isRecord(source.$defs)) {
        out.$defs = compileSchemaMap(source.$defs, depth + 1, ancestors);
      }
    }

    const ref = ownProperty(source, "$ref");
    if (ref !== undefined) {
      out.$ref = cloneBoundedJsonValue(ref, depth + 1, ancestors);
      return out;
    }

    const declaredType = ownProperty(source, "type");
    if (Object.hasOwn(source, "type")) consumed.add("type");

    let composed = false;
    for (const [sourceKey, targetKey] of COMPOSITION_KEYWORD_MAP) {
      const branches = ownProperty(source, sourceKey);
      if (!Array.isArray(branches)) continue;
      consumed.add(sourceKey);
      out[targetKey] = branches.map(branch => compileSubschema(branch, depth + 1, ancestors));
      composed = true;
      break;
    }
    if (!composed) {
      if (declaredType === undefined) {
        throw new Error("JSON schema must have a type defined if anyOf/oneOf/allOf are not used");
      }
      out.type = cloneBoundedJsonValue(declaredType, depth + 1, ancestors);
    }

    for (const key of METADATA_KEYS) {
      if (!Object.hasOwn(source, key)) continue;
      consumed.add(key);
      if (source[key] !== undefined) {
        out[key] = cloneBoundedJsonValue(source[key], depth + 1, ancestors);
      }
    }

    applyTypeSpecificKeywords(declaredType, source, out, consumed, depth, ancestors);

    const residuals: [string, unknown][] = [];
    for (const [key, value] of Object.entries(source)) {
      if (!consumed.has(key) && value !== undefined) {
        residuals.push([key, value]);
      }
    }
    if (residuals.length > 0) {
      out.description = mergeResidualDescription(out.description, residuals, depth, ancestors);
    }

    return out;
  } finally {
    ancestors.delete(source);
  }
}

export function normalizeAnthropicOutputSchema(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  if (!isRecord(schema)) {
    throw new Error("JSON schema must be an object");
  }
  return compileAnthropicSchemaNode(schema, 0, new Set());
}

export function isAnthropicOutputSchema(schema: Record<string, unknown>): boolean {
  try {
    normalizeAnthropicOutputSchema(schema);
    return true;
  } catch {
    return false;
  }
}

// Anthropic accepts `uri`, but OpenAI strict Structured Outputs documents a narrower
// string-format set. Keep this separate from ANTHROPIC_STRING_FORMATS: changing the Anthropic
// normalizer to satisfy the translated OpenAI route would silently remove native guidance.
const OPENAI_STRICT_STRING_FORMATS = new Set([
  "date-time", "time", "date", "duration", "email", "hostname", "ipv4", "ipv6", "uuid",
]);

const OPENAI_STRICT_COMMON_KEYWORDS = new Set([
  "$defs", "definitions", "$ref", "type", "title", "description", "enum", "const", "anyOf",
]);
const OPENAI_STRICT_OBJECT_KEYWORDS = new Set([
  "properties", "patternProperties", "required", "additionalProperties",
]);
const OPENAI_STRICT_STRING_KEYWORDS = new Set(["pattern", "format"]);
const OPENAI_STRICT_NUMBER_KEYWORDS = new Set([
  "multipleOf", "maximum", "exclusiveMaximum", "minimum", "exclusiveMinimum",
]);
const OPENAI_STRICT_ARRAY_KEYWORDS = new Set(["items", "minItems", "maxItems"]);
const OPENAI_STRICT_TYPES = new Set(["string", "number", "boolean", "integer", "object", "array", "null"]);
// Fine-tuned models implement a narrower documented Structured Outputs subset. Falling back to
// non-strict keeps the caller's schema intact; deleting these constraints would silently widen it.
const OPENAI_FINE_TUNED_UNSUPPORTED_KEYWORDS = new Set([
  "patternProperties", "pattern", "format",
  ...OPENAI_STRICT_NUMBER_KEYWORDS,
  "minItems", "maxItems",
]);

function openAiStrictSchemaTypes(value: unknown): Set<string> | null {
  if (value === undefined) return new Set();
  const values = typeof value === "string" ? [value] : value;
  if (!Array.isArray(values) || values.length === 0
    || values.some(type => typeof type !== "string" || !OPENAI_STRICT_TYPES.has(type))) return null;
  const types = new Set(values);
  if (types.size !== values.length) return null;
  // OpenAI documents unions through anyOf; the type-array shorthand is reserved for nullable fields.
  if (types.size > 1 && (types.size !== 2 || !types.has("null"))) return null;
  return types;
}

function hasOnlyOpenAiStrictKeywords(node: Record<string, unknown>, types: Set<string>): boolean {
  for (const key of Object.keys(node)) {
    if (OPENAI_STRICT_COMMON_KEYWORDS.has(key)) continue;
    if (types.has("object") && OPENAI_STRICT_OBJECT_KEYWORDS.has(key)) continue;
    if (types.has("string") && OPENAI_STRICT_STRING_KEYWORDS.has(key)) continue;
    if ((types.has("number") || types.has("integer")) && OPENAI_STRICT_NUMBER_KEYWORDS.has(key)) continue;
    if (types.has("array") && OPENAI_STRICT_ARRAY_KEYWORDS.has(key)) continue;
    return false;
  }
  return true;
}

/**
 * Can this schema preserve its object contract under OpenAI strict mode?
 *
 * OpenAI's structured-output strict mode demands exactly that, and rejects anything else with
 * `'required' is required to be supplied and to be an array including every key in properties`.
 * Anthropic has no such rule, so a caller's legal optional field makes an otherwise identical
 * schema a 400 on one vendor and fine on the other.
 *
 * A caller that marks a field optional means it. Rewriting `required` to satisfy strict mode
 * would silently change the contract the caller asked for, so the only honest answer is to stop
 * claiming strict for these schemas -- the schema is still sent and still honoured as guidance.
 */
export function satisfiesOpenAiStrictSchema(value: unknown, fineTuned = false): boolean {
  return checkOpenAiStrictSchema(value, fineTuned, 0, new Set());
}

function checkOpenAiStrictSchema(
  value: unknown,
  fineTuned: boolean,
  depth: number,
  ancestors: Set<object>,
): boolean {
  // Callers pass one schema node. Boolean/null/array schemas are outside the documented
  // Structured Outputs subset; schema lists such as anyOf are validated explicitly below.
  if (!isRecord(value) || depth > MAX_SCHEMA_DEPTH || ancestors.has(value)) return false;
  const node = value;
  ancestors.add(node);
  try {
    // This is a compatibility proof, so it fails closed on unknown schema keywords instead of
    // maintaining an inevitably incomplete denylist. The original schema is still forwarded.
    const types = openAiStrictSchemaTypes(ownProperty(node, "type"));
    if (!types || !hasOnlyOpenAiStrictKeywords(node, types)) return false;
    if (fineTuned && Object.keys(node).some(key => OPENAI_FINE_TUNED_UNSUPPORTED_KEYWORDS.has(key))) {
      return false;
    }
    if (Object.hasOwn(node, "$ref") && typeof node.$ref !== "string") return false;
    if (Object.hasOwn(node, "title") && typeof node.title !== "string") return false;
    if (Object.hasOwn(node, "description") && typeof node.description !== "string") return false;
    if (Object.hasOwn(node, "enum") && (!Array.isArray(node.enum) || node.enum.length === 0)) return false;
    if (Object.hasOwn(node, "format")) {
      if (typeof node.format !== "string" || !OPENAI_STRICT_STRING_FORMATS.has(node.format)) {
        return false;
      }
    }
    if (Object.hasOwn(node, "pattern") && typeof node.pattern !== "string") return false;
    for (const key of OPENAI_STRICT_NUMBER_KEYWORDS) {
      const constraint = ownProperty(node, key);
      if (Object.hasOwn(node, key) && (typeof constraint !== "number" || !Number.isFinite(constraint))) return false;
    }
    // JSON Schema requires a strictly positive divisor; a zero or negative one is a schema the
    // destination rejects, so it cannot be certified strict.
    if (Object.hasOwn(node, "multipleOf") && (node.multipleOf as number) <= 0) return false;
    for (const key of ["minItems", "maxItems"]) {
      const constraint = ownProperty(node, key);
      if (Object.hasOwn(node, key)
        && (typeof constraint !== "number" || !Number.isInteger(constraint) || constraint < 0)) return false;
    }
    const properties = ownProperty(node, "properties");
    const objectType = types.has("object");
    if (objectType || Object.hasOwn(node, "properties")) {
      // An object node must list every property in `required` AND close itself to extras. The
      // caller's schema is forwarded verbatim -- `isAnthropicOutputSchema` normalizes a CLONE for
      // its own acceptance check -- so an object that never said `additionalProperties: false`
      // reaches the wire without it and is refused, however complete its `required` is.
      // Anthropic's acceptance probe fills a missing/malformed property map on its clone;
      // that must not certify the unchanged bare object which actually reaches the wire.
      if (!isRecord(properties) || ownProperty(node, "additionalProperties") !== false) return false;
      // Strict mode also requires `required` to be supplied at all, even for an empty
      // `properties` map, so a missing array is not the same as an empty one.
      const rawRequired = ownProperty(node, "required");
      if (!Array.isArray(rawRequired)) return false;
      const keys = Object.keys(properties);
      const requiredKeys = new Set<unknown>(rawRequired);
      if (rawRequired.length !== keys.length || keys.some(key => !requiredKeys.has(key))) return false;
    }
    // Walk schema positions, not arbitrary JSON values: a property named `not` or an enum/const
    // value containing `properties` is data, not another schema node to certify or reject.
    for (const key of ["properties", "$defs", "definitions", "patternProperties"]) {
      if (!Object.hasOwn(node, key)) continue;
      const entries = node[key];
      if (!isRecord(entries)
        || !Object.values(entries).every(entry => checkOpenAiStrictSchema(entry, fineTuned, depth + 1, ancestors))) {
        return false;
      }
    }
    if (Object.hasOwn(node, "items") && !checkOpenAiStrictSchema(node.items, fineTuned, depth + 1, ancestors)) {
      return false;
    }
    if (Object.hasOwn(node, "anyOf")) {
      const anyOf = node.anyOf;
      if (!Array.isArray(anyOf) || anyOf.length === 0
        || !anyOf.every(entry => checkOpenAiStrictSchema(entry, fineTuned, depth + 1, ancestors))) {
        return false;
      }
    }
    return true;
  } finally {
    ancestors.delete(node);
  }
}

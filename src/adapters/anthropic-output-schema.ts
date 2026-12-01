/**
 * Normalize a JSON Schema to the documented Anthropic Structured Outputs subset:
 * - Objects are always closed (`additionalProperties: false`) with an explicit `properties` map.
 * - Root `$defs` stay intact when paired with a root `$ref`.
 * - At most one composition keyword is emitted (`anyOf`, `oneOf` mapped to `anyOf`, or `allOf`);
 *   otherwise `type` is required.
 * - Only Anthropic's documented string `format` values and array `minItems` of `0` or `1` remain
 *   as native schema keywords; unsupported constraints are appended to `description` as model guidance.
 * - Recursion depth is bounded fail-closed to protect against hostile or cyclic schemas.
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

const MAX_ANTHROPIC_SCHEMA_DEPTH = 64;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cloneLeafValue(value: unknown): unknown {
  return value !== null && typeof value === "object" ? structuredClone(value) : value;
}

function rewriteSubschema(value: unknown, depth: number): unknown {
  return isRecord(value) ? rewriteAnthropicSchemaNode(value, depth) : cloneLeafValue(value);
}

function rewriteSchemaMap(
  entries: Record<string, unknown>,
  depth: number,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(entries)) {
    const rewritten = rewriteSubschema(entry, depth);
    if (key === "__proto__") {
      Object.defineProperty(out, key, { value: rewritten, enumerable: true, writable: true, configurable: true });
    } else {
      out[key] = rewritten;
    }
  }
  return out;
}

function appendConstraintNotes(
  existingDescription: unknown,
  residuals: readonly [string, unknown][],
): string {
  const note = `{${residuals.map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join(", ")}}`;
  return typeof existingDescription === "string" ? `${existingDescription}\n\n${note}` : note;
}

function rewriteAnthropicSchemaNode(
  source: Record<string, unknown>,
  depth: number,
): Record<string, unknown> {
  if (depth > MAX_ANTHROPIC_SCHEMA_DEPTH) {
    throw new Error(`JSON schema exceeds maximum nesting depth of ${MAX_ANTHROPIC_SCHEMA_DEPTH}`);
  }

  const out: Record<string, unknown> = {};
  const consumed = new Set<string>();

  if (Object.hasOwn(source, "$defs")) {
    consumed.add("$defs");
    if (isRecord(source.$defs)) {
      out.$defs = rewriteSchemaMap(source.$defs, depth + 1);
    }
  }

  if (source.$ref !== undefined) {
    out.$ref = cloneLeafValue(source.$ref);
    return out;
  }

  const hasType = Object.hasOwn(source, "type");
  const type = source.type;
  if (hasType) consumed.add("type");

  if (Array.isArray(source.anyOf)) {
    consumed.add("anyOf");
    out.anyOf = source.anyOf.map(entry => rewriteSubschema(entry, depth + 1));
  } else if (Array.isArray(source.oneOf)) {
    consumed.add("oneOf");
    out.anyOf = source.oneOf.map(entry => rewriteSubschema(entry, depth + 1));
  } else if (Array.isArray(source.allOf)) {
    consumed.add("allOf");
    out.allOf = source.allOf.map(entry => rewriteSubschema(entry, depth + 1));
  } else {
    if (type === undefined) {
      throw new Error("JSON schema must have a type defined if anyOf/oneOf/allOf are not used");
    }
    out.type = cloneLeafValue(type);
  }

  if (Object.hasOwn(source, "description")) {
    consumed.add("description");
    if (source.description !== undefined) out.description = cloneLeafValue(source.description);
  }

  if (Object.hasOwn(source, "title")) {
    consumed.add("title");
    if (source.title !== undefined) out.title = cloneLeafValue(source.title);
  }

  if (type === "object") {
    consumed.add("properties");
    consumed.add("additionalProperties");
    out.properties = isRecord(source.properties)
      ? rewriteSchemaMap(source.properties, depth + 1)
      : {};
    out.additionalProperties = false;

    if (Object.hasOwn(source, "required")) {
      consumed.add("required");
      if (source.required !== undefined) out.required = cloneLeafValue(source.required);
    }
  } else if (type === "string") {
    if (typeof source.format === "string" && ANTHROPIC_STRING_FORMATS.has(source.format)) {
      consumed.add("format");
      out.format = source.format;
    }
  } else if (type === "array") {
    if (Object.hasOwn(source, "items")) {
      consumed.add("items");
      if (source.items !== undefined) out.items = rewriteSubschema(source.items, depth + 1);
    }

    if (source.minItems === 0 || source.minItems === 1) {
      consumed.add("minItems");
      out.minItems = source.minItems;
    }
  }

  const residuals: [string, unknown][] = [];
  for (const [key, value] of Object.entries(source)) {
    if (!consumed.has(key) && value !== undefined) {
      residuals.push([key, value]);
    }
  }
  if (residuals.length > 0) {
    out.description = appendConstraintNotes(out.description, residuals);
  }

  return out;
}

export function normalizeAnthropicOutputSchema(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  return rewriteAnthropicSchemaNode(schema, 0);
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
// string-format set. Keep this separate from SUPPORTED_STRING_FORMATS: changing the Anthropic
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
  // Callers pass one schema node. Boolean/null/array schemas are outside the documented
  // Structured Outputs subset; schema lists such as anyOf are validated explicitly below.
  if (!isRecord(value)) return false;
  const node = value;
  // This is a compatibility proof, so it fails closed on unknown schema keywords instead of
  // maintaining an inevitably incomplete denylist. The original schema is still forwarded.
  const types = openAiStrictSchemaTypes(node.type);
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
    const constraint = node[key];
    if (Object.hasOwn(node, key) && (typeof constraint !== "number" || !Number.isFinite(constraint))) return false;
  }
  // JSON Schema requires a strictly positive divisor; a zero or negative one is a schema the
  // destination rejects, so it cannot be certified strict.
  if (Object.hasOwn(node, "multipleOf") && (node.multipleOf as number) <= 0) return false;
  for (const key of ["minItems", "maxItems"]) {
    const constraint = node[key];
    if (Object.hasOwn(node, key)
      && (typeof constraint !== "number" || !Number.isInteger(constraint) || constraint < 0)) return false;
  }
  const properties = node.properties;
  const objectType = types.has("object");
  if (objectType || Object.hasOwn(node, "properties")) {
    // An object node must list every property in `required` AND close itself to extras. The
    // caller's schema is forwarded verbatim -- `isAnthropicOutputSchema` normalizes a CLONE for
    // its own acceptance check -- so an object that never said `additionalProperties: false`
    // reaches the wire without it and is refused, however complete its `required` is.
    // Anthropic's acceptance probe fills a missing/malformed property map on its clone;
    // that must not certify the unchanged bare object which actually reaches the wire.
    if (!isRecord(properties) || node.additionalProperties !== false) return false;
    // Strict mode also requires `required` to be supplied at all, even for an empty
    // `properties` map, so a missing array is not the same as an empty one.
    if (!Array.isArray(node.required)) return false;
    const keys = Object.keys(properties);
    const required: unknown[] = node.required;
    const requiredKeys = new Set(required);
    if (required.length !== keys.length || keys.some(key => !requiredKeys.has(key))) return false;
  }
  // Walk schema positions, not arbitrary JSON values: a property named `not` or an enum/const
  // value containing `properties` is data, not another schema node to certify or reject.
  for (const key of ["properties", "$defs", "definitions", "patternProperties"]) {
    if (!Object.hasOwn(node, key)) continue;
    const entries = node[key];
    if (!isRecord(entries)
      || !Object.values(entries).every(entry => satisfiesOpenAiStrictSchema(entry, fineTuned))) return false;
  }
  if (Object.hasOwn(node, "items") && !satisfiesOpenAiStrictSchema(node.items, fineTuned)) return false;
  if (Object.hasOwn(node, "anyOf")) {
    const anyOf = node.anyOf;
    if (!Array.isArray(anyOf) || anyOf.length === 0
      || !anyOf.every(entry => satisfiesOpenAiStrictSchema(entry, fineTuned))) {
      return false;
    }
  }
  return true;
}

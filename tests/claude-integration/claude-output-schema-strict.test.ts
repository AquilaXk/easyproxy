import { describe, expect, test } from "bun:test";
import {
  isAnthropicOutputSchema,
  normalizeAnthropicOutputSchema,
  satisfiesOpenAiStrictSchema,
} from "../../src/adapters/anthropic-output-schema";
import { anthropicToResponsesBody } from "../../src/claude/inbound";
import { formatFromOutputConfig } from "../../src/claude/inbound-model-options";
import { parseRequest } from "../../src/responses/parser";

type Schema = Record<string, unknown>;

function closedObject(properties: Schema = {}): Schema {
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
}

function expectTranslatedStrict(schema: Schema, strict: boolean): void {
  const before = structuredClone(schema);
  // Acceptance normalizes a clone; strict eligibility must describe the ORIGINAL wire schema.
  expect(isAnthropicOutputSchema(schema)).toBe(true);
  const format = formatFromOutputConfig({ format: { type: "json_schema", schema } });
  expect(format).toEqual({ type: "json_schema", name: "response", schema, strict });
  expect(format?.schema).toBe(schema);
  const body = anthropicToResponsesBody({
    model: "claude-sonnet-5", max_tokens: 256,
    messages: [{ role: "user", content: "Return JSON" }],
    output_config: { format: { type: "json_schema", schema } },
  });
  expect(parseRequest(body).options.textFormat).toEqual({ type: "json_schema", name: "response", schema, strict });
  expect(schema).toEqual(before);
}

describe("translated Anthropic structured output strict eligibility (#5901 follow-up)", () => {
  test.each([
    { type: "object" },
    { type: "object", additionalProperties: false, required: [] },
    { type: "object", properties: null, additionalProperties: false, required: [] },
    { type: "object", properties: [], additionalProperties: false, required: [] },
    { type: "object", properties: "invalid", additionalProperties: false, required: [] },
    { type: "object", properties: {} },
    { type: "object", properties: {}, required: [] },
    { type: "object", properties: {}, required: [], additionalProperties: true },
    { type: "object", properties: {}, additionalProperties: false },
  ])("does not certify an incomplete object: %j", schema => {
    expect(satisfiesOpenAiStrictSchema(schema)).toBe(false);
    expectTranslatedStrict(schema, false);
  });

  test.each([undefined, null, "answer", [], ["answer", "extra"], ["answer", "answer"], [123]]
    .map(required => ({ required })))(
    "requires exactly the declared property names: %j", ({ required }) => {
      const schema = { ...closedObject({ answer: { type: "string" } }), required };
      expect(satisfiesOpenAiStrictSchema(schema)).toBe(false);
      expectTranslatedStrict(schema, false);
    },
  );

  test.each([
    { payload: null },
    { payload: { type: "object" } },
    { payload: { type: ["object", "null"] } },
    { payload: { type: "array", items: { type: "object" } } },
    { payload: { anyOf: [{ type: "null" }, { type: "object" }] } },
    { payload: { anyOf: [null, { type: "string" }] } },
  ])("checks object contracts in nested schema positions: %j", properties => {
    const schema = closedObject(properties);
    expect(satisfiesOpenAiStrictSchema(schema)).toBe(false);
    expectTranslatedStrict(schema, false);
  });

  test("checks object contracts inside referenced definitions", () => {
    const schema = {
      ...closedObject({ payload: { $ref: "#/$defs/payload" } }),
      $defs: { payload: { type: "object" } },
    };
    expectTranslatedStrict(schema, false);
  });

  test.each(["allOf", "oneOf", "not", "dependentRequired", "dependentSchemas", "if", "then", "else",
    "additionalItems", "contains", "minContains", "maxContains", "prefixItems", "uniqueItems",
    "propertyNames", "minProperties", "maxProperties", "unevaluatedItems", "unevaluatedProperties"])(
    "does not claim unsupported strict keyword %s at a schema node", keyword => {
      const unsupported = {
        ...closedObject(),
        [keyword]: keyword === "allOf" ? [closedObject()] : keyword === "uniqueItems" ? true : {},
      };
      expectTranslatedStrict(unsupported, false);
      expectTranslatedStrict(closedObject({ payload: { type: "array", items: unsupported } }), false);
    },
  );

  test("an unsupported array constraint on a property survives with strict disabled", () => {
    const schema = closedObject({
      tags: { type: "array", items: { type: "string" }, uniqueItems: true },
    });
    expectTranslatedStrict(schema, false);
  });

  test("unknown schema keywords fail closed instead of waiting for another denylist entry", () => {
    for (const property of [
      { type: "string", contentEncoding: "base64" },
      { type: "string", minLength: 1 },
      { type: "string", default: "value" },
      { type: "string", examples: ["value"] },
      { type: "string", readOnly: true },
    ]) {
      expectTranslatedStrict(closedObject({ value: property }), false);
    }
  });

  test("OpenAI strict string formats use the documented subset without changing Anthropic acceptance", () => {
    const uriSchema = closedObject({ resource: { type: "string", format: "uri" } });
    expectTranslatedStrict(uriSchema, false);
    expect((uriSchema.properties as Schema).resource).toEqual({ type: "string", format: "uri" });

    for (const format of [
      "date-time", "time", "date", "duration", "email", "hostname", "ipv4", "ipv6", "uuid",
    ]) {
      expectTranslatedStrict(closedObject({ value: { type: "string", format } }), true);
    }
  });

  test("keeps complete empty, nested, array and nullable objects strict", () => {
    expectTranslatedStrict(closedObject(), true);
    const schema = {
      ...closedObject({
        empty: closedObject(),
        rows: { type: "array", items: closedObject({ answer: { type: "string" } }) },
        optionalValue: { ...closedObject(), type: ["object", "null"] },
        choice: { anyOf: [closedObject(), { type: "null" }] },
        referenced: { $ref: "#/$defs/payload" },
      }),
      $defs: { payload: closedObject({ next: { $ref: "#/$defs/payload" } }) },
    };
    expectTranslatedStrict(schema, true);
  });

  test("keeps documented type-specific constraints strict", () => {
    expectTranslatedStrict(closedObject({
      text: { type: "string", pattern: "^[a-z]+$", format: "hostname" },
      count: { type: "integer", minimum: 0, exclusiveMaximum: 10, multipleOf: 2 },
      rows: { type: "array", items: { type: "boolean" }, minItems: 1, maxItems: 3 },
    }), true);
  });

  test.each([0, -2])("does not certify a non-positive multipleOf: %d", multipleOf => {
    const schema = closedObject({ count: { type: "integer", multipleOf } });
    expect(satisfiesOpenAiStrictSchema(schema)).toBe(false);
    expect(satisfiesOpenAiStrictSchema(closedObject({ count: { type: "integer", multipleOf: 2 } }))).toBe(true);
  });

  test("fine-tuned targets preserve unsupported constraints with strict disabled", () => {
    const schema = closedObject({
      nested: {
        anyOf: [
          { type: "string", pattern: "^[a-z]+$" },
          { type: "array", items: { type: "integer", minimum: 0 }, maxItems: 3 },
        ],
      },
      mapped: { $ref: "#/$defs/mapped" },
    });
    schema.$defs = {
      mapped: {
        type: "object", properties: {}, required: [], additionalProperties: false,
        patternProperties: { "^x-": { type: "string" } },
      },
    };
    const before = structuredClone(schema);

    for (const model of ["ft:gpt-4.1-nano:org::name", "openai/ft:gpt-4.1-nano:org::name"]) {
      expect(formatFromOutputConfig({ format: { type: "json_schema", schema } }, model))
        .toEqual({ type: "json_schema", name: "response", schema, strict: false });
    }
    expect(formatFromOutputConfig({ format: { type: "json_schema", schema } }, "gpt-4.1-nano"))
      .toEqual({ type: "json_schema", name: "response", schema, strict: true });
    expect(schema).toEqual(before);
  });

  test("resolved modelMap targets control fine-tuned strict eligibility", () => {
    const constrained = closedObject({ value: { type: "string", format: "email" } });
    const raw = {
      model: "claude-sonnet-5", max_tokens: 256,
      messages: [{ role: "user", content: "Return JSON" }],
      output_config: { format: { type: "json_schema", schema: constrained } },
    };
    const fineTuned = anthropicToResponsesBody(raw, {
      modelMap: { "claude-sonnet-5": "openai/ft:gpt-4.1-nano:org::name" },
    });
    expect((fineTuned.text as { format: { strict: boolean } }).format.strict).toBe(false);
    expect(fineTuned.model).toBe("openai/ft:gpt-4.1-nano:org::name");

    const ordinary = anthropicToResponsesBody({ ...raw, output_config: {
      format: { type: "json_schema", schema: closedObject({ value: { type: "string" } }) },
    } }, {
      modelMap: { "claude-sonnet-5": "openai/ft:gpt-4.1-nano:org::name" },
    });
    expect((ordinary.text as { format: { strict: boolean } }).format.strict).toBe(true);
  });

  test("property names and literal data are not mistaken for schema keywords", () => {
    const schema = closedObject({
      not: { type: "string" }, allOf: { type: "string" }, properties: { type: "string" },
      example: {
        ...closedObject({ type: { type: "string" } }),
        enum: [{ type: "object", not: {}, properties: null }],
      },
    });
    expectTranslatedStrict(schema, true);
  });

  test.each(["anyOf", "oneOf"])("a root %s stays non-strict even with an explicit object type", keyword => {
    expectTranslatedStrict({ ...closedObject(), [keyword]: [closedObject()] }, false);
  });

  test.each([{ type: "string" }, { type: "array", items: { type: "string" } }])(
    "keeps non-object root behavior: %j", schema => expectTranslatedStrict(schema, false),
  );

  test("preserves optional fields and unsupported-schema rejection", () => {
    expectTranslatedStrict({ ...closedObject({ answer: { type: "string" } }), required: [] }, false);
    expect(formatFromOutputConfig({ format: { type: "json_schema", schema: { description: "no type" } } }))
      .toBeUndefined();
    expect(formatFromOutputConfig({ format: { type: "json_object" } })).toBeUndefined();
  });

  test("normalizes Anthropic structured output constraints without mutating input", () => {
    const input: Schema = {
      type: "object",
      description: "Root payload",
      additionalProperties: true,
      properties: {
        choice: { oneOf: [{ type: "string", format: "email" }, { type: "string", format: "regex", minLength: 2 }] },
        tags: { type: "array", items: { type: "string" }, minItems: 1 },
        many: { type: "array", description: "Needs two", items: { type: "string" }, minItems: 2 },
        combined: { allOf: [{ type: "object" }] },
      },
      required: ["choice"],
    };
    const snapshot = structuredClone(input);
    const out = normalizeAnthropicOutputSchema(input);

    expect(input).toEqual(snapshot);
    expect(out).toEqual({
      type: "object",
      description: "Root payload",
      additionalProperties: false,
      required: ["choice"],
      properties: {
        choice: {
          anyOf: [
            { type: "string", format: "email" },
            { type: "string", description: '{format: "regex", minLength: 2}' },
          ],
        },
        tags: { type: "array", items: { type: "string" }, minItems: 1 },
        many: { type: "array", description: "Needs two\n\n{minItems: 2}", items: { type: "string" } },
        combined: { allOf: [{ type: "object", properties: {}, additionalProperties: false }] },
      },
    });
  });

  test("rejects excessively nested and cyclic schemas fail-closed", () => {
    let deep: Schema = { type: "string" };
    for (let i = 0; i < 70; i += 1) {
      deep = { type: "array", items: deep };
    }
    expect(() => normalizeAnthropicOutputSchema(deep)).toThrow("maximum nesting depth");
    expect(isAnthropicOutputSchema(deep)).toBe(false);

    const cyclic: Schema = { type: "object", properties: {} };
    (cyclic.properties as Schema).self = cyclic;
    expect(() => normalizeAnthropicOutputSchema(cyclic)).toThrow("circular reference");
    expect(isAnthropicOutputSchema(cyclic)).toBe(false);

    const cyclicArr: unknown[] = [];
    cyclicArr.push(cyclicArr);
    for (const bad of [
      { type: "object", properties: {}, required: cyclicArr },
      { type: "array", items: cyclicArr },
      { $ref: cyclicArr },
      { type: "string", description: cyclicArr },
      { type: "string", title: cyclicArr },
    ] as Schema[]) {
      expect(() => normalizeAnthropicOutputSchema(bad)).toThrow("circular reference");
      expect(isAnthropicOutputSchema(bad)).toBe(false);
    }

    const cyclicStrict: Schema = { type: "object", properties: {}, required: ["self"], additionalProperties: false };
    (cyclicStrict.properties as Schema).self = cyclicStrict;
    expect(satisfiesOpenAiStrictSchema(cyclicStrict)).toBe(false);

    let deepStrict: Schema = { type: "string" };
    for (let i = 0; i < 100; i += 1) {
      deepStrict = { type: "object", properties: { a: deepStrict }, required: ["a"], additionalProperties: false };
    }
    expect(satisfiesOpenAiStrictSchema(deepStrict)).toBe(false);
    const deepDefs: Schema = {
      type: "object", properties: {}, required: [], additionalProperties: false,
      definitions: { nested: deepStrict },
    };
    expect(isAnthropicOutputSchema(deepDefs)).toBe(false);
    expect(satisfiesOpenAiStrictSchema(deepDefs)).toBe(false);

    const inherited = Object.create({ type: "string", format: "email" }) as Schema;
    expect(() => normalizeAnthropicOutputSchema(inherited)).toThrow("must have a type defined");
    expect(isAnthropicOutputSchema(inherited)).toBe(false);

    // Non-cyclic shared DAG references across sibling properties stay valid.
    const sharedLeaf = { type: "string", format: "email" };
    const dagSchema: Schema = closedObject({ first: sharedLeaf, second: sharedLeaf });
    expect(normalizeAnthropicOutputSchema(dagSchema)).toEqual(dagSchema);
    expect(satisfiesOpenAiStrictSchema(dagSchema)).toBe(true);

    const withProto = JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}') as Schema;
    const normalizedProto = normalizeAnthropicOutputSchema(withProto);
    const normalizedProps = normalizedProto.properties as Record<string, unknown>;
    expect(Object.getPrototypeOf(normalizedProps)).toBe(Object.prototype);
    expect(Object.hasOwn(normalizedProps, "__proto__")).toBe(true);
    expect(normalizedProps["__proto__"]).toEqual({ type: "string" });
  });
});

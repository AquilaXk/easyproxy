import { describe, expect, test } from "bun:test";
import { normalizeArgKeys } from "../../../src/adapters/cursor/arg-normalize";

const schema = {
  type: "object",
  properties: {
    path: { type: "string" },
    command: { type: "string" },
    old_string: { type: "string" },
    new_string: { type: "string" },
  },
};

describe("normalizeArgKeys", () => {
  test("renames a known alias to the schema-declared canonical key", () => {
    expect(normalizeArgKeys({ filepath: "a.txt" }, schema)).toEqual({ path: "a.txt" });
    expect(normalizeArgKeys({ cmd: "ls -la" }, schema)).toEqual({ command: "ls -la" });
    expect(normalizeArgKeys({ oldstring: "x", newstring: "y" }, schema)).toEqual({ old_string: "x", new_string: "y" });
  });

  test("leaves keys already matching the schema untouched", () => {
    const args = { path: "a.txt", command: "ls" };
    expect(normalizeArgKeys(args, schema)).toBe(args);
  });

  test("does not rename when the canonical key is not in the schema", () => {
    // `cmd`->`command` but this schema has no `command` property.
    const narrow = { type: "object", properties: { path: { type: "string" } } };
    expect(normalizeArgKeys({ cmd: "ls" }, narrow)).toEqual({ cmd: "ls" });
  });

  test("canonical key wins over alias regardless of property insertion order", () => {
    expect(normalizeArgKeys({ command: "canonical", cmd: "alias" }, schema)).toEqual({ command: "canonical" });
    expect(normalizeArgKeys({ cmd: "alias", command: "canonical" }, schema)).toEqual({ command: "canonical" });
    expect(normalizeArgKeys({ path: "real.txt", filepath: "alias.txt" }, schema)).toEqual({ path: "real.txt" });
    expect(normalizeArgKeys({ filepath: "alias.txt", path: "real.txt" }, schema)).toEqual({ path: "real.txt" });
  });

  test("alias-only payloads still rewrite to the canonical key", () => {
    expect(normalizeArgKeys({ cmd: "alias" }, schema)).toEqual({ command: "alias" });
    expect(normalizeArgKeys({ filepath: "a.txt" }, schema)).toEqual({ path: "a.txt" });
  });

  test("identical alias and canonical values keep only the canonical key", () => {
    expect(normalizeArgKeys({ command: "same", cmd: "same" }, schema)).toEqual({ command: "same" });
    expect(normalizeArgKeys({ cmd: "same", command: "same" }, schema)).toEqual({ command: "same" });
  });

  test("conflicting alias and canonical values keep only the canonical key", () => {
    expect(normalizeArgKeys({ command: "safe command", cmd: "different command" }, schema)).toEqual({
      command: "safe command",
    });
    expect(normalizeArgKeys({ cmd: "different command", command: "safe command" }, schema)).toEqual({
      command: "safe command",
    });
  });

  test("returns args unchanged when schema has no properties", () => {
    const args = { filepath: "a.txt" };
    expect(normalizeArgKeys(args, undefined)).toBe(args);
    expect(normalizeArgKeys(args, { type: "object" })).toBe(args);
  });

  test("is case-insensitive on the alias key", () => {
    expect(normalizeArgKeys({ FilePath: "a.txt" }, schema)).toEqual({ path: "a.txt" });
  });

  test("preserves unrelated unknown keys", () => {
    expect(normalizeArgKeys({ cmd: "ls", workdir: "C:/repo" }, schema)).toEqual({
      command: "ls",
      workdir: "C:/repo",
    });
  });

  test("normalizes case and separator variants directly from the tool schema", () => {
    const snakeSchema = {
      type: "object",
      properties: { file_path: { type: "string" }, old_string: { type: "string" } },
    };
    expect(normalizeArgKeys({ filePath: "a.ts", "Old-String": "x" }, snakeSchema)).toEqual({
      file_path: "a.ts",
      old_string: "x",
    });
  });

  test("keeps the first alias value when multiple aliases map to the same canonical key", () => {
    expect(normalizeArgKeys({ cmd: "first", script: "second" }, schema)).toEqual({
      command: "first",
    });
  });

  test("fails closed when a synonym group or folded collision matches multiple declared keys", () => {
    const dualPathSchema = {
      type: "object",
      properties: { path: { type: "string" }, file_path: { type: "string" } },
    };
    const args = { filename: "a.txt" };
    expect(normalizeArgKeys(args, dualPathSchema)).toBe(args);

    const dualFoldSchema = {
      type: "object",
      properties: { file_path: { type: "string" }, filePath: { type: "string" } },
    };
    const foldedCollision = { FilePath: "a.ts" };
    expect(normalizeArgKeys(foldedCollision, dualFoldSchema)).toBe(foldedCollision);
  });

  test("maps symmetric synonym pairs in both directions when uniquely declared", () => {
    const workdirSchema = { type: "object", properties: { workdir: { type: "string" } } };
    expect(normalizeArgKeys({ cwd: "/tmp" }, workdirSchema)).toEqual({ workdir: "/tmp" });

    const filePathSchema = { type: "object", properties: { file_path: { type: "string" } } };
    expect(normalizeArgKeys({ path: "src/app.ts" }, filePathSchema)).toEqual({ file_path: "src/app.ts" });
  });

  test("ignores non-object properties and handles prototype key names safely", () => {
    const args = { toString: "literal", filepath: "a.txt" };
    expect(normalizeArgKeys(args, { type: "object", properties: [] })).toBe(args);
    expect(normalizeArgKeys(args, schema)).toEqual({ toString: "literal", path: "a.txt" });

    // __proto__ must never fold onto an ordinary declared property such as `proto`.
    const protoSchema = { type: "object", properties: { proto: { type: "string" } } };
    const protoArgs = JSON.parse('{"__proto__":"http"}') as Record<string, unknown>;
    const normalized = normalizeArgKeys(protoArgs, protoSchema);
    expect(normalized).toBe(protoArgs);
    expect(Object.hasOwn(normalized, "proto")).toBe(false);
    expect(Object.hasOwn(normalized, "__proto__")).toBe(true);
  });
});

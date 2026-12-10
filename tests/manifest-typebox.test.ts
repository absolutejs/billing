import { describe, expect, test } from "bun:test";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { manifest } from "../src/manifest";

describe("manifest schemas use typebox 1.x", () => {
  test("settings is a typebox 1.x object schema", () => {
    expect(Type.IsObject(manifest.settings)).toBe(true);
    expect(Value.Default(manifest.settings, {})).toEqual({});
  });

  test("every tool input is a typebox 1.x object or union schema", () => {
    const entries = Object.entries(manifest.tools ?? {});
    expect(entries.length).toBeGreaterThan(0);
    for (const [name, tool] of entries) {
      const recognised = Type.IsObject(tool.input) || Type.IsUnion(tool.input);
      expect({ name, recognised }).toEqual({ name, recognised: true });
    }
  });
});

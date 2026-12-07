/**
 * jsonbObject and jsonbArray: what a jsonb column's value reads as, whether
 * the row holds the object itself or, written before the fix, its JSON text
 * as a jsonb string. The real-Postgres checks are in
 * jsonb-columns-postgres.test.ts.
 */

import { describe, it, expect } from "vitest";
import { jsonbArray, jsonbObject } from "../jsonb";

describe("jsonbObject", () => {
  it("returns an object as it is", () => {
    const value = { theme: "dark", digest: { weekly: true } };
    expect(jsonbObject(value)).toBe(value);
  });

  it("returns the object a JSON string holds", () => {
    expect(jsonbObject('{"theme":"dark","digest":{"weekly":true}}')).toEqual({ theme: "dark", digest: { weekly: true } });
  });

  it.each([
    ["an array", [1, 2]],
    ["a JSON string of an array", "[1,2]"],
    ["a string that is not JSON", "not json"],
    ["a JSON string of a string", '"text"'],
    ["a JSON string of null", "null"],
    ["a number", 3],
    ["null", null],
    ["undefined", undefined],
  ])("returns null for %s", (_, value) => {
    expect(jsonbObject(value)).toBeNull();
  });
});

describe("jsonbArray", () => {
  it("returns an array as it is", () => {
    const value = [{ platform: "instagram" }];
    expect(jsonbArray(value)).toBe(value);
  });

  it("returns the array a JSON string holds", () => {
    expect(jsonbArray('[{"platform":"instagram"}]')).toEqual([{ platform: "instagram" }]);
    expect(jsonbArray("[]")).toEqual([]);
  });

  it.each([
    ["an object", { a: 1 }],
    ["a JSON string of an object", '{"a":1}'],
    ["a string that is not JSON", "[not json"],
    ["a number", 3],
    ["null", null],
    ["undefined", undefined],
  ])("returns null for %s", (_, value) => {
    expect(jsonbArray(value)).toBeNull();
  });
});

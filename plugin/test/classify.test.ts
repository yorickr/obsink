import { describe, expect, it } from "vitest";
import { classify } from "../src/classify";

const opts = { pluginSync: () => false, pluginRuns: () => false };

describe("classify", () => {
  it.each([
    ["notes/a.md", { type: "note", format: "md" }],
    ["a.canvas", { type: "canvas", format: "canvas" }],
    ["a.base", { type: "data", format: "yaml" }],
    ["a.json", { type: "data", format: "json" }],
    ["a.png", { type: "blob", format: null }],
    [".obsidian/app.json", { type: "config", format: "json" }],
    [".DS_Store", null],
    [".obsidian/cache/x", null],
  ])("classifies %s", (path, expected) => {
    expect(classify(path, opts)).toEqual(expected);
  });
});

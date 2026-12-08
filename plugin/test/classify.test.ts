import { describe, expect, it } from "vitest";
import { classify } from "../src/classify";

const MIB = 1024 * 1024;
const opts = { configDir: ".obsidian", largeFileBytes: () => MIB, pluginSync: () => false, pluginRuns: () => false };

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

  it.each([
    ["config/app.json", { type: "config", format: "json" }],
    [".obsidian/app.json", null],
    ["config/community-plugins.json", null],
    [".trash/a.md", null],
    ["a/.git/x", null],
  ])("classifies %s with the config folder `config`", (path, expected) => {
    expect(classify(path, { ...opts, configDir: "config" })).toEqual(expected);
  });

  it("keeps a file at the large file limit", () => {
    expect(classify("a.md", opts, MIB)).toEqual({ type: "note", format: "md" });
  });

  it.each(["a.md", "a.canvas", "a.json", "a.yaml"])("makes %s over the limit a blob", (path) => {
    expect(classify(path, opts, MIB + 1)).toEqual({ type: "blob", format: null });
  });

  it("keeps a config file over the limit", () => {
    expect(classify(".obsidian/app.json", opts, MIB + 1)?.type).toBe("config");
  });
});

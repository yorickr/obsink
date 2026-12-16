import { describe, expect, it } from "vitest";
import { classify, hiddenSkipped } from "../src/classify";
import { compileAllowlist } from "../src/paths";
import { DEFAULT_ALLOWLIST } from "../src/protocol-constants";

const MIB = 1024 * 1024;
const opts = {
  configDir: ".obsidian",
  allowlist: compileAllowlist(DEFAULT_ALLOWLIST),
  largeFileBytes: () => MIB,
  pluginSync: () => false,
  pluginRuns: () => false,
};

describe("classify", () => {
  it.each([
    ["notes/a.md", { type: "note", format: "md" }],
    ["a.canvas", { type: "canvas", format: "canvas" }],
    ["a.base", { type: "data", format: "yaml" }],
    ["a.json", { type: "data", format: "json" }],
    ["a.png", { type: "blob", format: null }],
    [".obsidian/app.json", { type: "config", format: "json" }],
    [".DS_Store", null],
    [".git/config", null],
    ["a/.hidden/b.md", null],
    ["a.zip", null],
    ["a.md.swp", null],
    ["4913", null],
    ["notes/a.txt", { type: "blob", format: null }],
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

  const allow = (...patterns: string[]) => ({ ...opts, allowlist: compileAllowlist(patterns) });

  it("syncs only the settings file with an empty allowlist", () => {
    expect(classify(".obsidian/obsink-settings.json", allow())).toEqual({ type: "config", format: "json" });
    expect(classify("a.md", allow())).toBeNull();
  });

  it("takes a type that the allowlist adds", () => {
    expect(classify("a.zip", allow("**/*.zip"))).toEqual({ type: "blob", format: null });
  });

  it("reads `.obsidian` in a pattern as the config folder", () => {
    expect(classify("config/app.json", { ...allow(".obsidian/**"), configDir: "config" })?.type).toBe("config");
  });

  it("does not skip a hidden folder that the allowlist names", () => {
    expect(hiddenSkipped(".git/config", opts)).toBe(true);
    expect(hiddenSkipped(".git/config", allow(".git/**"))).toBe(false);
  });
});

import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("obsidian", () => ({ TFile: class {}, TFolder: class {}, requestUrl: vi.fn() }));

import { ObsidianFS } from "../src/obsidian-fs";
import { ObsidianInternals } from "../src/obsidian-internals";
import { rmSync } from "node:fs";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "obsink-prune-"));
  const adapter = {
    getFullPath: (p: string) => join(root, p),
    list: async () => ({ files: [], folders: [] }),
    rmdir: async (p: string) => rmSync(join(root, p), { recursive: true }),
  };
  const fs = new ObsidianFS({ vault: { adapter } } as never, new ObsidianInternals({ vault: { adapter } } as never));
  return { root, fs };
}

describe("pruneEmptyDirs", () => {
  it("prune_keeps_folder_with_hidden_file", async () => {
    const { root, fs } = setup();
    mkdirSync(join(root, "a/b"), { recursive: true });
    writeFileSync(join(root, "a/b/.keep"), "");
    await fs.pruneEmptyDirs("a/b/x.md");
    expect(existsSync(join(root, "a/b/.keep"))).toBe(true);
  });

  it("removes a folder without hidden entries", async () => {
    const { root, fs } = setup();
    mkdirSync(join(root, "a/b"), { recursive: true });
    await fs.pruneEmptyDirs("a/b/x.md");
    expect(existsSync(join(root, "a"))).toBe(false);
  });
});

import { describe, expect, it, vi } from "vitest";

vi.mock("obsidian", () => ({ TFile: class {}, TFolder: class {}, requestUrl: vi.fn() }));

import { ObsidianFS } from "../src/obsidian-fs";
import { ObsidianInternals } from "../src/obsidian-internals";

/** A vault with the config folder `config`. The adapter lists and removes from `dirs`. */
function fakeVault(dirs: Record<string, { files: string[]; folders: string[] }>) {
  const removed: string[] = [];
  const written: string[] = [];
  const adapter = {
    list: async (dir: string) => dirs[dir] ?? { files: [], folders: [] },
    rmdir: async (dir: string) => void removed.push(dir),
    exists: async () => true,
    mkdir: async () => {},
    write: async (path: string) => void written.push(path),
  };
  const app = {
    vault: { configDir: "config", adapter, getFiles: () => [{ path: "a.md" }], getAbstractFileByPath: () => null },
  };

  return { fs: new ObsidianFS(app as never, new ObsidianInternals(app as never)), removed, written };
}

describe("ObsidianFS with the config folder `config`", () => {
  it("lists the files of the config folder", async () => {
    const { fs } = fakeVault({ config: { files: ["config/app.json"], folders: [] } });
    expect(await fs.list()).toEqual(["a.md", "config/app.json"]);
  });

  it("writes a config file through the adapter", async () => {
    const { fs, written } = fakeVault({});
    await fs.write("config/app.json", "{}");
    expect(written).toEqual(["config/app.json"]);
  });

  it("keeps the empty config folder", async () => {
    const { fs, removed } = fakeVault({});
    await fs.pruneEmptyDirs("config/snippets/a.css");
    expect(removed).toEqual(["config/snippets"]);
  });
});

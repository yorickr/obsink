import { describe, expect, it, vi } from "vitest";

vi.mock("obsidian", () => ({ TFile: class {}, TFolder: class {}, requestUrl: vi.fn() }));

import { ObsidianFS } from "../src/obsidian-fs";
import { ObsidianInternals } from "../src/obsidian-internals";

function diskVault(disk: Map<string, string>) {
  const adapter = {
    list: async () => ({ files: [], folders: [] }),
    rmdir: async () => {},
    exists: async () => true,
    mkdir: async () => {},
    read: async (path: string) => disk.get(path) ?? "",
    write: async (path: string, content: string) => void disk.set(path, content),
  };
  const app = {
    vault: { configDir: "config", adapter, getFiles: () => [], getAbstractFileByPath: () => null },
  };

  return new ObsidianFS(app as never, new ObsidianInternals(app as never));
}

describe("a config write with a base", () => {
  it("does not overwrite a disk edit made after the base was read", async () => {
    const disk = new Map([["config/app.json", '{"user":"edit"}']]);
    const fs = diskVault(disk);
    const wrote = await fs.write("config/app.json", '{"synced":true}', '{"old":true}');
    expect(wrote).toBe(false);
    expect(disk.get("config/app.json")).toBe('{"user":"edit"}');
  });

  it("writes when the disk still matches the base", async () => {
    const disk = new Map([["config/app.json", '{"old":true}']]);
    const fs = diskVault(disk);
    const wrote = await fs.write("config/app.json", '{"synced":true}', '{"old":true}');
    expect(wrote).toBe(true);
    expect(disk.get("config/app.json")).toBe('{"synced":true}');
  });
});

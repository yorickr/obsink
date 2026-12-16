import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { VaultSettingsStore, parseVaultSettings } from "../src/settings";
import { FakeFS } from "./support/fs";
import { useCluster } from "./support/cluster";
import { indexed, settle, waitFor } from "./support/client";

interface Case {
  name: string;
  input: string;
  valid: boolean;
  values?: Record<string, unknown>;
}

const cases: Case[] = JSON.parse(
  readFileSync(new URL("../../protocol/vectors/settings.json", import.meta.url), "utf8"),
).cases;
const limit = (value: number) => JSON.stringify({ largeFileLimitMiB: value });

describe("settings file", () => {
  it.each(cases)("parses $name like the CLI", ({ input, valid, values }) => {
    if (valid) expect(parseVaultSettings(input)).toMatchObject(values!);
    else expect(() => parseVaultSettings(input)).toThrow();
  });

  it("keeps the last valid values", async () => {
    const fs = new FakeFS();
    const store = new VaultSettingsStore();
    await fs.write(store.path, limit(25));
    expect(await store.reload(fs)).toBe(true);
    await fs.write(store.path, limit(0));
    expect(await store.reload(fs)).toBe(false);
    expect(store.problem).toContain("not valid");
    expect(store.current.largeFileLimitMiB).toBe(25);
    await fs.remove(store.path);
    expect(await store.reload(fs)).toBe(true);
    expect(store.current.largeFileLimitMiB).toBe(10);
  });

  it("keeps an unknown key on save", async () => {
    const fs = new FakeFS();
    const store = new VaultSettingsStore();
    await fs.write(store.path, '{"other": true}');
    await store.save(fs, { largeFileLimitMiB: 12 });
    expect(JSON.parse(await fs.read(store.path))).toEqual({ other: true, largeFileLimitMiB: 12 });
  });
});

describe("settings sync", () => {
  const cluster = useCluster();

  it("brings a change on A to B", async () => {
    const [a, b] = await cluster.pairOf();
    a.fs.userWrite(a.vaultSettings.path, limit(25));
    await waitFor(() => b.vaultSettings.current.largeFileLimitMiB === 25, "the limit on B");
    a.fs.userWrite(a.vaultSettings.path, limit(30));
    await waitFor(() => b.vaultSettings.current.largeFileLimitMiB === 30, "the new limit on B");
  });

  it("applies a limit from another device to a new note", async () => {
    const [a, b] = await cluster.pairOf();
    a.fs.userWrite(a.vaultSettings.path, limit(1));
    await waitFor(() => b.vaultSettings.current.largeFileLimitMiB === 1, "the limit on B");
    const note = "a line of text\n".repeat(150_000);
    b.fs.userWrite("big.md", note);
    await waitFor(() => a.fs.text("big.md") === note, "big.md on A");
    expect(a.engine.recByPath("big.md")?.type).toBe("blob");
  });

  it("makes no settings file in a new vault", async () => {
    const [a, b] = await cluster.pairOf();
    a.fs.userWrite("a.md", "hello");
    await waitFor(() => indexed(b, "a.md"), "a.md on B");
    await settle();
    expect(a.fs.files.has(a.vaultSettings.path)).toBe(false);
    expect(b.fs.files.has(b.vaultSettings.path)).toBe(false);
  });
});

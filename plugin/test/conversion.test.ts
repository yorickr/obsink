import { describe, expect, it } from "vitest";
import { useCluster, type Cluster } from "./support/cluster";
import { indexed, settle, waitFor, type TestClient } from "./support/client";

const LIMIT_1_MIB = '{"largeFileLimitMiB": 1}';
const BIG = "a line of text\n".repeat(150_000);

const typeOf = (c: TestClient, path: string) => c.engine.recByPath(path)?.type;
const idOf = (c: TestClient, path: string) => c.engine.recByPath(path)?.file;
const has = (c: TestClient, path: string, text: string) => c.fs.text(path) === text;

/** Two devices with a limit of 1 MiB and one synced note. */
async function withNote(cluster: Cluster): Promise<[TestClient, TestClient]> {
  const [a, b] = await cluster.pairOf();
  a.fs.userWrite(a.vaultSettings.path, LIMIT_1_MIB);
  await waitFor(() => b.vaultSettings.current.largeFileLimitMiB === 1, "the limit on B");
  a.fs.userWrite("n.md", "small\n");
  await waitFor(() => has(b, "n.md", "small\n"), "n.md on B");
  await settle();
  return [a, b];
}

describe("type conversion", () => {
  const cluster = useCluster();

  it("converts a note to a blob and back on an edit", async () => {
    const [a, b] = await withNote(cluster);
    const id = idOf(a, "n.md");
    a.fs.userWrite("n.md", BIG);
    await waitFor(() => has(b, "n.md", BIG), "the blob on B");
    await settle();
    expect([typeOf(a, "n.md"), typeOf(b, "n.md")]).toEqual(["blob", "blob"]);
    b.fs.userWrite("n.md", "small again\n");
    await waitFor(() => has(a, "n.md", "small again\n"), "the note on A");
    await settle();
    expect([typeOf(a, "n.md"), typeOf(b, "n.md")]).toEqual(["note", "note"]);
    expect([idOf(a, "n.md"), idOf(b, "n.md")]).toEqual([id, id]);
    a.fs.userWrite("n.md", "small again\nand more\n");
    await waitFor(() => has(b, "n.md", "small again\nand more\n"), "the next edit on B");
  });

  it("keeps the type of a file without an edit, also on a rename", async () => {
    const [a, b] = await cluster.pairOf();
    a.fs.userWrite("n.md", BIG);
    await waitFor(() => has(b, "n.md", BIG), "n.md on B");
    a.fs.userWrite(a.vaultSettings.path, LIMIT_1_MIB);
    await waitFor(() => b.vaultSettings.current.largeFileLimitMiB === 1, "the limit on B");
    await settle();
    const id = idOf(a, "n.md");
    await a.fs.rename("n.md", "m.md");
    await waitFor(() => has(b, "m.md", BIG), "m.md on B");
    await settle();
    expect([typeOf(a, "m.md"), typeOf(b, "m.md")]).toEqual(["note", "note"]);
    expect(idOf(b, "m.md")).toBe(id);
  });

  it("keeps unsent edits on the other device as a conflict copy", async () => {
    const [a, b] = await withNote(cluster);
    await cluster.offline(b);
    b.fs.userWrite("n.md", "edit on B\n");
    await settle();
    a.fs.userWrite("n.md", BIG);
    await settle();
    cluster.resumeAll(b);
    await waitFor(() => has(b, "n.md", BIG), "the blob on B");
    await settle();
    const copy = [...b.fs.files.keys()].find((path) => path.includes("conflict"));
    expect(b.fs.text(copy!)).toBe("edit on B\n");
  });

  it("lists the versions from before the conversion", async () => {
    const [a] = await withNote(cluster);
    a.fs.userWrite("n.md", BIG);
    await waitFor(() => typeOf(a, "n.md") === "blob", "a blob");
    await settle();
    a.fs.userWrite("n.md", "small again\n");
    await waitFor(() => typeOf(a, "n.md") === "note", "a note");
    await settle();
    const versions = await a.engine.blobs.listBlobVersions("n.md");
    expect(versions.length).toBe(1);
    await a.engine.blobs.restoreBlobVersion("n.md", versions[0].rev);
    await waitFor(() => has(a, "n.md", BIG) && typeOf(a, "n.md") === "blob", "the restored blob");
  });

  it("converts a data file in a renamed config folder on its next edit", async () => {
    const a = await cluster.client("A");
    a.fs.userWrite("config/app.json", '{"a": 1}');
    await waitFor(() => indexed(a, "config/app.json"), "app.json on the server");
    await settle();
    const id = idOf(a, "config/app.json");
    expect(typeOf(a, "config/app.json")).toBe("data");
    await a.stop();
    const auth = (a.engine as any).o.auth;
    const next = await cluster.client("A", { fs: a.fs, vaultId: a.vaultId, auth, configDir: "config" });
    next.fs.userWrite("config/app.json", '{"a": 2}');
    await waitFor(() => typeOf(next, "config/app.json") === "config", "a config file");
    expect(idOf(next, "config/app.json")).toBe(id);
  });
});

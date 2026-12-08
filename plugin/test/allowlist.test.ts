import { describe, expect, it } from "vitest";
import { useCluster } from "./support/cluster";
import { indexed, livePaths, settle, waitFor, type TestClient } from "./support/client";

const NOTE = "private/a.md";
const NARROW = JSON.stringify({ allowlist: [".obsidian/**"] });

describe("allowlist", () => {
  const cluster = useCluster();

  /** A narrows its allowlist while offline, so B does not have the setting yet. */
  async function narrowOffline(a: TestClient): Promise<void> {
    await cluster.offline(a);
    a.fs.userWrite(a.vaultSettings.path, NARROW);
    await waitFor(() => a.vaultSettings.current.allowlist.length === 1, "the allowlist on A");
  }

  async function shared(): Promise<[TestClient, TestClient]> {
    const [a, b] = await cluster.pairOf();
    b.fs.userWrite(NOTE, "one");
    await waitFor(() => a.fs.text(NOTE) === "one", "the note on A");
    await settle();

    return [a, b];
  }

  it("does not download an excluded file", async () => {
    const [a, b] = await cluster.pairOf();
    await narrowOffline(a);
    b.fs.userWrite(NOTE, "one");
    await waitFor(() => indexed(b, NOTE), "the note on the server");
    cluster.resumeAll(a);
    await settle(600);
    expect(a.fs.files.has(NOTE)).toBe(false);
  });

  it("keeps the file on a remote edit", async () => {
    const [a, b] = await shared();
    await narrowOffline(a);
    b.fs.userWrite(NOTE, "two");
    await settle(600);
    cluster.resumeAll(a);
    await settle(600);
    expect(a.fs.text(NOTE)).toBe("one");
  });

  it("keeps the file on a remote delete", async () => {
    const [a, b] = await shared();
    await narrowOffline(a);
    b.fs.userRemove(NOTE);
    await settle(600);
    cluster.resumeAll(a);
    await settle(600);
    expect(a.fs.text(NOTE)).toBe("one");
  });

  it("does not send a local delete of an excluded file", async () => {
    const [a] = await shared();
    a.fs.userWrite(a.vaultSettings.path, NARROW);
    await waitFor(() => a.vaultSettings.current.allowlist.length === 1, "the allowlist on A");
    await settle();
    a.fs.userRemove(NOTE);
    await settle(600);
    expect(livePaths(a)).toContain(NOTE);
  });

  it("keeps the previous rules after an invalid value", async () => {
    const [a, b] = await cluster.pairOf();
    a.fs.userWrite(a.vaultSettings.path, JSON.stringify({ allowlist: ["a//b"] }));
    b.fs.userWrite(NOTE, "one");
    await waitFor(() => a.fs.text(NOTE) === "one", "the note on A");
  });
});

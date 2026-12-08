import { describe, expect, it } from "vitest";
import { fileId, indexed, waitFor } from "./support/client";
import { useCluster } from "./support/cluster";
import { sql } from "./support/server";

const cl = useCluster();

describe("an index entry with an unknown file type", () => {
  it("is skipped, with one audit error row and one notice, and the other entries sync", async () => {
    const a = await cl.client("A");
    a.fs.userWrite("odd.md", "odd");
    await waitFor(() => indexed(a, "odd.md"), "odd indexed");
    a.fs.userWrite("good.md", "good");
    await waitFor(() => indexed(a, "good.md"), "good indexed");
    sql(cl.server, `UPDATE files SET type = 'folder' WHERE file = '${fileId(a, "odd.md")}'`);

    const b = await cl.client("B");
    await waitFor(() => b.fs.files.has("good.md"), "good synced");

    expect(b.fs.files.has("odd.md")).toBe(false);
    expect(b.notices).toEqual([expect.stringContaining('unknown file type "folder"')]);
    const errors = async () => (await b.engine.auditLog()).filter((entry) => entry.kind === "error" && entry.deviceName === "B");
    await waitFor(async () => (await errors()).length === 1, "audit row");
  });
});

import { describe, expect, it } from "vitest";
import { indexed, makeClient, settle, waitFor } from "./support/client";
import { useCluster } from "./support/cluster";

const cl = useCluster();

describe("unreadable folder at startup", () => {
  it("an unreadable folder at startup does not delete its synced files on other devices", async () => {
    const [a, b] = await cl.pairOf();
    const paths = ["g8/x0.md", "g8/x1.md", "g8/x2.md"];
    for (const p of paths) a.fs.userWrite(p, "body of " + p);
    await waitFor(() => paths.every((p) => indexed(b, p)), "files on B");
    await settle(500);
    await a.stop();

    const fs = a.fs;
    const list = fs.list.bind(fs);
    const stat = fs.stat.bind(fs);
    fs.list = async () => {
      const files = await list();
      if (files.some((p) => p.startsWith("g8/"))) throw new Error("EACCES g8");

      return files;
    };
    fs.stat = async (p: string) => (p.startsWith("g8/") ? null : stat(p));
    const a2 = await makeClient(cl.server, "A", cl.master, {
      fs,
      vaultId: a.vaultId,
      auth: (a.engine as any).o.auth,
    });
    cl.track(a2);
    await settle(1500);

    expect(paths.every((p) => b.fs.files.has(p))).toBe(true);
  });
});

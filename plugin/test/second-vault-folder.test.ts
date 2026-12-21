import { describe, expect, it } from "vitest";
import { FakeFS } from "./support/fs";
import { indexed, makeClient, settle, waitFor } from "./support/client";
import { useCluster } from "./support/cluster";

const cl = useCluster();

describe("second vault folder", () => {
  it("a second vault folder with the same vault id keeps the files it never had on other devices", async () => {
    const [a, b] = await cl.pairOf();
    const paths = ["v/x0.md", "v/x1.md", "v/x2.md"];

    for (const p of paths) a.fs.userWrite(p, "body of " + p);

    await waitFor(() => paths.every((p) => indexed(b, p)), "files on B");
    await settle(500);
    await a.stop();

    const second = new FakeFS();

    second.userWrite("v/x0.md", "body of v/x0.md");
    const a2 = await makeClient(cl.server, "A", cl.master, {
      fs: second,
      vaultId: a.vaultId,
      folder: "/vaults/second",
      auth: (a.engine as any).o.auth,
    });

    cl.track(a2);
    await settle(1500);

    expect(paths.every((p) => b.fs.files.has(p))).toBe(true);
  });
});

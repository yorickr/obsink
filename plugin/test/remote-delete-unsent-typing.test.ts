import { describe, expect, it } from "vitest";
import { fileId, settle, sleep, waitFor } from "./support/client";
import { useCluster } from "./support/cluster";

const cl = useCluster();

async function typeUnsent(b: any, path: string, text: string) {
  const doc = await b.engine.loadDoc(fileId(b, path));
  doc.bound = { handle: { destroy() {} } };
  const engine = b.engine as any;
  engine.canPush = () => false;
  const yText = doc.ydoc.getText("body");
  doc.ydoc.transact(() => yText.insert(yText.length, text), "editor");
  await sleep(100);
  return {
    release: () => {
      delete engine.canPush;
      void engine.pushLocal(() => true);
    },
  };
}

const typedSomewhere = (cs: any[]): boolean =>
  cs.some((c) => [...c.fs.files.values()].some((f: any) => new TextDecoder().decode(f.data).includes("typed")));

describe("a remote delete while typing is not sent yet", () => {
  it("control: typed text reaches another device when no delete comes", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("n.md", "base\n");
    await waitFor(() => b.fs.text("n.md") === "base\n", "on B");
    await settle();
    const { release } = await typeUnsent(b, "n.md", "typed\n");
    release();
    await waitFor(() => (a.fs.text("n.md") ?? "").includes("typed"), "typed text on A");
  });

  it("keeps the typed text when the remote delete arrives first", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("n.md", "base\n");
    await waitFor(() => b.fs.text("n.md") === "base\n", "on B");
    await settle();
    const { release } = await typeUnsent(b, "n.md", "typed\n");

    a.fs.userRemove("n.md");
    await waitFor(() => (b.engine as any).files.get(fileId(b, "n.md"))?.deleted === true, "delete recorded on B");
    await sleep(500);
    release();
    await waitFor(() => typedSomewhere([a, b]), "typed text kept on a device");
    expect(typedSomewhere([a, b])).toBe(true);
  });
});

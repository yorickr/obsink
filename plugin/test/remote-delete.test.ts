import { describe, expect, it } from "vitest";
import { fileId, gatedHttp, indexed, settle, sleep, waitFor } from "./support/client";
import { useCluster } from "./support/cluster";

const cl = useCluster();
const bytes = (text: string) => new TextEncoder().encode(text);

describe("remote delete", () => {
  it("keeps an attachment that was never synced", async () => {
    const gate = gatedHttp();
    gate.down = true;
    const a = await cl.client("A");
    const b = await cl.client("B", { http: gate.http });
    a.fs.userWrite("x.png", "theirs");
    await waitFor(() => indexed(b, "x.png"), "record on B");
    await settle();
    const id = fileId(b, "x.png");
    b.fs.files.set("x.png", { data: bytes("mine"), mtime: 1 });

    a.fs.userRemove("x.png");
    await waitFor(() => (b.engine as any).files.get(id).deleted, "delete on B");
    await sleep(500);
    expect(b.fs.text("x.png")).toBe("mine");
  });
});

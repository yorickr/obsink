import { describe, it, expect } from "vitest";
import * as Y from "yjs";
import { PREFIX } from "../src/keys";
import { backupData, restoreData } from "./support/server";
import { makeClient, waitFor, settle, indexed, fileId } from "./support/client";
import { useCluster } from "./support/cluster";

const cl = useCluster();

describe("lost updates pulled, then the device restarts", () => {
  it("sends a local edit that the server lost after the device restarts", async () => {
    const a = await cl.client("A");
    a.fs.userWrite("note.md", "v1");
    await waitFor(() => indexed(a, "note.md"), "note indexed");
    await settle(500);
    await a.stop();
    await cl.restart();
    const backup = backupData(cl.server);

    const a2 = await makeClient(cl.server, "A", cl.master, {
      fs: a.fs,
      vaultId: a.vaultId,
      auth: (a.engine as any).o.auth,
    });
    cl.track(a2);
    await waitFor(() => a2.engine.connected, "A connected");
    await settle(300);
    a2.fs.userWrite("note.md", "edit E");
    await settle(800);
    const id = fileId(a2, "note.md");
    await a2.stop();

    const a2b = await makeClient(cl.server, "A", cl.master, {
      fs: a2.fs,
      vaultId: a2.vaultId,
      auth: (a2.engine as any).o.auth,
    });
    cl.track(a2b);
    await waitFor(() => a2b.engine.connected, "A reconnected and pulled");
    await settle(800);
    const before = (a2b.engine as any).state.doc(id).cursor as number;
    await waitFor(async () => (await a2b.kv.get(PREFIX.CURSOR + id)) === before, "cursor persisted");
    await a2b.stop();

    await cl.server.halt();
    restoreData(cl.server, backup);
    await cl.restart();

    const a3 = await makeClient(cl.server, "A", cl.master, {
      fs: a2.fs,
      vaultId: a2.vaultId,
      auth: (a2.engine as any).o.auth,
      start: false,
    });
    cl.track(a3);
    (a3.engine as any).canPush = () => false;
    await a3.engine.start();
    await waitFor(
      async () => (await a3.kv.get(PREFIX.CURSOR + id)) === 1,
      "cursor lowered after the lost-updates pull",
    );
    await settle(300);
    expect(
      Buffer.from((await a3.kv.get<Uint8Array>(PREFIX.STATE_VECTOR + id)) ?? []).equals(
        Buffer.from(Y.encodeStateVector(new Y.Doc())),
      ),
    ).toBe(true);
    expect(await a3.kv.get(PREFIX.DIRTY + id)).toBe(true);
    await a3.stop();

    const a4 = await makeClient(cl.server, "A", cl.master, {
      fs: a3.fs,
      vaultId: a3.vaultId,
      auth: (a3.engine as any).o.auth,
    });
    cl.track(a4);
    await waitFor(() => a4.engine.connected, "A connected after the restart");
    await settle(800);

    const c = await makeClient(cl.server, "C", cl.master);
    cl.track(c);
    await waitFor(() => c.fs.text("note.md") === "edit E", "edit E reaches a fresh device");
    expect(c.fs.text("note.md")).toBe("edit E");
  });
});

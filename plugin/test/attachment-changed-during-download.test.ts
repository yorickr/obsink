import { describe, expect, it } from "vitest";
import { indexed, settle, sleep, waitFor } from "./support/client";
import { useCluster } from "./support/cluster";
import { fetchHttp, type Http } from "../src/http";

const cl = useCluster();
const enc = (s: string) => new TextEncoder().encode(s);

/** An HTTP client that holds each blob download until `release` is called. */
function heldHttp() {
  const held: (() => void)[] = [];
  const state = { hold: false, waiting: () => held.length, release: () => held.splice(0).forEach((go) => go()) };
  const http: Http = {
    async request(method, url, opts) {
      if (state.hold && method === "GET" && url.includes("/blob/")) await new Promise<void>((go) => held.push(go));
      return fetchHttp.request(method, url, opts);
    },
  };
  return { http, state };
}

describe("a local change while an attachment downloads", () => {
  it("does not bring back a deleted file", async () => {
    const { http, state } = heldHttp();
    const a = await cl.client("A");
    const b = await cl.client("B", { http });
    a.fs.userWrite("p.png", enc("v1"));
    await waitFor(() => b.fs.text("p.png") === "v1" && indexed(b, "p.png"), "v1 on B");
    await settle();
    state.hold = true;
    a.fs.userWrite("p.png", enc("v2 from A"));
    await waitFor(() => state.waiting() > 0, "download on B");
    b.fs.userRemove("p.png");
    state.hold = false;
    state.release();
    await settle(1000);
    expect([a.fs.paths(), b.fs.paths()]).toEqual([[], []]);
  });

  it("keeps a new file at the path as a copy", async () => {
    const { http, state } = heldHttp();
    const a = await cl.client("A");
    const b = await cl.client("B", { http });
    state.hold = true;
    a.fs.userWrite("p.png", enc("from A"));
    await waitFor(() => state.waiting() > 0, "download on B");
    b.fs.userWrite("p.png", enc("from B"));
    await sleep(500);
    state.hold = false;
    state.release();
    await waitFor(() => b.fs.text("p.png") === "from A", "from A on B");
    await settle();
    expect(b.fs.text("p (conflict B).png")).toBe("from B");
  });
});

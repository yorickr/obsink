import { describe, expect, it } from "vitest";
import { makeClient, settle, sleep, waitFor } from "./support/client";
import { useCluster } from "./support/cluster";
import { fetchHttp, type Http } from "../src/http";

const cl = useCluster();
const enc = (s: string) => new TextEncoder().encode(s);

describe("a local edit of an attachment while a remote version waits", () => {
  it("keeps both versions", async () => {
    let failGet = false;
    const http: Http = {
      request: (m, u, o) =>
        failGet && m === "GET" && u.includes("/blob/") ? Promise.reject(new Error("down")) : fetchHttp.request(m, u, o),
    };
    const a = await makeClient(cl.server, "A", cl.master);
    const b = await makeClient(cl.server, "B", cl.master, { http, blobRetryMs: [3000] });
    cl.track(a, b);
    await waitFor(() => a.engine.connected && b.engine.connected);
    a.fs.userWrite("p.png", enc("v1"));
    await waitFor(() => b.fs.text("p.png") === "v1");
    await settle();
    failGet = true;
    a.fs.userWrite("p.png", enc("v2 from A"));
    await sleep(1000);
    b.fs.userWrite("p.png", enc("v3 from B"));
    await sleep(1500);
    failGet = false;
    for (const c of [a, b])
      await waitFor(
        () => c.fs.text("p.png") === "v2 from A" && c.fs.text("p (conflict B).png") === "v3 from B",
        "both versions: " + c.fs.paths().join(),
      );
  });
});

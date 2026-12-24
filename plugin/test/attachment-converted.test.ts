import { describe, expect, it } from "vitest";
import { settle, waitFor } from "./support/client";
import { useCluster } from "./support/cluster";
import { fetchHttp, type Http } from "../src/http";

const LIMIT_1_MIB = '{"largeFileLimitMiB": 1}';
const BIG = "a line of text\n".repeat(150_000);
const EDITED = BIG + "edit on B\n";

const cl = useCluster();

describe("a local edit of a converted file whose attachment is not downloaded yet", () => {
  it("keeps both versions", async () => {
    let failGet = false;
    const http: Http = {
      request: (method, url, opts) =>
        failGet && method === "GET" && url.includes("/blob/")
          ? Promise.reject(new Error("down"))
          : fetchHttp.request(method, url, opts),
    };
    const a = await cl.client("A");
    const b = await cl.client("B", { http, blobRetryMs: [3000] });
    a.fs.userWrite(a.vaultSettings.path, LIMIT_1_MIB);
    await waitFor(() => b.vaultSettings.current.largeFileLimitMiB === 1, "the limit on B");
    a.fs.userWrite("n.md", "small\n");
    await waitFor(() => b.fs.text("n.md") === "small\n", "n.md on B");
    await settle();
    failGet = true;
    a.fs.userWrite("n.md", BIG);
    await waitFor(() => b.engine.recByPath("n.md")?.type === "blob", "the blob entry on B");
    await settle();
    b.fs.userWrite("n.md", EDITED);
    await settle(1000);
    failGet = false;
    await waitFor(
      () => b.fs.text("n.md") === BIG && b.fs.text("n (conflict B).md") === EDITED,
      "both versions: " + b.fs.paths().join(),
    );
  });
});

import { expect, it } from "vitest";
import { fileId, gatedHttp, indexed, settle, sleep, waitFor } from "./support/client";
import { useCluster } from "./support/cluster";

const cl = useCluster();
const enc = (s: string) => new TextEncoder().encode(s);

it("uploads the unsent content of an attachment that was renamed while offline", async () => {
  const gate = gatedHttp();
  const a = await cl.client("A");
  const b = await cl.client("B", { http: gate.http });
  b.fs.userWrite("p.png", enc("v1"));
  await waitFor(() => a.fs.text("p.png") === "v1" && indexed(b, "p.png"), "v1 on A");
  await settle();
  const id = fileId(b, "p.png");
  await cl.offline(b);
  gate.down = true;
  b.fs.userWrite("p.png", enc("v2 from B"));
  await sleep(1000);
  const data = b.fs.files.get("p.png")!;
  b.fs.files.delete("p.png");
  b.fs.files.set("q.png", data);
  gate.down = false;
  cl.resumeAll(b);
  await settle(1000);
  expect([a.fs.paths(), a.fs.text("q.png")]).toEqual([["q.png"], "v2 from B"]);
  expect(fileId(b, "q.png")).toBe(id);
});

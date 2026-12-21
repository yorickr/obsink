import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { IndexeddbPersistence } from "y-indexeddb";
import { dbName, META } from "../src/keys";
import { KV, migrateStores } from "../src/store";

async function names(): Promise<string[]> {
  return (await indexedDB.databases()).map((db) => db.name ?? "");
}

async function seed(ns: string): Promise<void> {
  const kv = await KV.open(dbName(ns));

  await kv.set("index:a.md", { id: "1" });
  await kv.set("cur:1", 7);
  kv.close();

  const doc = new Y.Doc();
  const p = new IndexeddbPersistence(`${ns}:doc:1`, doc);

  await p.whenSynced;
  doc.getText("body").insert(0, "hello");
  await new Promise((r) => setTimeout(r, 50));
  await p.destroy();
}

async function body(ns: string): Promise<string> {
  const doc = new Y.Doc();
  const p = new IndexeddbPersistence(`${ns}:doc:1`, doc);

  await p.whenSynced;
  await p.destroy();

  return doc.getText("body").toString();
}

describe("store migration", () => {
  it("moves the key store and the note databases and removes the old ones", async () => {
    await seed("m1");
    await migrateStores("m1", "m1-aa");

    const all = await names();

    expect(all).not.toContain("obsink:m1");
    expect(all).not.toContain("m1:doc:1");
    expect(all).toContain("m1-aa:doc:1");
    const kv = await KV.open(dbName("m1-aa"));

    expect(await kv.get("index:a.md")).toEqual({ id: "1" });
    expect(await kv.get("cur:1")).toBe(7);
    expect(await kv.get(META.MIGRATED)).toBe(true);
    kv.close();
    expect(await body("m1-aa")).toBe("hello");

    await migrateStores("m1", "m1-aa");
    const again = await KV.open(dbName("m1-aa"));

    expect(await again.get("cur:1")).toBe(7);
    again.close();
  });

  it("gives a second namespace with the same old id an empty store", async () => {
    await seed("m2");
    await migrateStores("m2", "m2-aa");
    await migrateStores("m2", "m2-bb");

    expect(await names()).not.toContain("obsink:m2-bb");
  });

  it("finishes after a crash between the note copies and the marker", async () => {
    await seed("m3");
    const kv = await KV.open(dbName("m3-aa"));

    await kv.set("cur:1", 1);
    kv.close();
    await migrateStores("m3", "m3-aa");

    const done = await KV.open(dbName("m3-aa"));

    expect(await done.get("cur:1")).toBe(7);
    expect(await done.get(META.MIGRATED)).toBe(true);
    done.close();
    expect(await names()).not.toContain("obsink:m3");
  });

  it("deletes the old databases that a crash after the marker left", async () => {
    await seed("m4");
    await migrateStores("m4", "m4-aa");
    await seed("m4");
    await migrateStores("m4", "m4-aa");

    expect(await names()).not.toContain("obsink:m4");
    expect(await names()).not.toContain("m4:doc:1");
  });
});
